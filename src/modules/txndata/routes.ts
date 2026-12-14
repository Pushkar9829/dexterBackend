import { Router } from 'express'
import { z } from 'zod'
import { badRequest, notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { assertVisible, frScope, opsGuard, parseTable, sendCsv, tableUpload } from '../opsintel/shared.js'
import { TxnImportBatch, TxnRecord, TXN_VERIFICATION } from './model.js'
import { commitImport, createTxn, editTxn, IMPORT_HEADERS, returnTxn, validateImport, verifyTxns } from './service.js'

export const txnRouter = Router()
const VIEW = opsGuard('Transaction Data', ['View', 'View Own'])
const WRITE = opsGuard('Transaction Data', ['Create']) // CRM Executive / Admin; Finance & Operations view only

const listQuery = paginationQuery.extend({
  atmId: z.string().trim().toUpperCase().optional(), siteId: z.string().trim().optional(), frId: z.string().trim().optional(), month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  from: zIsoDate.optional(), to: zIsoDate.optional(), verification: z.enum(TXN_VERIFICATION).optional(), importBatch: z.string().optional(), funding: z.string().optional(),
})
function filterOf(req: any) {
  const q = req.valid.query
  const f: Record<string, unknown> = { ...pickFilters(q, ['atmId', 'siteId', 'frId', 'month', 'verification', 'importBatch', 'funding']), ...textFilter(q.q, ['atmId', 'siteId', 'franchiseName', 'txnId']), ...frScope(req) }
  if (q.from || q.to) f.txnDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  return f
}
const PUBLIC = { _id: 0 } as const

txnRouter.get('/', VIEW, validate({ query: listQuery }), async (req, res) => {
  res.json(await paginate(TxnRecord, filterOf(req), req.valid.query, { defaultSort: '-txnDate', projection: { ...PUBLIC, versions: 0, history: 0 } }))
})

txnRouter.get('/export.csv', opsGuard('Transaction Data', ['View', 'Control']), validate({ query: listQuery }), async (req, res) => {
  const rows = await TxnRecord.find(filterOf(req), PUBLIC).sort('-txnDate').limit(50_000).lean()
  sendCsv(res, 'transaction-data', [
    { key: 'txnId', label: 'Record ID' }, { key: 'siteId', label: 'Site ID' }, { key: 'atmId', label: 'ATM ID' }, { key: 'franchiseName', label: 'Franchise' }, { key: 'funding', label: 'Funding Model' },
    { key: 'txnDate', label: 'Date' }, { key: 'txnCount', label: 'Txn count' }, { key: 'withdrawalCount', label: 'Withdrawals' }, { key: 'depositCount', label: 'Deposits' }, { key: 'nonFinancialCount', label: 'Non-financial' },
    { key: 'amount', label: 'Amount (INR)' }, { key: 'sourceRef', label: 'Source' }, { key: 'importBatch', label: 'Batch' }, { key: 'entryMode', label: 'Mode' }, { key: 'verification', label: 'Verification' }, { key: 'verifiedByName', label: 'Verified by' }, { key: 'createdByName', label: 'Created by' },
  ], rows.map((r) => ({ ...r, amount: (r.amountPaise / 100).toFixed(2) })))
})

/** Per-ATM totals for one day (frontend TxnDataDaily). */
txnRouter.get('/daily', VIEW, validate({ query: z.object({ date: zIsoDate }) }), async (req, res) => {
  const items = await TxnRecord.find({ txnDate: req.valid.query.date, ...frScope(req) }, { ...PUBLIC, versions: 0, history: 0 }).sort('atmId').lean()
  const totals = items.reduce((a, r) => ({ txnCount: a.txnCount + r.txnCount, amountPaise: a.amountPaise + r.amountPaise, atms: a.atms + 1 }), { txnCount: 0, amountPaise: 0, atms: 0 })
  res.json({ date: req.valid.query.date, totals, items })
})

/** Per-ATM month totals (all verification states, with the verified share). */
txnRouter.get('/monthly', VIEW, validate({ query: z.object({ month: z.string().regex(/^\d{4}-\d{2}$/), atmId: z.string().toUpperCase().optional() }) }), async (req, res) => {
  const match: Record<string, unknown> = { month: req.valid.query.month, ...frScope(req) }
  if (req.valid.query.atmId) match.atmId = req.valid.query.atmId
  const items = await TxnRecord.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$atmId', siteId: { $first: '$siteId' }, frId: { $first: '$frId' }, franchiseName: { $first: '$franchiseName' }, funding: { $first: '$funding' }, days: { $sum: 1 },
        txnCount: { $sum: '$txnCount' }, withdrawalCount: { $sum: '$withdrawalCount' }, depositCount: { $sum: '$depositCount' }, nonFinancialCount: { $sum: '$nonFinancialCount' }, amountPaise: { $sum: '$amountPaise' },
        verifiedDays: { $sum: { $cond: [{ $eq: ['$verification', 'Verified'] }, 1, 0] } },
      },
    },
    { $sort: { _id: 1 } },
    { $project: { _id: 0, atmId: '$_id', siteId: 1, frId: 1, franchiseName: 1, funding: 1, days: 1, txnCount: 1, withdrawalCount: 1, depositCount: 1, nonFinancialCount: 1, amountPaise: 1, verifiedDays: 1 } },
  ])
  res.json({ month: req.valid.query.month, items })
})

