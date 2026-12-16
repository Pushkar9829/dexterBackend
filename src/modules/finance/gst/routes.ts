// GST engine routes.
//   Staff (/finance/gst/*, module rights 'Finance'; Franchisee blocked at the mount):
//     GET  /summary                         KPIs (invoice / approval / payment / e-mail states, open exceptions)
//     GET  /payout-preview?month            approved payout lines available for the month (Payout module)
//     GET  /runs · GET /runs/:runId · POST /runs   monthly run (fetch from Payout or upload the payout file)
//     POST /tasks                           create the monthly GST task now (idempotent)
//     GET  /exceptions · POST /exceptions/:excId/resolve   exception queue (recheck / override / dismiss + reason)
//     GET  /payments                        approved invoices with paid / outstanding (payment & reconciliation view)
//     GET  /invoices/:id/payments · POST /invoices/:id/payments · POST /invoices/:id/payments/:paymentId/reverse
//     POST /invoices/:id/original           regenerate the ORIGINAL system PDF (before approval)
//     GET  /dispatches · POST /invoices/:id/dispatch   e-mail dispatch log / manual re-send
//     GET  /export?format=csv|xlsx          GST list export
//   Franchise (/my/gst/*, the /my router admits Franchisee users only; own franchise only):
//     GET  /pending                         invoices waiting for the signed copy (app popup)
//     GET  /invoices · GET /invoices/:id
//     POST /invoices/:id/signed             upload the signed + stamped copy against the ERP invoice (→ Finance queue)
import { moduleRight } from '../../access/enforce.js'
import { Router, type Request } from 'express'
import { z } from 'zod'
import { sess, withTransaction } from '../../../db/transaction.js'
import { badRequest, conflict, forbidden, notFound } from '../../../lib/errors.js'
import { paginationQuery } from '../../../lib/pagination.js'
import { validate } from '../../../lib/validate.js'
import { requireRight } from '../../../middleware/rbac.js'
import { audit } from '../../audit/service.js'
import { StoredFile } from '../../files/model.js'
import { bindFiles } from '../../files/access.js'
import { trail, zDate, zMonth, zPaise } from '../../payout/common.js'
import { financeModel } from '../engine.js'
import { zUtr } from '../shared.js'
import { GstDispatch, resend } from './dispatch.js'
import { exportRows, toCsv, toXlsx } from './export.js'
import { gstInvoices } from './index.js'
import { EXC_STATUSES, GstException, GstRun, ensureMonthlyTask, payoutRowsFor, resolveException, runMonth, type RunRow } from './monthly.js'
import { PAYMENT_STATUSES, addPayment, paymentsOf, summarize, voidPayment } from './payments.js'
import { storeInvoicePdf } from './pdf.js'

const inv = () => financeModel<Record<string, any>>('gst-invoices')
const V = requireRight('Finance', 'View')
const C = requireRight('Finance', 'Create')
const E = requireRight('Finance', 'Edit')
const A = requireRight('Finance', 'Approve')
const reason = z.string().trim().min(5, 'Give the reason (at least 5 characters)').max(500)
const strip = (d: any) => (d ? { ...d, _id: undefined } : d)
const withPay = (r: any) => ({ ...strip(r), trail: undefined, versions: undefined, payments: paymentsOf(r), pay: summarize(r) })

