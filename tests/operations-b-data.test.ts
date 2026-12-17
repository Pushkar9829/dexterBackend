import ExcelJS from 'exceljs'
import { beforeAll, describe, expect, it } from 'vitest'
import { Site } from '../src/modules/sites/model.js'
import { TxnRecord } from '../src/modules/txndata/model.js'
import { txnForMonth } from '../src/modules/txndata/lookup.js'
import { Task } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

const PDF = Buffer.from('%PDF-1.4\n%test\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1')
async function upload(token: string, name: string) {
  const r = await api().post(`${P}/files`).set(auth(token)).attach('file', PDF, name)
  expect(r.status).toBe(201)
  return r.body.fileId as string
}

let T: Record<'crm' | 'admin' | 'superAdmin' | 'finance' | 'ops' | 'fr' | 'mis', string>
beforeAll(async () => {
  const [crm, admin, superAdmin, finance, ops, fr, mis] = await Promise.all([EMAIL.subAdmin, EMAIL.admin, EMAIL.superAdmin, EMAIL.finance, EMAIL.ops, EMAIL.franchisee, EMAIL.mis].map((e) => login(e)))
  T = { crm: crm!.token, admin: admin!.token, superAdmin: superAdmin!.token, finance: finance!.token, ops: ops!.token, fr: fr!.token, mis: mis!.token }
})

describe('operations B — seed', () => {
  it('seeded demo data is present and scoped for the franchisee', async () => {
    const all = await api().get(`${P}/txn-data?limit=5`).set(auth(T.crm))
    expect(all.status).toBe(200)
    expect(all.body.total).toBeGreaterThan(100)
    const own = await api().get(`${P}/txn-data?limit=200`).set(auth(T.fr))
    expect(own.status).toBe(200)
    expect(own.body.items.every((x: any) => x.frId === 'FR-UP-00305')).toBe(true)
  })
})

