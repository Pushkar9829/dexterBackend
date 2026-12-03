// Fix-everything round: Complaints › Operations dashboard work items (/ops-dash), monthly MIS computed from the real
// Transaction Data / daily CBR + EOD records (/reports/monthly/txns-daily, /reports/monthly/cbr-mis/detail) and the
// DLR2 / DLR3 sheets kept on the server (/reports/dlr/:kind).
import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { CbrDaily } from '../src/modules/cbr/model.js'
import { Complaint } from '../src/modules/complaints/model.js'
import { ReportSheetRow } from '../src/modules/reports/model.js'
import { Site } from '../src/modules/sites/model.js'
import { TxnRecord } from '../src/modules/txndata/model.js'
import { EmailLog, Task } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let sa: string, ops: string, fin: string, mis: string, eng: string, frUser: string, engEmp: string
beforeAll(async () => {
  const [a, b, c, d, e, f] = await Promise.all([EMAIL.superAdmin, EMAIL.ops, EMAIL.finance, EMAIL.mis, EMAIL.engineer, EMAIL.franchisee].map((x) => login(x)))
  ;[sa, ops, fin, mis, eng, frUser] = [a!.token, b!.token, c!.token, d!.token, e!.token, f!.token]
  engEmp = e!.user.employeeId
})

const D = `${P}/ops-dash/items`
const iso = (s: string) => new Date(s).toISOString()

