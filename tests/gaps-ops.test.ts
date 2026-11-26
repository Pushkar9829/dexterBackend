import ExcelJS from 'exceljs'
import { beforeAll, describe, expect, it } from 'vitest'
import { CbrCounterClear } from '../src/modules/cbr/model.js'
import { OutwardDak } from '../src/modules/courier/model.js'
import { FailedTxnDispute } from '../src/modules/disputes/model.js'
import { HrmsExpenseClaim } from '../src/modules/hrms/model.js'
import { RpRoll } from '../src/modules/opsintel/model.js'
import { Site } from '../src/modules/sites/model.js'
import { TdsDoc } from '../src/modules/tds/model.js'
import { WlaStatement } from '../src/modules/wla/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let crm: string, admin: string, ops: string, fr: string
beforeAll(async () => {
  ;[crm, admin, ops, fr] = (await Promise.all([EMAIL.subAdmin, EMAIL.admin, EMAIL.ops, EMAIL.franchisee].map(async (e) => (await login(e)).token))) as string[] as [string, string, string, string]
})
const PDF = Buffer.from('%PDF-1.4\n%test\n%%EOF\n', 'latin1')
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(64, 1)])
const up = (token: string, buf: Buffer, name: string, purpose?: string) => {
  const r = api().post(`${P}/files`).set(auth(token))
  if (purpose) r.field('purpose', purpose)
  return r.attach('file', buf, name)
}

describe('files: per-purpose types with magic-byte checks', () => {
  it('XLSX / CSV for spreadsheet purposes, MP4 for complaint evidence; disguised files refused', async () => {
    const wb = new ExcelJS.Workbook()
    wb.addWorksheet('S1').addRow(['ATM ID', 'Amount'])
    const xlsx = Buffer.from(await wb.xlsx.writeBuffer())
    const x = await up(crm, xlsx, 'wla.xlsx', 'wla-statement')
    expect(x.status).toBe(201)
    expect(x.body.mimeType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    expect((await up(crm, xlsx, 'wla.xlsx')).body.error.code).toBe('FILE_TYPE_NOT_ALLOWED') // default purpose: documents only
    expect((await up(crm, Buffer.from('ATM ID,Amount\nDX1,100\n'), 'txn.csv', 'txn-data')).body.mimeType).toBe('text/csv')
    expect((await up(crm, PDF, 'fake.csv', 'txn-data')).body.error.code).toBe('FILE_CONTENT_MISMATCH')
    expect((await up(crm, Buffer.from('PK\u0003\u0004 not a workbook'), 'bad.xlsx', 'txn-data')).body.error.code).toBe('FILE_CONTENT_MISMATCH')
    const v = await up(fr, MP4, 'clip.mp4', 'complaint-evidence')
    expect(v.status).toBe(201)
    expect(v.body.mimeType).toBe('video/mp4')
    expect((await up(fr, MP4, 'clip.mp4', 'kyc')).body.error.code).toBe('FILE_TYPE_NOT_ALLOWED')
    expect((await up(fr, PDF, 'clip.mp4', 'complaint-evidence')).body.error.code).toBe('FILE_CONTENT_MISMATCH')
    expect((await up(fr, PDF, 'x.exe')).body.error.code).toBe('FILE_TYPE_NOT_ALLOWED')
  })
})

describe('WLA / TDS access log', () => {
  it('reading the access log does not add a View entry; franchise cannot read it', async () => {
    const w = (await WlaStatement.findOne().lean())!
    await api().get(`${P}/wla-statements/${w.wlaId}`).set(auth(crm)).expect(200)
    const n = (await WlaStatement.findOne({ wlaId: w.wlaId }).lean())!.access.length
    const log = await api().get(`${P}/wla-statements/${w.wlaId}/access-log`).set(auth(crm))
    expect(log.status).toBe(200)
    expect(log.body.total).toBe(n)
    await api().get(`${P}/wla-statements/${w.wlaId}/access-log`).set(auth(crm)).expect(200)
    expect((await WlaStatement.findOne({ wlaId: w.wlaId }).lean())!.access.length).toBe(n)
    expect((await api().get(`${P}/wla-statements/${w.wlaId}/access-log`).set(auth(fr))).status).toBe(404)
    const t = (await TdsDoc.findOne({ status: 'Active' }).lean())!
    await api().get(`${P}/tds-letters/${t.tdsId}`).set(auth(crm)).expect(200)
    const m = (await TdsDoc.findOne({ tdsId: t.tdsId }).lean())!.access.length
    expect((await api().get(`${P}/tds-letters/${t.tdsId}/access-log`).set(auth(crm))).body.total).toBe(m)
    expect((await TdsDoc.findOne({ tdsId: t.tdsId }).lean())!.access.length).toBe(m)
  })
})

describe('CBR counters + Monthly EOD seed', () => {
  it('?latest=true returns one (the latest) clear per ATM', async () => {
    const c = (await CbrCounterClear.findOne().lean())!
    await api().post(`${P}/cbr/daily/counters`).set(auth(crm)).send({ atmId: c.atmId, clearedAt: new Date(new Date(c.clearedAt).getTime() + 3600_000).toISOString(), remarks: 'Second clear' }).expect(201)
    const all = await api().get(`${P}/cbr/daily/counters`).query({ atmId: c.atmId }).set(auth(crm))
    expect(all.body.items.length).toBeGreaterThanOrEqual(2)
    const latest = await api().get(`${P}/cbr/daily/counters`).query({ latest: 'true' }).set(auth(crm))
    const atms = latest.body.items.map((x: any) => x.atmId)
    expect(new Set(atms).size).toBe(atms.length)
    expect(latest.body.items.find((x: any) => x.atmId === c.atmId).remarks).toBe('Second clear')
  })

  it('October 2026 has Monthly EOD day data (with a mismatch day per site)', async () => {
    const r = await api().get(`${P}/eod/monthly`).query({ month: '2026-10' }).set(auth(crm))
    expect(r.status).toBe(200)
    const rows = r.body.items.filter((x: any) => x.dayCount >= 28)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.some((x: any) => x.mismatchDays > 0)).toBe(true)
  })
})

