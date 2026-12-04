// Monthly GST invoice engine (Finance spec §5.5 / §5.6):
//  1. Monthly task — on the 1st the ERP creates the "Generate GST invoices for <previous month>" task for the Finance
//     executive (workflow Task, module owner of Finance); a run for that month completes it.
//  2. Run — Finance fetches the month's approved payout lines from the Payout module (source 'payout') or uploads the
//     monthly payout file (source 'upload', CSV text or rows; the uploaded payout file / PDF statement are kept on the
//     run). Uploaded rows are matched against the Payout module's records.
//  3. Match checks per row — site / ATM, franchise, period (month + FY), approved GST mapping, GSTIN format and state
//     code, GSTIN and PAN vs the mapping, payout amount, duplicate invoice, missing data. A clean row becomes a GST
//     invoice (Draft, 'Pending at Franchise', system-generated, original PDF stored, franchise notified by push and
//     in-app); a row with issues goes to the exception queue.
//  4. Exceptions — Finance re-checks (after fixing the master data), overrides (Finance Approve right, reason, optional
//     corrected amount) or dismisses (Finance Approve right, reason).
// Invoices are created by the System actor (the ERP generates them), so the Finance executive who ran the month can
// still verify them (maker-checker compares people).
import mongoose, { Schema } from 'mongoose'
import { parse as parseCsv } from 'csv-parse/sync'
import { nextId } from '../../../db/counter.js'
import { sess, withTransaction } from '../../../db/transaction.js'
import { currentActor, getContext, runWithContext, SYSTEM_ACTOR } from '../../../lib/context.js'
import { badRequest, conflict, notFound } from '../../../lib/errors.js'
import { GSTIN_RE } from '../../../providers/gsp.js'
import { audit } from '../../audit/service.js'
import { PayoutBatch, PayoutLine } from '../../payout/monthly/model.js'
import { fyOf, monthBounds, siteByAtm, today, trail, type SiteLite } from '../../payout/common.js'
import { notifyRecipients } from '../../projects/common.js'
import { getCompanySettings } from '../../settings/service.js'
import { User } from '../../users/model.js'
import { Task } from '../../workflow/model.js'
import { emitWorkflow } from '../../workflow/service.js'
import { financeModel } from '../engine.js'
import { DEXTER_GSTIN, requireFiles } from '../shared.js'
import { monthName, storeInvoicePdf } from './pdf.js'

export const EXC_KINDS = ['Unmapped site', 'Franchise mismatch', 'Period mismatch', 'Missing GST mapping', 'Invalid GSTIN', 'GSTIN mismatch', 'PAN mismatch', 'Amount mismatch', 'Payout record missing', 'Duplicate invoice', 'Missing data'] as const
export type ExcKind = (typeof EXC_KINDS)[number]
export const EXC_STATUSES = ['Open', 'Resolved', 'Overridden', 'Dismissed'] as const
/** Payout batches whose lines are an approved payout basis. */
const APPROVED_BATCH = ['Approved', 'Released', 'Completed']
/** Allowed difference between an uploaded amount and the payout record (paise). */
export const AMOUNT_TOLERANCE = 100

export type RunRow = { atmId: string; frId?: string; pan?: string; gstin?: string; month: string; amount?: number; tds?: number; lineId?: string; batchId?: string }
export type Issue = { kind: ExcKind; detail: string }

// ── models ───────────────────────────────────────────────────────────────
export type GstRunDoc = {
  runId: string
  month: string
  fy: string
  source: 'payout' | 'upload'
  payoutFileId?: string
  statementFileId?: string
  rows: number
  generated: number
  skipped: number
  exceptions: number
  invoiceIds: string[]
  skippedRows: { atmId: string; reason: string }[]
  by: string
  byName: string
  createdAt: Date
}
const RunSchema = new Schema<GstRunDoc>(
  {
    runId: { type: String, required: true, unique: true },
    month: { type: String, index: true },
    fy: String,
    source: { type: String, enum: ['payout', 'upload'] },
    payoutFileId: String,
    statementFileId: String,
    rows: Number,
    generated: Number,
    skipped: Number,
    exceptions: Number,
    invoiceIds: [String],
    skippedRows: [{ _id: false, atmId: String, reason: String }],
    by: String,
    byName: String,
  },
  { versionKey: false, timestamps: { createdAt: true, updatedAt: false } },
)
export const GstRun = (mongoose.models.GstRun as mongoose.Model<GstRunDoc>) ?? mongoose.model<GstRunDoc>('GstRun', RunSchema, 'finance_gst_runs')

