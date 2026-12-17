// Five small items: EOD controlled correction, WLA withdraw, Broadcast "Approved" status, HRMS regularisation
// time-zone handling, ALF raised by staff on behalf of a franchise.
import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { Broadcast } from '../src/modules/broadcast/model.js'
import { EodHistory, EodRecord } from '../src/modules/eod/model.js'
import { HrmsRegularisation } from '../src/modules/hrms/leave.js'
import { Site } from '../src/modules/sites/model.js'
import { Task } from '../src/modules/workflow/model.js'
import { User } from '../src/modules/users/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { FR, daysAgo, loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens & { superAdmin: string }
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = { ...(await loginAll()), superAdmin: (await login(EMAIL.superAdmin)).token }
})

describe('1. EOD controlled correction (approved / locked record)', () => {
  let id = ''
  beforeAll(async () => {
    const r = await EodRecord.findOne({ stage: 'Approved', status: 'Locked', type: 'Routine', cash: { $exists: true } }).lean()
    expect(r).toBeTruthy()
    id = r!.eodId
  })

  it('permission: only Admin / EOD Approve-Control holders; reason mandatory', async () => {
    const body = { changes: { declaredCashPaise: 4_600_000 }, reason: 'Typo in declared cash' }
    expect((await api().post(`${P}/eod/records/${id}/correct`).set(auth(t.ops)).send(body)).status).toBe(403) // Verify only
    expect((await api().post(`${P}/eod/records/${id}/correct`).set(auth(t.crm)).send(body)).status).toBe(403)
    expect((await api().post(`${P}/eod/records/${id}/correct`).set(auth(t.fr)).send(body)).status).toBe(403)
    expect((await api().post(`${P}/eod/records/${id}/correct`).set(auth(t.admin)).send({ changes: body.changes })).status).toBe(400)
    expect((await api().post(`${P}/eod/records/${id}/correct`).set(auth(t.admin)).send({ changes: { stage: 'Rejected' }, reason: 'nope' })).status).toBe(400) // unknown field
  })

  it('creates a new version with snapshots, corrections[], ledger update, workflow event + audit', async () => {
    const before = (await EodRecord.findOne({ eodId: id }).lean())!
    const newAmt = (before.cash!.amountPaise ?? 0) + 10_000
    const r = await api().post(`${P}/eod/records/${id}/correct`).set(auth(t.admin)).send({ changes: { declaredCashPaise: (before.declaredCashPaise ?? 0) + 1_000, slipNo: 'CS-CORR-1', cashAmountPaise: newAmt }, reason: 'Counter slip re-read with the bank' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ stage: 'Approved', status: 'Locked', version: 2 })
    expect(r.body.versions.map((v: any) => v.version)).toEqual([1, 2])
    expect(r.body.versions[0].snapshot.counterSlip.slipNo).toBe(before.counterSlip.slipNo)
    expect(r.body.versions[1].snapshot.counterSlip.slipNo).toBe('CS-CORR-1')
    expect(r.body.corrections).toHaveLength(3)
    expect(r.body.corrections.every((c: any) => c.version === 2 && c.reason === 'Counter slip re-read with the bank')).toBe(true)
    if (before.historyRef?.entryId) expect((await EodHistory.findOne({ entryId: before.historyRef.entryId }).lean())!.amountPaise).toBe(newAmt)
    expect(await AuditLog.countDocuments({ ref: id, action: 'EOD controlled correction' })).toBe(1)
    expect(await AuditLog.countDocuments({ ref: id, action: 'Workflow event: Approve' })).toBeGreaterThanOrEqual(1)
    // same values again → NO_CHANGE; validations re-run (₹40,000 rule, future slip date)
    expect((await api().post(`${P}/eod/records/${id}/correct`).set(auth(t.admin)).send({ changes: { slipNo: 'CS-CORR-1' }, reason: 'again' })).body.error.code).toBe('NO_CHANGE')
    const low = await api().post(`${P}/eod/records/${id}/correct`).set(auth(t.admin)).send({ changes: { slipAmountPaise: 3_000_000 }, reason: 'lower slip' })
    expect(low.body.error.code).toBe('EOD_VALIDATION')
    expect(low.body.error.details.slipAmountPaise).toMatch(/40,000/)
    expect((await api().post(`${P}/eod/records/${id}/correct`).set(auth(t.superAdmin)).send({ changes: { slipDate: daysAgo(-3) }, reason: 'future' })).body.error.details.slipDate).toMatch(/future/)
    // Super Admin (Control) can correct too → v3
    const v3 = await api().post(`${P}/eod/records/${id}/correct`).set(auth(t.superAdmin)).send({ changes: { cashRemarks: 'Verified with bank statement' }, reason: 'Add remark' })
    expect(v3.body.version).toBe(3)
    expect(v3.body.versions).toHaveLength(3)
  })

  it('maker-checker: the creator / submitter of the request cannot correct it; non-locked records refused', async () => {
    const admin = await User.findOne({ email: EMAIL.admin }).lean()
    const own = await EodRecord.findOne({ stage: 'Approved', eodId: { $ne: id } }).lean()
    await EodRecord.updateOne({ eodId: own!.eodId }, { 'trail.createdBy': admin!.userId })
    expect((await api().post(`${P}/eod/records/${own!.eodId}/correct`).set(auth(t.admin)).send({ changes: { slipNo: 'X-1' }, reason: 'own record' })).body.error.code).toBe('MAKER_CHECKER')
    const open = await EodRecord.findOne({ stage: { $ne: 'Approved' } }).lean()
    expect((await api().post(`${P}/eod/records/${open!.eodId}/correct`).set(auth(t.admin)).send({ changes: { slipNo: 'X-1' }, reason: 'not locked' })).body.error.code).toBe('NOT_LOCKED')
  })
})