describe('ops dashboard work items', () => {
  let cid: string, other: string
  beforeAll(async () => {
    const open = await Complaint.find({ status: 'Open' }, { complaintId: 1 }).sort('complaintId').limit(2).lean()
    expect(open.length).toBe(2)
    cid = open[0]!.complaintId
    other = open[1]!.complaintId
    await Complaint.updateOne({ complaintId: cid }, { $set: { owner: engEmp } })
    await Complaint.updateOne({ complaintId: other }, { $set: { owner: 'EMP-NOBODY' } })
  })

  it('creates the four kinds with validation; only Complaints Edit may write', async () => {
    const t = await api().post(D).set(auth(ops)).send({ kind: 'task', complaintId: cid, title: 'Call FR for site access', owner: 'Ajay Chauhan', due: '2026-12-03T15:00:00+05:30', dependency: 'Franchise' })
    expect(t.status).toBe(201)
    expect(t.body).toMatchObject({ kind: 'task', complaintId: cid, done: false, owner: 'Ajay Chauhan', due: iso('2026-12-03T15:00:00+05:30') })
    expect(t.body.itemId).toMatch(/^CFT-\d{4}$/)
    const v = await api().post(D).set(auth(ops)).send({ kind: 'visit', complaintId: cid, at: '2026-12-03T11:30:00+05:30', purpose: 'Battery swap', engineer: 'Ajay Chauhan', status: 'Awaiting confirmation' })
    expect(v.body.itemId).toMatch(/^FV-/)
    const vd = await api().post(D).set(auth(ops)).send({ kind: 'vendor', complaintId: cid, vendor: 'Exide service desk', item: 'Dispatch acknowledgment', expectedBy: '2026-12-03T12:00:00+05:30' })
    expect(vd.body).toMatchObject({ status: 'Pending', log: [] })
    const sp = await api().post(D).set(auth(ops)).send({ kind: 'spare', complaintId: other, part: 'UPS battery', model: 'EX-42Ah', depot: 'Ahmedabad depot', cost: 4800 })
    expect(sp.body).toMatchObject({ status: 'Awaiting approval', cost: 4800 })
    expect(sp.body.costPaise).toBeUndefined()

    // validation
    expect((await api().post(D).set(auth(ops)).send({ kind: 'task', complaintId: cid, title: '', owner: 'x', due: '2026-12-03T15:00:00Z' })).status).toBe(400)
    expect((await api().post(D).set(auth(ops)).send({ kind: 'task', complaintId: cid, title: 'x', owner: 'x', due: 'tomorrow' })).status).toBe(400)
    expect((await api().post(D).set(auth(ops)).send({ kind: 'bogus', complaintId: cid })).status).toBe(400)
    expect((await api().post(D).set(auth(ops)).send({ kind: 'vendor', complaintId: cid, vendor: 'A', item: 'B', extra: 1 })).status).toBe(400)
    expect((await api().post(D).set(auth(ops)).send({ kind: 'vendor', complaintId: 'CMP-NOPE', vendor: 'A', item: 'B' })).status).toBe(404)
    // rights: Finance / MIS have Complaints View only; franchisees are blocked
    expect((await api().post(D).set(auth(fin)).send({ kind: 'vendor', complaintId: cid, vendor: 'A', item: 'B' })).status).toBe(403)
    expect((await api().post(D).set(auth(mis)).send({ kind: 'vendor', complaintId: cid, vendor: 'A', item: 'B' })).status).toBe(403)
    expect((await api().get(D).set(auth(frUser))).status).toBe(403)
    expect((await api().get(D)).status).toBe(401)
    expect((await AuditLog.find({ entity: 'OpsItem' }).lean()).length).toBe(4)
  })

  it('lists with filters; engineers only see their own complaints', async () => {
    const all = await api().get(D).set(auth(mis)).query({ limit: 200 })
    expect(all.status).toBe(200)
    expect(all.body.total).toBe(4)
    expect((await api().get(D).set(auth(ops)).query({ kind: 'spare' })).body.items.map((x: any) => x.part)).toEqual(['UPS battery'])
    expect((await api().get(D).set(auth(ops)).query({ complaintId: cid })).body.total).toBe(3)
    const e = await api().get(D).set(auth(eng))
    expect(e.body.total).toBe(3)
    expect(e.body.items.every((x: any) => x.complaintId === cid)).toBe(true)
    expect((await api().get(D).set(auth(ops)).query({ kind: 'nope' })).status).toBe(400)
  })

  it('updates: mark done, confirm, chase, received, spare one step at a time', async () => {
    const items = (await api().get(D).set(auth(ops)).query({ limit: 200 })).body.items as any[]
    const id = (k: string) => items.find((x) => x.kind === k).itemId
    const done = await api().patch(`${D}/${id('task')}`).set(auth(eng)).send({ done: true })
    expect(done.status).toBe(200)
    expect(done.body).toMatchObject({ done: true, doneBy: 'Ajay Chauhan' })
    expect((await api().get(D).set(auth(ops)).query({ open: 'true', kind: 'task' })).body.total).toBe(0)
    expect((await api().patch(`${D}/${id('visit')}`).set(auth(ops)).send({ status: 'Confirmed', note: 'Confirmed' })).body.status).toBe('Confirmed')
    expect((await api().patch(`${D}/${id('visit')}`).set(auth(ops)).send({ status: 'Teleported' })).body.error.code).toBe('INVALID_STATUS')
    const ch = await api().patch(`${D}/${id('vendor')}`).set(auth(ops)).send({ chase: true })
    expect(ch.body.lastChased).toBeTruthy()
    expect(ch.body.log).toHaveLength(1)
    expect(ch.body.log[0]).toContain('Chased by')
    const rc = await api().patch(`${D}/${id('vendor')}`).set(auth(ops)).send({ status: 'Received' })
    expect(rc.body.status).toBe('Received')
    expect(rc.body.log.at(-1)).toContain('Received')
    // fields of another kind are refused
    expect((await api().patch(`${D}/${id('vendor')}`).set(auth(ops)).send({ done: true })).body.error.code).toBe('FIELD_NOT_ALLOWED')
    expect((await api().patch(`${D}/${id('vendor')}`).set(auth(ops)).send({})).status).toBe(400)
    // spare: Awaiting approval → Approved → In transit → Delivered, no skipping
    expect((await api().patch(`${D}/${id('spare')}`).set(auth(ops)).send({ status: 'Delivered' })).body.error.code).toBe('INVALID_TRANSITION')
    for (const s of ['Approved', 'In transit', 'Delivered']) expect((await api().patch(`${D}/${id('spare')}`).set(auth(ops)).send({ status: s })).body.status).toBe(s)
    // engineers cannot touch other complaints' items; finance cannot write
    expect((await api().patch(`${D}/${id('spare')}`).set(auth(eng)).send({ eta: null })).status).toBe(404)
    expect((await api().patch(`${D}/${id('visit')}`).set(auth(fin)).send({ note: 'x' })).status).toBe(403)
    expect((await api().patch(`${D}/NOPE-1`).set(auth(sa)).send({ note: 'x' })).status).toBe(404)
    expect((await api().get(D).set(auth(ops)).query({ open: 'true' })).body.items.map((x: any) => x.kind)).toEqual(['visit']) // confirmed, not completed yet
  })
})

