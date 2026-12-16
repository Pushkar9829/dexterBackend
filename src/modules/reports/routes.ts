import { Router } from 'express'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { bizId, requireAnyRight, sendCsv } from '../projects/common.js'
import { audit } from '../audit/service.js'
import { franchiseeSummary, noticesFor, staffSummary } from './dashboard.js'
import { ReportSavedView, ReportSchedule, ReportSheetRow, SHEETS, SHEET_NAMES, type SheetId } from './model.js'
import * as svc from './service.js'
import * as mis from './mis.js'

/** Reports hub, financial sheets, monthly MIS, saved views and schedules. Rights: right(Reports, …). */
export const reportsRouter = Router()
const p = (v: unknown) => String(v)
const sheetEditor = requireAnyRight(['Reports', 'Create'], ['Finance', 'Edit'])
const runQ = z.object({ from: zIsoDate.optional(), to: zIsoDate.optional(), q: z.string().max(100).optional() })
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Expected YYYY-MM')

reportsRouter.get('/', requireRight('Reports', 'View'), async (_req, res) => {
  res.json(svc.catalog())
})

// ── Financial sheets (list → record → update) ──
const sheetParam = z.object({ sheet: z.enum(SHEETS) })
reportsRouter.get('/sheets/:sheet', requireRight('Reports', 'View'), validate({ params: sheetParam, query: paginationQuery.extend({ atmId: z.string().optional(), fy: z.string().optional(), month: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  const sheet = req.valid.params.sheet as SheetId
  const filter: Record<string, unknown> = { sheet, ...(q.atmId ? { atmId: q.atmId.toUpperCase() } : {}), ...(q.fy ? { 'data.fy': q.fy } : {}), ...(q.month ? { 'data.month': q.month } : {}), ...textFilter(q.q, ['rowId', 'atmId', 'siteId', 'frId', 'data.franchise', 'data.location']) }
  const page = await paginate(ReportSheetRow, filter, q, { defaultSort: 'rowId', projection: { history: 0 } })
  res.json({ sheet, name: SHEET_NAMES[sheet], columns: svc.sheetColumns(page.items), ...page })
})
reportsRouter.get('/sheets/:sheet/export.csv', requireRight('Reports', 'Export'), validate({ params: sheetParam }), async (req, res) => {
  const sheet = req.valid.params.sheet as SheetId
  const rows = await ReportSheetRow.find({ sheet }).sort('rowId').lean()
  const cols = svc.sheetColumns(rows)
  await svc.logExport(sheet, rows.length)
  sendCsv(res, `report-${sheet}`, ['Row', ...cols.map((c) => c.label)], rows.map((r) => [r.rowId, ...cols.map((c) => r.data[c.key] ?? '')]))
})
reportsRouter.get('/sheets/:sheet/:rowId', requireRight('Reports', 'View'), validate({ params: sheetParam.extend({ rowId: z.string().max(40) }) }), async (req, res) => {
  const r = await ReportSheetRow.findOne({ sheet: req.valid.params.sheet, rowId: req.valid.params.rowId }).lean()
  if (!r) throw notFound('Report row')
  res.json(r)
})
const cells = z.record(z.string().regex(/^[A-Za-z][\w.-]{0,40}$/), z.union([z.string().max(5000), z.number(), z.null()])).refine((o) => Object.keys(o).length <= 80, 'Too many columns')
reportsRouter.post('/sheets/:sheet', sheetEditor, validate({ params: sheetParam, body: z.object({ data: cells }) }), async (req, res) => {
  res.status(201).json(await svc.addSheetRow(req.valid.params.sheet as SheetId, req.valid.body.data))
})
reportsRouter.patch('/sheets/:sheet/:rowId', sheetEditor, validate({ params: sheetParam.extend({ rowId: z.string().max(40) }), body: z.object({ data: cells, version: z.number().int().min(1).optional() }) }), async (req, res) => {
  res.json(await svc.updateSheetRow(req.valid.params.sheet as SheetId, req.valid.params.rowId, req.valid.body.data, req.valid.body.version))
})
reportsRouter.delete('/sheets/:sheet/:rowId', sheetEditor, validate({ params: sheetParam.extend({ rowId: z.string().max(40) }), body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.deleteSheetRow(req.valid.params.sheet as SheetId, req.valid.params.rowId, req.valid.body.reason))
})
reportsRouter.post('/sheets/:sheet/import', requireAnyRight(['Reports', 'Create'], ['Finance', 'Edit'], ['Finance', 'Import']), validate({ params: sheetParam, body: z.object({ rows: z.array(cells).min(1).max(5000), mode: z.enum(['append', 'replace']).default('append') }) }), async (req, res) => {
  res.status(201).json(await svc.importSheet(req.valid.params.sheet as SheetId, req.valid.body.rows, req.valid.body.mode))
})

// ── Monthly MIS ──
reportsRouter.get('/monthly/cbr-mis', requireRight('Reports', 'View'), validate({ query: z.object({ month }) }), async (req, res) => {
  res.json(await svc.cbrMis(req.valid.query.month))
})
reportsRouter.get('/monthly/cbr-mis/export.csv', requireRight('Reports', 'Export'), validate({ query: z.object({ month }) }), async (req, res) => {
  const out = await svc.cbrMis(req.valid.query.month)
  const keys = Object.keys(out.rows[0] ?? { refId: '', atmId: '', date: '' })
  await svc.logExport(`cbr-mis/${out.month}`, out.rows.length)
  sendCsv(res, `cbr-mis-${out.month}`, keys, out.rows.map((r) => keys.map((k) => (k.endsWith('AmountPaise') ? (Number(r[k] ?? 0) / 100).toFixed(2) : r[k]))))
})
reportsRouter.get('/monthly/txns', requireRight('Reports', 'View'), validate({ query: z.object({ month }) }), async (req, res) => {
  res.json(await svc.txnsMonthly(req.valid.query.month))
})
reportsRouter.get('/monthly/txns/export.csv', requireRight('Reports', 'Export'), validate({ query: z.object({ month }) }), async (req, res) => {
  const out = await svc.txnsMonthly(req.valid.query.month)
  await svc.logExport(`txns/${out.month}`, out.rows.length)
  sendCsv(res, `monthly-txns-${out.month}`, ['ATM ID', 'Site ID', 'Franchise', 'State', 'Model', 'Financial', 'Non-financial', 'Total', 'Cash withdrawal (INR)'], out.rows.map((r) => [r.atmId, r.siteId, r.frId, r.state, r.model, r.financial, r.nonFinancial, r.total, (r.cashWithdrawalAmountPaise / 100).toFixed(2)]))
})

// ── Monthly MIS computed from Transaction Data / daily CBR + EOD (v2 screens /reports/monthly-txns, /reports/monthly-cbr-mis) ──
const misText = (max: number) => z.string().trim().max(max).optional().transform((v) => v || undefined)
reportsRouter.get('/monthly/txns-daily', requireRight('Reports', 'View'), validate({ query: z.object({ month, siteId: misText(60), atmId: misText(40).transform((v) => v?.toUpperCase()), model: misText(60), frId: misText(40) }) }), async (req, res) => {
  const { month: m, ...f } = req.valid.query
  res.json(await mis.txnsDaily(m, f))
})
reportsRouter.get('/monthly/cbr-mis/detail', requireRight('Reports', 'View'), validate({
  query: z.object({
    month, from: zIsoDate.optional(), to: zIsoDate.optional(), siteId: misText(60), atmId: misText(40).transform((v) => v?.toUpperCase()), frId: misText(40), status: misText(40), eod: misText(40),
    deno: z.coerce.number().int().refine((d) => [100, 200, 500, 1000, 2000].includes(d), 'Unknown denomination').optional(), minDispense: z.coerce.number().min(0).optional(),
  }),
}), async (req, res) => {
  const { month: m, ...f } = req.valid.query
  res.json(await mis.cbrMisDetail(m, f))
})

// ── DLR2 / DLR3 sheets (per ATM; rows in report_sheet_rows) ──
const dlrKind = z.object({ kind: z.enum(['dlr2', 'dlr3']) })
reportsRouter.get('/dlr/:kind', requireRight('Reports', 'View'), validate({ params: dlrKind }), async (req, res) => {
  res.json(await mis.dlrSummary(req.valid.params.kind))
})
reportsRouter.get('/dlr/:kind/:atmId', requireRight('Reports', 'View'), validate({ params: dlrKind.extend({ atmId: z.string().trim().min(1).max(40) }) }), async (req, res) => {
  res.json(await mis.dlrSheet(req.valid.params.kind, req.valid.params.atmId))
})
reportsRouter.put('/dlr/:kind/:atmId', sheetEditor, validate({ params: dlrKind.extend({ atmId: z.string().trim().min(1).max(40) }), body: z.object({ rows: z.array(cells).max(2000) }).strict() }), async (req, res) => {
  res.json(await mis.saveDlrSheet(req.valid.params.kind, req.valid.params.atmId, req.valid.body.rows))
})

// ── Saved views ──
reportsRouter.get('/saved-views', requireRight('Reports', 'View'), async (req, res) => {
  res.json({ items: await ReportSavedView.find({ ownerUserId: req.auth!.userId }).sort('-createdAt').lean() })
})
reportsRouter.post('/saved-views', requireRight('Reports', 'View'), validate({ body: z.object({ name: z.string().trim().min(2).max(100), reportId: z.string().max(60), category: z.string().max(40).default('all'), range: z.string().max(20).default('all'), query: z.string().max(200).default('') }) }), async (req, res) => {
  if (!svc.getReport(req.valid.body.reportId)) throw notFound('Report')
  const v = await ReportSavedView.create({ ...req.valid.body, viewId: await bizId('RPTVIEW', 'SV', 4), ownerUserId: req.auth!.userId, by: req.auth!.name })
  await audit({ entity: 'ReportSavedView', ref: v.viewId, action: 'Saved view created' })
  res.status(201).json(v.toObject())
})
reportsRouter.delete('/saved-views/:id', requireRight('Reports', 'View'), async (req, res) => {
  const r = await ReportSavedView.deleteOne({ viewId: p(req.params.id), ownerUserId: req.auth!.userId })
  if (!r.deletedCount) throw notFound('Saved view')
  await audit({ entity: 'ReportSavedView', ref: p(req.params.id), action: 'Saved view deleted' })
  res.json({ deleted: true })
})

// ── Scheduled exports ──
reportsRouter.get('/schedules', requireRight('Reports', 'View'), async (_req, res) => {
  res.json({ items: await ReportSchedule.find().sort('scheduleId').lean() })
})
reportsRouter.post('/schedules', requireRight('Reports', 'Export'), validate({ body: z.object({ reportId: z.string().max(60), frequency: z.enum(['Daily', 'Weekly', 'Monthly']), time: z.string().regex(/^\d{2}:\d{2}$/), recipients: z.array(z.string().email()).min(1).max(20), format: z.enum(['.csv', '.xlsx']).default('.csv') }) }), async (req, res) => {
  if (!svc.getReport(req.valid.body.reportId)) throw notFound('Report')
  const s = await ReportSchedule.create({ ...req.valid.body, scheduleId: await bizId('RPTSCH', 'SCH', 4), active: true, createdBy: req.auth!.userId, createdByName: req.auth!.name })
  await audit({ entity: 'ReportSchedule', ref: s.scheduleId, action: 'Report schedule created', after: s.toObject() })
  res.status(201).json(s.toObject())
})
reportsRouter.patch('/schedules/:id', requireRight('Reports', 'Export'), validate({ body: z.object({ active: z.boolean().optional(), frequency: z.enum(['Daily', 'Weekly', 'Monthly']).optional(), time: z.string().regex(/^\d{2}:\d{2}$/).optional(), recipients: z.array(z.string().email()).min(1).max(20).optional() }).strict() }), async (req, res) => {
  const before = await ReportSchedule.findOne({ scheduleId: p(req.params.id) }).lean()
  if (!before) throw notFound('Schedule')
  const s = await ReportSchedule.findOneAndUpdate({ scheduleId: p(req.params.id) }, req.valid.body, { new: true }).lean()
  await audit({ entity: 'ReportSchedule', ref: p(req.params.id), action: 'Report schedule changed', before, after: s })
  res.json(s)
})
/** Soft delete (reason mandatory, audited): Reports Delete or the Export right that manages schedules. */
reportsRouter.delete('/schedules/:id', requireAnyRight(['Reports', 'Delete'], ['Reports', 'Export']), validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  const s = await ReportSchedule.findOneAndUpdate({ scheduleId: p(req.params.id) }, { $set: { deleted: true, active: false, deletedAt: new Date(), deletedBy: req.auth!.userId, deletedByName: req.auth!.name, deleteReason: req.valid.body.reason } }, { new: true }).lean()
  if (!s) throw notFound('Schedule')
  await audit({ entity: 'ReportSchedule', ref: s.scheduleId, action: 'Report schedule deleted (soft)', detail: req.valid.body.reason })
  res.json({ deleted: true, scheduleId: s.scheduleId })
})
reportsRouter.post('/schedules/:id/run', requireRight('Reports', 'Export'), async (req, res) => {
  res.json(await svc.runSchedule(p(req.params.id)))
})

// ── Run / export a hub report (keep last: /:id) ──
reportsRouter.get('/:id/export.csv', requireRight('Reports', 'Export'), validate({ query: runQ }), async (req, res) => {
  const out = await svc.runReport(p(req.params.id), req.valid.query)
  const csv = svc.reportCsv(out)
  await svc.logExport(out.report.id, out.rows.length)
  sendCsv(res, `report-${out.report.id}`, csv.headers, csv.rows)
})
reportsRouter.get('/:id', requireRight('Reports', 'View'), validate({ query: runQ.extend({ limit: z.coerce.number().int().min(1).max(5000).default(500) }) }), async (req, res) => {
  const out = await svc.runReport(p(req.params.id), req.valid.query)
  res.json({ ...out, total: out.rows.length, rows: out.rows.slice(0, req.valid.query.limit) })
})

/** Dashboard + notices: every signed-in user (franchisees get their own franchise summary). */
export const dashboardRouter = Router()
dashboardRouter.get('/summary', async (req, res) => {
  const a = req.auth!
  res.json((a.ownFranchiseOnly ?? a.role === 'Franchisee') ? { role: a.role, ...(await franchiseeSummary(a.franchiseId ?? '__none__', a.userId)) } : { role: a.role, ...(await staffSummary()) })
})
dashboardRouter.get('/notices', validate({ query: z.object({ unread: z.enum(['true', 'false']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }) }), async (req, res) => {
  res.json(await noticesFor(req.auth!.userId, { unread: req.valid.query.unread === 'true', limit: req.valid.query.limit }))
})