describe('FTD edit with structured diff', () => {
  it('draft may change ATM / machine type / slip; Pending Verification may not; history keeps the field diff', async () => {
    const own = (await Site.find({ frId: 'FR-UP-00305' }).sort({ siteId: 1 }).lean())
    const d = await api().post(`${P}/disputes/failed-txns`).set(auth(fr)).send({ atmId: own[0]!.atmId, draft: true, remarks: 'Cash not dispensed' })
    expect(d.status).toBe(201)
    expect(d.body._id).toBeUndefined()
    const slip = (await up(fr, PDF, 'slip.pdf')).body.fileId
    const e = await api().patch(`${P}/disputes/failed-txns/${d.body.disputeId}`).set(auth(fr)).send({ atmId: own[1]!.atmId, machineType: 'Hitachi', slipFileId: slip, amountPaise: 200_000, reason: 'Wrong ATM picked' })
    expect(e.status).toBe(200)
    expect(e.body).toMatchObject({ atmId: own[1]!.atmId, siteId: own[1]!.siteId, machineType: 'Hitachi', amountPaise: 200_000 })
    const h = e.body.history.at(-1)
    expect(h.diff.map((x: any) => x.field)).toEqual(expect.arrayContaining(['atmId', 'siteId', 'machineType', 'slip', 'amountPaise']))
    expect(h.diff.find((x: any) => x.field === 'atmId')).toMatchObject({ from: own[0]!.atmId, to: own[1]!.atmId })
    const other = (await Site.findOne({ frId: { $ne: 'FR-UP-00305' } }).lean())!
    expect((await api().patch(`${P}/disputes/failed-txns/${d.body.disputeId}`).set(auth(fr)).send({ atmId: other.atmId, reason: 'try another franchise' })).body.error.code).toBe('NOT_YOUR_SITE')
    const pending = (await FailedTxnDispute.findOne({ status: 'Pending Verification' }).lean())!
    expect((await api().patch(`${P}/disputes/failed-txns/${pending.disputeId}`).set(auth(crm)).send({ machineType: 'NCR', reason: 'locked fields' })).body.error.code).toBe('LOCKED')
  })
})

