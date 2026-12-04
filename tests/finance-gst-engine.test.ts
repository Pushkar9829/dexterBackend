// GST engine: monthly task, monthly run from the Payout module and from an uploaded payout file, match checks and the
// exception queue, system billing serial + ORIGINAL PDF, franchise popup and signed-copy upload, two-stage approval,
// automatic invoice e-mail (template, attachment, sent copy, dispatch log, duplicate control), partial / multiple
// payments with derived status + reconciliation (legacy single paid amount read as one payment), CSV / XLSX export.
import { beforeAll, describe, expect, it } from 'vitest'
import { StoredFile } from '../src/modules/files/model.js'
import { financeModel } from '../src/modules/finance/engine.js'
import { GstDispatch } from '../src/modules/finance/gst/dispatch.js'
import { MailMessage } from '../src/modules/mail/model.js'
import { PayoutBatch, PayoutLine } from '../src/modules/payout/monthly/model.js'
import { Site } from '../src/modules/sites/model.js'
import { EmailLog, Notification, Task } from '../src/modules/workflow/model.js'
import { ConsoleEmailProvider } from '../src/providers/email.js'
import { DevGsp, setGsp } from '../src/providers/gsp.js'
import { providers } from '../src/providers/index.js'
import { EMAIL, P, api, auth, login } from './helpers.js'
import { useSeededDb } from './helpers.js'

useSeededDb()

let fin: string, adm: string, mis: string, fr: string
let frUserId: string, frId: string
let siteA: { atmId: string; siteId: string; frId: string }
let siteB: { atmId: string; siteId: string; frId: string }
let siteC: { atmId: string; siteId: string; frId: string }
const MONTH = '2026-06'
const inv = () => financeModel<Record<string, any>>('gst-invoices')

const line = (lineId: string, batchId: string, month: string, s: { atmId: string; siteId: string; frId: string }, withoutTds: number, pan?: string) => ({
  lineId, batchId, source: 'Manual', month, vertical: 'Franchise Model', atmId: s.atmId, siteId: s.siteId, frId: s.frId, frName: '', mfName: '', smfName: '', city: '', state: '', model: '',
  txn: {}, ded: {}, taxPct: 2, gross: withoutTds, mfRevenue: 0, tlBase: 0, netFranchisee: withoutTds, withoutTds, taxAmt: Math.round(withoutTds * 0.02), net: withoutTds - Math.round(withoutTds * 0.02), pan, flags: [], adjustments: [], adjTotal: 0, pay: 'Released', utrStatus: 'Pending',
})
const batch = (batchId: string, month: string, status: string) => ({ batchId, name: `GSTTEST_${batchId}`, fy: '2026-27', month, type: 'Manual Payout', vertical: 'Franchise Model', records: 1, gross: 0, tds: 0, net: 0, adjustments: 0, status, maker: 'USR-005', makerName: 'Priya', releases: [], resolutions: [], reopenedResolutions: [], trail: [] })

async function mapping(token: string, approver: string, frIdIn: string, pan: string, extra: Record<string, unknown> = {}) {
  const c = await api().post(`${P}/finance/gst-mappings`).set(auth(token)).send({ franchiseId: frIdIn, legalBusinessName: 'Test GST Traders', panNumber: pan, gstin: `09${pan}1Z5`, state: 'Uttar Pradesh', stateCode: '09', registrationType: 'Regular Taxpayer', filingFrequency: 'Monthly (GSTR-1 & 3B)', effectiveDate: '2026-05-01', verificationStatus: 'Verified', submit: true, ...extra })
  expect(c.status).toBe(201)
  const a = await api().post(`${P}/finance/gst-mappings/${c.body.recordId}/approve`).set(auth(approver)).send({})
  expect(a.body.status).toBe('Approved')
}

