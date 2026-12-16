// /non-txn — Non-Transaction Sites & Penalty (client spec "Final Draft for Web CRM – 14.11.2026"). Operations matrix
// module "Penalty": View (all lists / reports / exports), Process (penalty amount & remarks, sheet notes, refresh dockets),
// Review (Finance review note), Approve (Pending → Approved / Rejected; maker-checker: never the user who entered the
// amount), Control (rate setting, rebuild / backfill, historical import, re-open). Franchise users are refused at the mount.
import { Router, type Response } from 'express'
import type { FilterQuery } from 'mongoose'
import { z } from 'zod'
import { withTransaction, sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { escapeRegex, paginationQuery } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { recordAiRun } from '../opsintel/aiRuns.js'
import { EXPORT_CAP, sendCsvFile, sendXlsx } from '../opsintel/mis.js'
import { hist, isValidIsoDate, opsGuard, parseTable, tableUpload, type Col, type FieldDiff } from '../opsintel/shared.js'
import { NonTxnRow, Penalty, PENALTY_STATUSES, type NonTxnRowDoc, type PenaltyDoc } from './model.js'
import {
  commitNonTxnImport, compressDates, consolidateRemark, dmyOf, getSettings, IMPORT_HEADERS, monthLabel, penaltyRemark, rebuild, rebuildPenalty, relinkMonth, REMARK_RULE_VERSION, setRate, validateNonTxnImport,
} from './service.js'

import { chainGuard } from '../access/chains.js'

export const nonTxnRouter = Router()
const VIEW = opsGuard('Penalty', ['View'])
const PROCESS = opsGuard('Penalty', ['Process'])
const REVIEW = opsGuard('Penalty', ['Review'])
const APPROVE = opsGuard('Penalty', ['Approve'])
const CONTROL = opsGuard('Penalty', [])
const HIDE = { _id: 0 } as const

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected a date (YYYY-MM-DD)').refine(isValidIsoDate, 'Not a valid date')
const zMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Expected a month (YYYY-MM)')
const zFormat = z.enum(['csv', 'xlsx']).default('csv')
const rs = (p?: number | null) => (p == null ? '' : (p / 100).toFixed(2))
const stamp = () => `Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`
async function sendTable(res: Response, format: 'csv' | 'xlsx', file: string, title: string, cols: Col[], rows: Record<string, unknown>[], meta: string[]) {
  if (format === 'xlsx') return void (await sendXlsx(res, file, title, cols, rows, [...meta, stamp()]))
  sendCsvFile(res, file, cols, rows)
}
const rateOf = async () => (await getSettings()).ratePaisePerDay

// ── Options / settings ──────────────────────────────────────────────────
nonTxnRouter.get('/options', VIEW, async (_req, res) => {
  const [months, s] = await Promise.all([NonTxnRow.distinct('month'), getSettings()])
  const pm = await Penalty.distinct('month')
  res.json({
    statuses: PENALTY_STATUSES, months: [...new Set([...months, ...pm])].sort().reverse(), ratePaisePerDay: s.ratePaisePerDay, importHeaders: IMPORT_HEADERS,
    definitions: {
      consecutiveDays: 'Consecutive Non-TXN days: back-to-back calendar days with Transaction Count 0 ending on this date (the run may start in the previous month).',
      monthDays: 'Non-TXN days in month: days with Transaction Count 0 for this ATM from the 1st of the month up to this date.',
      notSubmitted: 'Days without submitted Daily TXN data are not treated as zero-transaction days.',
      penaltyDays: 'Penalty No. of Days: all Non-TXN days of the ATM in the month (or the No. of Days from a historical import, if larger).',
    },
  })
})
nonTxnRouter.get('/settings', VIEW, async (_req, res) => {
  res.json(await getSettings())
})
nonTxnRouter.put('/settings', CONTROL, validate({ body: z.object({ ratePaisePerDay: z.number().int().min(0).max(100_000_000) }) }), async (req, res) => {
  res.json(await withTransaction(() => setRate(req.valid.body.ratePaisePerDay)))
})

// ── Non-TXN Sites Consolidated Sheet ────────────────────────────────────
const sheetQuery = paginationQuery.extend({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  date: isoDay.optional(), from: isoDay.optional(), to: isoDay.optional(), month: zMonth.optional(),
  atmId: z.string().trim().max(40).toUpperCase().optional(), frId: z.string().trim().max(40).optional(), state: z.string().trim().max(60).optional(),
  docket: z.enum(['with', 'without']).optional(), penaltyStatus: z.enum(PENALTY_STATUSES).optional(), source: z.enum(['Auto', 'Import']).optional(),
})
type SheetQuery = z.infer<typeof sheetQuery>
async function sheetFilter(q: SheetQuery): Promise<FilterQuery<NonTxnRowDoc>> {
  const f: FilterQuery<NonTxnRowDoc> = {}
  if (q.date) f.date = q.date
  else if (q.from || q.to) f.date = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  if (q.month) f.month = q.month
  for (const k of ['atmId', 'frId', 'state', 'source'] as const) if (q[k]) f[k] = q[k]
  if (q.docket === 'with') f.$or = [{ 'dockets.0': { $exists: true } }, { 'importedDockets.0': { $exists: true } }]
  if (q.docket === 'without') f.$and = [{ 'dockets.0': { $exists: false } }, { 'importedDockets.0': { $exists: false } }]
  if (q.penaltyStatus) f.penaltyId = { $in: await Penalty.distinct('penaltyId', { status: q.penaltyStatus }) }
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), 'i')
    f.$and = [...(f.$and ?? []), { $or: ['rowId', 'atmId', 'siteId', 'franchiseeName', 'city', 'state', 'dockets.docket', 'dockets.reason', 'dockets.remarks', 'importedDockets', 'note', 'importRemark'].map((k) => ({ [k]: rx })) }]
  }
  return f
}
const SHEET_SORT = ['date', 'atmId', 'siteId', 'city', 'franchiseeName', 'state', 'consecutiveDays', 'monthDays'] as const
const sortOf = (sort: string | undefined, allowed: readonly string[], def: Record<string, 1 | -1>): Record<string, 1 | -1> => {
  const key = sort?.replace(/^-/, '')
  return key && allowed.includes(key) ? { [key]: sort!.startsWith('-') ? -1 : 1, atmId: 1 } : def
}
/** Sheet rows as shown / exported (penalty status read live from the penalty record). */
async function sheetRows(items: NonTxnRowDoc[], offset = 0) {
  const ids = [...new Set(items.map((r) => r.penaltyId).filter(Boolean))] as string[]
  const pens = ids.length ? await Penalty.find({ penaltyId: { $in: ids } }, { penaltyId: 1, status: 1, amountPaise: 1 }).lean() : []
  const pm = new Map(pens.map((p) => [p.penaltyId, p]))
  return items.map((r, i) => {
    const p = r.penaltyId ? pm.get(r.penaltyId) : undefined
    const dockets = [...new Set([...(r.dockets ?? []).map((d) => d.docket), ...(r.importedDockets ?? [])])]
    return {
      ...r, sn: offset + i + 1, dateDmy: dmyOf(r.date), docketNos: dockets.join(', '),
      complaintReason: (r.dockets ?? []).map((d) => [d.reason, d.closure ? `Closure: ${d.closure}` : '', d.status === 'Open' ? 'Open' : ''].filter(Boolean).join(' — ')).join(' | '),
      remarksText: [...(r.dockets ?? []).map((d) => d.remarks).filter(Boolean), r.importRemark, r.note].filter(Boolean).join(' | '),
      penaltyStatus: p?.status ?? '', penaltyAmountEntered: p ? p.amountPaise != null : false,
    }
  })
}
export const SHEET_COLS: Col[] = [
  { key: 'sn', label: 'S.N.' }, { key: 'dateDmy', label: 'Date' }, { key: 'atmId', label: 'ATM ID' }, { key: 'siteId', label: 'Site ID' }, { key: 'city', label: 'City' }, { key: 'franchiseeName', label: 'Franchisee Name' },
  { key: 'state', label: 'State' }, { key: 'txnCount', label: 'TXN Count' }, { key: 'consecutiveDays', label: 'Consecutive Non-TXN Days' }, { key: 'monthDays', label: 'Non-TXN Days in Month' },
  { key: 'docketNos', label: 'Complaint Docket No.' }, { key: 'complaintReason', label: 'Complaint / Closure Reason' }, { key: 'remarksText', label: 'Remarks' }, { key: 'penaltyStatus', label: 'Penalty Status' },
]
async function sheetTiles(f: FilterQuery<NonTxnRowDoc>) {
  const [a] = await NonTxnRow.aggregate<{ rows: number; atms: string[]; withDocket: number }>([
    { $match: f },
    { $group: { _id: null, rows: { $sum: 1 }, atms: { $addToSet: '$atmId' }, withDocket: { $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ['$dockets', []] } }, 0] }, 1, 0] } } } },
  ])
  return { days: a?.rows ?? 0, atms: a?.atms.length ?? 0, withDocket: a?.withDocket ?? 0, withoutDocket: (a?.rows ?? 0) - (a?.withDocket ?? 0) }
}
nonTxnRouter.get('/', VIEW, validate({ query: sheetQuery }), async (req, res) => {
  const q = req.valid.query
  const f = await sheetFilter(q)
  const [items, total, tiles] = await Promise.all([
    NonTxnRow.find(f, { ...HIDE, history: 0 }).sort(sortOf(q.sort, SHEET_SORT, { date: -1, atmId: 1 })).skip((q.page - 1) * q.limit).limit(q.limit).lean<NonTxnRowDoc[]>(),
    NonTxnRow.countDocuments(f),
    sheetTiles(f),
  ])
  res.json({ items: await sheetRows(items, (q.page - 1) * q.limit), total, page: q.page, limit: q.limit, pages: Math.max(1, Math.ceil(total / q.limit)), tiles, columns: SHEET_COLS })
})
nonTxnRouter.get('/export', VIEW, validate({ query: sheetQuery.extend({ format: zFormat }) }), async (req, res) => {
  const q = req.valid.query
  const items = await NonTxnRow.find(await sheetFilter(q), { ...HIDE, history: 0 }).sort(sortOf(q.sort, SHEET_SORT, { date: -1, atmId: 1 })).limit(EXPORT_CAP).lean<NonTxnRowDoc[]>()
  const scope = q.date ?? q.month ?? ([q.from, q.to].filter(Boolean).join('_to_') || 'all')
  await audit({ entity: 'NonTxnRow', ref: scope, action: `Non-TXN sheet exported (${q.format.toUpperCase()})`, detail: `${items.length} rows` })
  await sendTable(res, q.format, `non-txn-sites-${scope}`, 'Non-TXN Sites', SHEET_COLS, await sheetRows(items), [`Non-TXN Sites Consolidated Sheet — ${scope}`])
})