export function gstStaffRouter() {
  const r = Router()

  r.get('/summary', V, validate({ query: z.object({ fYear: z.string().optional(), month: z.string().optional() }) }), async (req, res) => {
    const q: Record<string, unknown> = {}
    if (req.valid.query.fYear) q['data.fYear'] = req.valid.query.fYear
    if (req.valid.query.month) q['data.month'] = req.valid.query.month
    const m = inv()
    const count = (extra: Record<string, unknown>) => m.countDocuments({ ...q, ...extra })
    const approved = await m.find({ ...q, status: 'Approved' }, { data: 1, ext: 1 }).lean()
    const sums = approved.map((x) => summarize(x))
    res.json({
      total: await count({}),
      pendingAtFranchise: await count({ 'data.invoiceStatus': 'Pending at Franchise', status: { $in: ['Draft', 'Rejected'] } }),
      pendingAtFinance: await count({ status: 'Submitted' }),
      pendingAtAdmin: await count({ status: 'Verified' }),
      approved: approved.length,
      rejected: await count({ status: 'Rejected' }),
      emailSent: await count({ 'ext.emailStatus': 'Sent' }),
      emailFailed: await count({ 'ext.emailStatus': 'Failed' }),
      unpaid: sums.filter((s) => s.status === 'Unpaid').length,
      partiallyPaid: sums.filter((s) => s.status === 'Partially paid').length,
      paid: sums.filter((s) => s.status === 'Paid').length,
      reconciled: await count({ 'data.invoiceStatus': 'Reconciled' }),
      outstanding: sums.reduce((a, s) => a + s.outstanding, 0),
      openExceptions: await GstException.countDocuments({ status: 'Open', ...(req.valid.query.month ? { month: req.valid.query.month } : {}) }),
    })
  })

  r.get('/payout-preview', V, validate({ query: z.object({ month: zMonth }) }), async (req, res) => {
    const rows = await payoutRowsFor(req.valid.query.month)
    res.json({ month: req.valid.query.month, rows: rows.length, amount: rows.reduce((a, x) => a + (x.amount ?? 0), 0), franchises: new Set(rows.map((x) => x.frId)).size })
  })

  r.get('/runs', V, validate({ query: paginationQuery.extend({ month: z.string().optional() }) }), async (req, res) => {
    const items = await GstRun.find(req.valid.query.month ? { month: req.valid.query.month } : {}).sort({ createdAt: -1 }).limit(100).lean()
    res.json({ items: items.map((x) => strip(x)) })
  })
  r.get('/runs/:runId', V, async (req, res) => {
    const run = await GstRun.findOne({ runId: String(req.params.runId) }).lean()
    if (!run) throw notFound('GST run')
    const exceptions = await GstException.find({ runId: run.runId }).sort({ excId: 1 }).lean()
    res.json({ ...strip(run), exceptionsList: exceptions.map(strip) })
  })
  const rowZ = z.object({ atmId: z.string().trim().min(3).max(20), frId: z.string().max(40).optional(), pan: z.string().max(10).optional(), gstin: z.string().max(15).optional(), month: zMonth.optional(), amount: z.number().int().optional(), tds: zPaise.optional() })
  r.post('/runs', C, validate({ body: z.object({ month: zMonth, source: z.enum(['payout', 'upload']), csv: z.string().max(5_000_000).optional(), rows: z.array(rowZ).max(5000).optional(), payoutFileId: z.string().max(40).optional(), statementFileId: z.string().max(40).optional() }) }), async (req, res) => {
    const b = req.valid.body
    res.status(201).json(strip(await runMonth({ ...b, rows: (b.rows as Partial<RunRow>[] | undefined)?.map((x) => ({ ...x, atmId: x.atmId ?? '', month: x.month ?? b.month })) })))
  })
  r.post('/tasks', C, validate({ body: z.object({ month: zMonth.optional() }) }), async (req, res) => {
    res.json(await ensureMonthlyTask(req.valid.body.month))
  })

  r.get('/exceptions', V, validate({ query: z.object({ status: z.enum(EXC_STATUSES).optional(), month: z.string().optional(), runId: z.string().optional(), q: z.string().max(60).optional() }) }), async (req, res) => {
    const f: Record<string, unknown> = {}
    const q = req.valid.query
    if (q.status) f.status = q.status
    if (q.month) f.month = q.month
    if (q.runId) f.runId = q.runId
    if (q.q) f.$or = [{ atmId: q.q.toUpperCase() }, { frId: q.q }, { excId: q.q.toUpperCase() }]
    const items = await GstException.find(f).sort({ createdAt: -1 }).limit(500).lean()
    const counts = Object.fromEntries(await Promise.all(EXC_STATUSES.map(async (s) => [s, await GstException.countDocuments({ ...f, status: s })] as const)))
    res.json({ items: items.map(strip), counts })
  })
  r.post('/exceptions/:excId/resolve', E, validate({ body: z.object({ action: z.enum(['recheck', 'override', 'dismiss']), reason, basicAmount: zPaise.optional() }) }), async (req, res) => {
    const b = req.valid.body
    // overriding a failed check or closing an exception without an invoice is a checker decision
    if (b.action !== 'recheck' && !(await moduleRight(req.auth!, 'Finance', 'Approve'))) throw forbidden(`Your role (${req.auth!.role}) cannot override or dismiss GST exceptions.`, 'FORBIDDEN', { module: 'Finance', action: 'Approve' })
    if (b.basicAmount !== undefined && b.action !== 'override') throw badRequest('A corrected amount is given only with an override', undefined, 'INVALID_INPUT')
    res.json(await resolveException(String(req.params.excId), b))
  })

  r.get('/payments', V, validate({ query: z.object({ month: z.string().optional(), fYear: z.string().optional(), paymentStatus: z.enum(PAYMENT_STATUSES).optional(), q: z.string().max(60).optional() }) }), async (req, res) => {
    const q = req.valid.query
    const f: Record<string, unknown> = { status: 'Approved' }
    if (q.month) f['data.month'] = q.month
    if (q.fYear) f['data.fYear'] = q.fYear
    if (q.q) f.$or = [{ recordId: q.q.toUpperCase() }, { atmId: q.q.toUpperCase() }, { 'data.invoiceNumber': q.q }, { frId: q.q }]
    const rows = (await inv().find(f, { trail: 0, versions: 0 }).sort({ 'data.month': -1, recordId: -1 }).limit(1000).lean()).map(withPay)
    const items = q.paymentStatus ? rows.filter((x) => x.pay.status === q.paymentStatus) : rows
    res.json({ items, totals: { net: items.reduce((a, x) => a + x.pay.net, 0), paid: items.reduce((a, x) => a + x.pay.paid, 0), outstanding: items.reduce((a, x) => a + x.pay.outstanding, 0) } })
  })
  r.get('/invoices/:id/payments', V, async (req, res) => {
    const d = await inv().findOne({ recordId: String(req.params.id) }, { data: 1, ext: 1, recordId: 1, status: 1 }).lean()
    if (!d) throw notFound('GST invoice')
    res.json({ recordId: d.recordId, status: d.status, payments: paymentsOf(d), summary: summarize(d) })
  })
  r.post('/invoices/:id/payments', E, validate({ body: z.object({ amount: zPaise, date: zDate, utr: zUtr, proofFileId: z.string().max(40).optional(), note: z.string().trim().max(300).optional() }) }), async (req, res) => {
    res.status(201).json(await addPayment(String(req.params.id), req.valid.body))
  })
  r.post('/invoices/:id/payments/:paymentId/reverse', A, validate({ body: z.object({ reason }) }), async (req, res) => {
    res.json(await voidPayment(String(req.params.id), String(req.params.paymentId), req.valid.body.reason))
  })

  r.post('/invoices/:id/original', E, async (req, res) => {
    const out = await withTransaction(async () => {
      const doc = await inv().findOne({ recordId: String(req.params.id) }, null, sess())
      if (!doc) throw notFound('GST invoice')
      if (!['Draft', 'Rejected'].includes(doc.status)) throw conflict('The original PDF is regenerated only before the invoice is submitted', 'INVALID_STATE')
      const f = await storeInvoicePdf(doc.toObject(), 'ORIGINAL')
      doc.ext = { ...(doc.ext ?? {}), original: { fileId: f.fileId, name: f.name, version: doc.version, at: new Date() } }
      doc.markModified('ext')
      doc.trail.push(trail('Original invoice PDF generated'))
      await doc.save(sess())
      return doc.ext.original
    })
    res.json(out)
  })

  r.get('/dispatches', V, validate({ query: z.object({ recordId: z.string().optional(), status: z.enum(['Queued', 'Sent', 'Failed']).optional(), month: z.string().optional() }) }), async (req, res) => {
    const q = req.valid.query
    const f: Record<string, unknown> = {}
    if (q.recordId) f.recordId = q.recordId
    if (q.status) f.status = q.status
    if (q.month) f.month = q.month
    const items = await GstDispatch.find(f, { body: 0 }).sort({ createdAt: -1 }).limit(500).lean()
    res.json({ items: items.map(strip) })
  })
  r.post('/invoices/:id/dispatch', A, validate({ body: z.object({ reason }) }), async (req, res) => {
    res.json(await resend(String(req.params.id), req.valid.body.reason))
  })

  r.get('/export', V, validate({ query: z.object({ format: z.enum(['csv', 'xlsx']).default('csv'), fYear: z.string().optional(), month: z.string().optional(), status: z.string().optional(), invoiceStatus: z.string().optional(), paymentStatus: z.string().optional(), atmId: z.string().optional() }) }), async (req, res) => {
    const { format, ...f } = req.valid.query
    const t = await exportRows(f)
    const name = `gst-invoices${f.month ? `-${f.month}` : f.fYear ? `-${f.fYear}` : ''}`
    await audit({ entity: 'Finance:gst-invoices', ref: 'export', action: `GST invoices exported (${format.toUpperCase()})`, detail: `${t.rows.length} row(s)` })
    if (format === 'xlsx') {
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      res.setHeader('Content-Disposition', `attachment; filename="${name}.xlsx"`)
      return res.send(await toXlsx(t))
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`)
    res.send(toCsv(t))
  })
  return r
}

// ── franchise side ───────────────────────────────────────────────────────
const frOf = (req: Request) => {
  const fr = req.auth!.franchiseId
  if (!fr) throw forbidden('Your account is not linked to a franchise', 'NO_FRANCHISE')
  return fr
}
/** What the franchise sees: no staff-only trail / versions / overrides; payments read-only. */
const frView = (d: any) => ({
  recordId: d.recordId, status: d.status, siteId: d.siteId, atmId: d.atmId, version: d.version, rejectReason: d.rejectReason, approvedAt: d.approvedAt, createdAt: d.createdAt, updatedAt: d.updatedAt, data: d.data,
  original: d.ext?.original ?? null, signed: d.ext?.signed ?? null, emailStatus: d.ext?.emailStatus ?? 'Not sent', irn: d.ext?.irn, irnStatus: d.ext?.irnStatus, source: d.ext?.source ?? 'Manual',
  pay: summarize(d), payments: paymentsOf(d).filter((p) => !p.voided).map((p) => ({ paymentId: p.paymentId, amount: p.amount, date: p.date, utr: p.utr })),
  /** the franchise may upload the signed copy */
  awaitingSigned: ['Draft', 'Rejected'].includes(d.status),
})
const PENDING = { 'data.invoiceStatus': 'Pending at Franchise', status: { $in: ['Draft', 'Rejected'] } }

export function gstFranchiseRouter() {
  const r = Router()
  r.get('/pending', async (req, res) => {
    const items = await inv().find({ frId: frOf(req), $or: [PENDING, { status: 'Rejected', 'ext.signed': { $exists: true } }] }, { trail: 0, versions: 0 }).sort({ 'data.month': -1 }).limit(50).lean()
    res.json({ count: items.length, items: items.map(frView) })
  })
  r.get('/invoices', validate({ query: z.object({ month: z.string().optional(), atmId: z.string().optional() }) }), async (req, res) => {
    const f: Record<string, unknown> = { frId: frOf(req) }
    if (req.valid.query.month) f['data.month'] = req.valid.query.month
    if (req.valid.query.atmId) f.atmId = req.valid.query.atmId.toUpperCase()
    const items = await inv().find(f, { trail: 0, versions: 0 }).sort({ 'data.month': -1, recordId: -1 }).limit(200).lean()
    res.json({ items: items.map(frView) })
  })
  r.get('/invoices/:id', async (req, res) => {
    const d = await inv().findOne({ recordId: String(req.params.id), frId: frOf(req) }, { versions: 0 }).lean()
    if (!d) throw notFound('GST invoice')
    res.json({ ...frView(d), history: (d.trail ?? []).map((t: any) => ({ at: t.at, action: t.action, note: t.note })) })
  })
  r.post('/invoices/:id/signed', validate({ body: z.object({ fileId: z.string().max(40), invoiceNumber: z.string().trim().min(1).max(16).regex(/^[A-Za-z0-9/-]+$/, 'Billing serial: letters, digits, / and - (max 16, GST rule)').optional() }).strict() }), async (req, res) => {
    const frId = frOf(req)
    const id = String(req.params.id)
    const { fileId, invoiceNumber } = req.valid.body
    const out = await withTransaction(async () => {
      const doc = await inv().findOne({ recordId: id, frId }, null, sess())
      if (!doc) throw notFound('GST invoice')
      if (!['Draft', 'Rejected'].includes(doc.status)) throw conflict(`GST invoice ${id} is ${doc.status} — the signed copy can no longer be changed`, 'INVALID_STATE')
      const f = await StoredFile.findOne({ fileId, $or: [{ uploadedBy: req.auth!.userId }, { frId }] }, { fileId: 1, mimeType: 1, originalName: 1 }, sess()).lean()
      if (!f) throw badRequest(`Unknown file id ${fileId} — upload via /files first`, undefined, 'UNKNOWN_FILE')
      if (f.mimeType !== 'application/pdf') throw badRequest('The signed copy must be a PDF', undefined, 'PDF_REQUIRED')
      await StoredFile.updateOne({ fileId }, { $set: { frId, purpose: 'gst-invoice-signed', ref: id } }, sess())
      await bindFiles([fileId], 'FinanceRecord', id)
      // billing serial (invoice number) on the signed bill + back to the Finance queue
      await gstInvoices.update(id, { invoiceStatus: 'Pending at Team', ...(invoiceNumber ? { invoiceNumber } : {}) } as any)
      const fresh = await inv().findOne({ recordId: id }, null, sess())
      fresh!.ext = { ...(fresh!.ext ?? {}), signed: { fileId, name: f.originalName, at: new Date(), by: req.auth!.userId, version: fresh!.version, billingSerial: fresh!.data.invoiceNumber } }
      fresh!.markModified('ext')
      fresh!.trail.push(trail('Signed and stamped copy uploaded by the franchise', invoiceNumber ? `Billing serial ${invoiceNumber}` : undefined))
      await fresh!.save(sess())
      await audit({ entity: 'Finance:gst-invoices', ref: id, action: 'Signed GST invoice uploaded', detail: fileId })
      await gstInvoices.submit(id)
      return inv().findOne({ recordId: id }, { trail: 0, versions: 0 }, sess()).lean()
    })
    res.json(frView(out))
  })
  return r
}