beforeAll(async () => {
  setGsp(new DevGsp())
  ;[fin, adm, mis] = (await Promise.all([EMAIL.finance, EMAIL.admin, EMAIL.mis].map(async (e) => (await login(e)).token))) as [string, string, string]
  const f = await login(EMAIL.franchisee)
  fr = f.token
  frUserId = f.user.userId
  frId = f.user.franchiseId
  const own = (await Site.findOne({ frId }).sort({ siteId: 1 }).lean())!
  siteA = { atmId: own.atmId, siteId: own.siteId, frId }
  const mapped = new Set((await financeModel('gst-mappings').find({ status: 'Approved' }, { frId: 1 }).lean()).map((m) => m.frId))
  const others = await Site.find({ frId: { $ne: frId } }).sort({ siteId: 1 }).lean()
  const b = others.find((s) => !mapped.has(s.frId))!
  const c = others.find((s) => mapped.has(s.frId))!
  siteB = { atmId: b.atmId, siteId: b.siteId, frId: b.frId }
  siteC = { atmId: c.atmId, siteId: c.siteId, frId: c.frId }
  await mapping(mis, adm, frId, 'RPGST1234K', { contactEmail: 'accounts@rp-traders.example' })
  await PayoutBatch.create([batch('BAT-GST-1', MONTH, 'Released'), batch('BAT-GST-2', '2026-05', 'Approved')])
  await PayoutLine.create([line('PL-GST-1', 'BAT-GST-1', MONTH, siteA, 5_000_000), line('PL-GST-2', 'BAT-GST-1', MONTH, siteB, 2_000_000), line('PL-GST-3', 'BAT-GST-1', MONTH, siteA, 10_000), line('PL-GST-4', 'BAT-GST-2', '2026-05', siteC, 3_000_000)])
  await providers.storage.put('gst-test/signed.pdf', Buffer.from('%PDF-1.4 signed copy'), 'application/pdf')
  await StoredFile.create([
    { fileId: 'FIL-GSTSIGNED01', originalName: 'signed.pdf', mimeType: 'application/pdf', size: 10, sha256: 'x', storageKey: 'gst-test/signed.pdf', provider: 'local', uploadedBy: frUserId, uploadedByName: 'Franchise' },
    { fileId: 'FIL-GSTPHOTO001', originalName: 'signed.jpg', mimeType: 'image/jpeg', size: 10, sha256: 'x', storageKey: 'k2', provider: 'local', uploadedBy: frUserId, uploadedByName: 'Franchise' },
  ])
})