txnRouter.get('/batches', WRITE, validate({ query: paginationQuery }), async (req, res) => {
  res.json(await paginate(TxnImportBatch, {}, req.valid.query, { defaultSort: '-at', projection: PUBLIC }))
})

txnRouter.get('/import/template.csv', WRITE, (_req, res) => {
  sendCsv(res, 'transaction-import-template', IMPORT_HEADERS.map((h) => ({ key: h, label: h })), [{ atm_id: 'DXUP70001', txn_date: '2026-11-20', txn_count: 120, amount: '185000.00', withdrawal_count: 95, deposit_count: 10, non_financial_count: 15, source_ref: 'switch-report-20261120' }])
})

/** Import CSV / XLSX (multipart field "file"). `dryRun=true` validates and previews only. Amount column is rupees. */
txnRouter.post('/import', WRITE, tableUpload.single('file'), validate({ query: z.object({ dryRun: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
  const f = req.file
  if (!f) throw badRequest('Attach the CSV / XLSX in the "file" field', undefined, 'FILE_REQUIRED')
  const rows = await parseTable(f.buffer, f.originalname)
  if (!rows.length) throw badRequest('The file has no data rows', undefined, 'EMPTY_FILE')
  if (rows.length > 20_000) throw badRequest('At most 20,000 rows per import', undefined, 'TOO_MANY_ROWS')
  const checked = await validateImport(rows)
  const summary = { total: checked.length, valid: checked.filter((r) => !r.errors.length).length, invalid: checked.filter((r) => r.errors.length).length }
  if (req.valid.query.dryRun === 'true') return void res.json({ dryRun: true, summary, rows: checked })
  if (!summary.valid) throw badRequest('No valid rows to import', { rows: checked.filter((r) => r.errors.length).slice(0, 100) }, 'NO_VALID_ROWS')
  const batch = await commitImport(f.originalname.replace(/[^\w.\- ()]/g, '_'), checked)
  res.status(201).json({ batch, summary })
})

const txnBody = z.object({
  atmOrSite: z.string().trim().min(1), txnDate: zIsoDate, txnCount: z.number().int().min(0), withdrawalCount: z.number().int().min(0).optional(), depositCount: z.number().int().min(0).optional(),
  nonFinancialCount: z.number().int().min(0).optional(), amountPaise: z.number().int().min(0), sourceRef: z.string().max(200).optional(),
  depositAmountPaise: z.number().int().min(0).optional(), issuedIndentPaise: z.number().int().min(0).optional(), revisedIndentPaise: z.number().int().min(0).optional(), withdrawalAmountPaise: z.number().int().min(0).optional(), loadedAmountPaise: z.number().int().min(0).optional(),
})
txnRouter.post('/', WRITE, validate({ body: txnBody }), async (req, res) => {
  res.status(201).json(await createTxn(req.valid.body))
})

txnRouter.post('/verify', WRITE, validate({ body: z.object({ ids: z.array(z.string()).min(1).max(1000) }) }), async (req, res) => {
  res.json(await verifyTxns(req.valid.body.ids))
})

txnRouter.get('/:txnId', VIEW, async (req, res) => {
  const r = await TxnRecord.findOne({ txnId: String(req.params.txnId) }, PUBLIC).lean()
  assertVisible(req, r, 'Transaction record')
  res.json(r)
})

const editBody = z.object({
  reason: z.string().trim().min(3).max(500), txnDate: zIsoDate.optional(), txnCount: z.number().int().min(0).optional(), withdrawalCount: z.number().int().min(0).optional(), depositCount: z.number().int().min(0).optional(),
  nonFinancialCount: z.number().int().min(0).optional(), amountPaise: z.number().int().min(0).optional(), sourceRef: z.string().max(200).optional(),
  depositAmountPaise: z.number().int().min(0).optional(), issuedIndentPaise: z.number().int().min(0).optional(), revisedIndentPaise: z.number().int().min(0).optional(), withdrawalAmountPaise: z.number().int().min(0).optional(), loadedAmountPaise: z.number().int().min(0).optional(),
})
txnRouter.patch('/:txnId', WRITE, validate({ body: editBody }), async (req, res) => {
  const { reason, ...patch } = req.valid.body
  res.json(await editTxn(String(req.params.txnId), patch, reason))
})

txnRouter.post('/:txnId/return', WRITE, validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  if (!(await TxnRecord.exists({ txnId: String(req.params.txnId) }))) throw notFound('Transaction record')
  res.json(await returnTxn(String(req.params.txnId), req.valid.body.reason))
})