export type GstExceptionDoc = {
  excId: string
  runId: string
  month: string
  fy: string
  atmId: string
  siteId?: string
  frId?: string
  frName?: string
  issues: Issue[]
  row: RunRow
  status: (typeof EXC_STATUSES)[number]
  resolution?: { action: 'recheck' | 'override' | 'dismiss'; reason: string; by: string; byName: string; at: Date; invoiceId?: string; basicAmount?: number }
  history: { at: Date; by: string; byName: string; action: string; note?: string }[]
  createdAt: Date
  updatedAt: Date
}
const ExcSchema = new Schema<GstExceptionDoc>(
  {
    excId: { type: String, required: true, unique: true },
    runId: { type: String, index: true },
    month: { type: String, index: true },
    fy: String,
    atmId: { type: String, index: true },
    siteId: String,
    frId: { type: String, index: true },
    frName: String,
    issues: [{ _id: false, kind: String, detail: String }],
    row: { type: Schema.Types.Mixed },
    status: { type: String, enum: EXC_STATUSES, default: 'Open', index: true },
    resolution: { type: Schema.Types.Mixed },
    history: [{ _id: false, at: Date, by: String, byName: String, action: String, note: String }],
  },
  { versionKey: false, timestamps: true },
)
export const GstException = (mongoose.models.GstException as mongoose.Model<GstExceptionDoc>) ?? mongoose.model<GstExceptionDoc>('GstException', ExcSchema, 'finance_gst_exceptions')

const invoices = () => financeModel<Record<string, any>>('gst-invoices')

// ── payout read ──────────────────────────────────────────────────────────
/** Approved payout lines of a month (Payout module, read-only), keyed by ATM: taxable basis = without-TDS + adjustments. */
export async function payoutRowsFor(month: string): Promise<RunRow[]> {
  const batches = await PayoutBatch.find({ month, status: { $in: APPROVED_BATCH } }, { batchId: 1 }).lean()
  if (!batches.length) return []
  const lines = await PayoutLine.find({ batchId: { $in: batches.map((b) => b.batchId) }, vertical: { $ne: 'Business Model' } }).sort({ batchId: 1, lineId: 1 }).lean()
  return lines.map((l) => ({ atmId: l.atmId, frId: l.frId, pan: l.pan || undefined, month: l.month, amount: (l.withoutTds ?? 0) + (l.adjTotal ?? 0), tds: l.taxAmt ?? 0, lineId: l.lineId, batchId: l.batchId }))
}

/** Parse an uploaded payout CSV: ATM ID, Franchise ID, PAN, GSTIN, Month (YYYY-MM), Amount (rupees), TDS (rupees). */
export function parseUpload(csv: string, month: string): RunRow[] {
  const recs = parseCsv(csv, { columns: (h: string[]) => h.map((x) => x.trim().toLowerCase().replace(/[^a-z]/g, '')), skip_empty_lines: true, trim: true, bom: true }) as Record<string, string>[]
  const num = (v?: string) => (v === undefined || v === '' ? undefined : Math.round(Number(String(v).replace(/[,₹\s]/g, '')) * 100))
  return recs.map((r) => ({
    atmId: String(r.atmid ?? r.atm ?? '').toUpperCase(),
    frId: r.franchiseid || r.frid || undefined,
    pan: r.pan ? r.pan.toUpperCase() : undefined,
    gstin: r.gstin ? r.gstin.toUpperCase() : undefined,
    month: r.month || month,
    amount: num(r.amount ?? r.basicamount ?? r.payoutamount),
    tds: num(r.tds),
  }))
}