let invoiceId: string
describe('monthly task and run', () => {
  it('creates the monthly GST task once', async () => {
    const a = await api().post(`${P}/finance/gst/tasks`).set(auth(fin)).send({ month: MONTH })
    expect(a.body.created).toBe(true)
    expect((await api().post(`${P}/finance/gst/tasks`).set(auth(fin)).send({ month: MONTH })).body.created).toBe(false)
    expect((await Task.findOne({ refId: `GSTTASK-${MONTH}` }).lean())!.status).toBe('Pending')
  })
  it('previews and runs from the Payout module: clean rows → invoices, issues → exception queue', async () => {
    const pv = await api().get(`${P}/finance/gst/payout-preview?month=${MONTH}`).set(auth(mis))
    expect(pv.body.rows).toBe(3)
    expect((await api().post(`${P}/finance/gst/runs`).set(auth(fr)).send({ month: MONTH, source: 'payout' })).status).toBe(403)
    const r = await api().post(`${P}/finance/gst/runs`).set(auth(fin)).send({ month: MONTH, source: 'payout' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ rows: 3, generated: 1, exceptions: 2 })
    invoiceId = r.body.invoiceIds[0]
    const ex = await api().get(`${P}/finance/gst/exceptions?status=Open&month=${MONTH}`).set(auth(mis))
    expect(ex.body.items.flatMap((e: any) => e.issues.map((i: any) => i.kind)).sort()).toEqual(['Duplicate invoice', 'Missing GST mapping'])
    // the run completes the monthly task
    expect((await Task.findOne({ refId: `GSTTASK-${MONTH}` }).lean())!.status).toBe('Completed')
    // re-running skips what was generated and refreshes the open exceptions instead of duplicating them
    const again = await api().post(`${P}/finance/gst/runs`).set(auth(fin)).send({ month: MONTH, source: 'payout' })
    expect(again.body).toMatchObject({ generated: 0, exceptions: 2 })
    expect(again.body.skippedRows[0].reason).toMatch(/Already generated/)
    expect((await api().get(`${P}/finance/gst/exceptions?status=Open&month=${MONTH}`).set(auth(mis))).body.items).toHaveLength(2)
  })
  it('the generated invoice: system-made Draft, billing serial per FY, original PDF, franchise notified', async () => {
    const d = (await inv().findOne({ recordId: invoiceId }).lean())!
    expect(d).toMatchObject({ status: 'Draft', createdBy: 'SYSTEM', atmId: siteA.atmId, frId })
    expect(d.data).toMatchObject({ month: MONTH, fYear: '2026-27', basicAmount: 5_000_000, tds: 100_000, invoiceStatus: 'Pending at Franchise', gstNumber: '09RPGST1234K1Z5', paymentStatus: 'Unpaid' })
    expect(d.data.billingSerial).toMatch(/^DX\/2627\/\d{5}$/)
    expect(d.data.invoiceNumber).toBe(d.data.billingSerial)
    expect(d.ext).toMatchObject({ source: 'Monthly run', payoutLineId: 'PL-GST-1', emailStatus: 'Not sent' })
    const f = await StoredFile.findOne({ fileId: d.ext.original.fileId }).lean()
    expect(f).toMatchObject({ mimeType: 'application/pdf', frId, purpose: 'gst-invoice-original' })
    const bytes = await providers.storage.get(f!.storageKey)
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-')
    expect(await Notification.countDocuments({ refId: invoiceId, userId: frUserId })).toBe(1)
    // billing serial is server-made: it cannot be sent
    expect((await api().patch(`${P}/finance/gst-invoices/${invoiceId}`).set(auth(fin)).send({ billingSerial: 'X' })).body.error.code).toBe('COMPUTED_FIELD')
    // reconciliation is derived, not chosen
    expect((await api().patch(`${P}/finance/gst-invoices/${invoiceId}`).set(auth(fin)).send({ invoiceStatus: 'Reconciled' })).body.error.code).toBe('RECONCILED_IS_DERIVED')
  })
})

