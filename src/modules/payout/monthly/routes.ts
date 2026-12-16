import { Router, type Request, type Response, type NextFunction } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { env } from '../../../config/env.js'
import { badRequest, forbidden, notFound } from '../../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../../lib/pagination.js'
import { validate } from '../../../lib/validate.js'
import { scopeFilter } from '../../../middleware/rbac.js'
import { canApprove, canCreate, canEdit, canView, zMonth, zPaise, zPct } from '../common.js'
import { DEDUCTION_LABELS } from '../plans/calc.js'
import { toCsv } from './csv.js'
import { BATCH_STATUSES, BATCH_TYPES, PayoutBatch, PayoutLine, effNet } from './model.js'
import * as svc from './service.js'
import { chainGuard, chainSignoff, pendingBody } from '../../access/chains.js'

// RBAC phase 5: approval chain of a payout batch (legacy guards unchanged in legacy / shadow mode)
const CH = 'finance.payouts.batch'

const reason = z.object({ reason: z.string().trim().min(3).max(500) })
const count = z.number().int().min(0)
const txn = z.object({ cash: count, nonCash: count, postCash: count, postNonCash: count, deposit: count }).partial()
const ded = z.object({ fixedFee: zPaise, negativeFixedFee: zPaise, iciciSr: zPaise, ntPenalty: zPaise, alf: zPaise, recovery: zPaise, waiver: zPaise, additionalRecovery: zPaise, credit: zPaise }).partial()
const hideContent = (b: any) => (b ? { ...b, _id: undefined, releases: (b.releases ?? []).map((r: any) => ({ ...r, content: undefined })) } : b)