describe('transaction data', () => {
  let site: { siteId: string; atmId: string; frId: string }
  beforeAll(async () => {
    site = (await Site.findOne({ frId: { $ne: 'FR-UP-00305' } }).sort({ siteId: -1 }).lean())!
  })

  it('manual entry → duplicate blocked → maker cannot verify → checker verifies → correction needs re-verification', async () => {
    const body = { atmOrSite: site.atmId, txnDate: '2026-10-05', txnCount: 120, withdrawalCount: 90, depositCount: 10, amountPaise: 15_000_000 }
    const c = await api().post(`${P}/txn-data`).set(auth(T.crm)).send(body)
    expect(c.status).toBe(201)
    expect(c.body.nonFinancialCount).toBe(20)
    expect(c.body.funding).toBeTruthy()
    expect((await api().post(`${P}/txn-data`).set(auth(T.crm)).send(body)).status).toBe(409)
    expect((await api().post(`${P}/txn-data`).set(auth(T.crm)).send({ ...body, atmOrSite: 'NOPE999' })).body.error.code).toBe('SITE_NOT_FOUND')
    expect((await api().post(`${P}/txn-data`).set(auth(T.fr)).send(body)).status).toBe(403)
    expect((await api().post(`${P}/txn-data`).set(auth(T.finance)).send(body)).status).toBe(403)
    const id = c.body.txnId
    const own = await api().post(`${P}/txn-data/verify`).set(auth(T.crm)).send({ ids: [id] })
    expect(own.body.done).toEqual([])
    expect(own.body.blocked[0].reason).toMatch(/Maker-checker/)
    const v = await api().post(`${P}/txn-data/verify`).set(auth(T.admin)).send({ ids: [id] })
    expect(v.body.done).toEqual([id])
    expect((await txnForMonth('2026-10', [site.atmId]))[0]).toMatchObject({ atmId: site.atmId, financial: 100, nonFinancial: 20, cashWithdrawalAmountPaise: 15_000_000 })
    expect((await api().patch(`${P}/txn-data/${id}`).set(auth(T.crm)).send({ amountPaise: 16_000_000 })).status).toBe(400) // reason mandatory
    const e = await api().patch(`${P}/txn-data/${id}`).set(auth(T.crm)).send({ amountPaise: 16_000_000, reason: 'Switch report corrected' })
    expect(e.status).toBe(200)
    expect(e.body.verification).toBe('Pending Verification')
    expect(e.body.version).toBe(2)
    expect(e.body.versions[0].before.amountPaise).toBe(15_000_000)
    expect(await txnForMonth('2026-10', [site.atmId])).toEqual([]) // unverified data never feeds payouts
    expect(await Task.countDocuments({ refId: id })).toBeGreaterThanOrEqual(2)
  })

  it('CSV import: dry run reports row errors; commit stores valid rows in a batch', async () => {
    const csv = ['atm_id,txn_date,txn_count,amount,withdrawal_count,deposit_count,source_ref', `${site.atmId},2026-09-01,100,"1,500.50",80,5,sw`, 'BADATM,2026-09-01,10,100,5,0,sw', `${site.atmId},2026-09-01,100,100,80,5,dup`, `${site.atmId},2026-09-02,10,100,50,0,x`].join('\n')
    const dry = await api().post(`${P}/txn-data/import?dryRun=true`).set(auth(T.crm)).attach('file', Buffer.from(csv), 'switch.csv')
    expect(dry.status).toBe(200)
    expect(dry.body.summary).toEqual({ total: 4, valid: 1, invalid: 3 })
    expect(dry.body.rows[0].amountPaise).toBe(150_050)
    expect(dry.body.rows[1].errors[0]).toMatch(/Site Master/)
    expect(dry.body.rows[2].errors[0]).toMatch(/Duplicate/)
    expect(dry.body.rows[3].errors.join(' ')).toMatch(/exceed/)
    const ok = await api().post(`${P}/txn-data/import`).set(auth(T.crm)).attach('file', Buffer.from(csv), 'switch.csv')
    expect(ok.status).toBe(201)
    expect(ok.body.batch).toMatchObject({ accepted: 1, rejected: 3 })
    expect(await TxnRecord.countDocuments({ importBatch: ok.body.batch.batchId })).toBe(1)
    expect((await api().post(`${P}/txn-data/import`).set(auth(T.fr)).attach('file', Buffer.from(csv), 'switch.csv')).status).toBe(403)
  })

  it('XLSX import is parsed server-side', async () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Data')
    ws.addRow(['ATM ID', 'Txn Date', 'Txn Count', 'Amount', 'Withdrawal Count', 'Deposit Count'])
    ws.addRow([site.atmId, new Date('2026-08-03T00:00:00Z'), 50, 2000, 40, 2])
    const buf = Buffer.from(await wb.xlsx.writeBuffer())
    const r = await api().post(`${P}/txn-data/import`).set(auth(T.crm)).attach('file', buf, 'switch.xlsx')
    expect(r.status).toBe(201)
    const rec = await TxnRecord.findOne({ atmId: site.atmId, txnDate: '2026-08-03' }).lean()
    expect(rec).toMatchObject({ txnCount: 50, amountPaise: 200_000, withdrawalCount: 40 })
  })

  it('daily / monthly views and CSV export', async () => {
    const d = await api().get(`${P}/txn-data/daily?date=2026-11-20`).set(auth(T.ops))
    expect(d.status).toBe(200)
    expect(d.body.totals.atms).toBeGreaterThan(0)
    const m = await api().get(`${P}/txn-data/monthly?month=2026-11`).set(auth(T.fr))
    expect(m.body.items.every((x: any) => x.frId === 'FR-UP-00305')).toBe(true)
    const csv = await api().get(`${P}/txn-data/export.csv?month=2026-11`).set(auth(T.finance))
    expect(csv.headers['content-type']).toMatch(/text\/csv/)
    expect(csv.text.split('\r\n')[0]).toContain('Record ID')
  })
})