describe('2. WLA statement withdraw', () => {
  let siteId = ''
  beforeAll(async () => {
    const approved = await Site.findOne({ 'account.approval': 'Approved' }).lean()
    siteId = s.ffmSite
    await Site.updateOne({ siteId }, { account: approved!.account })
  })
  const upload = async (token: string, period: string, extra: Record<string, unknown> = {}) =>
    api().post(`${P}/wla-statements`).set(auth(token)).send({ site: siteId, period, fileId: await uploadPdf(token, 'stmt.pdf'), readable: true, ...extra })

  it('franchise withdraws its pending statement with a reason → Withdrawn, task closed, audited, access-logged; then re-uploads', async () => {
    const u = await upload(t.fr, '2024-03')
    expect(u.status).toBe(201)
    const id = u.body.wlaId
    expect(await Task.countDocuments({ refId: id, status: 'Pending' })).toBe(1)
    expect((await api().post(`${P}/wla-statements/${id}/withdraw`).set(auth(t.fr)).send({})).status).toBe(400)
    expect((await api().post(`${P}/wla-statements/${id}/withdraw`).set(auth(t.crm)).send({ reason: 'not mine' })).body.error.code).toBe('NOT_UPLOADER')
    expect((await api().post(`${P}/wla-statements/${id}/withdraw`).set(auth(t.finance)).send({ reason: 'finance' })).status).toBe(403)
    const w = await api().post(`${P}/wla-statements/${id}/withdraw`).set(auth(t.fr)).send({ reason: 'Uploaded the wrong month' })
    expect(w.status).toBe(200)
    expect(w.body).toMatchObject({ status: 'Withdrawn', withdrawReason: 'Uploaded the wrong month' })
    expect(await Task.countDocuments({ refId: id, status: 'Pending' })).toBe(0)
    expect(await AuditLog.countDocuments({ ref: id, action: 'WLA statement withdrawn' })).toBe(1)
    const log = await api().get(`${P}/wla-statements/${id}/access-log`).set(auth(t.crm))
    expect(log.body.items.some((x: any) => x.action === 'Withdraw')).toBe(true)
    expect((await api().post(`${P}/wla-statements/${id}/withdraw`).set(auth(t.fr)).send({ reason: 'again' })).body.error.code).toBe('INVALID_STATE')
    expect((await api().post(`${P}/wla-statements/${id}/review`).set(auth(t.crm)).send({ decision: 'Rejected', review: { readable: true, accountVisible: true, periodVisible: true, chequeVisible: true, documentCorrect: true }, reason: 'x' })).body.error.code).toBe('INVALID_STATE')
    // replace the withdrawn statement with a new version
    const r = await upload(t.fr, '2024-03', { replacingId: id })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ version: 2, replaces: id })
    expect((await api().get(`${P}/wla-statements?status=Withdrawn`).set(auth(t.crm))).status).toBe(200)
  })

  it('CRM on behalf withdraws its own upload; processed statements cannot be withdrawn', async () => {
    const u = await upload(t.crm, '2024-04')
    expect(u.status).toBe(201)
    expect((await api().post(`${P}/wla-statements/${u.body.wlaId}/withdraw`).set(auth(t.crm)).send({ reason: 'Franchise will upload' })).body.status).toBe('Withdrawn')
    const fresh = await upload(t.crm, '2024-04') // a fresh upload for the same month is allowed after withdrawal
    expect(fresh.status).toBe(201)
    const review = { readable: true, accountVisible: true, periodVisible: true, chequeVisible: true, documentCorrect: true }
    expect((await api().post(`${P}/wla-statements/${fresh.body.wlaId}/review`).set(auth(t.admin)).send({ decision: 'Accepted', review })).body.status).toBe('Accepted')
    expect((await api().post(`${P}/wla-statements/${fresh.body.wlaId}/process`).set(auth(t.finance)).send({ note: 'Settlement reconciled' })).body.status).toBe('Processed')
    expect((await api().post(`${P}/wla-statements/${fresh.body.wlaId}/withdraw`).set(auth(t.crm)).send({ reason: 'too late' })).body.error.code).toBe('INVALID_STATE')
  })
})