// ── checks ───────────────────────────────────────────────────────────────
type Ctx = { site: SiteLite | null; mapping: any; payout?: RunRow; buyerState: string }
async function checkRow(row: RunRow, month: string, seen: Set<string>, payoutByAtm: Map<string, RunRow> | null, fromException = false): Promise<{ issues: Issue[]; ctx: Ctx; skip?: string }> {
  const { gstMappingFor } = await import('./index.js')
  const issues: Issue[] = []
  const co = await getCompanySettings()
  const buyerState = (co.gstin || DEXTER_GSTIN).slice(0, 2)
  const site = row.atmId ? await siteByAtm(row.atmId) : null
  if (!row.atmId) issues.push({ kind: 'Missing data', detail: 'ATM ID is missing' })
  else if (!site) issues.push({ kind: 'Unmapped site', detail: `ATM ${row.atmId} is not in the Site Master` })
  if (site && row.frId && row.frId !== site.frId) issues.push({ kind: 'Franchise mismatch', detail: `Payout franchise ${row.frId} ≠ site franchise ${site.frId}` })
  if (row.month !== month) issues.push({ kind: 'Period mismatch', detail: `Row month ${row.month} ≠ run month ${month}` })
  else if (fyOf(row.month) !== fyOf(month)) issues.push({ kind: 'Period mismatch', detail: `Financial year ${fyOf(row.month)} ≠ ${fyOf(month)}` })
  if (row.amount === undefined || row.amount === null || Number.isNaN(row.amount)) issues.push({ kind: 'Missing data', detail: 'Payout amount is missing' })
  else if (row.amount <= 0) issues.push({ kind: 'Missing data', detail: 'Payout amount is zero or negative — nothing to invoice' })
  let payout: RunRow | undefined
  if (payoutByAtm) {
    payout = payoutByAtm.get(row.atmId)
    if (!payout) issues.push({ kind: 'Payout record missing', detail: `No approved payout record for ${row.atmId} in ${month}` })
    else if (row.amount !== undefined && Math.abs((payout.amount ?? 0) - row.amount) > AMOUNT_TOLERANCE) issues.push({ kind: 'Amount mismatch', detail: `Uploaded ${(row.amount / 100).toFixed(2)} ≠ payout ${((payout.amount ?? 0) / 100).toFixed(2)}` })
  }
  const frId = site?.frId ?? row.frId
  const mapping = frId ? await gstMappingFor(frId, monthBounds(month).end) : null
  const md = mapping?.data
  if (frId && !mapping) issues.push({ kind: 'Missing GST mapping', detail: `Franchise ${frId} has no approved GST mapping in force for ${month}` })
  if (md && md.registrationType === 'Consumer / Unregistered') return { issues: [], ctx: { site, mapping, payout, buyerState }, skip: 'Unregistered franchise — no GST invoice' }
  if (md) {
    if (!md.gstin || !GSTIN_RE.test(md.gstin)) issues.push({ kind: 'Invalid GSTIN', detail: `Mapped GSTIN "${md.gstin ?? ''}" is not a valid GSTIN` })
    else if (md.gstin.slice(0, 2) !== md.stateCode) issues.push({ kind: 'Invalid GSTIN', detail: `GSTIN state code ${md.gstin.slice(0, 2)} ≠ mapped state code ${md.stateCode}` })
    if (row.gstin && md.gstin && row.gstin !== md.gstin) issues.push({ kind: 'GSTIN mismatch', detail: `Payout GSTIN ${row.gstin} ≠ mapped ${md.gstin}` })
    if (row.gstin && !GSTIN_RE.test(row.gstin)) issues.push({ kind: 'Invalid GSTIN', detail: `Payout GSTIN "${row.gstin}" is not a valid GSTIN` })
    if (row.pan && md.panNumber && row.pan !== md.panNumber) issues.push({ kind: 'PAN mismatch', detail: `Payout PAN ${row.pan} ≠ mapped PAN ${md.panNumber}` })
  }
  const key = `${row.atmId}|${row.month}`
  const repeated = seen.has(key)
  if (repeated) issues.push({ kind: 'Duplicate invoice', detail: `${row.atmId} appears more than once for ${row.month}` })
  seen.add(key)
  if (row.atmId && !repeated) {
    const existing = await invoices().findOne({ atmId: row.atmId, 'data.month': row.month, status: { $ne: 'Rejected' } }, { recordId: 1, ext: 1 }).lean()
    if (existing?.ext?.runId && !fromException) return { issues: [], ctx: { site, mapping, payout, buyerState }, skip: `Already generated (${existing.recordId})` }
    if (existing) issues.push({ kind: 'Duplicate invoice', detail: `GST invoice ${existing.recordId} already exists for ${row.atmId} / ${row.month}` })
  }
  return { issues, ctx: { site, mapping, payout, buyerState } }
}

