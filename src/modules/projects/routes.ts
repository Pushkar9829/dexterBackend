import { Router } from 'express'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { requireAction, requireRight, requireRole } from '../../middleware/rbac.js'
import { franchiseeOnly, sendCsv } from './common.js'
import { ENTRY_STAGES, INSTALL_STATUSES, LIFECYCLES, PHOTO_STAGES, SITE_CATEGORIES, SiteInstallation, type InstallDoc } from './model.js'
import * as svc from './service.js'

const p = (v: unknown) => String(v)
const crm = requireRole(...svc.CRM_ROLES)
const admin = requireRole(...svc.ADMIN_ROLES)

/** Projects (site master project overlay). Staff only. */
export const projectsRouter = Router()
const listQ = paginationQuery.extend({ frId: z.string().optional(), state: z.string().optional(), lifecycle: z.enum(LIFECYCLES).optional(), pending: z.string().optional(), executive: z.string().optional() })
async function filteredRows(q: z.infer<typeof listQ>) {
  let rows = await svc.projectRows({ frId: q.frId, state: q.state })
  if (q.lifecycle) rows = rows.filter((r) => r.lifecycle === q.lifecycle)
  if (q.pending) rows = rows.filter((r) => r.pending.includes(q.pending!))
  if (q.executive) rows = rows.filter((r) => r.executive === q.executive)
  if (q.q) {
    const s = q.q.toLowerCase()
    rows = rows.filter((r) => [r.siteId, r.atmId, r.loiNumber, r.siteName, r.franchise, r.frId].some((v) => v?.toLowerCase().includes(s)))
  }
  return rows
}
projectsRouter.get('/', requireAction('View'), validate({ query: listQ }), async (req, res) => {
  const q = req.valid.query
  const rows = await filteredRows(q)
  const sortKey = (q.sort ?? 'siteId').replace(/^-/, '') as keyof (typeof rows)[number]
  const dir = q.sort?.startsWith('-') ? -1 : 1
  rows.sort((a, b) => String(a[sortKey] ?? '').localeCompare(String(b[sortKey] ?? '')) * dir)
  const counts = Object.fromEntries(LIFECYCLES.map((l) => [l, rows.filter((r) => r.lifecycle === l).length]))
  res.json({ items: rows.slice((q.page - 1) * q.limit, q.page * q.limit), page: q.page, limit: q.limit, total: rows.length, pages: Math.max(1, Math.ceil(rows.length / q.limit)), lifecycleCounts: counts })
})
projectsRouter.get('/summary', requireAction('View'), async (_req, res) => {
  const rows = await svc.projectRows()
  const pending: Record<string, number> = {}
  rows.forEach((r) => r.pending.forEach((c) => (pending[c] = (pending[c] ?? 0) + 1)))
  res.json({ total: rows.length, lifecycle: Object.fromEntries(LIFECYCLES.map((l) => [l, rows.filter((r) => r.lifecycle === l).length])), pending, installationsRunning: await SiteInstallation.countDocuments({ status: { $ne: 'Approved' } }), pendingAdminApproval: await SiteInstallation.countDocuments({ status: 'Pending Admin Approval' }) })
})
projectsRouter.get('/export.csv', requireAction('Export'), validate({ query: listQ }), async (req, res) => {
  const rows = await filteredRows(req.valid.query)
  sendCsv(res, 'site-master-projects', ['Project ID', 'Site ID', 'ATM ID', 'LOI Number', 'Site Name', 'Franchise', 'Location', 'Model', 'Category', 'Executive', 'Start', 'Target', 'Lifecycle', 'Completion %', 'Pending'], rows.map((r) => [r.projectId, r.siteId, r.atmId, r.loiNumber, r.siteName, r.franchise, r.location, r.model, r.siteCategory, r.executive, r.startDate, r.targetDate, r.lifecycle, r.completionPct, r.pending.join('; ')]))
})
projectsRouter.get('/:siteId', requireAction('View'), async (req, res) => {
  res.json(await svc.projectDetail(p(req.params.siteId)))
})
projectsRouter.patch('/:siteId', crm, requireAction('Edit'), validate({ body: z.object({ loiNumber: z.string().trim().max(40).optional(), siteName: z.string().trim().min(2).max(150).optional(), siteCategory: z.enum(SITE_CATEGORIES).optional(), startDate: zIsoDate.optional(), targetDate: zIsoDate.optional() }).strict() }), async (req, res) => {
  res.json(await svc.saveProject(p(req.params.siteId), req.valid.body))
})
projectsRouter.post('/:siteId/ownership', crm, requireAction('Assign'), validate({ body: z.object({ field: z.enum(['Project Executive', 'Site Owner']), to: z.string().trim().min(2).max(100), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.changeOwnership(p(req.params.siteId), req.valid.body.field, req.valid.body.to, req.valid.body.reason))
})
projectsRouter.post('/:siteId/close', requireRole('Super Admin', 'Admin', 'Project Head'), validate({ body: z.object({ status: z.enum(['Closed', 'Archived']), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.closeProject(p(req.params.siteId), req.valid.body.status, req.valid.body.reason))
})
projectsRouter.post('/:siteId/restore', requireRole('Super Admin', 'Admin', 'Project Head'), validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.restoreProject(p(req.params.siteId), req.valid.body.reason))
})

/** Site Installation (staff: CRM / Project Executive / Admin). */
export const installationsRouter = Router()
const listInst = paginationQuery.extend({ siteId: z.string().optional(), frId: z.string().optional(), status: z.enum(INSTALL_STATUSES).optional(), approval: z.enum(['Not Submitted', 'Pending', 'Approved', 'Rejected']).optional(), executive: z.string().optional() })
installationsRouter.get('/', requireAction('View'), validate({ query: listInst }), async (req, res) => {
  const q = req.valid.query
  const page = await paginate(SiteInstallation, { ...pickFilters(q, ['siteId', 'frId', 'status', 'approval', 'executive']), ...textFilter(q.q, ['installId', 'siteId', 'atmId', 'frId', 'executive', 'crmExecutive']) }, q, { defaultSort: '-updatedAt', projection: { versions: 0, history: 0 } })
  res.json({ ...page, items: await Promise.all(page.items.map(async (r) => { const d = await svc.decorate({ ...r, versions: [], history: [] } as InstallDoc); return { ...r, completion: d.completion, currentStage: d.currentStage, overall: d.overall } })) })
})
installationsRouter.get('/checklists', requireAction('View'), async (_req, res) => {
  res.json(await svc.getChecklists())
})
const itemSchema = z.object({ key: z.string().regex(/^[a-z0-9_]{2,40}$/), label: z.string().trim().min(2).max(80), statuses: z.array(z.string().max(30)).min(1).max(10), photos: z.enum(['Multiple', 'Optional', 'None']), mandatory: z.boolean(), active: z.boolean() })
installationsRouter.put('/checklists', requireRight('Setup', 'Edit'), validate({ body: z.object({ readiness: z.array(itemSchema).max(50), equipment: z.array(itemSchema).max(50) }) }), async (req, res) => {
  res.json(await svc.setChecklists(req.valid.body))
})
installationsRouter.get('/export.csv', requireAction('Export'), async (_req, res) => {
  const recs = await SiteInstallation.find().sort('installId').lean<InstallDoc[]>()
  const rows = await Promise.all(recs.map(async (r) => { const d = await svc.decorate(r); return [r.installId, r.siteId, r.atmId, r.frId, r.executive, r.crmExecutive, r.status, r.approval, d.currentStage!.label, `${d.completion.pct}%`, r.activation.techLive, r.activation.techLiveDate, r.activation.cashLive, r.activation.cashLiveDate, d.overall, r.submittedBy, r.submittedAt, r.approvedBy, r.approvedAt] }))
  sendCsv(res, 'site-installations', ['Installation ID', 'Site ID', 'ATM ID', 'Franchise', 'Project Executive', 'CRM Executive', 'Status', 'Admin Approval', 'Current Stage', 'Completion %', 'Tech Live', 'Tech Live Date', 'Cash Live', 'Cash Live Date', 'Overall Status', 'Submitted By', 'Submitted At', 'Approved By', 'Approved At'], rows)
})
installationsRouter.get('/:id', requireAction('View'), async (req, res) => {
  const r = await SiteInstallation.findOne({ installId: p(req.params.id) }).lean<InstallDoc>()
  if (!r) throw notFound('Installation record')
  res.json(await svc.decorate(r))
})
installationsRouter.post('/', crm, requireAction('Create'), validate({ body: z.object({ site: z.string().trim().min(3).max(40), executive: z.string().trim().min(2).max(100), crmExecutive: z.string().trim().min(2).max(100), targetDate: zIsoDate }) }), async (req, res) => {
  const out = await svc.startInstallation(req.valid.body.site, req.valid.body)
  res.status(out.existed ? 200 : 201).json(out)
})
const entryBody = z.object({ status: z.string().trim().min(1).max(40).optional(), value: z.string().max(150).optional(), franchiseRemark: z.string().max(500).optional() }).strict()
installationsRouter.patch('/:id/entries/:stage/:key', crm, requireAction('Edit'), validate({ params: z.object({ id: z.string(), stage: z.enum(ENTRY_STAGES), key: z.string().max(40) }), body: entryBody.omit({ franchiseRemark: true }) }), async (req, res) => {
  res.json(await svc.updateEntry(req.valid.params.id, req.valid.params.stage, req.valid.params.key, req.valid.body, 'CRM'))
})
const activationBody = z.object({ techLive: z.enum(['Pending', 'Live']).optional(), techLiveDate: z.string().max(10).optional(), cashLive: z.enum(['Pending', 'Live']).optional(), cashLiveDate: z.string().max(10).optional(), projectionDate: z.string().max(10).optional(), remarks: z.string().max(500).optional() }).strict()
installationsRouter.patch('/:id/activation', crm, requireAction('Edit'), validate({ body: activationBody }), async (req, res) => {
  res.json(await svc.updateActivation(p(req.params.id), req.valid.body, 'CRM'))
})
installationsRouter.put('/:id/final-remarks', crm, requireAction('Edit'), validate({ body: z.object({ text: z.string().max(2000) }) }), async (req, res) => {
  res.json(await svc.setFinalRemarks(p(req.params.id), req.valid.body.text))
})
const photoBody = z.object({ stage: z.enum(PHOTO_STAGES), itemKey: z.string().max(40), name: z.string().trim().min(1).max(200), fileId: z.string().max(40).optional(), source: z.enum(['GPS Camera', 'Gallery', 'CRM Upload']).default('CRM Upload'), gps: z.string().max(60).optional(), replacesId: z.string().max(60).optional() })
installationsRouter.post('/:id/photos', crm, requireAction('Edit'), validate({ body: photoBody }), async (req, res) => {
  res.status(201).json(await svc.addPhoto(p(req.params.id), req.valid.body, 'CRM'))
})
installationsRouter.post('/:id/photos/:photoId/review', crm, requireAction('Edit'), validate({ body: z.object({ decision: z.enum(['Accepted', 'Rejected']), reason: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.reviewPhoto(p(req.params.id), p(req.params.photoId), req.valid.body.decision, req.valid.body.reason))
})
installationsRouter.delete('/:id/photos/:photoId', crm, requireAction('Edit'), validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.deletePhoto(p(req.params.id), p(req.params.photoId), req.valid.body.reason))
})
installationsRouter.post('/:id/entries/:stage/:key/review', crm, requireAction('Edit'), validate({ params: z.object({ id: z.string(), stage: z.enum([...ENTRY_STAGES, 'activation']), key: z.string().max(40) }), body: z.object({ decision: z.enum(['Verified', 'Correction Requested']), remark: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.reviewEntry(req.valid.params.id, req.valid.params.stage, req.valid.params.key, req.valid.body.decision, req.valid.body.remark))
})
installationsRouter.post('/:id/request-correction', crm, requireAction('Edit'), validate({ body: z.object({ remark: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  res.json(await svc.requestCorrection(p(req.params.id), req.valid.body.remark))
})
installationsRouter.post('/:id/submit', crm, requireAction('Edit'), async (req, res) => {
  res.json(await svc.submitForApproval(p(req.params.id)))
})
installationsRouter.post('/:id/decision', admin, validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), remarks: z.string().max(1000).default('') }) }), async (req, res) => {
  res.json(await svc.adminDecision(p(req.params.id), req.valid.body.decision, req.valid.body.remarks))
})
installationsRouter.post('/:id/reopen', admin, validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  res.json(await svc.reopenRecord(p(req.params.id), req.valid.body.reason))
})
installationsRouter.post('/:id/reassign', crm, requireAction('Assign'), validate({ body: z.object({ field: z.enum(['executive', 'crmExecutive']), to: z.string().trim().min(2).max(100), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.reassignInstall(p(req.params.id), req.valid.body.field, req.valid.body.to, req.valid.body.reason))
})

/** Franchise mobile app: own installations (same statuses / photos / remarks as the CRM portal). */
export const myInstallationsRouter = Router()
myInstallationsRouter.use(franchiseeOnly)
myInstallationsRouter.get('/', async (req, res) => {
  const recs = await SiteInstallation.find({ frId: req.auth!.franchiseId }).sort('-updatedAt').lean<InstallDoc[]>()
  res.json({ items: await Promise.all(recs.map((r) => svc.decorate(r, true))) })
})
myInstallationsRouter.get('/:id', async (req, res) => {
  const r = await SiteInstallation.findOne({ installId: p(req.params.id), frId: req.auth!.franchiseId }).lean<InstallDoc>()
  if (!r) throw notFound('Installation record')
  res.json(await svc.decorate(r, true))
})
myInstallationsRouter.patch('/:id/entries/:stage/:key', validate({ params: z.object({ id: z.string(), stage: z.enum(ENTRY_STAGES), key: z.string().max(40) }), body: entryBody }), async (req, res) => {
  res.json(await svc.decorate(await svc.updateEntry(req.valid.params.id, req.valid.params.stage, req.valid.params.key, req.valid.body, 'Franchise', req.auth!.franchiseId), true))
})
myInstallationsRouter.patch('/:id/activation', validate({ body: activationBody }), async (req, res) => {
  res.json(await svc.decorate(await svc.updateActivation(p(req.params.id), req.valid.body, 'Franchise', req.auth!.franchiseId), true))
})
myInstallationsRouter.post('/:id/photos', validate({ body: photoBody.extend({ source: z.enum(['GPS Camera', 'Gallery']) }) }), async (req, res) => {
  res.status(201).json(await svc.decorate(await svc.addPhoto(p(req.params.id), req.valid.body, 'Franchise', req.auth!.franchiseId), true))
})
myInstallationsRouter.post('/:id/submit', validate({ body: z.object({ remark: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.decorate(await svc.franchiseSubmit(p(req.params.id), req.auth!.franchiseId!, req.valid.body.remark), true))
})
