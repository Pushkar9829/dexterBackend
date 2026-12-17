import { zMaster } from '../../lib/masters.js'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { limitedTo, requireAccess } from '../access/enforce.js'
import { z } from 'zod'
import { withTransaction } from '../../db/transaction.js'
import { badRequest, notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { requireAction, requireRight } from '../../middleware/rbac.js'
import { PROJECT_FUNCTIONAL_ROLES } from '../rbac/defaults.js'
import { COMPLETION_STEPS } from '../sites/model.js'
import { EmailTemplate } from '../workflow/model.js'
import { fillTemplate, queueEmail } from '../workflow/service.js'
import { ProjectAiLog, addAiFeedback, logAiRun } from './aiLog.js'
import { franchiseeOnly, sendCsv } from './common.js'
import { projectInsights } from './insights.js'
import { ENTRY_STAGES, INSTALL_STATUSES, LIFECYCLES, PHOTO_STAGES, SiteInstallation, type InstallDoc } from './model.js'
import { PHOTO_RULE_VERSION } from './photoChecks.js'
import { accessSummary, inScope, requireInstall, requireInstallAny, scopeFilter, scopeOf } from './roles.js'
import * as svc from './service.js'
import { requirePermissionAdmin } from '../access/superAdmin.js'
import { INSTALL_STAGE_KEYS, PHOTO_MIMES, SITE_MODELS, getProjectSettings, setFunctionalRoles, setProjectSettings } from './settings.js'

const p = (v: unknown) => String(v)
// phase 4: the CRM desk role list is the catalogue key projects.crm-desk
const crmDeny = limitedTo(svc.CRM_ROLES)
const who = (req: Request) => ({ role: req.auth!.role, employeeId: req.auth!.employeeId, userId: req.auth!.userId })

/** Record-level scope on /:id routes: staff without full access only reach installations assigned to them. */
async function installInScope(req: Request, _res: Response, next: NextFunction) {
  const scope = await scopeOf(who(req))
  if (scope) {
    const r = await SiteInstallation.findOne({ installId: p(req.params.id) }, { executiveId: 1, executive: 1, crmExecutiveId: 1, crmExecutive: 1 }).lean()
    if (!r || !inScope(r, scope)) throw notFound('Installation record')
  }
  next()
}

/** Projects (site master project overlay). Staff only. */
export const projectsRouter = Router()
const listQ = paginationQuery.extend({ frId: z.string().optional(), state: z.string().optional(), lifecycle: z.enum(LIFECYCLES).optional(), pending: z.string().optional(), executive: z.string().optional(), overdue: z.enum(['true', 'false']).optional() })
async function filteredRows(q: z.infer<typeof listQ>) {
  let rows = await svc.projectRows({ frId: q.frId, state: q.state }, { scoped: true })
  if (q.lifecycle) rows = rows.filter((r) => r.lifecycle === q.lifecycle)
  if (q.pending) rows = rows.filter((r) => r.pending.includes(q.pending!))
  if (q.executive) rows = rows.filter((r) => r.executive === q.executive || r.executiveId === q.executive)
  if (q.overdue) rows = rows.filter((r) => r.overdue === (q.overdue === 'true'))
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
  res.json({ items: rows.slice((q.page - 1) * q.limit, q.page * q.limit), page: q.page, limit: q.limit, total: rows.length, pages: Math.max(1, Math.ceil(rows.length / q.limit)), lifecycleCounts: counts, overdueCount: rows.filter((r) => r.overdue).length })
})
projectsRouter.get('/summary', requireAction('View'), async (req, res) => {
  const rows = await svc.projectRows({}, { scoped: true })
  const pending: Record<string, number> = {}
  rows.forEach((r) => r.pending.forEach((c) => (pending[c] = (pending[c] ?? 0) + 1)))
  const sf = scopeFilter(await scopeOf(who(req)))
  res.json({ total: rows.length, lifecycle: Object.fromEntries(LIFECYCLES.map((l) => [l, rows.filter((r) => r.lifecycle === l).length])), overdue: rows.filter((r) => r.overdue).length, blocked: rows.filter((r) => r.blocked).length, pending, installationsRunning: await SiteInstallation.countDocuments({ ...sf, status: { $ne: 'Approved' } }), pendingAdminApproval: await SiteInstallation.countDocuments({ ...sf, status: 'Pending Admin Approval' }) })
})
/** Rule-based AI overview (server): counts, pending / delay analysis, recommendations, monthly + quarterly trend, KPIs for a period. Logged. */
const periodQ = z.object({ days: z.coerce.number().int().min(7).max(1095).optional(), from: zIsoDate.optional(), to: zIsoDate.optional(), log: z.enum(['true', 'false']).optional() })
projectsRouter.get('/ai-summary', requireAction('View'), validate({ query: periodQ }), async (req, res) => {
  const q = req.valid.query
  res.json(await projectInsights({ days: q.days, from: q.from, to: q.to, log: q.log !== 'false' }))
})
/** AI log (§7.3 / §10 AI_Overview_Log): browser-side insight runs are persisted here too, with feedback. */
projectsRouter.post('/ai-log', requireAction('View'), validate({ body: z.object({ kind: z.string().trim().min(2).max(60), module: z.string().max(60).optional(), inputs: z.record(z.unknown()).default({}), outputs: z.record(z.unknown()).default({}), version: z.string().max(60).optional() }) }), async (req, res) => {
  const b = req.valid.body
  const size = JSON.stringify(b).length
  if (size > 200_000) throw badRequest('AI log entry is too large', { size }, 'TOO_LARGE')
  res.status(201).json(await logAiRun(b))
})
projectsRouter.get('/ai-log', requireAction('View'), validate({ query: paginationQuery.extend({ kind: z.string().optional(), mine: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
  const q = req.valid.query
  // full-access users see every run; others only their own
  const full = !(await scopeOf(who(req)))
  res.json(await paginate(ProjectAiLog, { ...(q.kind ? { kind: q.kind } : {}), ...(!full || q.mine === 'true' ? { 'by.userId': req.auth!.userId } : {}) }, q, { defaultSort: '-at' }))
})
projectsRouter.post('/ai-log/:runId/feedback', requireAction('View'), validate({ body: z.object({ rating: z.enum(['Helpful', 'Not helpful']), comment: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await addAiFeedback(p(req.params.runId), req.valid.body))
})
projectsRouter.get('/export.csv', requireAction('Export'), validate({ query: listQ }), async (req, res) => {
  const rows = await filteredRows(req.valid.query)
  sendCsv(res, 'site-master-projects', ['Project ID', 'Site ID', 'ATM ID', 'LOI Number', 'Site Name', 'Franchise', 'Location', 'Model', 'Category', 'Executive', 'Start', 'Target', 'Lifecycle', 'Completion %', 'Pending'], rows.map((r) => [r.projectId, r.siteId, r.atmId, r.loiNumber, r.siteName, r.franchise, r.location, r.model, r.siteCategory, r.executive, r.startDate, r.targetDate, r.lifecycle, r.completionPct, r.pending.join('; ')]))
})
projectsRouter.get('/:siteId', requireAction('View'), async (req, res) => {
  res.json(await svc.projectDetail(p(req.params.siteId)))
})
projectsRouter.patch('/:siteId', requireAccess('projects.crm-desk', 'Edit', crmDeny), requireAction('Edit'), validate({ body: z.object({ loiNumber: z.string().trim().max(40).optional(), siteName: z.string().trim().min(2).max(150).optional(), siteCategory: zMaster('rbiCategories', 60).or(z.literal('')).optional(), startDate: zIsoDate.optional(), targetDate: zIsoDate.optional() }).strict() }), async (req, res) => {
  res.json(await svc.saveProject(p(req.params.siteId), req.valid.body))
})
projectsRouter.post('/:siteId/ownership', requireAccess('projects.crm-desk', 'Assign', crmDeny), requireAction('Assign'), validate({ body: z.object({ field: z.enum(['Project Executive', 'Site Owner']), to: z.string().trim().min(2).max(100), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.changeOwnership(p(req.params.siteId), req.valid.body.field, req.valid.body.to, req.valid.body.reason))
})
projectsRouter.post('/:siteId/close', requireAccess('projects.project-lifecycle', 'Close', limitedTo(['Super Admin', 'Admin', 'Project Head'])), validate({ body: z.object({ status: z.enum(['Closed', 'Archived']), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.closeProject(p(req.params.siteId), req.valid.body.status, req.valid.body.reason))
})
projectsRouter.post('/:siteId/restore', requireAccess('projects.project-lifecycle', 'Control', limitedTo(['Super Admin', 'Admin', 'Project Head'])), validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.restoreProject(p(req.params.siteId), req.valid.body.reason))
})

/** Site Installation (staff: CRM / Project Executive / Admin). */
export const installationsRouter = Router()
const listInst = paginationQuery.extend({ siteId: z.string().optional(), frId: z.string().optional(), status: z.enum(INSTALL_STATUSES).optional(), approval: z.enum(['Not Submitted', 'Pending', 'Approved', 'Rejected']).optional(), executive: z.string().optional(), executiveId: z.string().optional(), crmExecutiveId: z.string().optional() })
installationsRouter.get('/', requireAction('View'), validate({ query: listInst }), async (req, res) => {
  const q = req.valid.query
  const scope = scopeFilter(await scopeOf(who(req)))
  const text = textFilter(q.q, ['installId', 'siteId', 'atmId', 'frId', 'executive', 'crmExecutive'])
  const filter = { ...pickFilters(q, ['siteId', 'frId', 'status', 'approval', 'executive', 'executiveId', 'crmExecutiveId']), ...(scope.$or && text.$or ? { $and: [scope, text] } : { ...scope, ...text }) }
  const page = await paginate(SiteInstallation, filter, q, { defaultSort: '-updatedAt', projection: { versions: 0, history: 0 } })
  const settings = await getProjectSettings()
  res.json({ ...page, items: await Promise.all(page.items.map(async (r) => { const d = await svc.decorate({ ...r, versions: [], history: [] } as InstallDoc, false, { settings }); return { ...r, readiness: (d as { readiness?: InstallDoc['readiness'] }).readiness ?? r.readiness, documentation: (d as { documentation?: InstallDoc['documentation'] }).documentation ?? r.documentation, completion: d.completion, currentStage: d.currentStage, overall: d.overall, crmContact: d.crmContact, franchiseContact: d.franchiseContact } })) })
})
installationsRouter.get('/checklists', requireAction('View'), async (_req, res) => {
  res.json(await svc.getChecklists())
})
/** What the signed-in user may do on installations (functional roles + rights) — drives the buttons. */
installationsRouter.get('/access', async (req, res) => {
  res.json(await accessSummary(who(req)))
})
/** New Site Installation auto-fetch (§5.2): resolve Site ID / ATM ID / Site-LOI Number → site, LOI, franchise contact (backend record), running installation. */
installationsRouter.get('/site-info', requireAction('View'), validate({ query: z.object({ ref: z.string().trim().min(3).max(60) }) }), async (req, res) => {
  res.json(await svc.siteInfo(req.valid.query.ref))
})
/** Employees holding a functional role (Project / CRM / Onboarding Executive dropdowns). */
installationsRouter.get('/executives', requireAction('View'), validate({ query: z.object({ role: z.enum(PROJECT_FUNCTIONAL_ROLES).optional() }) }), async (req, res) => {
  res.json({ items: await svc.executivesFor(req.valid.query.role) })
})
/** Completion rules, mandatory stages, reminders, photo rules, functional roles, record scope. */
installationsRouter.get('/rules', requireAction('View'), async (_req, res) => {
  res.json({ ...(await getProjectSettings()), meta: { steps: COMPLETION_STEPS, models: SITE_MODELS, stages: INSTALL_STAGE_KEYS, mimes: PHOTO_MIMES, roles: PROJECT_FUNCTIONAL_ROLES, photoRuleVersion: PHOTO_RULE_VERSION } })
})
const stageList = z.array(z.enum(INSTALL_STAGE_KEYS)).min(1)
const stepList = z.array(z.string().max(40)).min(1)
installationsRouter.put(
  '/rules',
  requireRight('Setup', 'Edit'),
  validate({
    body: z.object({
      completion: z.object({ default: stepList, byModel: z.record(z.enum(SITE_MODELS), stepList).default({}) }).optional(),
      stages: z.object({ default: stageList, byModel: z.record(z.enum(SITE_MODELS), stageList).default({}) }).optional(),
      reminders: z.object({ beforeDueDays: z.number().int().min(0).max(30), onDue: z.boolean(), franchiseReminder: z.boolean() }).optional(),
      photo: z.object({ mimes: z.array(z.enum(PHOTO_MIMES)).min(1), maxSizeKb: z.number().int().min(100).max(51_200), maxPerItem: z.number().int().min(1).max(50), requiredAngles: z.record(z.string().regex(/^[a-z0-9_]{2,40}$/), z.array(z.string().trim().min(1).max(40)).max(10)).default({}) }).optional(),
      scopeAssignedOnly: z.boolean().optional(),
    }).strict(),
  }),
  async (req, res) => {
    res.json(await setProjectSettings(req.valid.body))
  },
)
// RBAC phase 1: assigning functional roles is permission management (Super Admin / Manage permissions), was Setup Edit
installationsRouter.put('/rules/roles/:employeeId', requirePermissionAdmin, validate({ body: z.object({ roles: z.array(z.enum(PROJECT_FUNCTIONAL_ROLES)).max(3) }) }), async (req, res) => {
  res.json(await setFunctionalRoles(p(req.params.employeeId), req.valid.body.roles))
})
/** Employee replacement: move every open installation / project and their open tasks to another employee. */
installationsRouter.post('/replace-executive', requireRight('Users', 'Edit'), validate({ body: z.object({ from: z.string().trim().min(3).max(40), to: z.string().trim().min(2).max(100), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.replaceExecutive(req.valid.body.from, req.valid.body.to, req.valid.body.reason))
})
/** Real test e-mail through the e-mail queue (EmailLog + provider) for a template, before activation (§8.2). */
installationsRouter.post('/test-email', requireRight('Setup', 'Edit'), validate({ body: z.object({ code: z.string().trim().max(40), to: z.string().trim().toLowerCase().email().optional() }) }), async (req, res) => {
  const tpl = await EmailTemplate.findOne({ code: req.valid.body.code.toUpperCase() }).lean()
  if (!tpl) throw notFound('Template')
  const to = req.valid.body.to ?? req.auth!.email
  const sample: Record<string, string> = { Module_Name: tpl.module, Record_ID: 'TEST-0001', Site_ID: 'SITE-TEST-001', ATM_ID: 'TESTATM01', Site_LOI_Number: 'LOI/TEST/0001', Franchise_Name: 'Test Franchise', Employee_Name: req.auth!.name, Assigned_To: req.auth!.name, Approver_Name: req.auth!.name, Current_Status: 'Test', Pending_Action: 'Test e-mail — no action needed', Due_Date: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }), Escalation_Level: '1', Task_ID: 'TSK-TEST', Pending_Days: '0', Portal_Link: '/' }
  const emailId = await withTransaction(() => queueEmail({ tpl: { code: tpl.code, version: tpl.version, cc: [], bcc: [] }, module: tpl.module, refId: `TEST-${tpl.code}`, event: 'Test', subject: `[TEST] ${fillTemplate(tpl.subject, sample)}`, body: fillTemplate(tpl.body, sample), recipients: [to] }))
  res.status(202).json({ emailId, to, code: tpl.code, version: tpl.version })
})
const itemSchema = z.object({ key: z.string().regex(/^[a-z0-9_]{2,40}$/), label: z.string().trim().min(2).max(80), statuses: z.array(z.string().max(50)).min(1).max(10), photos: z.enum(['Multiple', 'Optional', 'None']), mandatory: z.boolean(), active: z.boolean() })
installationsRouter.put('/checklists', requireRight('Setup', 'Edit'), validate({ body: z.object({ readiness: z.array(itemSchema).max(50), equipment: z.array(itemSchema).max(50) }) }), async (req, res) => {
  res.json(await svc.setChecklists(req.valid.body))
})
installationsRouter.get('/export.csv', requireAction('Export'), async (req, res) => {
  const recs = await SiteInstallation.find(scopeFilter(await scopeOf(who(req)))).sort('installId').lean<InstallDoc[]>()
  const rows = await Promise.all(recs.map(async (r) => { const d = await svc.decorate(r); return [r.installId, r.siteId, r.atmId, r.frId, r.executive, r.crmExecutive, r.status, r.approval, d.currentStage!.label, `${d.completion.pct}%`, r.activation.techLive, r.activation.techLiveDate, r.activation.cashLive, r.activation.cashLiveDate, d.overall, r.submittedBy, r.submittedAt, r.approvedBy, r.approvedAt] }))
  sendCsv(res, 'site-installations', ['Installation ID', 'Site ID', 'ATM ID', 'Franchise', 'Project Executive', 'CRM Executive', 'Status', 'Admin Approval', 'Current Stage', 'Completion %', 'Tech Live', 'Tech Live Date', 'Cash Live', 'Cash Live Date', 'Overall Status', 'Submitted By', 'Submitted At', 'Approved By', 'Approved At'], rows)
})
installationsRouter.get('/:id/photo-checks', requireAction('View'), installInScope, async (req, res) => {
  const r = await SiteInstallation.findOne({ installId: p(req.params.id) }, { photos: 1 }).lean<InstallDoc>()
  if (!r) throw notFound('Installation record')
  const d = await svc.decorate({ ...(await SiteInstallation.findOne({ installId: p(req.params.id) }).lean<InstallDoc>())! })
  res.json({ ...d.photoChecks, photos: d.photos.filter((x) => !x.deleted && !x.replacedById).map((x) => ({ photoId: x.photoId, stage: x.stage, itemKey: x.itemKey, name: x.name, checks: x.checks ?? [] })) })
})
installationsRouter.get('/:id', requireAction('View'), installInScope, async (req, res) => {
  const r = await SiteInstallation.findOne({ installId: p(req.params.id) }).lean<InstallDoc>()
  if (!r) throw notFound('Installation record')
  res.json(await svc.decorate(r))
})
// executive / crmExecutive: employee id (preferred) or the exact name of an active employee holding the role
installationsRouter.post('/', requireInstall('Start'), validate({ body: z.object({ site: z.string().trim().min(3).max(40), executive: z.string().trim().min(2).max(100), crmExecutive: z.string().trim().min(2).max(100), targetDate: zIsoDate }) }), async (req, res) => {
  const out = await svc.startInstallation(req.valid.body.site, req.valid.body)
  res.status(out.existed ? 200 : 201).json(out)
})
const entryBody = z.object({ status: z.string().trim().min(1).max(40).optional(), value: z.string().max(150).optional(), vendor: z.string().trim().max(100).optional(), deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal('')).optional(), installDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal('')).optional(), franchiseRemark: z.string().max(500).optional() }).strict()
installationsRouter.patch('/:id/entries/:stage/:key', requireInstall('Edit'), installInScope, validate({ params: z.object({ id: z.string(), stage: z.enum(ENTRY_STAGES), key: z.string().max(40) }), body: entryBody.omit({ franchiseRemark: true }) }), async (req, res) => {
  res.json(await svc.updateEntry(req.valid.params.id, req.valid.params.stage, req.valid.params.key, req.valid.body, 'CRM'))
})
const activationBody = z.object({ atmId: z.string().trim().max(20).optional(), techLive: z.enum(['Pending', 'Live']).optional(), techLiveDate: z.string().max(10).optional(), cashLive: z.enum(['Pending', 'Live']).optional(), cashLiveDate: z.string().max(10).optional(), projectionDate: z.string().max(10).optional(), remarks: z.string().max(500).optional() }).strict()
installationsRouter.patch('/:id/activation', requireInstall('Edit'), installInScope, validate({ body: activationBody }), async (req, res) => {
  res.json(await svc.updateActivation(p(req.params.id), req.valid.body, 'CRM'))
})
installationsRouter.put('/:id/final-remarks', requireInstall('Edit'), installInScope, validate({ body: z.object({ text: z.string().max(2000) }) }), async (req, res) => {
  res.json(await svc.setFinalRemarks(p(req.params.id), req.valid.body.text))
})
// Sumit 8d8afe2 "5. Final Status › Status Date" and "6. Engineers Contact Details"
const engineerText = z.string().trim().max(100).optional()
const finalDetailsBody = z.object({
  statusDate: z.string().trim().max(20).optional(),
  engineers: z.object({ atmEngineerName: engineerText, atmEngineerNumber: engineerText, upsEngineerName: engineerText, upsEngineerNumber: engineerText, networkEngineerName: engineerText, networkEngineerNumber: engineerText }).strict().optional(),
}).strict()
installationsRouter.patch('/:id/final-details', requireInstall('Edit'), installInScope, validate({ body: finalDetailsBody }), async (req, res) => {
  res.json(await svc.setFinalDetails(p(req.params.id), req.valid.body))
})
const photoBody = z.object({
  stage: z.enum(PHOTO_STAGES), itemKey: z.string().max(40), name: z.string().trim().min(1).max(200), fileId: z.string().max(40).optional(), source: z.enum(['GPS Camera', 'Gallery', 'CRM Upload']).default('CRM Upload'), gps: z.string().max(60).optional(), replacesId: z.string().max(60).optional(),
  // optional facts for the rule-based checks when no stored file is linked (a linked file's own type / size / hash win)
  angle: z.string().trim().max(40).optional(), mime: z.string().max(80).optional(), sizeKb: z.number().int().min(0).max(1_000_000).optional(), hash: z.string().regex(/^[a-f0-9]{16,128}$/i).optional(),
})
installationsRouter.post('/:id/photos', requireInstall('Upload'), installInScope, validate({ body: photoBody }), async (req, res) => {
  res.status(201).json(await svc.addPhoto(p(req.params.id), req.valid.body, 'CRM'))
})
installationsRouter.post('/:id/photos/:photoId/review', requireInstall('Verify'), installInScope, validate({ body: z.object({ decision: z.enum(['Accepted', 'Rejected']), reason: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.reviewPhoto(p(req.params.id), p(req.params.photoId), req.valid.body.decision, req.valid.body.reason))
})
installationsRouter.delete('/:id/photos/:photoId', requireInstallAny('Upload', 'Verify'), installInScope, validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.deletePhoto(p(req.params.id), p(req.params.photoId), req.valid.body.reason))
})
installationsRouter.post('/:id/entries/:stage/:key/review', requireInstall('Verify'), installInScope, validate({ params: z.object({ id: z.string(), stage: z.enum([...ENTRY_STAGES, 'activation']), key: z.string().max(40) }), body: z.object({ decision: z.enum(['Verified', 'Correction Requested']), remark: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.reviewEntry(req.valid.params.id, req.valid.params.stage, req.valid.params.key, req.valid.body.decision, req.valid.body.remark))
})
installationsRouter.post('/:id/request-correction', requireInstall('Verify'), installInScope, validate({ body: z.object({ remark: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  res.json(await svc.requestCorrection(p(req.params.id), req.valid.body.remark))
})
installationsRouter.post('/:id/submit', requireInstall('Submit'), installInScope, async (req, res) => {
  res.json(await svc.submitForApproval(p(req.params.id)))
})
installationsRouter.post('/:id/decision', requireInstall('Approve'), validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), remarks: z.string().max(1000).default('') }) }), async (req, res) => {
  res.json(await svc.adminDecision(p(req.params.id), req.valid.body.decision, req.valid.body.remarks))
})
installationsRouter.post('/:id/reopen', requireInstall('Reopen'), validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  res.json(await svc.reopenRecord(p(req.params.id), req.valid.body.reason))
})
installationsRouter.post('/:id/reassign', requireInstall('Assign'), installInScope, validate({ body: z.object({ field: z.enum(['executive', 'crmExecutive']), to: z.string().trim().min(2).max(100), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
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