describe('chargebacks: intake kinds, re-verification, evidence on behalf', () => {
  it('NPCI / Bank File intake; data re-verified before evidence with a reason; CRM submits evidence on behalf', async () => {
    const site = (await Site.findOne({ frId: 'FR-UP-00305', siteType: { $in: ['FFM', 'SF'] } }).lean()) ?? (await Site.findOne({ siteType: 'FFM' }).lean())!
    const text = `Case No: CB/88/2026\nATM ID: ${site.atmId}\nRRN: 633009997777\nTxn Date: 2026-11-21\nTxn Time: 10:20\nDispute Amount: Rs. 2,500\nReason: Cash not received`
    const n = await api().post(`${P}/disputes/chargebacks/intake`).set(auth(crm)).send({ text, kind: 'NPCI', dryRun: true })
    expect(n.body.source).toBe('NPCI')
    expect((await api().post(`${P}/disputes/chargebacks/intake`).set(auth(crm)).send({ text, kind: 'Fax' })).status).toBe(400)
    const c = await api().post(`${P}/disputes/chargebacks/intake`).set(auth(crm)).send({ text, kind: 'Bank File' })
    expect(c.status).toBe(201)
    const id = c.body.created[0]
    await api().post(`${P}/disputes/chargebacks/${id}/verify-data`).set(auth(crm)).send({}).expect(200)
    expect((await api().post(`${P}/disputes/chargebacks/${id}/verify-data`).set(auth(crm)).send({})).body.error.code).toBe('REASON_REQUIRED')
    const again = await api().post(`${P}/disputes/chargebacks/${id}/verify-data`).set(auth(crm)).send({ patch: { txnTime: '10:21' }, reason: 'Switch log shows 10:21' })
    expect(again.body.txnTime).toBe('10:21')
    expect(again.body.history.at(-1).text).toMatch(/re-verified/)
    const file = (await up(crm, PDF, 'eod.pdf')).body.fileId
    const ev = { txnConfirmation: 'Successful — cash dispensed', eodDetails: 'EOD counters match', files: [{ fileId: file, kind: 'EOD details' }] }
    const e = await api().post(`${P}/disputes/chargebacks/${id}/evidence`).set(auth(crm)).send({ ...ev, onBehalfReason: 'Franchise emailed the EOD copy' })
    expect(e.status).toBe(200)
    expect(e.body.evidence).toMatchObject({ onBehalf: true, onBehalfReason: 'Franchise emailed the EOD copy' })
    expect((await api().post(`${P}/disputes/chargebacks/${id}/verify-data`).set(auth(crm)).send({ reason: 'after evidence' })).body.error.code).toBe('ALREADY_VERIFIED')
  })
})

describe('courier', () => {
  it('outward: attachments after dispatch, approvedByName; inward: wider PATCH; seeded expenses linked to HRMS', async () => {
    const o = (await OutwardDak.findOne({ approval: 'Pending' }).lean())!
    const copy = (await up(ops, PDF, 'copy.pdf')).body.fileId
    const proof = (await up(ops, PDF, 'proof.pdf')).body.fileId
    expect((await api().post(`${P}/courier/outward/${o.dakId}/attachments`).set(auth(ops)).send({})).status).toBe(400)
    const a = await api().post(`${P}/courier/outward/${o.dakId}/attachments`).set(auth(ops)).send({ copyFileId: copy, paymentProofFileId: proof, note: 'Scanned after dispatch' })
    expect(a.body.copy.fileId).toBe(copy)
    expect(a.body.paymentProof.fileId).toBe(proof)
    expect(a.body._id).toBeUndefined()
    const ap = await api().post(`${P}/courier/outward/${o.dakId}/approve`).set(auth(admin))
    expect(ap.body.approvedByName).toBe('Meera Iyer')
    const inw = await api().get(`${P}/courier/inward`).set(auth(ops))
    const d = inw.body.items.find((x: any) => x.status !== 'Dispatched')
    const p = await api().patch(`${P}/courier/inward/${d.dakId}`).set(auth(ops)).send({ mode: 'Courier', courierCompany: 'DTDC', docketNo: 'D7766', sender: { name: 'Branch Manager', organization: 'PNB' }, reason: 'Corrected receipt details' })
    expect(p.status).toBe(200)
    expect(p.body).toMatchObject({ mode: 'Courier', docketNo: 'D7766', sender: { name: 'Branch Manager', organization: 'PNB' } })
    expect((await api().patch(`${P}/courier/inward/${d.dakId}`).set(auth(ops)).send({ mode: 'Courier', docketNo: '', reason: 'clear docket' })).body.error.code).toBe('DOCKET_REQUIRED')
    const seeded = await OutwardDak.find({ dakId: { $in: ['DAK-OUT-2026-0001', 'DAK-OUT-2026-0002'] } }).lean()
    expect(seeded.every((x) => x.expense?.status === 'Created' && /^CLM-/.test(x.expense.ref ?? ''))).toBe(true)
    expect(await HrmsExpenseClaim.countDocuments({ source: 'Courier', refId: { $in: ['DAK-OUT-2026-0001', 'DAK-OUT-2026-0002'] } })).toBe(2)
  })
})