// ── Rebuild / relink / import (registered before /:id) ─────────────────
nonTxnRouter.post('/rebuild', CONTROL, validate({ body: z.object({ from: isoDay, to: isoDay }) }), async (req, res) => {
  const { from, to } = req.valid.body
  if (from > to) throw badRequest('"from" must be on or before "to"', undefined, 'BAD_RANGE')
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 366) throw badRequest('Rebuild at most one year at a time', undefined, 'RANGE_TOO_LONG')
  res.json(await withTransaction(() => rebuild(from, to)))
})
nonTxnRouter.post('/relink', PROCESS, validate({ body: z.object({ month: zMonth, atmId: z.string().trim().max(40).toUpperCase().optional() }) }), async (req, res) => {
  const out = await withTransaction(() => relinkMonth(req.valid.body.month, req.valid.body.atmId))
  await audit({ entity: 'NonTxnRow', ref: req.valid.body.month, action: 'Non-TXN complaint dockets refreshed', detail: `${out.atms} ATM(s), ${out.relinked} row(s) changed` })
  res.json(out)
})
nonTxnRouter.get('/import/template.csv', CONTROL, (_req, res) => {
  sendCsvFile(res, 'non-txn-penalty-import-template', IMPORT_HEADERS.map((h) => ({ key: h, label: h })), [
    { atm_id: 'DXUP70001', date: '2026-10-03', month: '', txn_count: 0, days: '', penalty: '', remarks: 'Site down — network', docket: 'DKT-0001' },
    { atm_id: 'DXUP70001', date: '', month: '2026-10', txn_count: '', days: 3, penalty: '1500.00', remarks: 'October penalty (historical sheet)', docket: '' },
  ])
})
/** Historical Non-TXN / penalty rows (CSV / XLSX, multipart "file"). dryRun=true validates only. Penalty column is rupees. */
nonTxnRouter.post('/import', CONTROL, tableUpload.single('file'), validate({ query: z.object({ dryRun: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
  const f = req.file
  if (!f) throw badRequest('Attach the CSV / XLSX in the "file" field', undefined, 'FILE_REQUIRED')
  const raw = await parseTable(f.buffer, f.originalname)
  if (!raw.length) throw badRequest('The file has no data rows', undefined, 'EMPTY_FILE')
  if (raw.length > 20_000) throw badRequest('At most 20,000 rows per import', undefined, 'TOO_MANY_ROWS')
  const rows = await validateNonTxnImport(raw)
  const summary = { total: rows.length, valid: rows.filter((r) => !r.errors.length).length, invalid: rows.filter((r) => r.errors.length).length }
  if (req.valid.query.dryRun === 'true') return void res.json({ dryRun: true, summary, rows })
  if (!summary.valid) throw badRequest('No valid rows to import', { rows: rows.filter((r) => r.errors.length).slice(0, 100) }, 'NO_VALID_ROWS')
  const batch = await withTransaction(() => commitNonTxnImport(f.originalname.replace(/[^\w.\- ()]/g, '_'), rows))
  res.status(201).json({ batch, summary })
})

// ── Penalty Data Management ─────────────────────────────────────────────
const penQuery = paginationQuery.extend({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  month: zMonth.optional(), status: z.enum(PENALTY_STATUSES).optional(), atmId: z.string().trim().max(40).toUpperCase().optional(), frId: z.string().trim().max(40).optional(),
  amount: z.enum(['entered', 'missing']).optional(), minDays: z.coerce.number().int().min(0).max(31).optional(),
})
type PenQuery = z.infer<typeof penQuery>
function penFilter(q: PenQuery): FilterQuery<PenaltyDoc> {
  const f: FilterQuery<PenaltyDoc> = {}
  for (const k of ['month', 'status', 'atmId', 'frId'] as const) if (q[k]) f[k] = q[k]
  if (q.amount === 'entered') f.amountPaise = { $ne: null }
  if (q.amount === 'missing') f.amountPaise = null
  if (q.minDays !== undefined) f.days = { $gte: q.minDays }
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), 'i')
    f.$or = ['penaltyId', 'atmId', 'siteId', 'franchiseeName', 'city', 'state', 'dockets', 'remarks', 'autoRemark'].map((k) => ({ [k]: rx }))
  }
  return f
}
const PEN_SORT = ['month', 'atmId', 'siteId', 'city', 'franchiseeName', 'days', 'amountPaise', 'status', 'updatedAt'] as const
const penRow = (p: PenaltyDoc, rate: number, sn: number) => ({
  ...p, history: undefined, sn, monthLabel: monthLabel(p.month), suggestedPaise: p.days * rate, docketNos: p.dockets.join(', '), dateRange: compressDates(p.dates),
  amount: rs(p.amountPaise), remark: penaltyRemark(p), amountEntered: p.amountPaise != null,
})
export const PEN_COLS: Col[] = [
  { key: 'sn', label: 'S.N.' }, { key: 'monthLabel', label: 'Month' }, { key: 'atmId', label: 'ATM ID' }, { key: 'siteId', label: 'Site ID' }, { key: 'city', label: 'City' }, { key: 'franchiseeName', label: 'Franchisee Name' },
  { key: 'days', label: 'No. of Days' }, { key: 'dateRange', label: 'Non-TXN Dates' }, { key: 'docketNos', label: 'Complaint Docket No.' }, { key: 'amount', label: 'Penalty Amount (INR)' },
  { key: 'remarks', label: 'Penalty Remarks' }, { key: 'status', label: 'Approval Status' }, { key: 'amountByName', label: 'Amount entered by' }, { key: 'decidedByName', label: 'Decided by' }, { key: 'autoRemark', label: 'Consolidated remark' },
]
async function penTiles(f: FilterQuery<PenaltyDoc>) {
  const rows = await Penalty.aggregate<{ _id: string; n: number; amt: number; days: number; missing: number }>([
    { $match: f },
    { $group: { _id: '$status', n: { $sum: 1 }, amt: { $sum: { $ifNull: ['$amountPaise', 0] } }, days: { $sum: '$days' }, missing: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$amountPaise', null] }, null] }, 1, 0] } } } },
  ])
  const by = Object.fromEntries(rows.map((r) => [r._id, r]))
  return {
    total: rows.reduce((a, r) => a + r.n, 0), days: rows.reduce((a, r) => a + r.days, 0), pending: by.Pending?.n ?? 0, approved: by.Approved?.n ?? 0, rejected: by.Rejected?.n ?? 0,
    amountMissing: rows.reduce((a, r) => a + r.missing, 0), approvedPaise: by.Approved?.amt ?? 0, pendingPaise: by.Pending?.amt ?? 0,
  }
}
nonTxnRouter.get('/penalties', VIEW, validate({ query: penQuery }), async (req, res) => {
  const q = req.valid.query
  const f = penFilter(q)
  const [items, total, tiles, rate] = await Promise.all([
    Penalty.find(f, { ...HIDE, history: 0 }).sort(sortOf(q.sort, PEN_SORT, { month: -1, atmId: 1 })).skip((q.page - 1) * q.limit).limit(q.limit).lean<PenaltyDoc[]>(),
    Penalty.countDocuments(f),
    penTiles(f),
    rateOf(),
  ])
  res.json({ items: items.map((p, i) => penRow(p, rate, (q.page - 1) * q.limit + i + 1)), total, page: q.page, limit: q.limit, pages: Math.max(1, Math.ceil(total / q.limit)), tiles, ratePaisePerDay: rate, columns: PEN_COLS })
})
nonTxnRouter.get('/penalties/export', VIEW, validate({ query: penQuery.extend({ format: zFormat }) }), async (req, res) => {
  const q = req.valid.query
  const [items, rate] = await Promise.all([Penalty.find(penFilter(q), { ...HIDE, history: 0 }).sort(sortOf(q.sort, PEN_SORT, { month: -1, atmId: 1 })).limit(EXPORT_CAP).lean<PenaltyDoc[]>(), rateOf()])
  await audit({ entity: 'NonTxnPenalty', ref: q.month ?? 'all', action: `Penalty data exported (${q.format.toUpperCase()})`, detail: `${items.length} rows` })
  await sendTable(res, q.format, `penalty-data-${q.month ?? 'all'}`, 'Penalty Data', PEN_COLS, items.map((p, i) => penRow(p, rate, i + 1)), [`Penalty Data Management — ${q.month ? monthLabel(q.month) : 'all months'}`])
})

/** Bulk / single decision (Approve). Maker-checker per record: the approver never is the user who entered the amount. */
const decisionBody = z
  .object({ ids: z.array(z.string().trim().min(1)).min(1).max(500), decision: z.enum(['Approved', 'Rejected']), note: z.string().trim().max(1000).default('') })
  .refine((b) => b.decision === 'Approved' || b.note.length >= 3, { message: 'Give the reason for rejecting', path: ['note'] })
async function decide(ids: string[], decision: 'Approved' | 'Rejected', note: string) {
  return withTransaction(async () => {
    const a = currentActor()
    const recs = await Penalty.find({ penaltyId: { $in: ids } }, null, sess())
    const done: string[] = []
    const blocked: { penaltyId: string; reason: string; code: string }[] = []
    for (const id of ids) if (!recs.some((r) => r.penaltyId === id)) blocked.push({ penaltyId: id, reason: 'Not found', code: 'NOT_FOUND' })
    for (const p of recs) {
      if (p.status !== 'Pending') blocked.push({ penaltyId: p.penaltyId, reason: `Already ${p.status.toLowerCase()}`, code: 'INVALID_STATE' })
      else if (decision === 'Approved' && p.amountPaise == null) blocked.push({ penaltyId: p.penaltyId, reason: 'Enter the penalty amount first', code: 'AMOUNT_REQUIRED' })
      else if (p.amountBy && p.amountBy === a.userId) blocked.push({ penaltyId: p.penaltyId, reason: 'Maker-checker: you entered the penalty amount — another user must decide', code: 'MAKER_CHECKER' })
      else {
        p.status = decision
        Object.assign(p, { decidedBy: a.userId, decidedByName: a.name, decidedAt: new Date(), decisionNote: note || undefined })
        p.history.push(hist(`${decision}${note ? ` — ${note}` : ''} (amount ₹${rs(p.amountPaise) || '0.00'}, ${p.days} day(s))`, [{ field: 'status', from: 'Pending', to: decision }]))
        await p.save(sess())
        done.push(p.penaltyId)
      }
    }
    if (done.length) await audit({ entity: 'NonTxnPenalty', ref: done.length === 1 ? done[0]! : `${done.length} penalties`, action: `Penalty ${decision.toLowerCase()}`, detail: `${done.join(', ')}${note ? ` — ${note}` : ''}`.slice(0, 900) })
    return { done, blocked }
  })
}
nonTxnRouter.post('/penalties/decision', chainGuard('ops.penalty.decision', 'Approve', APPROVE), validate({ body: decisionBody }), async (req, res) => {
  const { ids, decision, note } = req.valid.body
  const out = await decide(ids, decision, note)
  if (ids.length === 1 && !out.done.length) {
    const b = out.blocked[0]!
    if (b.code === 'NOT_FOUND') throw notFound('Penalty record')
    if (b.code === 'MAKER_CHECKER') throw forbidden(b.reason, 'MAKER_CHECKER')
    throw conflict(b.reason, b.code)
  }
  res.json(out)
})

nonTxnRouter.get('/penalties/:id', VIEW, async (req, res) => {
  const p = await Penalty.findOne({ penaltyId: String(req.params.id) }, HIDE).lean<PenaltyDoc>()
  if (!p) throw notFound('Penalty record')
  const rows = await NonTxnRow.find({ atmId: p.atmId, month: p.month }, { ...HIDE, history: 0 }).sort('date').lean<NonTxnRowDoc[]>()
  res.json({ ...penRow(p, await rateOf(), 1), history: p.history, rows: await sheetRows(rows) })
})
const penPatch = z
  .object({ amountPaise: z.number().int().min(0).max(10_000_000_000).nullable().optional(), remarks: z.string().trim().max(1000).optional() })
  .refine((b) => b.amountPaise !== undefined || b.remarks !== undefined, 'Nothing to update')
nonTxnRouter.patch('/penalties/:id', PROCESS, validate({ body: penPatch }), async (req, res) => {
  const out = await withTransaction(async () => {
    const p = await Penalty.findOne({ penaltyId: String(req.params.id) }, null, sess())
    if (!p) throw notFound('Penalty record')
    if (p.status === 'Approved') throw conflict('This penalty is approved and locked — ask an administrator to re-open it', 'PENALTY_LOCKED')
    const a = currentActor()
    const diff: FieldDiff[] = []
    const b = req.valid.body
    if (b.amountPaise !== undefined && (p.amountPaise ?? null) !== b.amountPaise) {
      diff.push({ field: 'amountPaise', from: p.amountPaise ?? null, to: b.amountPaise })
      Object.assign(p, { amountPaise: b.amountPaise, amountBy: a.userId, amountByName: a.name, amountAt: new Date() })
    }
    if (b.remarks !== undefined && (p.remarks ?? '') !== b.remarks) {
      diff.push({ field: 'remarks', from: p.remarks ?? '', to: b.remarks })
      p.remarks = b.remarks
    }
    if (!diff.length) return p.toObject()
    const reopened = p.status === 'Rejected'
    if (reopened) {
      p.status = 'Pending'
      p.decidedBy = p.decidedByName = p.decidedAt = p.decisionNote = undefined
    }
    p.history.push(hist(`Updated ${diff.map((d) => (d.field === 'amountPaise' ? `amount ₹${rs(d.from as number | null) || '—'} → ₹${rs(d.to as number | null) || '—'}` : 'remarks')).join(', ')}${reopened ? ' (re-submitted after rejection)' : ''}`, diff))
    await p.save(sess())
    await audit({ entity: 'NonTxnPenalty', ref: p.penaltyId, action: 'Penalty amount / remarks updated', before: Object.fromEntries(diff.map((d) => [d.field, d.from])), after: Object.fromEntries(diff.map((d) => [d.field, d.to])) })
    return p.toObject()
  })
  const { _id: _i, history: _h, ...rest } = out as PenaltyDoc & { _id?: unknown }
  res.json(penRow(rest as PenaltyDoc, await rateOf(), 1))
})
nonTxnRouter.post('/penalties/:id/review', REVIEW, validate({ body: z.object({ note: z.string().trim().min(3).max(1000) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const p = await Penalty.findOne({ penaltyId: String(req.params.id) }, null, sess())
    if (!p) throw notFound('Penalty record')
    const a = currentActor()
    p.reviews.push({ at: new Date(), by: a.userId, byName: a.name, note: req.valid.body.note })
    p.history.push(hist(`Reviewed: ${req.valid.body.note}`))
    await p.save(sess())
    await audit({ entity: 'NonTxnPenalty', ref: p.penaltyId, action: 'Penalty reviewed', detail: req.valid.body.note })
    return { penaltyId: p.penaltyId, reviews: p.reviews }
  })
  res.json(out)
})
nonTxnRouter.post('/penalties/:id/reopen', CONTROL, validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const p = await Penalty.findOne({ penaltyId: String(req.params.id) }, null, sess())
    if (!p) throw notFound('Penalty record')
    if (p.status === 'Pending') throw conflict('The penalty is already pending', 'INVALID_STATE')
    const from = p.status
    p.status = 'Pending'
    p.decidedBy = p.decidedByName = p.decidedAt = p.decisionNote = undefined
    p.history.push(hist(`Re-opened (was ${from}): ${req.valid.body.reason}`, [{ field: 'status', from, to: 'Pending' }]))
    await p.save(sess())
    await audit({ entity: 'NonTxnPenalty', ref: p.penaltyId, action: 'Penalty re-opened', detail: req.valid.body.reason, before: { status: from }, after: { status: 'Pending' } })
    return { penaltyId: p.penaltyId, status: p.status }
  })
  res.json(out)
})

