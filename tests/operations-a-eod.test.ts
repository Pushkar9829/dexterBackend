import { beforeAll, describe, expect, it } from 'vitest'
import { findCashSource } from '../src/modules/cbr/lookup.js'
import { EodHistory, EodRecord } from '../src/modules/eod/model.js'
import { EmailLog } from '../src/modules/workflow/model.js'
import { P, api, auth, useSeededDb } from './helpers.js'
import { ACK, FR, daysAgo, loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

const request = (over: Record<string, unknown>) => ({ type: 'Routine', atmId: s.ffm, eodDate: daysAgo(1), category: 'Routine Clearance', slipNo: 'CS-1', slipDate: daysAgo(1), slipAmountPaise: 4_500_000, declaredCashPaise: 4_500_000, ack: ACK, ...over })

describe('Routine EOD (CRM, Full Funding)', () => {
  let id = ''
  let token = ''
  it('validates mandatory fields (category for CRM + FFM, future date)', async () => {
    const slip = await uploadPdf(t.fr)
    const a = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(request({ slipFileId: slip, category: undefined }))
    expect(a.status).toBe(400)
    expect(a.body.error.details.category).toBeTruthy()
    const b = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(request({ slipFileId: slip, atmId: s.ncr }))
    expect(b.body.error.details.atmId).toContain('NCR')
    expect((await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(request({ slipFileId: slip, atmId: s.otherFfm }))).status).toBe(403)
  })

  it('₹40,000 rule: below → Operations exception review; cleared → verification', async () => {
    const slip = await uploadPdf(t.fr)
    const r = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(request({ slipFileId: slip, slipAmountPaise: 3_200_000 }))
    expect(r.status).toBe(201)
    id = r.body.eodId
    expect(id).toMatch(/^EOD-RT-\d{4}$/)
    expect(r.body).toMatchObject({ stage: 'Exception Review', status: 'In Progress', funding: 'Full Funding' })
    expect(r.body.rule.passed).toBe(false)
    expect(r.body.trail.acknowledgement.version).toBe('ACK-v1.0')
    // the same ATM / date / type cannot be raised twice
    const slip2 = await uploadPdf(t.fr)
    const dup = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(request({ slipFileId: slip2 }))
    expect(dup.body.error.details.eodDate).toMatch(/already exists/)
    expect((await api().post(`${P}/eod/records/${id}/review-exception`).set(auth(t.finance)).send({ decision: 'Cleared', remark: 'finance clearing' })).status).toBe(403)
    const c = await api().post(`${P}/eod/records/${id}/review-exception`).set(auth(t.ops)).send({ decision: 'Cleared', remark: 'Slip shows partial count; cleared by ops' })
    expect(c.status).toBe(200)
    expect(c.body.stage).toBe('Pending Verification')
    expect(c.body.rule.decision).toBe('Cleared')
  })

  it('exactly ₹40,000 passes the rule (minimum mode)', async () => {
    const slip = await uploadPdf(t.fr)
    const r = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(request({ type: 'Cash Audit', auditReason: 'Random audit', category: 'Cash Jam', slipFileId: slip, slipAmountPaise: 4_000_000 }))
    expect(r.status).toBe(201)
    expect(r.body.eodId).toMatch(/^EOD-CA-/)
    expect(r.body.stage).toBe('Pending Verification')
  })

  it('verify → docket + email + OTC link; OTC generated once, view-only after', async () => {
    const v = await api().post(`${P}/eod/records/${id}/verify`).set(auth(t.ops)).send({ remark: 'slip legible' })
    expect(v.status).toBe(200)
    expect(v.body.stage).toBe('Docket Generated')
    expect(v.body.docket.no).toMatch(/^DKT\/\d{8}\/\d+$/)
    const mail = await EmailLog.findOne({ emailId: v.body.docket.emailId }).lean()
    expect(mail!.templateCode).toBe('EOD_DOCKET')
    token = v.body.otcLinkToken
    expect(token.length).toBeGreaterThan(10)
    // event before OTC is refused
    const f = await uploadPdf(t.fr)
    const early = await api().post(`${P}/my/eod/records/${id}/events`).set(auth(t.fr)).send({ date: daysAgo(1), boltOpenedAt: '22:30', authorizedBy: 'A', countedBy: 'B', expectedCashPaise: 1, actualCashPaise: 1, fileIds: [f] })
    expect(early.body.error.code).toBe('OTC_REQUIRED')
    const view0 = await api().get(`${P}/my/eod/otc/${token}`).set(auth(t.fr))
    expect(view0.body).toMatchObject({ generated: false, eodId: id })
    const g = await api().post(`${P}/my/eod/otc/${token}`).set(auth(t.fr)).send({ name: 'Ranjeet Pal', designation: 'Proprietor', mobile: '8126817131', purpose: 'Vault opening' })
    expect(g.status).toBe(201)
    expect(g.body.otc.code).toMatch(/^OTC-\d{6}$/)
    const again = await api().post(`${P}/my/eod/otc/${token}`).set(auth(t.fr)).send({ name: 'X', designation: 'Y', mobile: '8126817131', purpose: 'Z' })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('OTC_ALREADY_GENERATED')
    const view = await api().get(`${P}/eod/records/${id}/otc`).set(auth(t.finance))
    expect(view.body).toMatchObject({ generated: true, viewOnly: true })
    expect(view.body.otc.code).toBe(g.body.otc.code)
  })

  it('vault opening → verification (maker-checker) → cash ack → CBR history → Admin approval', async () => {
    const f = await uploadPdf(t.fr)
    const ev = await api().post(`${P}/my/eod/records/${id}/events`).set(auth(t.fr)).send({ date: daysAgo(1), boltOpenedAt: '22:35', boltClosedAt: '22:50', authorizedBy: 'Deepak Joshi', countedBy: 'Shop staff', expectedCashPaise: 18_000_000, actualCashPaise: 17_950_000, fileIds: [f] })
    expect(ev.status).toBe(200)
    expect(ev.body.stage).toBe('Vault Opened')
    expect(ev.body.events[0]).toMatchObject({ diffType: 'Shortage', differencePaise: -50_000 })
    const second = await api().post(`${P}/my/eod/records/${id}/events`).set(auth(t.fr)).send({ date: daysAgo(1), boltOpenedAt: '23:00', authorizedBy: 'A', countedBy: 'B', expectedCashPaise: 1, actualCashPaise: 1, fileIds: [f] })
    expect(second.body.error.code).toBe('ROUTINE_SINGLE_OPENING')
    const early = await api().post(`${P}/my/eod/records/${id}/acknowledge`).set(auth(t.fr)).send({ amountPaise: 20_000_000, ack: ACK })
    expect(early.body.error.code).toBe('EOD_INCOMPLETE')
    const ve = await api().post(`${P}/eod/records/${id}/events/${ev.body.events[0].eventId}/verify`).set(auth(t.crm))
    expect(ve.status).toBe(200)
    const ack = await api().post(`${P}/my/eod/records/${id}/acknowledge`).set(auth(t.fr)).send({ amountPaise: 20_000_000, remarks: 'loaded', ack: ACK })
    expect(ack.status).toBe(200)
    expect(ack.body).toMatchObject({ stage: 'Cash Acknowledged', status: 'Pending Approval' })
    expect(ack.body.historyRef.ledger).toBe('CBR History')
    const h = await EodHistory.findOne({ refId: id }).lean()
    expect(h).toMatchObject({ ledger: 'CBR History', amountPaise: 20_000_000, source: 'CRM Routine EOD' })
    expect((await api().post(`${P}/eod/records/${id}/approve`).set(auth(t.ops)).send({})).status).toBe(403)
    const ap = await api().post(`${P}/eod/records/${id}/approve`).set(auth(t.admin)).send({ remark: 'fine' })
    expect(ap.status).toBe(200)
    expect(ap.body).toMatchObject({ stage: 'Approved', status: 'Locked' })
    const src = await findCashSource(s.ffm, daysAgo(1))
    expect(src).toMatchObject({ kind: 'EOD', refId: id })
  })

  it('return / resubmit; franchise sees only its own EODs', async () => {
    const slip = await uploadPdf(t.fr)
    const r = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(request({ atmId: s.sf, category: undefined, slipFileId: slip, eodDate: daysAgo(2), slipDate: daysAgo(2) }))
    expect(r.status).toBe(201)
    expect(r.body.funding).toBe('Self Funding')
    const ret = await api().post(`${P}/eod/records/${r.body.eodId}/return`).set(auth(t.ops)).send({ reason: 'Blurred slip' })
    expect(ret.body.stage).toBe('Returned for Correction')
    const slip2 = await uploadPdf(t.fr)
    const re = await api().post(`${P}/my/eod/records/${r.body.eodId}/resubmit`).set(auth(t.fr)).send({ slipFileId: slip2, slipNo: 'CS-2', slipAmountPaise: 4_100_000, ack: ACK })
    expect(re.body.stage).toBe('Pending Verification')
    expect(re.body.modifications).toHaveLength(1)
    const own = await api().get(`${P}/my/eod/records`).set(auth(t.fr))
    expect(own.body.items.length).toBeGreaterThanOrEqual(3)
    expect(own.body.items.every((x: any) => x.frId === FR)).toBe(true)
    expect((await api().get(`${P}/eod/records`).set(auth(t.fr))).status).toBe(403)
    const staff = await api().get(`${P}/eod/summary`).set(auth(t.finance))
    expect(staff.body.total).toBeGreaterThan(12)
  })

  it('NCR / Perto: simple EOD mark into the funding ledger, once per ATM + date', async () => {
    const m = await api().post(`${P}/my/eod/ncr-mark`).set(auth(t.fr)).send({ atmId: s.ncr, date: daysAgo(1) })
    expect(m.status).toBe(201)
    expect(m.body).toMatchObject({ ledger: 'CBR History', source: 'NCR / Perto EOD mark' })
    expect((await api().post(`${P}/eod/ncr-mark`).set(auth(t.ops)).send({ atmId: s.ncr, date: daysAgo(1) })).body.error.code).toBe('ALREADY_MARKED')
    expect((await api().post(`${P}/my/eod/ncr-mark`).set(auth(t.fr)).send({ atmId: s.ffm, date: daysAgo(1) })).body.error.code).toBe('NOT_DISPENSER')
  })
})

describe('Monthly EOD', () => {
  const month = '2026-10'
  it('source by funding model; EOD ack mismatch → accept → verify (maker-checker) → approve', async () => {
    // a CL master record + a different EOD acknowledgement on the same day in a closed month
    const fileId = await uploadPdf(t.fr)
    const d = await api().post(`${P}/my/cash-loading/records`).set(auth(t.fr)).send({ atmId: s.sf, date: `${month}-10`, amountPaise: 30_000_000, cashWithdrawalPaise: 10_000_000, fileIds: [fileId] })
    await api().post(`${P}/my/cash-loading/records/${d.body.recordId}/submit`).set(auth(t.fr)).send(ACK).expect(200)
    const site = await EodRecord.db.collection('sites').findOne({ atmId: s.sf })
    await EodHistory.create({ entryId: 'HIS-T-1', ledger: 'Cash Loading History', siteId: site!.siteId, atmId: s.sf, frId: FR, machineType: 'CRM', date: `${month}-10`, source: 'CRM Routine EOD', refId: 'EOD-T', amountPaise: 29_000_000, text: 'test', at: new Date(), by: 'USR-009', byName: 'Ranjeet Pal' })
    const row = await api().get(`${P}/eod/monthly/${s.sf}/${month}`).set(auth(t.ops))
    expect(row.status).toBe(200)
    expect(row.body).toMatchObject({ source: 'Cash Loading Master', funding: 'Self Funding', mismatchDays: 1, status: 'Mismatch' })
    expect((await api().post(`${P}/eod/monthly/${s.sf}/${month}/verify`).set(auth(t.ops))).body.error.code).toBe('MISMATCH_OPEN')
    const acc = await api().post(`${P}/eod/monthly/${s.sf}/${month}/accept`).set(auth(t.finance)).send({ date: `${month}-10`, reason: '₹10,000 short loaded, adjusted next day' })
    expect(acc.body.mismatchDays).toBe(0)
    expect((await api().post(`${P}/eod/monthly/${s.sf}/${month}/verify`).set(auth(t.finance))).status).toBe(403) // Finance: Reconcile, not Verify
    const v = await api().post(`${P}/eod/monthly/${s.sf}/${month}/verify`).set(auth(t.ops))
    expect(v.body.status).toBe('Verified')
    expect((await api().post(`${P}/eod/monthly/${s.sf}/${month}/correct`).set(auth(t.ops)).send({ date: `${month}-10`, field: 'loaded', valuePaise: 1, reason: 'late' })).body.error.code).toBe('MONTH_LOCKED')
    const ap = await api().post(`${P}/eod/monthly/${s.sf}/${month}/approve`).set(auth(t.admin))
    expect(ap.body.status).toBe('Approved')
    const mine = await api().get(`${P}/my/eod/monthly`).query({ month }).set(auth(t.fr))
    expect(mine.body.items.every((x: any) => x.frId === FR)).toBe(true)
  })

  it('current month is open and cannot be verified', async () => {
    const cur = daysAgo(0).slice(0, 7)
    const v = await api().post(`${P}/eod/monthly/${s.ffm}/${cur}/verify`).set(auth(t.ops))
    expect(v.body.error.code).toBe('MONTH_OPEN')
    const list = await api().get(`${P}/eod/monthly`).query({ month: cur }).set(auth(t.mis))
    expect(list.status).toBe(200)
    expect(list.body.items.every((x: any) => x.status === 'Month open')).toBe(true)
  })
})