describe('complaints: edit category / title / details', () => {
  it('reason mandatory, sub-category validated, department follows the category, history diff', async () => {
    const own = (await Site.findOne({ frId: 'FR-UP-00305' }).lean())!
    const c = await api().post(`${P}/complaints`).set(auth(fr)).send({ atmOrSite: own.atmId, category: 'Network', subcategory: 'Router fault', priority: 'High', title: 'ATM offline' })
    const id = c.body.complaintId
    expect((await api().patch(`${P}/complaints/${id}`).set(auth(crm)).send({ title: 'New title' })).body.error.code).toBe('VALIDATION_ERROR')
    expect((await api().patch(`${P}/complaints/${id}`).set(auth(crm)).send({ category: 'Power & UPS', reason: 'Wrong category' })).body.error.code).toBe('INVALID_SUBCATEGORY')
    const subs = (await api().get(`${P}/complaints/meta`).set(auth(crm))).body
    const sub = (subs.categories?.['Power & UPS'] ?? [])[0] ?? 'UPS failure'
    const p = await api().patch(`${P}/complaints/${id}`).set(auth(crm)).send({ category: 'Power & UPS', subcategory: sub, title: 'UPS tripping, ATM offline', details: 'UPS beeps every 5 min', reason: 'Engineer found a UPS fault' })
    expect(p.status).toBe(200)
    expect(p.body).toMatchObject({ category: 'Power & UPS', subcategory: sub, department: 'HD Team', title: 'UPS tripping, ATM offline', details: 'UPS beeps every 5 min' })
    expect(p.body.history.at(-1).diff.map((x: any) => x.field)).toEqual(expect.arrayContaining(['category', 'subcategory', 'title', 'details', 'department']))
  })
})

describe('RP rolls soft delete', () => {
  it('admin only, reason required; hidden from the list, kept in the DB', async () => {
    const r = (await RpRoll.findOne().lean())!
    expect((await api().delete(`${P}/ops-intel/rp-rolls/${r.rpId}`).set(auth(ops)).send({ reason: 'Duplicate entry' })).status).toBe(403)
    expect((await api().delete(`${P}/ops-intel/rp-rolls/${r.rpId}`).set(auth(admin)).send({})).status).toBe(400)
    expect((await api().delete(`${P}/ops-intel/rp-rolls/${r.rpId}`).set(auth(admin)).send({ reason: 'Duplicate entry' })).status).toBe(204)
    const list = await api().get(`${P}/ops-intel/rp-rolls`).query({ limit: 200 }).set(auth(admin))
    expect(list.body.items.some((x: any) => x.rpId === r.rpId)).toBe(false)
    expect((await RpRoll.findOne({ rpId: r.rpId }).lean())).toMatchObject({ deleted: true, deleteReason: 'Duplicate entry' })
    expect((await api().patch(`${P}/ops-intel/rp-rolls/${r.rpId}`).set(auth(ops)).send({ remarks: 'x' })).status).toBe(404)
  })
})