describe('complaint record state (notes, email log, escalation, AI review)', () => {
  let cid: string, other: string
  const R = (id: string, p: string) => `${P}/complaints/${id}/${p}`
  beforeAll(async () => {
    const open = await Complaint.find({ status: 'Open' }, { complaintId: 1 }).sort('complaintId').limit(2).lean()
    cid = open[0]!.complaintId // owned by the test engineer (see above)
    other = open[1]!.complaintId
  })

  it('last action follows the ops items and the newest note; notes need Complaints Edit', async () => {
    const st = await api().get(R(other, 'record-state')).set(auth(mis))
    expect(st.status).toBe(200)
    expect(st.body.lastAction.text).toMatch(/UPS battery · delivered/)
    const n = await api().patch(R(other, 'notes')).set(auth(ops)).send({ lastAction: 'Called FR, site opens 10:00', remark: 'FR cooperative', reminder: { task: 'CFT-0001' } })
    expect(n.status).toBe(200)
    expect(n.body).toMatchObject({ lastAction: { text: 'Called FR, site opens 10:00' }, remark: 'FR cooperative', lastReminder: { task: 'CFT-0001' } })
    expect(n.body.reminderDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect((await api().patch(R(other, 'notes')).set(auth(ops)).send({})).status).toBe(400)
    expect((await api().patch(R(other, 'notes')).set(auth(fin)).send({ remark: 'x' })).status).toBe(403)
    expect((await api().get(R(other, 'record-state')).set(auth(frUser))).status).toBe(403)
    expect((await api().get(R(other, 'record-state')).set(auth(eng))).status).toBe(404) // not their complaint
    expect((await api().get(R('CMP-NOPE', 'record-state')).set(auth(ops))).status).toBe(404)
    expect(await AuditLog.countDocuments({ entity: 'Complaint', ref: other, action: 'Complaint notes updated' })).toBe(1)
  })

  it('emails are logged; with the console provider they are reported as not sent', async () => {
    const r = await api().post(R(cid, 'emails')).set(auth(ops)).send({ to: ['fr@example.com'], subject: 'Engineer visit tomorrow', body: 'Please keep the site open from 10:00.' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ sent: false, email: { status: 'Not sent', provider: 'console', subject: 'Engineer visit tomorrow' } })
    expect(r.body.message).toMatch(/^Not sent/)
    expect(r.body.email.emailId).toMatch(/^CEM-\d{5}$/)
    const st = await api().get(R(cid, 'record-state')).set(auth(eng))
    expect(st.body.emails).toHaveLength(1)
    expect(st.body.lastAction.text).toContain('Email logged (not sent)')
    expect((await api().post(R(cid, 'emails')).set(auth(ops)).send({ to: ['not-an-email'], subject: 'xx', body: 'yy' })).status).toBe(400)
    expect((await api().post(R(cid, 'emails')).set(auth(mis)).send({ to: ['a@b.co'], subject: 'xx', body: 'yy' })).status).toBe(403)
  })

  it('manual escalation reuses the complaint escalations, up to L3', async () => {
    const start = (await Complaint.findOne({ complaintId: cid }).lean())!.escalationLevel
    expect((await api().post(R(cid, 'escalate')).set(auth(ops)).send({ reason: 'x' })).status).toBe(400)
    for (let lvl = start + 1; lvl <= 3; lvl++) {
      const e = await api().post(R(cid, 'escalate')).set(auth(ops)).send({ reason: 'Vendor dispatch not confirmed' })
      expect(e.status).toBe(200)
      expect(e.body.escalationLevel).toBe(lvl)
      expect(e.body.escalations.at(-1)).toMatchObject({ level: lvl, note: 'Manual · Vendor dispatch not confirmed' })
      expect(e.body.history.at(-1).text).toContain(`Escalated to L${lvl}`)
    }
    expect((await api().post(R(cid, 'escalate')).set(auth(ops)).send({ reason: 'again please' })).body.error.code).toBe('MAX_LEVEL')
    expect((await api().post(R(cid, 'escalate')).set(auth(fin)).send({ reason: 'again please' })).status).toBe(403)
  })

  it('AI review stores the computed result and who reviewed / accepted it (once)', async () => {
    const result = { summary: 'Battery failure reported.', nextAction: 'Confirm engineer visit.', prediction: 'Within SLA', score: 40 }
    const rv = await api().post(R(cid, 'ai-review')).set(auth(ops)).send({ decision: 'Reviewed', result })
    expect(rv.status).toBe(200)
    expect(rv.body.ai).toMatchObject({ result, reviewedBy: expect.any(String) })
    expect(rv.body.ai.acceptedAt).toBeUndefined()
    const ac = await api().post(R(cid, 'ai-review')).set(auth(eng)).send({ decision: 'Accepted', result, acceptedTask: 'CFT-0009' })
    expect(ac.body.ai).toMatchObject({ acceptedBy: 'Ajay Chauhan', acceptedTask: 'CFT-0009' })
    expect(ac.body.lastAction.text).toBe('AI recommendation accepted · CFT-0009')
    expect((await api().post(R(cid, 'ai-review')).set(auth(ops)).send({ decision: 'Accepted', result })).body.error.code).toBe('ALREADY_ACCEPTED')
    expect((await api().post(R(cid, 'ai-review')).set(auth(ops)).send({ decision: 'Maybe', result })).status).toBe(400)
  })
})

describe('monthly TXNs from Transaction Data', () => {
  const M = '2031-03'
  let atms: { atmId: string; siteId: string; frId: string; siteType: string }[]
  beforeAll(async () => {
    atms = await Site.find({ atmId: { $exists: true } }, { atmId: 1, siteId: 1, frId: 1, siteType: 1 }).sort('atmId').limit(2).lean()
    const rec = (a: (typeof atms)[number], day: string, count: number, amount: number, verification = 'Verified') => ({
      txnId: `TXN-T-${a.atmId}-${day}`, siteId: a.siteId, atmId: a.atmId, frId: a.frId, franchiseName: 'x', funding: 'Full Funding', txnDate: `${M}-${day}`, month: M,
      txnCount: count, withdrawalCount: count, depositCount: 0, nonFinancialCount: 0, amountPaise: amount * 100, entryMode: 'Manual', verification, createdBy: 't', createdByName: 't',
    })
    await TxnRecord.insertMany([rec(atms[0]!, '01', 100, 250000), rec(atms[0]!, '15', 50, 120000, 'Pending Verification'), rec(atms[1]!, '31', 7, 7000), rec(atms[1]!, '02', 999, 1, 'Returned for Correction')])
  })

  it('returns per-ATM daily counts and amounts, honest totals and filters', async () => {
    const r = await api().get(`${P}/reports/monthly/txns-daily`).set(auth(mis)).query({ month: M })
    expect(r.status).toBe(200)
    expect(r.body.available).toBe(true)
    expect(r.body.days).toHaveLength(31)
    expect(r.body.months).toContain(M)
    const a0 = r.body.rows.find((x: any) => x.atmId === atms[0]!.atmId)
    expect(a0.counts[0]).toBe(100)
    expect(a0.counts[14]).toBe(50)
    expect(a0.counts[1]).toBeNull()
    expect(a0.amountsPaise[0]).toBe(25_000_000)
    expect(a0).toMatchObject({ totalCount: 150, unverifiedDays: 1, siteId: atms[0]!.siteId, model: atms[0]!.siteType ?? '' })
    const a1 = r.body.rows.find((x: any) => x.atmId === atms[1]!.atmId)
    expect(a1.totalCount).toBe(7) // the returned-for-correction day is left out
    expect(r.body.totals).toMatchObject({ atms: 2, txnCount: 157 })
    const f = await api().get(`${P}/reports/monthly/txns-daily`).set(auth(mis)).query({ month: M, atmId: atms[1]!.atmId.toLowerCase() })
    expect(f.body.rows.map((x: any) => x.atmId)).toEqual([atms[1]!.atmId])
    expect(f.body.options.atms).toHaveLength(2)
  })

  it('no data → available false, empty rows; rights and validation', async () => {
    const r = await api().get(`${P}/reports/monthly/txns-daily`).set(auth(mis)).query({ month: '2031-07' })
    expect(r.body).toMatchObject({ available: false, rows: [], totals: { atms: 0, txnCount: 0 } })
    expect((await api().get(`${P}/reports/monthly/txns-daily`).set(auth(mis)).query({ month: '2031-13' })).status).toBe(400)
    expect((await api().get(`${P}/reports/monthly/txns-daily`).set(auth(frUser)).query({ month: M })).status).toBe(403)
  })
})

describe('monthly CBR MIS from daily CBR + EOD', () => {
  const M = '2031-04'
  let site: { atmId: string; siteId: string; frId: string }
  beforeAll(async () => {
    site = (await Site.findOne({ atmId: { $exists: true } }, { atmId: 1, siteId: 1, frId: 1 }).sort('atmId').lean())!
    const g = (o: number[]) => [...o, null, null]
    await CbrDaily.create({
      dailyId: `${site.siteId}-T1`, siteId: site.siteId, atmId: site.atmId, frId: site.frId, date: `${M}-05`, eodTime: '21:30', indentNo: 'IND/T/1', remarks: 'Test day',
      groups: { opening: g([10, 20, 30]), dispensed: g([1, 2, 3]), purge: g([0, 1, 0]), overage: g([0, 0, 0]), shortage: g([0, 0, 1]), physical: g([9, 17, 26]), replenishment: [null, null, 100, null, null], closing: g([9, 17, 126]), switch: g([9, 17, 127]) },
      uploadedBy: 't', uploadedByName: 't',
    })
    await CbrDaily.create({ dailyId: `${site.siteId}-T2`, siteId: site.siteId, atmId: site.atmId, frId: site.frId, date: `${M}-20`, eodTime: '21:10', groups: { opening: [null, null, 5, null, null], dispensed: [null, null, 5, null, null] }, uploadedBy: 't', uploadedByName: 't' })
  })

  it('denomination lines + TOTAL per ATM-date, amounts = notes × deno', async () => {
    const r = await api().get(`${P}/reports/monthly/cbr-mis/detail`).set(auth(mis)).query({ month: M })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ available: true, entries: 2, atms: 1 })
    const day1 = r.body.rows.filter((x: any) => x.date === `${M}-05`)
    expect(day1.map((x: any) => x.denomination)).toEqual([100, 200, 500, null])
    const l500 = day1.find((x: any) => x.denomination === 500)
    expect(l500).toMatchObject({ opening: 30, openingAmount: 15000, dispense: 3, dispenseAmount: 1500, shortage: 1, loading: 100, loadingAmount: 50000, cassettes: null, deposit: null, status: 'Uploaded' })
    const tot = day1.find((x: any) => x.isTotal)
    expect(tot).toMatchObject({ opening: 60, openingAmount: 1000 + 4000 + 15000, loadingAmount: 50000, loadedAmount: 50000, issuedIndent: 'IND/T/1', dateTime: `${M}-05 21:30` })
    expect(tot.remark).toContain('Test day')
    expect(r.body.totals.dispenseAmount).toBe(100 + 400 + 1500 + 2500)
    // filters: date range, denomination, minimum dispense (TOTAL lines stay)
    expect((await api().get(`${P}/reports/monthly/cbr-mis/detail`).set(auth(mis)).query({ month: M, from: `${M}-10` })).body.entries).toBe(1)
    const d500 = await api().get(`${P}/reports/monthly/cbr-mis/detail`).set(auth(mis)).query({ month: M, deno: 500 })
    expect(d500.body.rows.map((x: any) => x.denomination)).toEqual([500, null, 500, null])
    const min = await api().get(`${P}/reports/monthly/cbr-mis/detail`).set(auth(mis)).query({ month: M, minDispense: 2000 })
    expect(min.body.rows.filter((x: any) => !x.isTotal).map((x: any) => x.dispenseAmount)).toEqual([2500])
    expect((await api().get(`${P}/reports/monthly/cbr-mis/detail`).set(auth(mis)).query({ month: M, deno: 300 })).status).toBe(400)
  })

  it('no data month → available false', async () => {
    const r = await api().get(`${P}/reports/monthly/cbr-mis/detail`).set(auth(fin)).query({ month: '2031-09' })
    expect(r.body).toMatchObject({ available: false, entries: 0, rows: [] })
    expect((await api().get(`${P}/reports/monthly/cbr-mis/detail`).set(auth(frUser)).query({ month: M })).status).toBe(403)
  })
})