describe('franchise: popup + signed copy', () => {
  it('lists the pending invoice for the popup and only for the own franchise', async () => {
    const p = await api().get(`${P}/my/gst/pending`).set(auth(fr))
    expect(p.body.count).toBeGreaterThanOrEqual(1)
    const it0 = p.body.items.find((x: any) => x.recordId === invoiceId)
    expect(it0).toMatchObject({ awaitingSigned: true, source: 'Monthly run' })
    expect(it0.original.fileId).toBeTruthy()
    expect((await api().get(`${P}/my/gst/pending`).set(auth(fin))).status).toBe(403)
    const other = (await inv().findOne({ frId: { $ne: frId } }).lean())!
    expect((await api().get(`${P}/my/gst/invoices/${other.recordId}`).set(auth(fr))).status).toBe(404)
  })
  it('uploads the signed PDF with the billing serial → pending at Finance', async () => {
    expect((await api().post(`${P}/my/gst/invoices/${invoiceId}/signed`).set(auth(fr)).send({ fileId: 'FIL-GSTPHOTO001' })).body.error.code).toBe('PDF_REQUIRED')
    const s = await api().post(`${P}/my/gst/invoices/${invoiceId}/signed`).set(auth(fr)).send({ fileId: 'FIL-GSTSIGNED01', invoiceNumber: 'RP/26-27/007' })
    expect(s.status).toBe(200)
    expect(s.body).toMatchObject({ status: 'Submitted', awaitingSigned: false })
    expect(s.body.data).toMatchObject({ invoiceStatus: 'Pending at Team', invoiceNumber: 'RP/26-27/007' })
    expect(s.body.signed.fileId).toBe('FIL-GSTSIGNED01')
    expect(s.body.data.billingSerial).toMatch(/^DX\//) // system serial kept separately
    expect((await api().post(`${P}/my/gst/invoices/${invoiceId}/signed`).set(auth(fr)).send({ fileId: 'FIL-GSTSIGNED01' })).body.error.code).toBe('INVALID_STATE')
  })
})

describe('two-stage approval + automatic e-mail', () => {
  it('Finance verifies, Admin approves; the invoice e-mail goes out with the signed PDF', async () => {
    expect((await api().post(`${P}/finance/gst-invoices/${invoiceId}/approve`).set(auth(adm)).send({})).body.error.code).toBe('NOT_VERIFIED')
    expect((await api().post(`${P}/finance/gst-invoices/${invoiceId}/verify`).set(auth(fin)).send({})).body.status).toBe('Verified')
    const ap = await api().post(`${P}/finance/gst-invoices/${invoiceId}/approve`).set(auth(adm)).send({})
    expect(ap.status).toBe(200)
    expect(ap.body.data.invoiceStatus).toBe('Approved')
    const d = (await GstDispatch.findOne({ recordId: invoiceId }).lean())!
    expect(d).toMatchObject({ trigger: 'Auto', status: 'Sent', templateCode: 'GST_INVOICE_APPROVED' })
    expect(d.to[0]).toBe('accounts@rp-traders.example') // GST mapping contact e-mail first, then the franchise master e-mail
    expect(d.cc.length).toBeGreaterThan(0) // Finance owner / approver from the workflow hierarchy
    expect(d.attachment).toMatchObject({ fileId: 'FIL-GSTSIGNED01', kind: 'Signed' })
    expect(d.subject).toMatch(new RegExp(`^${siteA.atmId} - GST Invoice - June 2026 - \\d{2}\\.\\d{2}\\.\\d{2}$`))
    expect((await inv().findOne({ recordId: invoiceId }).lean())!.ext).toMatchObject({ emailStatus: 'Sent', emailDispatchId: d.dispatchId })
    expect(await MailMessage.countDocuments({ mailId: d.mailId, folder: 'sent', 'link.refId': invoiceId })).toBe(1)
    expect((await EmailLog.findOne({ emailId: d.emailLogId }).lean())!.status).toBe('Sent')
    if (providers.email instanceof ConsoleEmailProvider) {
      const sent = providers.email.outbox.find((m) => m.subject === d.subject) as any
      expect(sent.attachments).toHaveLength(1)
    }
    const log = await api().get(`${P}/finance/gst/dispatches?recordId=${invoiceId}`).set(auth(mis))
    expect(log.body.items).toHaveLength(1)
  })
  it('duplicate-send control on the manual re-send', async () => {
    expect((await api().post(`${P}/finance/gst/invoices/${invoiceId}/dispatch`).set(auth(mis)).send({ reason: 'Franchise lost it' })).status).toBe(403)
    expect((await api().post(`${P}/finance/gst/invoices/${invoiceId}/dispatch`).set(auth(adm)).send({ reason: 'Franchise lost it' })).body.error.code).toBe('DUPLICATE_SEND')
    await GstDispatch.updateOne({ recordId: invoiceId }, { $set: { sentAt: new Date(Date.now() - 3_600_000) } })
    const r = await api().post(`${P}/finance/gst/invoices/${invoiceId}/dispatch`).set(auth(adm)).send({ reason: 'Franchise lost it' })
    expect(r.body).toMatchObject({ emailStatus: 'Queued', retryCount: 1 })
    expect(await GstDispatch.countDocuments({ recordId: invoiceId })).toBe(2)
  })
})

describe('payments', () => {
  it('partial + multiple payments with UTR; outstanding, status and reconciliation are derived', async () => {
    const net = (await inv().findOne({ recordId: invoiceId }).lean())!.data.netAmount as number
    const p1 = await api().post(`${P}/finance/gst/invoices/${invoiceId}/payments`).set(auth(fin)).send({ amount: 1_000_000, date: '2026-12-01', utr: 'GSTUTR000001' })
    expect(p1.status).toBe(201)
    expect(p1.body.summary).toMatchObject({ paid: 1_000_000, outstanding: net - 1_000_000, status: 'Partially paid', reconciled: false })
    expect((await api().post(`${P}/finance/gst/invoices/${invoiceId}/payments`).set(auth(fin)).send({ amount: 5, date: '2026-12-01', utr: 'GSTUTR000001' })).body.error.code).toBe('DUPLICATE_UTR')
    expect((await api().post(`${P}/finance/gst/invoices/${invoiceId}/payments`).set(auth(fin)).send({ amount: net, date: '2026-12-02', utr: 'GSTUTR000002' })).body.error.code).toBe('OVERPAID')
    const p2 = await api().post(`${P}/finance/gst/invoices/${invoiceId}/payments`).set(auth(fin)).send({ amount: net - 1_000_000, date: '2026-12-02', utr: 'GSTUTR000002' })
    expect(p2.body.summary).toMatchObject({ paid: net, outstanding: 0, status: 'Paid', reconciled: true })
    const rec = (await inv().findOne({ recordId: invoiceId }).lean())!
    expect(rec.data).toMatchObject({ invoiceStatus: 'Reconciled', paymentStatus: 'Paid', paidAmount: net, utrNumber: 'GSTUTR000002' })
    expect(rec.ext.reconciledAt).toBeTruthy()
    // reversal (checker right + reason) re-opens it
    expect((await api().post(`${P}/finance/gst/invoices/${invoiceId}/payments/${p2.body.payment.paymentId}/reverse`).set(auth(mis)).send({ reason: 'Bank returned it' })).status).toBe(403)
    const rv = await api().post(`${P}/finance/gst/invoices/${invoiceId}/payments/${p2.body.payment.paymentId}/reverse`).set(auth(adm)).send({ reason: 'Bank returned it' })
    expect(rv.body.summary).toMatchObject({ status: 'Partially paid', paid: 1_000_000, reconciled: false })
    const list = await api().get(`${P}/finance/gst/payments?paymentStatus=Partially%20paid`).set(auth(mis))
    expect(list.body.items.map((x: any) => x.recordId)).toContain(invoiceId)
    // franchise sees payments read-only
    const mine = await api().get(`${P}/my/gst/invoices/${invoiceId}`).set(auth(fr))
    expect(mine.body.pay).toMatchObject({ status: 'Partially paid', paid: 1_000_000 })
  })
  it('an old single paid amount reads as one payment and is kept when the next one is added', async () => {
    const old = (await inv().findOne({ status: 'Approved', 'ext.payments': { $exists: false }, recordId: { $ne: invoiceId } }).lean())!
    await inv().updateOne({ recordId: old.recordId }, { $set: { 'data.paidAmount': 10_000, 'data.paymentDate': '2026-10-10', 'data.utrNumber': 'OLDUTR00001' } })
    const g = await api().get(`${P}/finance/gst/invoices/${old.recordId}/payments`).set(auth(mis))
    expect(g.body.payments).toEqual([expect.objectContaining({ paymentId: 'PAY-LEGACY', amount: 10_000, utr: 'OLDUTR00001', legacy: true })])
    expect(g.body.summary).toMatchObject({ paid: 10_000, status: 'Partially paid' })
    await api().post(`${P}/finance/gst/invoices/${old.recordId}/payments`).set(auth(fin)).send({ amount: 20_000, date: '2026-12-01', utr: 'NEWUTR00001' })
    const after = (await inv().findOne({ recordId: old.recordId }).lean())!
    expect(after.ext.payments.map((p: any) => p.paymentId)[0]).toBe('PAY-LEGACY')
    expect(after.data.paidAmount).toBe(30_000)
  })
})

describe('exception queue', () => {
  it('recheck after fixing the mapping, override blocked for a duplicate, dismiss with reason', async () => {
    const open = (await api().get(`${P}/finance/gst/exceptions?status=Open&month=${MONTH}`).set(auth(mis))).body.items
    const missing = open.find((e: any) => e.issues.some((i: any) => i.kind === 'Missing GST mapping'))
    const dup = open.find((e: any) => e.issues.some((i: any) => i.kind === 'Duplicate invoice'))
    const still = await api().post(`${P}/finance/gst/exceptions/${missing.excId}/resolve`).set(auth(fin)).send({ action: 'recheck', reason: 'Checking again' })
    expect(still.body.exception.status).toBe('Open')
    await mapping(mis, adm, siteB.frId, 'BBGST5678Q')
    const ok = await api().post(`${P}/finance/gst/exceptions/${missing.excId}/resolve`).set(auth(fin)).send({ action: 'recheck', reason: 'Mapping approved now' })
    expect(ok.body.exception).toMatchObject({ status: 'Resolved' })
    expect(ok.body.invoice).toMatchObject({ atmId: siteB.atmId, status: 'Draft' })
    expect((await api().post(`${P}/finance/gst/exceptions/${dup.excId}/resolve`).set(auth(fin)).send({ action: 'override', reason: 'Need it anyway' })).body.error.code).toBe('OVERRIDE_BLOCKED')
    expect((await api().post(`${P}/finance/gst/exceptions/${dup.excId}/resolve`).set(auth(mis)).send({ action: 'dismiss', reason: 'Second payout line' })).status).toBe(403)
    expect((await api().post(`${P}/finance/gst/exceptions/${dup.excId}/resolve`).set(auth(fin)).send({ action: 'dismiss', reason: 'x' })).status).toBe(400)
    const dis = await api().post(`${P}/finance/gst/exceptions/${dup.excId}/resolve`).set(auth(fin)).send({ action: 'dismiss', reason: 'Second payout line is an arrear' })
    expect(dis.body.exception).toMatchObject({ status: 'Dismissed', resolution: { action: 'dismiss', reason: 'Second payout line is an arrear' } })
  })
  it('uploaded payout file is matched to the Payout records (amount mismatch, unmapped site) and can be overridden', async () => {
    const csv = `ATM ID,Franchise ID,Month,Amount\n${siteC.atmId},${siteC.frId},2026-05,"25,000.00"\nNOSUCH01,,2026-05,100\n`
    const r = await api().post(`${P}/finance/gst/runs`).set(auth(fin)).send({ month: '2026-05', source: 'upload', csv })
    expect(r.body).toMatchObject({ rows: 2, generated: 0, exceptions: 2 })
    const ex = (await api().get(`${P}/finance/gst/exceptions?runId=${r.body.runId}`).set(auth(mis))).body.items
    const amt = ex.find((e: any) => e.atmId === siteC.atmId)
    expect(amt.issues.map((i: any) => i.kind)).toEqual(['Amount mismatch'])
    const bad = ex.find((e: any) => e.atmId === 'NOSUCH01')
    expect(bad.issues.map((i: any) => i.kind)).toContain('Unmapped site')
    const ov = await api().post(`${P}/finance/gst/exceptions/${amt.excId}/resolve`).set(auth(fin)).send({ action: 'override', reason: 'Payout record is the approved basis', basicAmount: 3_000_000 })
    expect(ov.body.exception.status).toBe('Overridden')
    expect(ov.body.invoice.data.basicAmount).toBe(3_000_000)
    expect((await api().post(`${P}/finance/gst/exceptions/${bad.excId}/resolve`).set(auth(fin)).send({ action: 'override', reason: 'Try anyway' })).body.error.code).toBe('OVERRIDE_BLOCKED')
  })
})

describe('summary + export', () => {
  it('summary KPIs and CSV / XLSX export', async () => {
    const s = await api().get(`${P}/finance/gst/summary`).set(auth(mis))
    expect(s.body).toMatchObject({ pendingAtFranchise: expect.any(Number), pendingAtAdmin: expect.any(Number), openExceptions: 1 })
    expect(s.body.partiallyPaid).toBeGreaterThanOrEqual(2)
    const c = await api().get(`${P}/finance/gst/export?format=csv&month=${MONTH}`).set(auth(mis))
    expect(c.status).toBe(200)
    expect(c.headers['content-type']).toMatch(/text\/csv/)
    expect(c.text).toContain('Billing serial (system)')
    expect(c.text).toContain(invoiceId)
    const x = await api().get(`${P}/finance/gst/export?format=xlsx`).set(auth(mis)).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = []
      res.on('data', (d: Buffer) => chunks.push(d))
      res.on('end', () => cb(null, Buffer.concat(chunks)))
    })
    expect(x.status).toBe(200)
    expect((x.body as Buffer).subarray(0, 2).toString()).toBe('PK')
  })
})
