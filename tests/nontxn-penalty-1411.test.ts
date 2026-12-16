// Client spec "Final Draft for Web CRM – 14.11.2026": Non-Transaction Sites & Penalty. Daily TXN count 0 → Non-TXN sheet
// (not-submitted days never count), complaint docket linking, consecutive / month day counters, one penalty per ATM per
// month, manual amount + remarks, maker-checker approval, re-open on day changes, final report, AI report, historical
// import, idempotent rebuild, rights and the merge-safe matrix row.
import { beforeAll, describe, expect, it } from 'vitest'
import { P, api, auth, useSeededDb } from './helpers.js'
import { FR, loginAll, prepareSites, type Tokens } from './operations-a.fixtures.js'
import { Complaint } from '../src/modules/complaints/model.js'
import { NonTxnRow, Penalty } from '../src/modules/nontxn/model.js'
import { OpsPermission } from '../src/modules/rbac/model.js'
import { defaultOpsMatrix } from '../src/modules/rbac/defaults.js'
import { TxnRecord } from '../src/modules/txndata/model.js'

useSeededDb()

const M = '2026-12'
let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
const txnIds: Record<string, string> = {}
const enter = async (atm: string, date: string, count: number) => {
  const r = await api().post(`${P}/txn-data`).set(auth(t.crm)).send({ atmOrSite: atm, txnDate: date, txnCount: count, amountPaise: 0 })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  txnIds[`${atm}|${date}`] = r.body.txnId
  return r.body
}
const editCount = (atm: string, date: string, count: number) => api().patch(`${P}/txn-data/${txnIds[`${atm}|${date}`]}`).set(auth(t.crm)).send({ txnCount: count, reason: 'Corrected from the switch report' })
const sheet = async (q: string) => (await api().get(`${P}/non-txn?limit=200&${q}`).set(auth(t.crm))).body
const penaltyOf = async (atm: string, month = M) => (await api().get(`${P}/non-txn/penalties?month=${month}&atmId=${atm}`).set(auth(t.finance))).body.items[0]
const csv = (rows: string[][]) => Buffer.from(rows.map((r) => r.join(',')).join('\n'))

beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
  await Complaint.deleteMany({ atmId: { $in: [s.ffm, s.sf, s.ncr] } })
  await TxnRecord.deleteMany({ atmId: { $in: [s.ffm, s.sf, s.ncr] }, txnDate: { $gte: '2026-11-01', $lte: '2026-12-31' }, month: { $in: ['2026-12'] } })
  await Complaint.create({
    complaintId: 'CMP-T-0001', docket: 'DKT-T001', receivedAt: new Date('2026-11-30T10:00:00+05:30'), atmId: s.ffm, siteId: s.ffmSite, frId: FR, category: 'Network', subcategory: 'Network offline',
    title: 'Router down', priority: 'High', status: 'Closed', closedAt: new Date('2026-12-02T15:00:00+05:30'), resolution: { outcome: 'Resolved', note: 'Router replaced', at: new Date('2026-12-02T14:00:00+05:30'), by: 'Engineer' },
    updates: [{ at: new Date('2026-12-01T12:00:00+05:30'), by: 'Engineer', byRole: 'Engineer', kind: 'Engineer', text: 'Engineer visited, spare awaited', fileIds: [] }],
  })
})