// ── invoice generation ───────────────────────────────────────────────────
/** Run `fn` as the System actor (the ERP generates the invoice), keeping the request context otherwise. */
const asSystem = <T>(fn: () => Promise<T>) => runWithContext({ ...(getContext() ?? { requestId: 'job' }), actor: SYSTEM_ACTOR }, fn)

async function generateInvoice(row: RunRow, ctx: Ctx, meta: { runId: string; excId?: string; by: string; byName: string; note?: string; basicAmount?: number }) {
  const { gstInvoices } = await import('./index.js')
  const md = ctx.mapping?.data
  const basic = meta.basicAmount ?? row.amount ?? 0
  const rec = await asSystem(() =>
    withTransaction(async () => {
      const created = await gstInvoices.create({
        atmId: row.atmId, fYear: fyOf(row.month), month: row.month, invoiceDate: today(), basicAmount: basic, tds: Math.max(0, row.tds ?? 0), sapCode: '',
        roundOff: 0, cashShortageDeduction: 0, disputeDeduction: 0, chargebackDeduction: 0, gstRelatedDeduction: 0, paidAmount: 0, paymentStatus: 'Unpaid',
        gstRatePct: (md?.gstRatePct ?? 18) as any, interState: !!md?.stateCode && md.stateCode !== ctx.buyerState, invoiceStatus: 'Pending at Franchise', remark: `Generated by monthly run ${meta.runId}`,
      } as any)
      const doc = await invoices().findOne({ recordId: created.recordId }, null, sess())
      const original = await storeInvoicePdf(doc!.toObject(), 'ORIGINAL')
      doc!.ext = { ...(doc!.ext ?? {}), source: 'Monthly run', runId: meta.runId, excId: meta.excId, payoutLineId: row.lineId ?? ctx.payout?.lineId, payoutBatchId: row.batchId ?? ctx.payout?.batchId, payoutAmount: ctx.payout?.amount ?? row.amount, original: { fileId: original.fileId, name: original.name, version: doc!.version, at: new Date() }, emailStatus: 'Not sent' }
      doc!.markModified('ext')
      doc!.trail.push(trail(`Generated by monthly GST run ${meta.runId} (started by ${meta.byName})`, meta.note))
      await doc!.save(sess())
      // franchise popup / alert: in-app + mobile push to the franchise's users
      const users = doc!.frId ? await User.find({ franchiseId: doc!.frId, status: 'Active' }, { userId: 1, email: 1 }, sess()).lean() : []
      await notifyRecipients({ module: 'Finance', refId: doc!.recordId, text: `Your GST invoice for ${monthName(row.month)} (ATM ${row.atmId}) is ready — download, sign, stamp and upload it`, recipients: users.map((u) => ({ userId: u.userId, email: u.email })), push: true })
      return doc!.toObject()
    }),
  )
  return rec
}