describe('3. Broadcast "Approved" status', () => {
  it('instant: Approved (approvedBy/At) → Published in the same action; history shows both', async () => {
    const c = await api().post(`${P}/broadcasts`).set(auth(t.ops)).send({ title: 'Approved status check', message: 'Hello', audience: { roles: ['Legal Team'] }, channels: ['In-App'] })
    expect(c.body.status).toBe('Pending Approval')
    const a = await api().post(`${P}/broadcasts/${c.body.broadcastId}/decision`).set(auth(t.admin)).send({ decision: 'Approve' })
    expect(a.body.status).toBe('Published')
    expect(a.body.approvedBy).toBeTruthy()
    expect(a.body.approvedAt).toBeTruthy()
    const b = (await Broadcast.findOne({ broadcastId: c.body.broadcastId }).lean())!
    const actions = b.history.map((h) => h.action)
    expect(actions.indexOf('Approved')).toBeGreaterThan(-1)
    expect(actions.indexOf('Published')).toBeGreaterThan(actions.indexOf('Approved'))
  })

  it('scheduled: Approved → Scheduled; publishDue publishes; list counts include Approved', async () => {
    const due = new Date(Date.now() + 2 * 86_400_000).toISOString()
    const c = await api().post(`${P}/broadcasts`).set(auth(t.ops)).send({ title: 'Scheduled approved', message: 'Later', audience: { roles: ['Legal Team'] }, publishType: 'Scheduled', scheduledFor: due, channels: ['In-App'] })
    const a = await api().post(`${P}/broadcasts/${c.body.broadcastId}/decision`).set(auth(t.admin)).send({ decision: 'Approve' })
    expect(a.body.status).toBe('Scheduled')
    expect(a.body.approvedAt).toBeTruthy()
    expect(a.body.history.map((h: any) => h.action).slice(-2)).toEqual(['Approved', 'Scheduled'])
    // a broadcast left at 'Approved' (e.g. legacy) is picked up by the publisher
    await Broadcast.updateOne({ broadcastId: c.body.broadcastId }, { status: 'Approved', scheduledFor: new Date(Date.now() - 60_000) })
    const list = await api().get(`${P}/broadcasts?status=Approved`).set(auth(t.admin))
    expect(list.status).toBe(200)
    expect(list.body.counts?.Approved ?? list.body.items.length).toBeGreaterThanOrEqual(1)
    const { publishDue } = await import('../src/modules/broadcast/service.js')
    await publishDue()
    expect((await Broadcast.findOne({ broadcastId: c.body.broadcastId }).lean())!.status).toBe('Published')
  })
})

