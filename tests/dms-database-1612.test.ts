// Client UAT 16.12.2026: Operations › DMS Database — admin-only add / edit / delete (with history), view-only for other
// Operations users, bulk upload (preview → commit, upsert, header variants, row errors), the "FFMODEL - Franchisee ATM
// Report for the Month" e-mail with per-ATM-month status, the franchise /my/dms endpoint and the Monthly EOD prefill.
import ExcelJS from 'exceljs'
import { beforeAll, describe, expect, it } from 'vitest'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { FR, loginAll, prepareSites, type Tokens } from './operations-a.fixtures.js'
import { DmsRow } from '../src/modules/dms/model.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { Site } from '../src/modules/sites/model.js'
import { EmailLog } from '../src/modules/workflow/model.js'

useSeededDb()

const MONTH = '2026-12'
const FR_EMAIL = 'franchisee.dms@example.com'
const rs = (n: number) => n * 100
let t: Tokens
let sa: string
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
  sa = (await login(EMAIL.superAdmin)).token
  await Franchise.updateOne({ frId: FR }, { contactEmail: FR_EMAIL })
  await DmsRow.deleteMany({})
  // the fixture makes s.ffm a CRM machine; these tests use it as an FFM ATM machine first (the CRM rules of 17.12.2026
  // are tested at the end, after switching it back to CRM)
  await Site.updateOne({ atmId: s.ffm }, { machineType: 'NCR' })
})

const row = (atmId: string, transDate: string, extra: Record<string, unknown> = {}) => ({
  atmId, transDate, dispensePaise: rs(496000), icdPaise: 0, reconSwitchPaise: 0, disputePaise: 0, refundPaise: 0, indentIssuedDate: '', indentIssuedPaise: 0, indentWithdrawnPaise: 0, cashBalancePaise: rs(1042000), ...extra,
})