// ── run ──────────────────────────────────────────────────────────────────
export type RunInput = { month: string; source: 'payout' | 'upload'; csv?: string; rows?: RunRow[]; payoutFileId?: string; statementFileId?: string }
export async function runMonth(input: RunInput) {
  const { month } = input
  if (month > today().slice(0, 7)) throw badRequest('A GST run is for a month that has started', undefined, 'FUTURE_MONTH')
  await requireFiles([input.payoutFileId, input.statementFileId])
  const payoutRows = await payoutRowsFor(month)
  let rows: RunRow[]
  let payoutByAtm: Map<string, RunRow> | null = null
  if (input.source === 'payout') {
    rows = payoutRows
    if (!rows.length) throw conflict(`No approved payout batch for ${month} — upload the payout file instead`, 'NO_PAYOUT_DATA')
  } else {
    rows = input.rows?.length ? input.rows.map((r) => ({ ...r, atmId: String(r.atmId ?? '').toUpperCase(), month: r.month || month })) : input.csv ? parseUpload(input.csv, month) : []
    if (!rows.length) throw badRequest('Upload the payout file (CSV) or send rows', undefined, 'NO_ROWS')
    if (rows.length > 5000) throw badRequest('At most 5000 rows per run', undefined, 'TOO_MANY_ROWS')
    payoutByAtm = new Map(payoutRows.map((r) => [r.atmId, r]))
  }
  const a = currentActor()
  const runId = await nextId(`GSTRUN-${month.replace('-', '')}`, 2)
  const seen = new Set<string>()
  const out = { invoiceIds: [] as string[], skippedRows: [] as { atmId: string; reason: string }[], exceptions: 0 }
  for (const row of rows) {
    const { issues, ctx, skip } = await checkRow(row, month, seen, payoutByAtm)
    if (skip) {
      out.skippedRows.push({ atmId: row.atmId, reason: skip })
      continue
    }
    if (issues.length) {
      await upsertException(runId, month, row, ctx, issues)
      out.exceptions++
      continue
    }
    const rec = await generateInvoice(row, ctx, { runId, by: a.userId, byName: a.name })
    out.invoiceIds.push(rec.recordId)
  }
  const [run] = await GstRun.create([{ runId, month, fy: fyOf(month), source: input.source, payoutFileId: input.payoutFileId, statementFileId: input.statementFileId, rows: rows.length, generated: out.invoiceIds.length, skipped: out.skippedRows.length, exceptions: out.exceptions, invoiceIds: out.invoiceIds, skippedRows: out.skippedRows, by: a.userId, byName: a.name }])
  await audit({ entity: 'Finance:gst-runs', ref: runId, action: 'Monthly GST run', detail: `${month}: ${rows.length} row(s), ${out.invoiceIds.length} invoice(s), ${out.exceptions} exception(s), ${out.skippedRows.length} skipped` })
  await completeMonthlyTask(month, `Run ${runId}`)
  return run!.toObject()
}

async function upsertException(runId: string, month: string, row: RunRow, ctx: Ctx, issues: Issue[]) {
  const a = currentActor()
  const base = { runId, month, fy: fyOf(month), atmId: row.atmId, siteId: ctx.site?.siteId, frId: ctx.site?.frId ?? row.frId, frName: ctx.mapping?.data?.franchiseeName, issues, row: { ...row, lineId: row.lineId ?? ctx.payout?.lineId, batchId: row.batchId ?? ctx.payout?.batchId } }
  const open = await GstException.findOne({ month, atmId: row.atmId, status: 'Open' })
  if (open) {
    Object.assign(open, base)
    open.history.push({ at: new Date(), by: a.userId, byName: a.name, action: `Re-checked in run ${runId}`, note: issues.map((i) => i.kind).join(', ') })
    await open.save()
    return open.toObject()
  }
  const [e] = await GstException.create([{ excId: await nextId('GSTEX', 5), ...base, status: 'Open', history: [{ at: new Date(), by: a.userId, byName: a.name, action: `Raised by run ${runId}`, note: issues.map((i) => i.kind).join(', ') }] }])
  return e!.toObject()
}

// ── exception queue ──────────────────────────────────────────────────────
/** Issues an override cannot get past: no site to bill, or an invoice already exists for the ATM and month. */
const HARD: ExcKind[] = ['Unmapped site', 'Duplicate invoice', 'Missing data']