describe('DLR2 / DLR3 sheets on the server', () => {
  let atm: string
  beforeAll(async () => {
    atm = (await Site.findOne({ atmId: { $exists: true } }, { atmId: 1 }).sort('atmId').lean())!.atmId
  })

  it('summary lists the Site Master ATMs as Pending until a sheet is saved', async () => {
    await ReportSheetRow.deleteMany({ sheet: { $in: ['dlr2', 'dlr3'] }, atmId: atm }) // drop the seeded summary-only rows of this ATM
    const r = await api().get(`${P}/reports/dlr/dlr3`).set(auth(mis))
    expect(r.status).toBe(200)
    expect(r.body.total).toBe(await Site.countDocuments({ atmId: { $exists: true, $ne: '' } }))
    expect(r.body.items.find((x: any) => x.atmId === atm)).toMatchObject({ uploaded: 'Pending', rows: 0, cbrDate: '' })
    expect(r.body.items.some((x: any) => x.rows === 0 && x.cbrDate)).toBe(true) // seeded summary-only rows still show their CBR date
    expect((await api().get(`${P}/reports/dlr/dlr9`).set(auth(mis))).status).toBe(400)
  })

  it('save replaces the ATM sheet (old rows soft-deleted), validates DLR3 rows, needs an editor right', async () => {
    const rows = [
      { date: '2026-10-12', deno: '500', opening: '1000', closing: '500' },
      { date: '2026-10-12', deno: '100', opening: '200' },
      { date: '2026-10-11', deno: '200', opening: '400' },
    ]
    expect((await api().put(`${P}/reports/dlr/dlr3/${atm}`).set(auth(ops)).send({ rows })).status).toBe(403)
    const s1 = await api().put(`${P}/reports/dlr/dlr3/${atm}`).set(auth(mis)).send({ rows })
    expect(s1.status).toBe(200)
    expect(s1.body).toMatchObject({ saved: 3, replaced: 0 })
    const sheet = await api().get(`${P}/reports/dlr/dlr3/${atm.toLowerCase()}`).set(auth(fin))
    expect(sheet.body.rows.map((r: any) => `${r.data.date}/${r.data.deno}`)).toEqual(['2026-10-11/200', '2026-10-12/100', '2026-10-12/500'])
    expect(sheet.body.rows[0].data.group).toBe(`${atm}-2026-10-11`)
    const s2 = await api().put(`${P}/reports/dlr/dlr3/${atm}`).set(auth(sa)).send({ rows: rows.slice(0, 1) })
    expect(s2.body).toMatchObject({ saved: 1, replaced: 3 })
    expect(await ReportSheetRow.countDocuments({ sheet: 'dlr3', atmId: atm, deleted: true })).toBe(3)
    const sum = await api().get(`${P}/reports/dlr/dlr3`).set(auth(mis))
    expect(sum.body.items.find((x: any) => x.atmId === atm)).toMatchObject({ uploaded: 'Uploaded', rows: 1, cbrDate: '2026-10-12' })
    // validation
    const bad = await api().put(`${P}/reports/dlr/dlr3/${atm}`).set(auth(mis)).send({ rows: [{ date: '12-10-2026', deno: '50' }, { date: '2026-10-12', deno: '100' }, { date: '2026-10-12', deno: '100' }] })
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('DLR_INVALID')
    expect((await api().put(`${P}/reports/dlr/dlr3/ATM-NOPE`).set(auth(mis)).send({ rows })).status).toBe(404)
    // DLR2 is separate
    const d2 = await api().put(`${P}/reports/dlr/dlr2/${atm}`).set(auth(mis)).send({ rows: [{ fundsDate: '2026-10-13', totalFund: '100000', loadingDate: '2026-10-13' }] })
    expect(d2.body.saved).toBe(1)
    expect((await api().get(`${P}/reports/dlr/dlr2`).set(auth(mis))).body.items.find((x: any) => x.atmId === atm)).toMatchObject({ uploaded: 'Uploaded', cbrDate: '2026-10-13' })
    expect((await api().get(`${P}/reports/dlr/dlr2/${atm}`).set(auth(frUser))).status).toBe(403)
  })
})