describe('4. HRMS regularisation time zones', () => {
  const date = '2026-10-28'
  const send = (b: Record<string, unknown>) => api().post(`${P}/hrms/attendance/regularisations`).set(auth(t.ops)).send({ date, reason: 'Biometric device was down', ...b })

  it('validates: out > in, both on the same IST day, parseable', async () => {
    expect((await send({ punchIn: `${date}T18:00`, punchOut: `${date}T09:00` })).body.error.code).toBe('INVALID_RANGE')
    const next = await send({ punchIn: `${date}T21:00+05:30`, punchOut: '2026-10-29T00:30+05:30' })
    expect(next.body.error.code).toBe('INVALID_RANGE')
    expect(next.body.error.message).toMatch(/same IST day/)
    // 20:00Z is 01:30 IST next day
    expect((await send({ punchIn: `${date}T04:00:00Z`, punchOut: `${date}T20:00:00Z` })).body.error.code).toBe('INVALID_RANGE')
    expect((await send({ punchIn: 'yesterday 9am', punchOut: `${date}T18:00` })).status).toBe(400)
    expect((await send({ punchIn: `${date}T25:00`, punchOut: `${date}T18:00` })).status).toBe(400)
  })

  it('IST local "YYYY-MM-DDTHH:mm" and "+05:30" offsets normalise to the same UTC instant', async () => {
    const a = await send({ punchIn: `${date}T09:30`, punchOut: `${date}T18:15` })
    expect(a.status).toBe(201)
    expect(new Date(a.body.punchIn).toISOString()).toBe(`${date}T04:00:00.000Z`)
    expect(new Date(a.body.punchOut).toISOString()).toBe(`${date}T12:45:00.000Z`)
    expect((await api().post(`${P}/hrms/attendance/regularisations/${a.body.regId}/cancel`).set(auth(t.ops))).status).toBe(200)
    const b = await send({ punchIn: `${date}T09:30:00+05:30`, punchOut: `${date}T13:15:00+05:30` })
    expect(b.status).toBe(201)
    const doc = (await HrmsRegularisation.findOne({ regId: b.body.regId }).lean())!
    expect(doc.punchIn.toISOString()).toBe(`${date}T04:00:00.000Z`)
    expect(doc.requestedStatus).toBe('Half Day')
  })
})

describe('5. ALF raised by staff on behalf of a franchise', () => {
  it('CRM raises with a mandatory reason (stored + shown); site must match the chosen franchise; raiser cannot verify', async () => {
    const base = { atmId: s.sf, requestDate: daysAgo(1), requestedAmountPaise: 3_000_000, purpose: 'Salary-day demand', submit: true }
    expect((await api().post(`${P}/alf/records`).set(auth(t.crm)).send(base)).body.error.code).toBe('ON_BEHALF_REASON_REQUIRED')
    expect((await api().post(`${P}/alf/records`).set(auth(t.crm)).send({ ...base, frId: 'FR-XX-00000', onBehalfReason: 'Franchise app is down' })).body.error.code).toBe('NOT_OWN_FRANCHISE')
    expect((await api().post(`${P}/alf/records`).set(auth(t.finance)).send({ ...base, onBehalfReason: 'Franchise app is down' })).status).toBe(403)
    const r = await api().post(`${P}/alf/records`).set(auth(t.crm)).send({ ...base, frId: FR, onBehalfReason: 'Franchise app is down' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ status: 'Submitted', frId: FR, channel: 'Web – Authorized Entry', onBehalfReason: 'Franchise app is down' })
    expect(r.body.onBehalfByName).toBeTruthy()
    expect(r.body.statusLog[0].note).toMatch(/on behalf/)
    expect((await api().post(`${P}/alf/records/${r.body.alfId}/verify`).set(auth(t.crm)).send({})).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/alf/records/${r.body.alfId}/verify`).set(auth(t.superAdmin)).send({ remark: 'ok' })).body.status).toBe('Verified')
    // the franchise sees it with the reason
    const mine = await api().get(`${P}/my/alf/records/${r.body.alfId}`).set(auth(t.fr))
    expect(mine.body.onBehalfReason).toBe('Franchise app is down')
  })

  it('Admin may raise a draft on behalf; staff cannot edit / submit a franchise-raised draft', async () => {
    const d = await api().post(`${P}/alf/records`).set(auth(t.admin)).send({ atmId: s.sf, requestDate: daysAgo(2), requestedAmountPaise: 2_000_000, purpose: 'Other', onBehalfReason: 'Raised during site visit' })
    expect(d.status).toBe(201)
    expect(d.body.status).toBe('Draft')
    expect((await api().post(`${P}/alf/records/${d.body.alfId}/submit`).set(auth(t.admin))).body.status).toBe('Submitted')
    const own = await api().post(`${P}/my/alf/records`).set(auth(t.fr)).send({ atmId: s.sf, requestDate: daysAgo(4), requestedAmountPaise: 1_500_000, purpose: 'Other' })
    expect(own.status).toBe(201)
    expect((await api().patch(`${P}/alf/records/${own.body.alfId}`).set(auth(t.crm)).send({ remarks: 'edited by staff' })).body.error.code).toBe('NOT_ON_BEHALF')
    expect((await api().post(`${P}/my/alf/records`).set(auth(t.fr)).send({ atmId: s.sf, requestDate: daysAgo(4), requestedAmountPaise: 1, purpose: 'Other', onBehalfReason: 'x' })).status).toBe(400) // franchise channel has no on-behalf field
  })
})