// ── Final Penalty Consolidated Report ───────────────────────────────────
const finalQuery = z.object({
  month: zMonth.optional(), status: z.enum([...PENALTY_STATUSES, 'All']).default('Approved'), atmId: z.string().trim().max(40).toUpperCase().optional(), q: z.string().trim().max(100).optional(),
  dockets: z.enum(['0', '1']).default('0'), format: zFormat,
})
const FINAL_COLS: Col[] = [
  { key: 'sn', label: 'S.N.' }, { key: 'atmId', label: 'ATM ID' }, { key: 'siteId', label: 'Site ID' }, { key: 'city', label: 'City' }, { key: 'franchiseeName', label: 'Franchisee Name' },
  { key: 'days', label: 'No. of Days' }, { key: 'amount', label: 'Penalty' }, { key: 'remark', label: 'Remark' },
]
const DOCKET_COL: Col = { key: 'docketNos', label: 'Complaint Docket No.' }
async function finalRows(q: z.infer<typeof finalQuery>) {
  const f: FilterQuery<PenaltyDoc> = { days: { $gt: 0 } }
  if (q.status !== 'All') f.status = q.status
  if (q.month) f.month = q.month
  if (q.atmId) f.atmId = q.atmId
  if (q.q) f.$or = ['atmId', 'siteId', 'franchiseeName', 'city', 'dockets', 'remarks'].map((k) => ({ [k]: new RegExp(escapeRegex(q.q!), 'i') }))
  const [items, rate] = await Promise.all([Penalty.find(f, { ...HIDE, history: 0 }).sort({ month: -1, atmId: 1 }).limit(EXPORT_CAP).lean<PenaltyDoc[]>(), rateOf()])
  const rows = items.map((p, i) => penRow(p, rate, i + 1))
  const totals = { atms: new Set(rows.map((r) => r.atmId)).size, days: rows.reduce((a, r) => a + r.days, 0), amountPaise: rows.reduce((a, r) => a + (r.amountPaise ?? 0), 0) }
  return { rows, totals, cols: q.dockets === '1' ? [...FINAL_COLS.slice(0, 7), DOCKET_COL, FINAL_COLS[7]!] : FINAL_COLS }
}
nonTxnRouter.get('/final-report', VIEW, validate({ query: finalQuery }), async (req, res) => {
  const out = await finalRows(req.valid.query)
  res.json({ month: req.valid.query.month ?? null, status: req.valid.query.status, items: out.rows, total: out.rows.length, totals: out.totals, columns: out.cols })
})
nonTxnRouter.get('/final-report/export', VIEW, validate({ query: finalQuery }), async (req, res) => {
  const q = req.valid.query
  const out = await finalRows(q)
  await audit({ entity: 'NonTxnPenalty', ref: q.month ?? 'all', action: `Final penalty report exported (${q.format.toUpperCase()})`, detail: `${out.rows.length} rows, status ${q.status}` })
  await sendTable(res, q.format, `final-penalty-report-${q.month ?? 'all'}`, 'Final Penalty Report', out.cols, out.rows, [`Final Penalty Consolidated Report — ${q.month ? monthLabel(q.month) : 'all months'} (${q.status === 'All' ? 'all statuses' : q.status})`, `Total: ${out.totals.atms} ATM(s), ${out.totals.days} day(s), ₹${rs(out.totals.amountPaise)}`])
})