describe('Non-Transaction Sites & Penalty', () => {
  it('a Daily TXN count of 0 adds the day to the Non-TXN sheet; not-submitted days and normal days are not added', async () => {
    await enter(s.ffm, '2026-12-01', 0)
    await enter(s.ffm, '2026-12-02', 0)
    await enter(s.ffm, '2026-12-03', 5)
    await enter(s.ffm, '2026-12-04', 0)
    await enter(s.sf, '2026-12-01', 0)
    // s.ncr has no Daily TXN data on 2026-12-01 → not a zero-transaction day
    const b = await sheet(`month=${M}`)
    const keys = b.items.map((r: any) => `${r.atmId}|${r.date}`).sort()
    expect(keys).toEqual([`${s.ffm}|2026-12-01`, `${s.ffm}|2026-12-02`, `${s.ffm}|2026-12-04`, `${s.sf}|2026-12-01`].sort())
    expect(keys.some((k: string) => k.startsWith(s.ncr))).toBe(false)
    expect(b.tiles).toMatchObject({ days: 4, atms: 2 })
    const one = b.items.find((r: any) => r.atmId === s.ffm && r.date === '2026-12-02')
    expect(one).toMatchObject({ txnCount: 0, siteId: s.ffmSite, consecutiveDays: 2, monthDays: 2, source: 'Auto', dateDmy: '02.12.2026' })
    expect(one.franchiseeName).toBeTruthy()
    expect(b.items.find((r: any) => r.atmId === s.ffm && r.date === '2026-12-04')).toMatchObject({ consecutiveDays: 1, monthDays: 3 })
  })

  it('links the complaint docket open on that date (number, reason, closure, remarks)', async () => {
    const b = await sheet(`month=${M}&atmId=${s.ffm}`)
    const byDate = Object.fromEntries(b.items.map((r: any) => [r.date, r]))
    expect(byDate['2026-12-01'].docketNos).toBe('DKT-T001')
    expect(byDate['2026-12-02'].docketNos).toBe('DKT-T001') // closed during 02.12 → still open that day
    expect(byDate['2026-12-04'].docketNos).toBe('')
    expect(byDate['2026-12-01'].complaintReason).toContain('Network / Network offline')
    expect(byDate['2026-12-01'].complaintReason).toContain('Closure: Router replaced')
    expect(byDate['2026-12-01'].remarksText).toContain('Engineer visited')
    expect((await sheet(`month=${M}&docket=with`)).total).toBe(2)
    expect((await sheet(`month=${M}&q=DKT-T001`)).total).toBe(2)
  })

  it('edits keep the sheet in step (count > 0 removes the day, 0 adds it) and recalculate the counters; duplicates are refused', async () => {
    expect((await editCount(s.ffm, '2026-12-04', 2)).status).toBe(200)
    expect((await editCount(s.ffm, '2026-12-03', 0)).status).toBe(200)
    const b = await sheet(`month=${M}&atmId=${s.ffm}&sort=date`)
    expect(b.items.map((r: any) => [r.date, r.consecutiveDays, r.monthDays])).toEqual([['2026-12-01', 1, 1], ['2026-12-02', 2, 2], ['2026-12-03', 3, 3]])
    // the same ATM-day twice is refused at entry; the sheet keeps one row per ATM + date
    expect((await api().post(`${P}/txn-data`).set(auth(t.crm)).send({ atmOrSite: s.ffm, txnDate: '2026-12-01', txnCount: 0, amountPaise: 0 })).body.error.code).toBe('DUPLICATE_TXN')
    expect(await NonTxnRow.countDocuments({ atmId: s.ffm, date: '2026-12-01' })).toBe(1)
  })

  it('transfers the month into one penalty record per ATM with days, dockets and a consolidated remark', async () => {
    const p = await penaltyOf(s.ffm)
    expect(p).toMatchObject({ atmId: s.ffm, siteId: s.ffmSite, month: M, days: 3, dockets: ['DKT-T001'], status: 'Pending', amountPaise: null, amountEntered: false })
    expect(p.dates).toEqual(['2026-12-01', '2026-12-02', '2026-12-03'])
    expect(p.autoRemark).toContain('Zero transactions on 3 day(s)')
    expect(p.autoRemark).toContain('DKT-T001')
    expect(p.autoRemark).toContain('Router replaced')
    expect(p.autoRemark).toContain('No complaint registered for 03.12.2026')
    expect(await Penalty.countDocuments({ atmId: s.ffm, month: M })).toBe(1)
    const sf = await penaltyOf(s.sf)
    expect(sf).toMatchObject({ days: 1, dockets: [] })
    expect(sf.autoRemark).toContain('without a complaint docket')
  })

  it('rate setting pre-fills the suggestion; Operations enters amount / remarks, Finance reviews, Admin approves (maker-checker)', async () => {
    expect((await api().put(`${P}/non-txn/settings`).set(auth(t.ops)).send({ ratePaisePerDay: 50_000 })).status).toBe(403)
    const set = await api().put(`${P}/non-txn/settings`).set(auth(t.admin)).send({ ratePaisePerDay: 50_000 })
    expect(set.status).toBe(200)
    expect(set.body.ratePaisePerDay).toBe(50_000)
    const p = await penaltyOf(s.ffm)
    expect(p.suggestedPaise).toBe(150_000)

    expect((await api().patch(`${P}/non-txn/penalties/${p.penaltyId}`).set(auth(t.crm)).send({ amountPaise: 1 })).status).toBe(403)
    expect((await api().patch(`${P}/non-txn/penalties/${p.penaltyId}`).set(auth(t.finance)).send({ amountPaise: 1 })).status).toBe(403)
    const e = await api().patch(`${P}/non-txn/penalties/${p.penaltyId}`).set(auth(t.ops)).send({ amountPaise: 150_000, remarks: 'Site down 3 days' })
    expect(e.status).toBe(200)
    expect(e.body).toMatchObject({ amountPaise: 150_000, remarks: 'Site down 3 days', amountEntered: true, status: 'Pending' })

    expect((await api().post(`${P}/non-txn/penalties/${p.penaltyId}/review`).set(auth(t.crm)).send({ note: 'Looks right' })).status).toBe(403)
    expect((await api().post(`${P}/non-txn/penalties/${p.penaltyId}/review`).set(auth(t.finance)).send({ note: 'Checked against the payout sheet' })).status).toBe(200)
    expect((await api().post(`${P}/non-txn/penalties/decision`).set(auth(t.ops)).send({ ids: [p.penaltyId], decision: 'Approved' })).status).toBe(403)

    // maker-checker: the Admin who entered an amount cannot approve it
    const sf = await penaltyOf(s.sf)
    expect((await api().patch(`${P}/non-txn/penalties/${sf.penaltyId}`).set(auth(t.admin)).send({ amountPaise: 50_000 })).status).toBe(200)
    const own = await api().post(`${P}/non-txn/penalties/decision`).set(auth(t.admin)).send({ ids: [sf.penaltyId], decision: 'Approved' })
    expect(own.status).toBe(403)
    expect(own.body.error.code).toBe('MAKER_CHECKER')
    // approval needs an amount
    await enter(s.ncr, '2026-12-05', 0)
    const ncr = await penaltyOf(s.ncr)
    expect((await api().post(`${P}/non-txn/penalties/decision`).set(auth(t.admin)).send({ ids: [ncr.penaltyId], decision: 'Approved' })).body.error.code).toBe('AMOUNT_REQUIRED')
    // rejection needs a reason; reject + re-submit goes back to Pending
    expect((await api().post(`${P}/non-txn/penalties/decision`).set(auth(t.admin)).send({ ids: [ncr.penaltyId], decision: 'Rejected' })).status).toBe(400)
    expect((await api().post(`${P}/non-txn/penalties/decision`).set(auth(t.admin)).send({ ids: [ncr.penaltyId], decision: 'Rejected', note: 'Amount missing' })).status).toBe(200)
    expect((await api().patch(`${P}/non-txn/penalties/${ncr.penaltyId}`).set(auth(t.ops)).send({ amountPaise: 50_000 })).body.status).toBe('Pending')

    const ok = await api().post(`${P}/non-txn/penalties/decision`).set(auth(t.admin)).send({ ids: [p.penaltyId], decision: 'Approved', note: 'OK' })
    expect(ok.status).toBe(200)
    expect(ok.body.done).toEqual([p.penaltyId])
    // approved → locked for Operations
    expect((await api().patch(`${P}/non-txn/penalties/${p.penaltyId}`).set(auth(t.ops)).send({ remarks: 'x' })).body.error.code).toBe('PENALTY_LOCKED')
    const detail = await api().get(`${P}/non-txn/penalties/${p.penaltyId}`).set(auth(t.crm))
    expect(detail.status).toBe(200)
    expect(detail.body.rows).toHaveLength(3)
    expect(detail.body.reviews[0]).toMatchObject({ note: 'Checked against the payout sheet' })
    const texts = detail.body.history.map((h: any) => h.text).join(' | ')
    expect(texts).toContain('Created automatically')
    expect(texts).toContain('Reviewed')
    expect(texts).toContain('Approved')
    expect(detail.body.history.every((h: any) => h.by && h.at)).toBe(true)
    // the sheet shows the penalty status live
    expect((await sheet(`month=${M}&penaltyStatus=Approved`)).items.map((r: any) => r.atmId)).toEqual([s.ffm, s.ffm, s.ffm])
  })

  it('a change of Non-TXN days after approval re-opens the penalty for a new approval', async () => {
    expect((await editCount(s.ffm, '2026-12-04', 0)).status).toBe(200)
    const p = await penaltyOf(s.ffm)
    expect(p).toMatchObject({ days: 4, status: 'Pending', amountPaise: 150_000 })
    expect((await api().post(`${P}/non-txn/penalties/decision`).set(auth(t.admin)).send({ ids: [p.penaltyId], decision: 'Approved' })).status).toBe(200)
  })

  it('final penalty consolidated report (approved by default) with optional docket column and Excel / CSV export', async () => {
    const r = await api().get(`${P}/non-txn/final-report?month=${M}`).set(auth(t.crm))
    expect(r.status).toBe(200)
    expect(r.body.items.map((x: any) => x.atmId)).toEqual([s.ffm])
    expect(r.body.items[0]).toMatchObject({ siteId: s.ffmSite, days: 4, amount: '1500.00', remark: 'Site down 3 days' })
    expect(r.body.columns.map((c: any) => c.label)).toEqual(['S.N.', 'ATM ID', 'Site ID', 'City', 'Franchisee Name', 'No. of Days', 'Penalty', 'Remark'])
    const withD = await api().get(`${P}/non-txn/final-report?month=${M}&dockets=1&status=All`).set(auth(t.crm))
    expect(withD.body.columns.map((c: any) => c.label)).toContain('Complaint Docket No.')
    expect(withD.body.total).toBe(3)
    const c = await api().get(`${P}/non-txn/final-report/export?month=${M}`).set(auth(t.finance))
    expect(c.headers['content-type']).toContain('text/csv')
    expect(c.text.split('\r\n')[0]).toBe('S.N.,ATM ID,Site ID,City,Franchisee Name,No. of Days,Penalty,Remark')
    const x = await api().get(`${P}/non-txn/final-report/export?month=${M}&format=xlsx`).set(auth(t.finance)).buffer(true)
    expect(x.headers['content-type']).toContain('spreadsheetml')
    const sc = await api().get(`${P}/non-txn/export?month=${M}`).set(auth(t.crm))
    expect(sc.text.split('\r\n')[0]).toBe('S.N.,Date,ATM ID,Site ID,City,Franchisee Name,State,TXN Count,Consecutive Non-TXN Days,Non-TXN Days in Month,Complaint Docket No.,Complaint / Closure Reason,Remarks,Penalty Status')
    const pc = await api().get(`${P}/non-txn/penalties/export?month=${M}&format=xlsx`).set(auth(t.crm)).buffer(true)
    expect(pc.status).toBe(200)
  })

  it('AI generated report per month and per date consolidates dockets and remarks (rule-based, logged as an AI run)', async () => {
    const m = await api().get(`${P}/non-txn/ai-report?month=${M}`).set(auth(t.crm))
    expect(m.status).toBe(200)
    expect(m.body.items.map((r: any) => r.atmId).sort()).toEqual([s.ffm, s.sf, s.ncr].sort())
    const f = m.body.items.find((r: any) => r.atmId === s.ffm)
    expect(f).toMatchObject({ days: 4, penalty: '1500.00', penaltyEstimated: false })
    expect(f.remark).toContain('DKT-T001')
    expect(m.body.runId).toMatch(/^AIR/)
    const d = await api().get(`${P}/non-txn/ai-report?date=2026-12-01`).set(auth(t.crm))
    expect(d.body.items.map((r: any) => [r.atmId, r.days]).sort()).toEqual([[s.ffm, 1], [s.sf, 1]].sort())
    expect((await api().get(`${P}/non-txn/ai-report`).set(auth(t.crm))).status).toBe(400)
    const x = await api().get(`${P}/non-txn/ai-report/export?month=${M}`).set(auth(t.crm))
    expect(x.text.split('\r\n')[0]).toBe('S.N.,ATM ID,Site ID,City,Franchisee Name,No of days,Penalty,Remark')
  })

  it('historical import (Admin): dry run validates, commit adds days and month penalties with optional remarks / dockets', async () => {
    const file = csv([
      ['atm_id', 'date', 'month', 'txn_count', 'days', 'penalty', 'remarks', 'docket'],
      [s.ffm, '10.11.2026', '', '0', '', '', 'Old outage', 'DKT-H1'],
      [s.ffm, '2026-11-11', '', '0', '', '', '', ''],
      [s.ffm, '2026-11-11', '', '0', '', '', '', ''],
      ['NOPE0001', '2026-11-12', '', '0', '', '', '', ''],
      [s.sf, '', '2026-11', '', '5', '2500', 'Historical sheet', 'DKT-OLD'],
      [s.sf, '2026-11-09', '', '4', '', '', '', ''],
      [s.ffm, '2026-12-01', '', '0', '', '', '', ''],
    ])
    expect((await api().post(`${P}/non-txn/import?dryRun=true`).set(auth(t.ops)).attach('file', file, 'history.csv')).status).toBe(403)
    const dry = await api().post(`${P}/non-txn/import?dryRun=true`).set(auth(t.admin)).attach('file', file, 'history.csv')
    expect(dry.status).toBe(200)
    expect(dry.body.summary).toEqual({ total: 7, valid: 3, invalid: 4 })
    const errs = dry.body.rows.filter((r: any) => r.errors.length).map((r: any) => r.errors[0])
    expect(errs).toEqual(expect.arrayContaining(['Duplicate row for this ATM and date in the file', 'ATM / Site "NOPE0001" not found in the Site Master', 'Only zero-transaction days can be imported (TXN count must be 0)', 'This ATM and date is already in the Non-TXN sheet']))
    const go = await api().post(`${P}/non-txn/import`).set(auth(t.admin)).attach('file', file, 'history.csv')
    expect(go.status).toBe(201)
    expect(go.body.batch).toMatchObject({ accepted: 3, days: 2, rejected: 4 })
    const nov = await sheet(`month=2026-11&atmId=${s.ffm}&sort=date`)
    expect(nov.items.map((r: any) => [r.date, r.source, r.consecutiveDays])).toEqual([['2026-11-10', 'Import', 1], ['2026-11-11', 'Import', 2]])
    expect(nov.items[0].docketNos).toBe('DKT-H1')
    expect(nov.items[0].remarksText).toContain('Old outage')
    const sfNov = await penaltyOf(s.sf, '2026-11')
    expect(sfNov).toMatchObject({ days: 5, amountPaise: 250_000, remarks: 'Historical sheet', status: 'Pending', source: 'Import', importedDockets: ['DKT-OLD'] })
    expect(sfNov.dockets).toContain('DKT-OLD')
    // the importer entered the amount → another user approves
    expect((await api().post(`${P}/non-txn/penalties/decision`).set(auth(t.admin)).send({ ids: [sfNov.penaltyId], decision: 'Approved' })).body.error.code).toBe('MAKER_CHECKER')
    expect((await penaltyOf(s.ffm, '2026-11')).days).toBe(2)
  })

  it('rebuild (Admin) is idempotent, backfills records saved without the hook and keeps historical imports; relink picks up later complaints', async () => {
    const before = await NonTxnRow.countDocuments()
    expect((await api().post(`${P}/non-txn/rebuild`).set(auth(t.ops)).send({ from: '2026-11-01', to: '2026-12-31' })).status).toBe(403)
    const r1 = await api().post(`${P}/non-txn/rebuild`).set(auth(t.admin)).send({ from: '2026-11-01', to: '2026-12-31' })
    expect(r1.status).toBe(200)
    expect(r1.body).toMatchObject({ added: 0, removed: 0 })
    expect(await NonTxnRow.countDocuments()).toBe(before)
    // a zero-count record written without the hook (e.g. seed / migration) is picked up by the backfill
    await TxnRecord.create({ txnId: 'TXN-T-0001', siteId: 'x', atmId: s.sf, frId: FR, franchiseName: 'x', funding: 'Self Funding', txnDate: '2026-12-02', month: M, txnCount: 0, amountPaise: 0, entryMode: 'Manual', createdBy: 'x', createdByName: 'x', version: 1 })
    const r2 = await api().post(`${P}/non-txn/rebuild`).set(auth(t.admin)).send({ from: '2026-12-01', to: '2026-12-31' })
    expect(r2.body.added).toBe(1)
    expect((await api().post(`${P}/non-txn/rebuild`).set(auth(t.admin)).send({ from: '2026-12-01', to: '2026-12-31' })).body).toMatchObject({ added: 0, removed: 0 })
    expect((await sheet(`month=${M}&atmId=${s.sf}&sort=date`)).items.map((r: any) => [r.date, r.consecutiveDays])).toEqual([['2026-12-01', 1], ['2026-12-02', 2]])
    expect(await NonTxnRow.countDocuments({ month: '2026-11', source: 'Import' })).toBe(2)
    // complaint registered after the TXN entry → refresh dockets
    await Complaint.create({ complaintId: 'CMP-T-0002', docket: 'DKT-T002', receivedAt: new Date('2026-12-01T09:00:00+05:30'), atmId: s.sf, siteId: s.sfSite, frId: FR, category: 'Power & UPS', subcategory: 'UPS alarm', title: 'UPS down', priority: 'High', status: 'Open', updates: [] })
    const rl = await api().post(`${P}/non-txn/relink`).set(auth(t.ops)).send({ month: M, atmId: s.sf })
    expect(rl.status).toBe(200)
    expect((await sheet(`month=${M}&atmId=${s.sf}`)).items.every((r: any) => r.docketNos === 'DKT-T002')).toBe(true)
    expect((await penaltyOf(s.sf)).dockets).toEqual(['DKT-T002'])
  })

  it('rights: franchise refused; matrix row Penalty per role; a stored matrix without the row reads the defaults', async () => {
    expect((await api().get(`${P}/non-txn?month=${M}`).set(auth(t.fr))).status).toBe(403)
    const me = async (tok: string) => (await api().get(`${P}/ops-permissions/me`).set(auth(tok))).body.modules.Penalty
    expect(await me(t.crm)).toEqual(['View'])
    expect(await me(t.finance)).toEqual(expect.arrayContaining(['View', 'Review']))
    expect(await me(t.ops)).toEqual(expect.arrayContaining(['View', 'Process']))
    expect(await me(t.admin)).toEqual(expect.arrayContaining(['Approve', 'Control']))
    const doc = await OpsPermission.findById('default').lean()
    if (doc) {
      const matrix = { ...doc.matrix }
      delete matrix.Penalty
      await OpsPermission.updateOne({ _id: 'default' }, { $set: { matrix } })
    }
    const perms = await api().get(`${P}/ops-permissions`).set(auth(t.admin))
    expect(perms.body.meta.modules).toContain('Penalty')
    expect(perms.body.matrix.Penalty).toEqual(defaultOpsMatrix().Penalty)
    expect((await api().get(`${P}/non-txn/penalties?month=${M}`).set(auth(t.ops))).status).toBe(200)
  })
})