describe('resolution details on the record state (redressal / outcome dates, evidence)', () => {
  it('saves, clears and audits them; future dates and bad shapes are refused', async () => {
    const cid = (await Complaint.findOne({ status: 'Open' }, { complaintId: 1 }).sort('-complaintId').lean())!.complaintId
    const R = `${P}/complaints/${cid}`
    const empty = (await api().get(`${R}/record-state`).set(auth(mis))).body
    expect(empty).toMatchObject({ redressalDate: null, outcomeDate: null, evidence: false })
    const n = await api().patch(`${R}/notes`).set(auth(ops)).send({ redressalDate: '2026-11-30', outcomeDate: '2026-12-01', evidence: true, remark: 'Battery replaced' })
    expect(n.status).toBe(200)
    expect(n.body).toMatchObject({ redressalDate: '2026-11-30', outcomeDate: '2026-12-01', evidence: true, remark: 'Battery replaced' })
    expect((await api().get(`${R}/record-state`).set(auth(eng))).body).toMatchObject({ redressalDate: '2026-11-30', evidence: true })
    const log = await AuditLog.findOne({ entity: 'Complaint', ref: cid, action: 'Complaint notes updated' }).sort('-at').lean()
    expect((log as any).after).toMatchObject({ redressalDate: '2026-11-30', outcomeDate: '2026-12-01', evidence: true })
    // evidence alone is a valid change; null clears a date
    const c2 = await api().patch(`${R}/notes`).set(auth(ops)).send({ evidence: false, outcomeDate: null })
    expect(c2.body).toMatchObject({ evidence: false, outcomeDate: null, redressalDate: '2026-11-30' })
    expect((await api().patch(`${R}/notes`).set(auth(ops)).send({ redressalDate: '2099-01-01' })).body.error.code).toBe('FUTURE_DATE')
    expect((await api().patch(`${R}/notes`).set(auth(ops)).send({ outcomeDate: '30/11/2026' })).status).toBe(400)
    expect((await api().patch(`${R}/notes`).set(auth(ops)).send({ evidence: 'yes' })).status).toBe(400)
    expect((await api().patch(`${R}/notes`).set(auth(fin)).send({ evidence: true })).status).toBe(403)
  })
})