// ── AI generated report (rule-based consolidation of dockets + remarks; recorded in the AI audit trail) ──
const aiQuery = z.object({ date: isoDay.optional(), month: zMonth.optional(), format: zFormat }).refine((v) => !!v.date !== !!v.month, 'Give either a date or a month')
const AI_COLS: Col[] = [
  { key: 'sn', label: 'S.N.' }, { key: 'atmId', label: 'ATM ID' }, { key: 'siteId', label: 'Site ID' }, { key: 'city', label: 'City' }, { key: 'franchiseeName', label: 'Franchisee Name' },
  { key: 'days', label: 'No of days' }, { key: 'penalty', label: 'Penalty' }, { key: 'remark', label: 'Remark' },
]
/**
 * Per month: one row per ATM with that month's Non-TXN days. Per date: the ATMs with a Non-TXN day on that date; No of days
 * = Non-TXN days in the month up to that date. Penalty = the entered amount, else days × the per-day rate (marked "est.").
 */
async function aiRows(q: { date?: string; month?: string }) {
  const month = q.month ?? q.date!.slice(0, 7)
  const rate = await rateOf()
  const filter: FilterQuery<NonTxnRowDoc> = q.date ? { month, date: { $lte: q.date } } : { month }
  const rows = await NonTxnRow.find(filter, { ...HIDE, history: 0 }).sort({ atmId: 1, date: 1 }).lean<NonTxnRowDoc[]>()
  const atmsOnDate = q.date ? new Set(rows.filter((r) => r.date === q.date).map((r) => r.atmId)) : null
  const byAtm = new Map<string, NonTxnRowDoc[]>()
  for (const r of rows) if (!atmsOnDate || atmsOnDate.has(r.atmId)) byAtm.set(r.atmId, [...(byAtm.get(r.atmId) ?? []), r])
  const pens = await Penalty.find({ month, atmId: { $in: [...byAtm.keys()] } }, { atmId: 1, amountPaise: 1, status: 1 }).lean()
  const pm = new Map(pens.map((p) => [p.atmId, p as Pick<PenaltyDoc, 'atmId' | 'amountPaise' | 'status'>]))
  // month view: historical penalties imported without day rows still belong in the report
  const monthOnly = new Map<string, PenaltyDoc>()
  if (!q.date) for (const p of await Penalty.find({ month, atmId: { $nin: [...byAtm.keys()] }, days: { $gt: 0 } }, { ...HIDE, history: 0 }).lean<PenaltyDoc[]>()) monthOnly.set(p.atmId, p)
  const atms = [...new Set([...byAtm.keys(), ...monthOnly.keys()])].sort()
  const out = atms.map((atmId, i) => {
    const list = byAtm.get(atmId) ?? []
    const mo = monthOnly.get(atmId)
    const p = mo ?? pm.get(atmId)
    const days = list.length || mo?.days || 0
    const f = list[0] ?? mo
    const amount = p?.amountPaise
    return {
      sn: i + 1, atmId, siteId: f?.siteId ?? '', city: f?.city ?? '', franchiseeName: f?.franchiseeName ?? '', days,
      penaltyPaise: amount ?? days * rate, penaltyEstimated: amount == null, penalty: amount != null ? rs(amount) : `${rs(days * rate)} (est.)`, penaltyStatus: p?.status ?? '',
      remark: list.length ? consolidateRemark(list) : mo ? penaltyRemark(mo) : '',
      dockets: [...new Set([...list.flatMap((r) => [...(r.dockets ?? []).map((d) => d.docket), ...(r.importedDockets ?? [])]), ...(mo?.dockets ?? [])])],
    }
  })
  return { month, rows: out, rate }
}
nonTxnRouter.get('/ai-report', VIEW, validate({ query: aiQuery }), async (req, res) => {
  const q = req.valid.query
  const out = await aiRows(q)
  const runId = await recordAiRun({
    module: 'Non-TXN Sites & Penalty', capability: 'Penalty remark consolidation', period: q.date ?? q.month, source: 'Server', provider: 'rules-dev', model: 'rules', ruleVersion: REMARK_RULE_VERSION,
    inputsSummary: `${out.rows.length} ATM(s) with Non-TXN days, ${out.rows.reduce((a, r) => a + r.dockets.length, 0)} complaint docket(s)`, inputCount: out.rows.reduce((a, r) => a + r.days, 0),
    outputs: out.rows.slice(0, 200).map((r) => ({ area: r.atmId, text: r.remark, refs: r.dockets.slice(0, 20) })),
  })
  res.json({ date: q.date ?? null, month: out.month, items: out.rows, total: out.rows.length, ratePaisePerDay: out.rate, runId: runId ?? null, provider: 'rules-dev', ruleVersion: REMARK_RULE_VERSION, columns: AI_COLS })
})
nonTxnRouter.get('/ai-report/export', VIEW, validate({ query: aiQuery }), async (req, res) => {
  const q = req.valid.query
  const out = await aiRows(q)
  const scope = q.date ?? q.month!
  await audit({ entity: 'NonTxnPenalty', ref: scope, action: `AI penalty report exported (${q.format.toUpperCase()})`, detail: `${out.rows.length} rows` })
  await sendTable(res, q.format, `ai-penalty-report-${scope}`, 'AI Penalty Report', AI_COLS, out.rows, [`AI generated report — ${q.date ? dmyOf(q.date) : monthLabel(q.month!)} (rule-based consolidation of complaint dockets and remarks)`])
})

// ── One sheet row: detail + manual note (keep last: /:id) ──────────────
nonTxnRouter.get('/:id', VIEW, async (req, res) => {
  const r = await NonTxnRow.findOne({ rowId: String(req.params.id) }, HIDE).lean<NonTxnRowDoc>()
  if (!r) throw notFound('Non-TXN row')
  res.json({ ...(await sheetRows([r]))[0], history: r.history })
})
nonTxnRouter.patch('/:id', PROCESS, validate({ body: z.object({ note: z.string().trim().max(1000) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await NonTxnRow.findOne({ rowId: String(req.params.id) }, null, sess())
    if (!r) throw notFound('Non-TXN row')
    const from = r.note ?? ''
    if (from === req.valid.body.note) return r.toObject()
    r.note = req.valid.body.note
    r.history.push(hist('Remark updated', [{ field: 'note', from, to: r.note }]))
    await r.save(sess())
    await audit({ entity: 'NonTxnRow', ref: r.rowId, action: 'Non-TXN remark updated', before: { note: from }, after: { note: r.note } })
    await rebuildPenalty(r.atmId, r.month) // the penalty's consolidated remark quotes the notes
    return r.toObject()
  })
  res.json((await sheetRows([out as NonTxnRowDoc]))[0])
})