export const monthlyRouter = Router()
monthlyRouter.get('/', canView, validate({ query: paginationQuery.extend({ month: zMonth.optional(), status: z.enum(BATCH_STATUSES).optional(), type: z.enum(BATCH_TYPES).optional(), vertical: z.enum(['Franchise Model', 'Business Model']).optional(), fy: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  const page = await paginate(PayoutBatch, { ...pickFilters(q, ['month', 'status', 'type', 'vertical', 'fy']), ...textFilter(q.q, ['name', 'batchId']) }, q, { defaultSort: '-createdAt', projection: { trail: 0 } })
  res.json({ ...page, items: page.items.map(hideContent) })
})
monthlyRouter.post('/', canCreate, validate({ body: z.object({ name: z.string().trim().regex(/^[A-Za-z0-9_-]{3,60}$/, 'Batch name: letters, digits, _ and - (3-60)'), month: zMonth, type: z.enum(BATCH_TYPES), vertical: z.enum(['Franchise Model', 'Business Model']).default('Franchise Model'), siteCategory: z.string().max(80).optional() }) }), async (req, res) => {
  res.status(201).json(hideContent(await svc.createBatch(req.valid.body)))
})
monthlyRouter.get('/:batchId', canView, async (req, res) => {
  const b = await PayoutBatch.findOne({ batchId: String(req.params.batchId) }).lean()
  if (!b) throw notFound('Payout batch')
  res.json(hideContent(b))
})
monthlyRouter.get('/:batchId/lines', canView, validate({ query: paginationQuery.extend({ pay: z.string().optional(), utrStatus: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(PayoutLine, { batchId: String(req.params.batchId), ...pickFilters(q, ['pay', 'utrStatus']), ...textFilter(q.q, ['atmId', 'siteId', 'frName', 'frId']) }, q, { defaultSort: 'atmId' }))
})
monthlyRouter.post('/:batchId/upload', canCreate, validate({ body: z.object({ fileName: z.string().trim().min(1).max(200), fileType: z.string().max(60).optional(), csv: z.string().max(5_000_000).optional(), xlsxBase64: z.string().max(5_000_000).optional(), rows: z.array(z.record(z.union([z.string(), z.number()]))).max(20000).optional() }) }), async (req, res) => {
  const { xlsxBase64, ...body } = req.valid.body
  res.json(await svc.uploadFile(String(req.params.batchId), { ...body, xlsx: xlsxBase64 ? Buffer.from(xlsxBase64, 'base64') : undefined }))
})
/** Same as /upload but multipart (field "file"): .csv, .xlsx or .json (array of row objects). */
const payoutFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.UPLOAD_MAX_MB * 1024 * 1024, files: 1, fields: 5 },
  fileFilter: (_req, file, cb) => (/\.(csv|xlsx|json)$/i.test(file.originalname) ? cb(null, true) : cb(badRequest('Only CSV, XLSX or JSON payout files can be uploaded', { allowed: ['csv', 'xlsx', 'json'] }, 'FILE_TYPE_NOT_ALLOWED'))),
})
monthlyRouter.post('/:batchId/upload-file', canCreate, payoutFile.single('file'), async (req, res) => {
  const f = req.file
  if (!f) throw badRequest('Attach the payout file in the "file" field', undefined, 'FILE_REQUIRED')
  const fileName = f.originalname.replace(/[^\w.\- ()]/g, '_').slice(0, 200)
  const ext = fileName.split('.').pop()!.toLowerCase()
  let input: svc.UploadInput
  if (ext === 'xlsx') input = { fileName, fileType: 'XLSX', xlsx: f.buffer }
  else if (ext === 'csv') input = { fileName, fileType: 'CSV', csv: f.buffer.toString('utf8') }
  else {
    let rows: unknown
    try {
      rows = JSON.parse(f.buffer.toString('utf8'))
    } catch {
      throw badRequest('The JSON file could not be parsed', undefined, 'FILE_UNREADABLE')
    }
    const parsed = z.array(z.record(z.union([z.string(), z.number()]))).min(1).max(20000).safeParse(rows)
    if (!parsed.success) throw badRequest('The JSON file must be an array of row objects', undefined, 'FILE_UNREADABLE')
    input = { fileName, fileType: 'JSON', rows: parsed.data }
  }
  res.json(await svc.uploadFile(String(req.params.batchId), input))
})
monthlyRouter.put('/:batchId/lines', canEdit, validate({ body: z.object({ atmId: z.string().trim().min(3).max(20), txn, ded: ded.optional(), taxPct: zPct(30), remarks: z.string().max(250).optional() }) }), async (req, res) => {
  res.json(await svc.upsertManualLine(String(req.params.batchId), req.valid.body))
})
monthlyRouter.delete('/:batchId/lines/:lineId', canEdit, async (req, res) => {
  await svc.deleteLine(String(req.params.batchId), String(req.params.lineId))
  res.status(204).end()
})
monthlyRouter.post('/:batchId/recalculate', canEdit, async (req, res) => {
  res.json(await svc.recalculate(String(req.params.batchId)))
})
monthlyRouter.get('/:batchId/reconciliation', canView, async (req, res) => {
  res.json(await svc.reconciliation(String(req.params.batchId)))
})
monthlyRouter.post('/:batchId/resolutions', canEdit, validate({ body: z.object({ atmId: z.string().min(3).max(20), accepted: z.enum(['Auto', 'Manual', 'File-Based', 'Custom']), amount: z.number().int().optional(), reason: z.string().trim().min(3).max(250) }) }), async (req, res) => {
  res.json(hideContent(await svc.resolveMismatch(String(req.params.batchId), req.valid.body)))
})
monthlyRouter.post('/:batchId/resolutions/:atmId/reopen', canEdit, validate({ body: reason }), async (req, res) => {
  res.json(hideContent(await svc.reopenResolution(String(req.params.batchId), String(req.params.atmId), req.valid.body.reason)))
})
monthlyRouter.post('/:batchId/lines/:lineId/hold', canEdit, validate({ body: reason }), async (req, res) => {
  res.json(await svc.holdLine(String(req.params.batchId), String(req.params.lineId), req.valid.body.reason))
})
monthlyRouter.post('/:batchId/lines/:lineId/unhold', canApprove, validate({ body: z.object({ note: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(await svc.unholdLine(String(req.params.batchId), String(req.params.lineId), req.valid.body.note))
})
monthlyRouter.post('/:batchId/submit', chainGuard(CH, 'Submit', canEdit), async (req, res) => {
  res.json(hideContent(await svc.submitBatch(String(req.params.batchId))))
})
monthlyRouter.post('/:batchId/approve', chainGuard(CH, 'Approve', canApprove), validate({ body: z.object({ note: z.string().max(300).optional() }) }), async (req, res) => {
  const b = await PayoutBatch.findOne({ batchId: String(req.params.batchId) }, { batchId: 1, status: 1, maker: 1, submittedBy: 1, updatedAt: 1 }).lean()
  if (b && b.status !== 'Approved') {
    const so = await chainSignoff(req.auth, CH, 'Approve', { id: b.batchId, actors: [b.maker, b.submittedBy], round: `${b.status}|${b.submittedBy ?? ''}` })
    if (!so.proceed) return void res.status(202).json(pendingBody(so))
  }
  res.json(hideContent(await svc.approveBatch(String(req.params.batchId), req.valid.body.note)))
})
monthlyRouter.post('/:batchId/reject', chainGuard(CH, 'Approve', canApprove), validate({ body: reason }), async (req, res) => {
  res.json(hideContent(await svc.rejectBatch(String(req.params.batchId), req.valid.body.reason)))
})
monthlyRouter.post('/:batchId/hold', canEdit, validate({ body: reason }), async (req, res) => {
  res.json(hideContent(await svc.holdBatch(String(req.params.batchId), req.valid.body.reason)))
})
monthlyRouter.post('/:batchId/unhold', canApprove, async (req, res) => {
  res.json(hideContent(await svc.unholdBatch(String(req.params.batchId))))
})
monthlyRouter.post('/:batchId/lines/:lineId/adjustments', canApprove, validate({ body: z.object({ after: z.number().int().min(0, 'An adjustment cannot make the net payout negative'), reason: z.string().trim().min(5).max(250), kind: z.enum(['Adjustment', 'Reversal']).optional() }) }), async (req, res) => {
  res.status(201).json(await svc.addAdjustment(String(req.params.batchId), String(req.params.lineId), req.valid.body))
})
monthlyRouter.post('/:batchId/lines/:lineId/adjustments/:adjId/decision', canApprove, validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), remark: z.string().trim().max(300).optional() }) }), async (req, res) => {
  res.json(await svc.decideAdjustment(String(req.params.batchId), String(req.params.lineId), String(req.params.adjId), req.valid.body.decision, req.valid.body.remark))
})
monthlyRouter.post('/:batchId/lines/:lineId/failure/confirm', canApprove, validate({ body: reason }), async (req, res) => {
  res.json(await svc.confirmLineFailure(String(req.params.batchId), String(req.params.lineId), req.valid.body.reason))
})
monthlyRouter.post('/:batchId/release', chainGuard(CH, 'Release', canApprove), validate({ body: z.object({ paymentMode: z.enum(['NEFT', 'RTGS', 'IMPS']).default('NEFT'), debitAccount: z.string().trim().min(5).max(80), valueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }) }), async (req, res) => {
  res.json(await svc.releaseBatch(String(req.params.batchId), req.valid.body))
})
/** The NEFT bulk file of a release (latest by default). */
monthlyRouter.get('/:batchId/releases/:releaseId/file', canView, async (req, res) => {
  const b = await PayoutBatch.findOne({ batchId: String(req.params.batchId) }).lean()
  const rel = b?.releases?.find((r) => r.releaseId === String(req.params.releaseId))
  if (!rel) throw notFound('Release')
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${rel.fileName}"`)
  res.send(rel.content)
})
monthlyRouter.post('/:batchId/bank-status/sync', canEdit, async (req, res) => {
  res.json(await svc.syncBankStatus(String(req.params.batchId)))
})
/** Bank status callback (provider webhook shape; dev: posted by a payout user). */
monthlyRouter.post('/:batchId/bank-status', canApprove, validate({ body: z.object({ results: z.array(z.object({ ref: z.string(), status: z.enum(['Credited', 'Failed', 'Pending']), utr: z.string().optional(), reason: z.string().max(200).optional(), at: z.string().optional() })).min(1).max(20000) }) }), async (req, res) => {
  res.json(await svc.applyBankStatus(String(req.params.batchId), req.valid.body.results, 'manual'))
})
monthlyRouter.get('/:batchId/export.csv', canView, async (req, res) => {
  const b = await PayoutBatch.findOne({ batchId: String(req.params.batchId) }).lean()
  if (!b) throw notFound('Payout batch')
  const lines = await PayoutLine.find({ batchId: b.batchId }).sort({ atmId: 1 }).lean()
  const r2 = (p: number) => (p / 100).toFixed(2)
  const dk = Object.keys(DEDUCTION_LABELS) as (keyof typeof DEDUCTION_LABELS)[]
  const headers = ['Month', 'ATM ID', 'Site ID', 'Franchisee Name', 'Master Franchisee', 'Super MF', 'City', 'State', 'Plan', 'Cash', 'Non Cash', 'Post Cash', 'Post Non Cash', 'Deposit', 'MF Revenue', 'Franchisee Gross Revenue', ...dk.map((k) => DEDUCTION_LABELS[k]), 'Net Franchisee', 'FR Payout without TDS', 'TDS/GST %', 'TDS / GST Amount', 'Net Payout', 'Adjustments', 'Net after Adjustments', 'Payment Status', 'UTR Status', 'UTR', 'Paid Date', 'Remarks']
  const rows = lines.map((l) => [l.month, l.atmId, l.siteId, l.frName, l.mfName, l.smfName, l.city, l.state, l.planCode ? `${l.planCode} v${l.planVersion}` : '', l.txn.cash, l.txn.nonCash, l.txn.postCash, l.txn.postNonCash, l.txn.deposit, r2(l.mfRevenue), r2(l.gross), ...dk.map((k) => r2(l.ded[k] ?? 0)), r2(l.netFranchisee), r2(l.withoutTds), `${l.taxPct}%`, r2(l.taxAmt), r2(l.net), r2(l.adjTotal ?? 0), r2(effNet(l)), l.pay, l.utrStatus, l.utr ?? '', l.paidDate ?? '', l.remarks ?? ''])
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${b.name}_lines.csv"`)
  res.send(toCsv(headers, rows))
})