describe('WLA statements', () => {
  it('upload (on behalf) with OCR suggestion → maker-checker review → finance process → locked', async () => {
    const site = (await Site.findOne({ 'account.approval': 'Approved', frId: { $ne: 'FR-UP-00305' } }).sort({ siteId: 1 }).lean())!
    const fileId = await upload(T.crm, 'wla_statement_2026-05.pdf')
    const prev = await api().post(`${P}/wla-statements/ocr-preview`).set(auth(T.crm)).send({ fileId })
    expect(prev.body).toMatchObject({ requiresConfirmation: true, fields: { period: '2026-05' } })
    const u = await api().post(`${P}/wla-statements`).set(auth(T.crm)).send({ site: site.siteId, period: '2026-06', fileId, readable: true })
    expect(u.status).toBe(201)
    expect(u.body.channel).toBe('Web (on behalf)')
    expect(u.body.ocr.mismatches[0]).toMatch(/2026-05/)
    expect(u.body.checks.find((c: any) => c.key === 'ocr').ok).toBe(false)
    const dupFile = await upload(T.crm, 'x.pdf')
    expect((await api().post(`${P}/wla-statements`).set(auth(T.crm)).send({ site: site.siteId, period: '2026-06', fileId: dupFile, readable: true })).body.error.code).toBe('WLA_CHECKS_FAILED')
    const id = u.body.wlaId
    const review = { readable: true, accountVisible: true, periodVisible: true, chequeVisible: true, documentCorrect: true }
    expect((await api().post(`${P}/wla-statements/${id}/review`).set(auth(T.crm)).send({ decision: 'Accepted', review })).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/wla-statements/${id}/review`).set(auth(T.admin)).send({ decision: 'Accepted', review: { ...review, readable: false } })).status).toBe(400)
    expect((await api().post(`${P}/wla-statements/${id}/review`).set(auth(T.admin)).send({ decision: 'Accepted', review })).body.status).toBe('Accepted')
    expect((await api().post(`${P}/wla-statements/${id}/process`).set(auth(T.crm)).send({ note: 'done done' })).status).toBe(403)
    const p = await api().post(`${P}/wla-statements/${id}/process`).set(auth(T.finance)).send({ note: 'Settlement reconciled' })
    expect(p.body.status).toBe('Processed')
    expect((await api().post(`${P}/wla-statements/${id}/review`).set(auth(T.admin)).send({ decision: 'Returned', review, reason: 'x' })).status).toBe(409)
    // the franchisee of another franchise cannot see it
    expect((await api().get(`${P}/wla-statements/${id}`).set(auth(T.fr))).status).toBe(404)
  })

  it('returned statement is replaced by a new version', async () => {
    const site = (await Site.findOne({ 'account.approval': 'Approved', frId: { $ne: 'FR-UP-00305' } }).sort({ siteId: -1 }).lean())!
    const u = await api().post(`${P}/wla-statements`).set(auth(T.crm)).send({ site: site.atmId, period: '2026-07', fileId: await upload(T.crm, 'a.pdf'), readable: true })
    const id = u.body.wlaId
    await api().post(`${P}/wla-statements/${id}/review`).set(auth(T.admin)).send({ decision: 'Returned', review: { readable: false, accountVisible: true, periodVisible: true, chequeVisible: false, documentCorrect: true }, reason: 'Blurred pages' })
    const r = await api().post(`${P}/wla-statements`).set(auth(T.crm)).send({ site: site.atmId, period: '2026-07', fileId: await upload(T.crm, 'b.pdf'), readable: true, replacingId: id })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ version: 2, replaces: id, rootId: id })
    expect((await api().get(`${P}/wla-statements/${id}`).set(auth(T.crm))).body.status).toBe('Replaced')
  })
})

describe('TDS letters', () => {
  it('finance uploads → only the mapped franchise sees it → access logged → duplicates need replacement', async () => {
    const fileId = await upload(T.finance, 'TDS_FR-UP-00305_FY2026-27_Q3.pdf')
    const body = { frId: 'FR-UP-00305', fy: '2026-27', period: 'Q3 (Oct–Dec)', docType: 'TDS Certificate (Form 16A)', tdsAmountPaise: 512_300, fileId }
    const u = await api().post(`${P}/tds-letters`).set(auth(T.finance)).send(body)
    expect(u.status).toBe(201)
    expect(u.body.ocr.fields).toMatchObject({ frId: 'FR-UP-00305', fy: '2026-27', quarter: 'Q3' })
    expect(u.body.ocr.mismatches).toEqual([])
    expect((await api().post(`${P}/tds-letters`).set(auth(T.fr)).send(body)).status).toBe(403)
    const dup = await api().post(`${P}/tds-letters`).set(auth(T.crm)).send({ ...body, fileId: await upload(T.crm, 'x.pdf') })
    expect(dup.body.error.code).toBe('DUPLICATE_TDS')
    const list = await api().get(`${P}/tds-letters`).set(auth(T.fr))
    expect(list.body.items.length).toBeGreaterThan(0)
    expect(list.body.items.every((d: any) => d.frId === 'FR-UP-00305' && d.status === 'Active')).toBe(true)
    const dl = await api().get(`${P}/tds-letters/${u.body.tdsId}/download`).set(auth(T.fr))
    expect(dl.status).toBe(200)
    expect(dl.headers['content-type']).toBe('application/pdf')
    const other = (await api().get(`${P}/tds-letters?limit=200`).set(auth(T.crm))).body.items.find((d: any) => d.frId !== 'FR-UP-00305')
    expect((await api().get(`${P}/tds-letters/${other.tdsId}`).set(auth(T.fr))).status).toBe(404)
    const full = await api().get(`${P}/tds-letters/${u.body.tdsId}`).set(auth(T.crm))
    expect(full.body.access.some((a: any) => a.action === 'Download' && a.frId === 'FR-UP-00305')).toBe(true)
    // replacement supersedes; review maker-checker
    const rep = await api().post(`${P}/tds-letters`).set(auth(T.crm)).send({ ...body, fileId: await upload(T.crm, 'y.pdf'), replacingId: u.body.tdsId })
    expect(rep.body).toMatchObject({ version: 2, replaces: u.body.tdsId })
    expect((await api().get(`${P}/tds-letters/${u.body.tdsId}`).set(auth(T.crm))).body.status).toBe('Superseded')
    expect((await api().post(`${P}/tds-letters/${rep.body.tdsId}/review`).set(auth(T.crm)).send({})).status).toBe(403)
    expect((await api().post(`${P}/tds-letters/${rep.body.tdsId}/review`).set(auth(T.finance)).send({ note: 'ok' })).body.reviewedByName).toBe('Priya Nair')
  })
})

describe('postal & courier', () => {
  it('outward dak: address snapshot, AWB rule, HRMS expense link, maker-checker approval, POD on delivery', async () => {
    const addr = await api().post(`${P}/courier/addresses`).set(auth(T.ops)).send({ name: 'Branch Head', organization: 'SBI Lucknow', line1: 'Hazratganj', city: 'Lucknow', state: 'Uttar Pradesh', pin: '226001', phone: '0522-111111' })
    expect(addr.status).toBe(201)
    const base = { dispatchDate: '2026-11-20', recipientName: 'Branch Head', addressId: addr.body.addressId, document: { name: 'Cheque return letter' }, courierCompany: 'DTDC', chargesPaise: 12_500, paidBy: { kind: 'Company', name: 'Dexter' }, department: 'Finance' }
    expect((await api().post(`${P}/courier/outward`).set(auth(T.ops)).send(base)).body.error.code).toBe('AWB_REQUIRED')
    const o = await api().post(`${P}/courier/outward`).set(auth(T.ops)).send({ ...base, awb: 'D998877' })
    expect(o.status).toBe(201)
    expect(o.body.addressSnapshot).toContain('SBI Lucknow')
    expect(['Created', 'Pending HRMS']).toContain(o.body.expense.status)
    expect(o.body.expense.amountPaise).toBe(12_500)
    // address edit does not change the frozen snapshot
    await api().patch(`${P}/courier/addresses/${addr.body.addressId}`).set(auth(T.ops)).send({ organization: 'SBI Main', reason: 'Renamed' })
    expect((await api().get(`${P}/courier/outward/${o.body.dakId}`).set(auth(T.ops))).body.addressSnapshot).toContain('SBI Lucknow')
    expect((await api().post(`${P}/courier/outward/${o.body.dakId}/approve`).set(auth(T.ops))).status).toBe(403)
    expect((await api().post(`${P}/courier/outward/${o.body.dakId}/approve`).set(auth(T.admin))).body.approval).toBe('Approved')
    expect((await api().post(`${P}/courier/outward/${o.body.dakId}/delivery`).set(auth(T.ops)).send({ status: 'Delivered' })).body.error.code).toBe('POD_REQUIRED')
    const pod = await upload(T.ops, 'pod.pdf')
    expect((await api().post(`${P}/courier/outward/${o.body.dakId}/delivery`).set(auth(T.ops)).send({ status: 'Delivered', podFileId: pod })).body.deliveryStatus).toBe('Delivered')
    expect((await api().get(`${P}/courier/outward`).set(auth(T.fr))).status).toBe(403)
    expect((await api().post(`${P}/courier/outward`).set(auth(T.finance)).send({ ...base, awb: 'X1' })).status).toBe(403)
  })

  it('inward dak: status requirements, custody chain, dispatch link from outward', async () => {
    const site = (await Site.findOne({}).lean())!
    const i = await api().post(`${P}/courier/inward`).set(auth(T.ops)).send({ receivedAt: '2026-11-25T10:00:00+05:30', mode: 'Courier', courierCompany: 'BlueDart', docketNo: 'BD1', sender: { name: 'Axis Bank' }, documentType: 'NOC & Bank Solvency Certificate', receivedBy: 'Neha Sharma', register: 'INW/1', mapping: { atmId: site.atmId } })
    expect(i.status).toBe(201)
    expect(i.body).toMatchObject({ status: 'Inwarded', mapping: { siteId: site.siteId, frId: site.frId } })
    expect((await api().post(`${P}/courier/inward/${i.body.dakId}/status`).set(auth(T.ops)).send({ status: 'Stored' })).body.error.code).toBe('INWARD_INCOMPLETE')
    const c = await api().post(`${P}/courier/inward/${i.body.dakId}/custody`).set(auth(T.ops)).send({ to: 'Kavita Rao', location: 'Legal Cabinet L-2', note: 'Handed over for legal review' })
    expect(c.body.custodian).toBe('Kavita Rao')
    const o = await api().post(`${P}/courier/outward`).set(auth(T.ops)).send({ dispatchDate: '2026-11-25', recipientName: 'Nodal', addressId: 'ADR-001', document: { name: 'Bank letter' }, courierCompany: 'By Hand', paidBy: { kind: 'Company', name: 'Dexter' }, department: 'Finance', inwardRef: i.body.dakId })
    expect(o.status).toBe(201)
    expect(o.body.expense.status).toBe('Not applicable')
    expect((await api().get(`${P}/courier/inward/${i.body.dakId}`).set(auth(T.ops))).body).toMatchObject({ status: 'Dispatched', outwardRef: o.body.dakId })
    expect((await api().post(`${P}/courier/inward`).set(auth(T.ops)).send({ receivedAt: '2026-11-25', mode: 'Courier', sender: { name: 'X Y' }, documentType: 'Other', receivedBy: 'Neha', mapping: { atmId: 'NOPE' }, docketNo: '1' })).body.error.code).toBe('SITE_NOT_FOUND')
    // Sumit's option lists: "Hand Delivery" needs no AWB; Sumit's departments are accepted
    const h = await api().post(`${P}/courier/outward`).set(auth(T.ops)).send({ dispatchDate: '2026-11-25', recipientName: 'Nodal', addressId: 'ADR-001', document: { name: 'Welcome Kit & ATM Dongle' }, courierCompany: 'Hand Delivery', paidBy: { kind: 'Company', name: 'Dexter' }, department: 'ATM Operations & Logistics' })
    expect(h.status).toBe(201)
    const sp = await api().post(`${P}/courier/outward`).set(auth(T.ops)).send({ dispatchDate: '2026-11-25', recipientName: 'Nodal', addressId: 'ADR-001', document: { name: 'Security Cheque Copy' }, courierCompany: 'Speed Post', paidBy: { kind: 'Company', name: 'Dexter' }, department: 'Cheque Clearing Team' })
    expect(sp.body.error.code).toBe('AWB_REQUIRED')
  })
})