describe('workflow task escalation (POST /workflow/tasks/:taskId/escalate)', () => {
  const T = (id: string) => `${P}/workflow/tasks/${id}/escalate`
  let taskId: string
  beforeAll(async () => {
    const cid = (await Complaint.findOne({ status: 'Open' }, { complaintId: 1 }).sort('complaintId').lean())!.complaintId
    taskId = 'TSK-ESC-T1'
    await Task.create({ taskId, module: 'Complaint', refId: cid, title: 'Restore ATM', assignedTo: engEmp, dueAt: new Date(Date.now() + 3600_000), status: 'In Progress', escalationLevel: 1 })
  })

  it('moves one level up the matrix with reason, history, audit and an email to the next level', async () => {
    expect((await api().post(T(taskId)).set(auth(ops)).send({ reason: 'x' })).status).toBe(400)
    expect((await api().post(T(taskId)).set(auth(ops)).send({ reason: 'Vendor silent', extra: 1 })).status).toBe(400)
    expect((await api().post(T(taskId)).set(auth(fin)).send({ reason: 'Vendor silent' })).status).toBe(403)
    expect((await api().post(T('TSK-NOPE')).set(auth(ops)).send({ reason: 'Vendor silent' })).status).toBe(404)
    const r = await api().post(T(taskId)).set(auth(ops)).send({ reason: 'Vendor silent for 2 days' })
    expect(r.status).toBe(200)
    expect(r.body.level).toBe(2)
    expect(r.body.task.escalationLevel).toBe(2)
    expect(r.body.task.history.at(-1).text).toMatch(/^Manually escalated to L2 .*Vendor silent for 2 days$/)
    expect(r.body.task.emailRefs).toContain(r.body.emailId)
    const mail = await EmailLog.findOne({ emailId: r.body.emailId }).lean()
    expect(mail).toMatchObject({ module: 'Complaint', event: 'Escalated', taskId })
    expect((mail as any).subject).toContain('Escalation L2')
    // wording comes from the seeded TASK_ESCALATION_MANUAL template (same text as the built-in fallback)
    expect(mail).toMatchObject({ templateCode: 'TASK_ESCALATION_MANUAL', subject: `Escalation L2: ${taskId} Restore ATM (${r.body.task.refId})` })
    expect((mail as any).body).toMatch(/was escalated to L2 — .+ by .+\.\nReason: Vendor silent for 2 days$/)
    expect(r.body.notified.length).toBeGreaterThan(0)
    expect(await AuditLog.countDocuments({ action: 'Task escalated (manual)', detail: new RegExp(`^${taskId} → L2`) })).toBe(1)
  })

  it('stops at the top of the ladder and refuses closed tasks', async () => {
    let level = (await Task.findOne({ taskId }).lean())!.escalationLevel
    let last: any
    for (let i = 0; i < 10; i++) {
      last = await api().post(T(taskId)).set(auth(sa)).send({ reason: 'Still pending' })
      if (last.status !== 200) break
      expect(last.body.level).toBe(++level)
    }
    expect(last.status).toBe(409)
    expect(last.body.error.code).toBe('MAX_LEVEL')
    await Task.updateOne({ taskId }, { $set: { status: 'Completed', escalationLevel: 1 } })
    expect((await api().post(T(taskId)).set(auth(ops)).send({ reason: 'Still pending' })).body.error.code).toBe('TASK_NOT_OPEN')
  })
})