export const historyRouter = Router()
historyRouter.get('/', canView, validate({ query: z.object({ atmId: z.string().optional(), frId: z.string().optional(), fromMonth: zMonth.optional(), toMonth: zMonth.optional(), paidOnly: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await svc.history({ ...q, paidOnly: q.paidOnly === 'true' }))
})

/** Franchisee self-service: own franchise's released / paid payout lines only. */
export const selfRouter = Router()
const franchiseeOnly = (req: Request, _res: Response, next: NextFunction) => {
  if (!(req.auth?.ownFranchiseOnly ?? req.auth?.role === 'Franchisee')) throw forbidden('Self-service payout statements are for franchise users', 'FRANCHISEE_ONLY')
  next()
}
selfRouter.get('/payouts', franchiseeOnly, validate({ query: z.object({ fromMonth: zMonth.optional(), toMonth: zMonth.optional() }) }), async (req, res) => {
  const scope = await scopeFilter(req, 'frId')
  const h = await svc.history({ frId: String(scope.frId), ...req.valid.query, paidOnly: true })
  res.json({ items: h.items.map((l) => ({ month: l.month, atmId: l.atmId, siteId: l.siteId, txn: l.txn, gross: l.gross, deductions: l.ded, taxPct: l.taxPct, taxAmt: l.taxAmt, net: effNet(l), pay: l.pay, utrStatus: l.utrStatus, utr: l.utr, paidDate: l.paidDate })), totals: h.totals })
})