export async function resolveException(excId: string, input: { action: 'recheck' | 'override' | 'dismiss'; reason: string; basicAmount?: number }) {
  const e = await GstException.findOne({ excId })
  if (!e) throw notFound('GST exception')
  if (e.status !== 'Open') throw conflict(`Exception ${excId} is already ${e.status}`, 'INVALID_STATE')
  const a = currentActor()
  const now = new Date()
  const row = e.toObject().row
  if (input.action === 'dismiss') {
    e.status = 'Dismissed'
    e.resolution = { action: 'dismiss', reason: input.reason, by: a.userId, byName: a.name, at: now }
    e.history.push({ at: now, by: a.userId, byName: a.name, action: 'Dismissed', note: input.reason })
    await e.save()
    await audit({ entity: 'Finance:gst-exceptions', ref: excId, action: 'GST exception dismissed', detail: input.reason })
    return { exception: e.toObject(), invoice: null }
  }
  const payoutRows = await payoutRowsFor(e.month)
  const run = await GstRun.findOne({ runId: e.runId }, { source: 1 }).lean()
  const payoutByAtm = run?.source === 'upload' ? new Map(payoutRows.map((r) => [r.atmId, r])) : null
  const effRow = { ...row, ...(input.basicAmount !== undefined ? { amount: input.basicAmount } : {}) }
  const { issues, ctx, skip } = await checkRow(effRow, e.month, new Set(), payoutByAtm, true)
  if (skip) {
    e.status = 'Dismissed'
    e.resolution = { action: input.action, reason: `${input.reason} (${skip})`, by: a.userId, byName: a.name, at: now }
    e.history.push({ at: now, by: a.userId, byName: a.name, action: 'Closed on re-check', note: skip })
    await e.save()
    return { exception: e.toObject(), invoice: null }
  }
  if (input.action === 'recheck' && issues.length) {
    e.issues = issues
    e.history.push({ at: now, by: a.userId, byName: a.name, action: 'Re-checked — still open', note: issues.map((i) => i.kind).join(', ') })
    await e.save()
    return { exception: e.toObject(), invoice: null }
  }
  if (input.action === 'override') {
    const hard = issues.filter((i) => HARD.includes(i.kind))
    if (hard.length) throw conflict(`Cannot override: ${hard.map((i) => i.detail).join('; ')}`, 'OVERRIDE_BLOCKED', { issues: hard })
  }
  const invoice = await generateInvoice(effRow, ctx, { runId: e.runId, excId, by: a.userId, byName: a.name, note: `${input.action === 'override' ? `Exception ${excId} overridden` : `Exception ${excId} cleared on re-check`} by ${a.name}: ${input.reason}`, basicAmount: input.basicAmount })
  e.status = input.action === 'override' ? 'Overridden' : 'Resolved'
  e.resolution = { action: input.action, reason: input.reason, by: a.userId, byName: a.name, at: now, invoiceId: invoice.recordId, basicAmount: input.basicAmount }
  e.history.push({ at: now, by: a.userId, byName: a.name, action: input.action === 'override' ? `Overridden → ${invoice.recordId}` : `Resolved → ${invoice.recordId}`, note: input.reason })
  if (input.action === 'recheck') e.issues = []
  await e.save()
  await GstRun.updateOne({ runId: e.runId }, { $push: { invoiceIds: invoice.recordId }, $inc: { generated: 1 } })
  await audit({ entity: 'Finance:gst-exceptions', ref: excId, action: input.action === 'override' ? 'GST exception overridden' : 'GST exception resolved', detail: `${input.reason} → ${invoice.recordId}`, after: { issues: e.issues, basicAmount: input.basicAmount } })
  return { exception: e.toObject(), invoice }
}

// ── monthly task ─────────────────────────────────────────────────────────
export const taskRef = (month: string) => `GSTTASK-${month}`
export const prevMonth = (d = new Date()) => {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1))
  return t.toISOString().slice(0, 7)
}
/** Create the monthly "Generate GST invoices" task (idempotent: one per month). */
export async function ensureMonthlyTask(month = prevMonth()) {
  const exists = await Task.findOne({ refId: taskRef(month) }, { taskId: 1, status: 1 }).lean()
  if (exists) return { created: false, taskId: exists.taskId, status: exists.status }
  const r = await emitWorkflow({ module: 'Finance', event: 'Assign', refId: taskRef(month), vars: { Current_Status: 'Pending', Pending_Action: `Generate GST invoices for ${monthName(month)}` }, nextAction: { title: `Generate GST invoices for ${monthName(month)}`, dueHours: 72, priority: 'High' } })
  return { created: true, taskId: r.task?.taskId, status: r.task?.status }
}
async function completeMonthlyTask(month: string, note: string) {
  const now = new Date()
  await Task.updateMany({ refId: taskRef(month), status: { $in: ['Pending', 'In Progress', 'Overdue'] } }, { $set: { status: 'Completed', completedAt: now }, $push: { history: { at: now, by: currentActor().name, text: `Completed: ${note}` } } })
}