describe('DMS Database', () => {
  let rowId: string

  it('Admin / Super Admin add rows (report month = month of Trans Date + 1), edit with history, delete with a reason', async () => {
    const a = await api().post(`${P}/dms`).set(auth(t.admin)).send(row(s.ffm.toLowerCase(), '2026-11-30', { dispensePaise: rs(928000), indentIssuedDate: '2026-12-01', indentIssuedPaise: rs(1670000), indentWithdrawnPaise: rs(1000000), cashBalancePaise: rs(538000) }))
    expect(a.status).toBe(201)
    expect(a.body).toMatchObject({ atmId: s.ffm, transDate: '2026-11-30', reportMonth: '2026-12', dispensePaise: rs(928000), frId: FR })
    const b = await api().post(`${P}/dms`).set(auth(sa)).send(row(s.ffm, '2026-12-01', { indentIssuedDate: '2026-12-02' }))
    expect(b.status).toBe(201)
    const c = await api().post(`${P}/dms`).set(auth(t.admin)).send(row(s.ffm, '2026-12-10', { dispensePaise: rs(515500), disputePaise: rs(-10500), indentIssuedDate: '2026-12-11', indentIssuedPaise: rs(580000), indentWithdrawnPaise: rs(580000), cashBalancePaise: rs(2212000) }))
    expect(c.status).toBe(201)
    expect(c.body.disputePaise).toBe(rs(-10500))
    rowId = b.body.dmsId
    // duplicate ATM + Trans Date, unknown ATM, negative dispense are refused
    expect((await api().post(`${P}/dms`).set(auth(t.admin)).send(row(s.ffm, '2026-12-01'))).body.error.code).toBe('DMS_EXISTS')
    expect((await api().post(`${P}/dms`).set(auth(t.admin)).send(row('NOPE0001', '2026-12-01'))).body.error.code).toBe('SITE_NOT_FOUND')
    expect((await api().post(`${P}/dms`).set(auth(t.admin)).send(row(s.ffm, '2026-12-03', { dispensePaise: -5 }))).status).toBe(400)

    const p = await api().patch(`${P}/dms/${rowId}`).set(auth(t.admin)).send({ icdPaise: rs(25000), cashBalancePaise: rs(1067000) })
    expect(p.status).toBe(200)
    expect(p.body).toMatchObject({ icdPaise: rs(25000), cashBalancePaise: rs(1067000) })
    const one = await api().get(`${P}/dms/${rowId}`).set(auth(t.finance))
    expect(one.status).toBe(200)
    const last = one.body.history.at(-1)
    expect(last.by).toBeTruthy()
    expect(last.at).toBeTruthy()
    expect(last.diff).toEqual(expect.arrayContaining([{ field: 'icdPaise', from: 0, to: rs(25000) }, { field: 'cashBalancePaise', from: rs(1042000), to: rs(1067000) }]))

    // delete needs a reason; the row leaves the list but keeps its history
    const tmp = await api().post(`${P}/dms`).set(auth(t.admin)).send(row(s.ffm, '2026-12-05'))
    expect((await api().delete(`${P}/dms/${tmp.body.dmsId}`).set(auth(t.admin)).send({})).status).toBe(400)
    expect((await api().delete(`${P}/dms/${tmp.body.dmsId}`).set(auth(t.admin)).send({ reason: 'Wrong ATM' })).status).toBe(200)
    const gone = await api().get(`${P}/dms/${tmp.body.dmsId}`).set(auth(t.admin))
    expect(gone.body).toMatchObject({ deleted: true, deleteReason: 'Wrong ATM' })
    expect(gone.body.history.at(-1).text).toContain('Deleted: Wrong ATM')
    const l = await api().get(`${P}/dms?month=${MONTH}&atmId=${s.ffm}`).set(auth(t.admin))
    expect(l.body.total).toBe(3)
    expect(l.body.totals.dispensePaise).toBe(rs(928000 + 496000 + 515500))
    expect(l.body.totals.disputePaise).toBe(rs(-10500))
  })

  it('CRM / Operations / Finance can list, view and export but every write is refused (even with matrix Control)', async () => {
    for (const tok of [t.crm, t.ops, t.finance]) {
      expect((await api().get(`${P}/dms?month=${MONTH}`).set(auth(tok))).status).toBe(200)
      expect((await api().get(`${P}/dms/summary?atmId=${s.ffm}&month=${MONTH}`).set(auth(tok))).status).toBe(200)
      const w = await api().post(`${P}/dms`).set(auth(tok)).send(row(s.ffm, '2026-12-06'))
      expect(w.status).toBe(403)
      expect(w.body.error.code).toBe('DMS_ADMIN_ONLY')
      expect((await api().patch(`${P}/dms/${rowId}`).set(auth(tok)).send({ icdPaise: 1 })).status).toBe(403)
      expect((await api().delete(`${P}/dms/${rowId}`).set(auth(tok)).send({ reason: 'nope nope' })).status).toBe(403)
      expect((await api().post(`${P}/dms/mail/send`).set(auth(tok)).send({ month: MONTH })).status).toBe(403)
      expect((await api().post(`${P}/dms/upload`).set(auth(tok)).attach('file', Buffer.from('ATMID\n'), 'x.csv')).status).toBe(403)
    }
    const x = await api().get(`${P}/dms/export?month=${MONTH}&format=csv`).set(auth(t.crm))
    expect(x.status).toBe(200)
    const lines = x.text.split('\r\n')
    expect(lines[0]).toBe('ATMID,Trans Date,Actual ATM Dispense,Customer Deposit (ICD),Recon Switch Issue,Customer Dispute,Refund Amount,Indent Issued Date,Indent Issued,Indent Withdrawn,Cash Balance as On 11:00 PM')
    expect(x.text).toContain(`${s.ffm},2026-12-10,515500,0,0,-10500,0,2026-12-11,580000,580000,2212000`)
    expect((await api().get(`${P}/dms/export?month=${MONTH}&format=xlsx`).set(auth(t.finance))).status).toBe(200)
    // franchise users use /my/dms only
    expect((await api().get(`${P}/dms?month=${MONTH}`).set(auth(t.fr))).status).toBe(403)

    // a matrix Control grant does not open writes for a non-admin login role
    // RBAC phase 1 (intentional change): permission edits are Super Admin only (was Admin)
    expect((await api().put(`${P}/ops-permissions/matrix/DMS/CRM%20Executive`).set(auth(sa)).send({ actions: ['Control'] })).status).toBe(200)
    expect((await api().post(`${P}/dms`).set(auth(t.crm)).send(row(s.ffm, '2026-12-06'))).status).toBe(403)
    expect((await api().put(`${P}/ops-permissions/matrix/DMS/CRM%20Executive`).set(auth(sa)).send({ actions: ['View', 'Export'] })).status).toBe(200)
  })

  it('bulk upload: preview with row errors, commit upserts on ATM + Trans Date, header variants and both date formats', async () => {
    const head = 'ATMID,Trans Date,Actual ATM Dispense,Customer Deposit (ICD),Recon Switch Issue,Customer Dispute,Refund Amount,Indent Issued Date,Indent Issued,Indent Withdrawan,Cash Balance as On 11:00 PM'
    const csv = [
      head,
      `${s.ffm},01-12-2026,500000,0,0,0,0,02-12-2026,0,0,1100000`, // update (dd-mm-yyyy)
      `${s.ffm},2026-12-12,300000,1000,0,-2000,0,2026-12-13,"4,00,000",0,1500000`, // create
      `${s.sf},2026-12-12,200000,0,0,0,0,,0,0,900000`, // create (SF)
      'NOPE0001,2026-12-12,1,0,0,0,0,,0,0,0', // ATM not in the Site Master
      `${s.ffm},2026-13-40,1,0,0,0,0,,0,0,0`, // bad date
      `${s.ffm},2026-12-14,-5,0,0,0,0,,0,0,0`, // negative dispense
      `${s.ffm},2026-12-12,1,0,0,0,0,,0,0,0`, // duplicate in file
    ].join('\n')
    const pre = await api().post(`${P}/dms/upload?dryRun=true`).set(auth(t.admin)).attach('file', Buffer.from(csv), 'dms.csv')
    expect(pre.status).toBe(200)
    expect(pre.body.summary).toMatchObject({ total: 7, valid: 3, invalid: 4, create: 2, update: 1 })
    const errs = pre.body.rows.filter((r: any) => r.errors.length).map((r: any) => r.errors.join(' '))
    expect(errs.join(' | ')).toMatch(/NOPE0001 is not in the Site Master/)
    expect(errs.join(' | ')).toMatch(/not a valid date/)
    expect(errs.join(' | ')).toMatch(/cannot be negative/)
    expect(errs.join(' | ')).toMatch(/Duplicate row/)
    expect(await DmsRow.countDocuments({ transDate: '2026-12-12' })).toBe(0) // preview writes nothing

    const com = await api().post(`${P}/dms/upload`).set(auth(t.admin)).attach('file', Buffer.from(csv), 'dms.csv')
    expect(com.status).toBe(201)
    expect(com.body.summary).toMatchObject({ created: 2, updated: 1, invalid: 4 })
    const upd = await DmsRow.findOne({ atmId: s.ffm, transDate: '2026-12-01' }).lean()
    expect(upd).toMatchObject({ dispensePaise: rs(500000), indentIssuedDate: '2026-12-02', cashBalancePaise: rs(1100000) })
    expect(upd!.history.at(-1)!.diff).toEqual(expect.arrayContaining([{ field: 'dispensePaise', from: rs(496000), to: rs(500000) }]))
    expect(await DmsRow.findOne({ atmId: s.ffm, transDate: '2026-12-12' }).lean()).toMatchObject({ indentIssuedPaise: rs(400000), disputePaise: rs(-2000), icdPaise: rs(1000) })

    // XLSX with the "Indent Withdrawn" spelling: upsert again (same values → unchanged)
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('DMS')
    ws.addRow(head.replace('Withdrawan', 'Withdrawn').split(','))
    ws.addRow([s.ffm, '2026-12-12', 300000, 1000, 0, -2000, 0, '2026-12-13', 400000, 0, 1500000])
    ws.addRow([s.sf, '13-12-2026', 100, 0, 0, 0, 0, '', 0, 0, 0])
    const buf = Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer)
    const x = await api().post(`${P}/dms/upload`).set(auth(sa)).attach('file', buf, 'dms.xlsx')
    expect(x.status).toBe(201)
    expect(x.body.summary).toMatchObject({ valid: 2, created: 1, unchanged: 1 })

    // a missing column is refused; the template downloads
    const bad = await api().post(`${P}/dms/upload?dryRun=true`).set(auth(t.admin)).attach('file', Buffer.from(`ATMID,Trans Date\n${s.ffm},2026-12-01`), 'bad.csv')
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('DMS_BAD_HEADERS')
    const tpl = await api().get(`${P}/dms/template?format=csv`).set(auth(t.admin))
    expect(tpl.status).toBe(200)
    expect(tpl.text.split('\r\n')[0]).toContain('Indent Withdrawn,Cash Balance as On 11:00 PM')
    expect((await api().get(`${P}/dms/template?format=xlsx`).set(auth(t.admin))).status).toBe(200)
  })

  it('sends the Franchisee ATM Report e-mail (email log + status), resend, all FFM ATMs with data', async () => {
    const one = await api().post(`${P}/dms/mail/send`).set(auth(t.admin)).send({ month: MONTH, atmId: s.ffm })
    expect(one.status).toBe(201)
    expect(one.body.results[0]).toMatchObject({ atmId: s.ffm, to: [FR_EMAIL], subject: `FFMODEL - Franchisee ATM Report for the Month - December2026 For - ${s.ffm}` })
    const log = await EmailLog.findOne({ emailId: one.body.results[0].emailId }).lean()
    expect(log).toBeTruthy()
    expect(log!.to).toEqual([FR_EMAIL])
    expect(log!.subject).toBe(`FFMODEL - Franchisee ATM Report for the Month - December2026 For - ${s.ffm}`)
    expect(log!.body).toContain('Dear Franchisee,')
    expect(log!.body).toContain(`Please find below details of funds transfer and customer deposit for ${s.ffm} for the Month of December2026.`)
    expect(log!.body).toContain('Summary\nATMID | Trans Date | Actual ATM Dispense | Customer Deposit (ICD) | Recon Switch Issue | Customer Dispute | Refund Amount | Indent Issued Date | Indent Issued | Indent Withdrawn | Cash Balance as On 11:00 PM')
    expect(log!.body).toContain(`${s.ffm} | 2026-11-30 | 928000 | 0 | 0 | 0 | 0 | 2026-12-01 | 1670000 | 1000000 | 538000`)
    expect(log!.body).toContain(`${s.ffm} | 2026-12-10 | 515500 | 0 | 0 | -10500 | 0 | 2026-12-11 | 580000 | 580000 | 2212000`)
    expect(log!.body).toContain('NOTE:\nFor more understanding, you can get in touch with respective teams as per deductions.')
    expect(log!.body).toContain('Speak with Settlement Team.')
    expect(log!.body).toContain('Speak with Funding Team.')

    const st = await api().get(`${P}/dms/mail?month=${MONTH}`).set(auth(t.crm))
    expect(st.status).toBe(200)
    const mine = st.body.items.find((x: any) => x.atmId === s.ffm)
    expect(['Pending', 'Sent']).toContain(mine.status)
    expect(mine).toMatchObject({ attempts: 1, email: FR_EMAIL })
    expect(mine.sentByName).toBeTruthy()
    expect(st.body.items.some((x: any) => x.atmId === s.sf)).toBe(false) // SF ATMs are not FFM report ATMs

    // resend + "all FFM ATMs with data": the SF ATM is not mailed
    const all = await api().post(`${P}/dms/mail/send`).set(auth(sa)).send({ month: MONTH })
    expect(all.status).toBe(201)
    expect(all.body.results.map((r: any) => r.atmId)).toEqual([s.ffm])
    const again = (await api().get(`${P}/dms/mail?month=${MONTH}&atmId=${s.ffm}`).set(auth(t.admin))).body.items[0]
    expect(again.attempts).toBe(2)
    const sum = await api().get(`${P}/dms/summary?atmId=${s.ffm}&month=${MONTH}`).set(auth(t.ops))
    expect(sum.body.mail.attempts).toBe(2)
    expect(sum.body.totals.days).toBe(4)
    expect(sum.body.totals.cashBalancePaise).toBe(rs(1500000)) // last Trans Date's balance

    // franchise without a contact e-mail → Failed; no data → refused
    await Franchise.updateOne({ frId: FR }, { contactEmail: '' })
    const f = await api().post(`${P}/dms/mail/send`).set(auth(t.admin)).send({ month: MONTH, atmId: s.ffm })
    expect(f.body.results[0].status).toBe('Failed')
    await Franchise.updateOne({ frId: FR }, { contactEmail: FR_EMAIL })
    expect((await api().post(`${P}/dms/mail/send`).set(auth(t.admin)).send({ month: '2026-01', atmId: s.ffm })).body.error.code).toBe('DMS_NO_ROWS')
  })

  it('franchise app /my/dms: own ATMs only, with totals', async () => {
    await api().post(`${P}/dms`).set(auth(t.admin)).send(row(s.otherFfm, '2026-12-02'))
    const r = await api().get(`${P}/my/dms?month=${MONTH}`).set(auth(t.fr))
    expect(r.status).toBe(200)
    const atms = r.body.atms.map((x: any) => x.atmId)
    expect(atms).toContain(s.ffm)
    expect(atms).not.toContain(s.otherFfm)
    expect(r.body.monthLabel).toBe('December2026')
    const own = (await Site.find({ frId: FR }, { atmId: 1 }).lean()).map((x) => x.atmId)
    expect(atms.every((a: string) => own.includes(a))).toBe(true)
    expect((await api().get(`${P}/my/dms?month=${MONTH}&atmId=${s.otherFfm}`).set(auth(t.fr))).body.atms).toEqual([])
    expect((await api().get(`${P}/my/dms?month=${MONTH}`).set(auth(t.crm))).status).toBe(403)
  })

  it('Monthly EOD: DMS totals prefill empty Dispense Amount (DMS) / ICD Deposit, never overwrite entered values', async () => {
    const bal = (site: string) => `${P}/eod/monthly/${site}/${MONTH}/balances`
    const g = await api().get(`${P}/eod/monthly/${s.ffm}/${MONTH}`).set(auth(t.ops))
    expect(g.status).toBe(200)
    const tot = await api().get(`${P}/dms/summary?atmId=${s.ffm}&month=${MONTH}`).set(auth(t.ops))
    expect(g.body.dms).toMatchObject({ source: 'DMS database', dispensePaise: tot.body.totals.dispensePaise, icdPaise: tot.body.totals.icdPaise })
    expect(g.body.dms.prefill).toEqual({ dmsDispense: tot.body.totals.dispensePaise, icdDeposit: tot.body.totals.icdPaise })
    // saved without the two fields → filled from DMS
    const a = await api().post(bal(s.ffm)).set(auth(t.ops)).send({ openDms: 100 })
    expect(a.status).toBe(200)
    expect(a.body.meta.balances).toMatchObject({ dmsDispense: tot.body.totals.dispensePaise, icdDeposit: tot.body.totals.icdPaise })
    expect(a.body.dms.prefill).toEqual({})
    // user-entered values stay
    const b = await api().post(bal(s.ffm)).set(auth(t.ops)).send({ openDms: 100, dmsDispense: 777, icdDeposit: 0 })
    expect(b.body.meta.balances).toMatchObject({ dmsDispense: 777, icdDeposit: 0 })
    // a site without DMS rows: no dms block, nothing filled
    const n = await api().post(bal(s.ncr)).set(auth(t.ops)).send({ openDms: 100 })
    expect(n.status).toBe(200)
    expect(n.body.dms).toBeNull()
    expect(n.body.meta.balances.dmsDispense).toBeUndefined()
  })

  it('17.12.2026 structure: FFM / SF x CRM / ATM; CRM rows leave out Deposit TXN (ICD) everywhere', async () => {
    const opt = await api().get(`${P}/dms/options`).set(auth(t.ops))
    expect(opt.body.types.map((x: any) => x.key)).toEqual(['FFM', 'SF'])
    expect(opt.body.machines).toEqual(['CRM', 'ATM'])
    expect(opt.body.excluded).toEqual({ CRM: ['icd'], ATM: [] })
    // as an ATM machine the deposits count (the upload left the 12-12 row's 1,000)
    const before = await api().get(`${P}/dms?month=${MONTH}&atmId=${s.ffm}`).set(auth(t.ops))
    expect(before.body.totals.icdPaise).toBe(rs(1000))
    expect(before.body.items.every((r: any) => r.machine === 'ATM')).toBe(true)
    expect(before.body.byType.FFM).toMatchObject({ ATM: before.body.total })

    await Site.updateOne({ atmId: s.ffm }, { machineType: 'CRM' })
    const l = await api().get(`${P}/dms?month=${MONTH}&atmId=${s.ffm}`).set(auth(t.ops))
    expect(l.body.totals.icdPaise).toBe(0)
    expect(l.body.totals.dispensePaise).toBe(before.body.totals.dispensePaise)
    expect(l.body.items.every((r: any) => r.machine === 'CRM' && r.icdPaise === null)).toBe(true)
    expect(l.body.byType.FFM).toMatchObject({ CRM: l.body.total, ATM: 0 })
    // machine filter (with the type filter)
    expect((await api().get(`${P}/dms?month=${MONTH}&funding=FFM&machine=CRM`).set(auth(t.ops))).body.items.map((r: any) => r.atmId)).toContain(s.ffm)
    expect((await api().get(`${P}/dms?month=${MONTH}&funding=FFM&machine=ATM`).set(auth(t.ops))).body.items.map((r: any) => r.atmId)).not.toContain(s.ffm)
    // the stored value is kept (only left out of the outputs)
    expect((await DmsRow.findOne({ atmId: s.ffm, transDate: '2026-12-12' }).lean())!.icdPaise).toBe(rs(1000))

    // export: mixed keeps the column with a blank CRM cell; a CRM export drops the column
    const mixed = await api().get(`${P}/dms/export?month=${MONTH}&format=csv`).set(auth(t.crm))
    expect(mixed.text).toContain(`${s.ffm},2026-12-10,515500,,0,-10500,0,2026-12-11,580000,580000,2212000`)
    const crmOnly = await api().get(`${P}/dms/export?month=${MONTH}&machine=CRM&format=csv`).set(auth(t.crm))
    expect(crmOnly.text.split('\r\n')[0]).toBe('ATMID,Trans Date,Actual ATM Dispense,Recon Switch Issue,Customer Dispute,Refund Amount,Indent Issued Date,Indent Issued,Indent Withdrawn,Cash Balance as On 11:00 PM')
    expect(crmOnly.text).toContain(`${s.ffm},2026-12-10,515500,0,-10500,0,2026-12-11,580000,580000,2212000`)

    // summary + e-mail of a CRM ATM
    const sum = await api().get(`${P}/dms/summary?atmId=${s.ffm}&month=${MONTH}`).set(auth(t.ops))
    expect(sum.body).toMatchObject({ machine: 'CRM', totals: { icdPaise: null, machine: 'CRM' } })
    expect(sum.body.columns.map((c: any) => c.key)).not.toContain('icd')
    const m = await api().post(`${P}/dms/mail/send`).set(auth(t.admin)).send({ month: MONTH, atmId: s.ffm })
    const log = await EmailLog.findOne({ emailId: m.body.results[0].emailId }).lean()
    expect(log!.body).toContain('Summary\nATMID | Trans Date | Actual ATM Dispense | Recon Switch Issue | Customer Dispute | Refund Amount | Indent Issued Date | Indent Issued | Indent Withdrawn | Cash Balance as On 11:00 PM')
    expect(log!.body).not.toContain('Customer Deposit (ICD)')

    // franchise app + Monthly EOD: no deposit figure for the CRM ATM
    const my = await api().get(`${P}/my/dms?month=${MONTH}&atmId=${s.ffm}`).set(auth(t.fr))
    expect(my.body.atms[0]).toMatchObject({ machine: 'CRM', totals: { icdPaise: null } })
    expect(my.body.atms[0].rows.every((r: any) => r.icdPaise === null)).toBe(true)
    expect(my.body.totals.icdPaise).toBe(0)
    const g = await api().get(`${P}/eod/monthly/${s.ffm}/${MONTH}`).set(auth(t.ops))
    expect(g.body.dms).toMatchObject({ machine: 'CRM', icdPaise: null })
    expect(g.body.dms.prefill.icdDeposit).toBeUndefined()
  })
})
