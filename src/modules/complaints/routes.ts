import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { sess, withTransaction } from '../../db/transaction.js'
import { badRequest, forbidden, notFound } from '../../lib/errors.js'
import { masterValues } from '../../lib/masters.js'
import { HOUR } from '../../lib/misc.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { aiProvider } from '../../providers/ai.js'
import { recordAiRun, SERVER_RULE_VERSION } from '../opsintel/aiRuns.js'
import { audit } from '../audit/service.js'
import { complaintGuard, type ComplaintAccess } from './access.js'
import { Site } from '../sites/model.js'
import { assignedComplaintsOnly } from '../access/enforce.js'
import { assertVisible, frScope, hist, isFranchisee, resolveSite, sendCsv } from '../opsintel/shared.js'
import { Complaint, complaintSubject, DEPARTMENT_FOR, DEPARTMENTS, ESCALATION_MATRIX, FlmLog, IMPACTS, LEGACY_REPORTING_AUTHORITIES, MaintenanceTask, OUTCOMES, PRIORITIES, REPORTING_AUTHORITIES, SLA_HOURS, SUB_STATUSES, UPDATE_KINDS } from './model.js'
import { complaintSlaHours, complaintSlaHoursFor } from './sla.js'
import { assertComplaintType, categoriesOf, ENGINEER_TYPES, listComplaintTypes, priorityOf } from './typeMaster.js'
import { complaintSiteContext } from './context.js'
import { COMPLAINT_SLA_CATEGORY } from '../setupcfg/model.js'
import { complaintExtrasRouter } from './extras.js'
import { chainGuard } from '../access/chains.js'
import { addUpdate, assignComplaint, closeComplaint, createComplaint, createMaintenance, loadComplaint, logFlm, setTicketNo, reopenComplaint, resolveComplaint, returnComplaint, submitComplaint } from './service.js'

export const complaintsRouter = Router()
const HIDE = { _id: 0 } as const

/** §17 matrix guard (./access.ts): staff action, and the franchise action where franchise users take part. */
function guard(staff: ComplaintAccess, franchise?: ComplaintAccess) {
  const st = complaintGuard(staff)
  const fr = franchise ? complaintGuard(franchise) : null
  return (req: Request, res: Response, next: NextFunction) => {
    if (isFranchisee(req)) {
      if (!fr) throw forbidden('Franchise users can raise and follow their own complaints only.', 'FRANCHISEE_SELF_SERVICE_ONLY')
      return fr(req, res, next)
    }
    return st(req, res, next)
  }
}
const VIEW = guard('view', 'view')

const AT_RISK_HOURS = 12
const slaState = (c: { status: string; slaDueAt: Date; slaMet?: boolean; slaBreached: boolean }, now = Date.now()) =>
  c.status === 'Open' ? (c.slaDueAt.getTime() < now ? 'Breached' : c.slaDueAt.getTime() - now < AT_RISK_HOURS * HOUR ? 'At risk' : 'Within SLA') : c.slaMet === false ? 'Missed' : 'Met'

complaintsRouter.get('/meta', VIEW, async (_req, res) => {
  // slaHours: Setup › SLA rules (Complaint Resolution) over the built-in defaults; defaultSlaHours = the built-in values.
  // categories: Setup › Complaint Type Master, ACTIVE rows (Record<category, type[]>); types: the active rows with
  // flmRequired / department / engineerType; legacyCategories: inactive values old complaints may still carry.
  const types = await listComplaintTypes()
  const active = types.filter((t) => t.active)
  const legacyCategories: Record<string, string[]> = {}
  for (const t of types) if (!t.active) (legacyCategories[t.category] ??= []).push(t.type)
  res.json({ categories: categoriesOf(active), types: active.map(({ typeId, category, type, flmRequired, department, engineerType, priority }) => ({ typeId, category, type, flmRequired, department, engineerType, priority: priority ?? priorityOf(null, category) })), legacyCategories, engineerTypes: ENGINEER_TYPES, priorities: PRIORITIES, slaHours: await complaintSlaHours(), defaultSlaHours: SLA_HOURS, slaRuleCategory: COMPLAINT_SLA_CATEGORY, departments: DEPARTMENTS, escalationMatrix: ESCALATION_MATRIX, escalation: 'Central hierarchy (Setup › Hierarchy & escalation, module Complaint)', verifyStep: true, components: await masterValues('atmComponents'), reportingAuthorities: REPORTING_AUTHORITIES, legacyReportingAuthorities: LEGACY_REPORTING_AUTHORITIES, subStatuses: SUB_STATUSES, outcomes: OUTCOMES, impacts: IMPACTS, updateKinds: UPDATE_KINDS })
})

const listQuery = paginationQuery.extend({
  status: z.enum(['Open', 'Resolved', 'Closed']).optional(), priority: z.enum(PRIORITIES).optional(), category: z.string().optional(), department: z.string().optional(), atmId: z.string().toUpperCase().optional(),
  frId: z.string().optional(), owner: z.string().optional(), state: z.string().optional(), slaBreached: z.enum(['true', 'false']).optional(), mine: z.enum(['true']).optional(), from: zIsoDate.optional(), to: zIsoDate.optional(),
  /** UAT 15.12.2026: app-raised complaints waiting for the CRM check (Pending) / submitted ones. */
  crmCheck: z.enum(['Pending', 'Submitted']).optional(),
})
async function filterOf(req: Request) {
  const q = req.valid.query
  const f: Record<string, unknown> = { ...pickFilters(q, ['status', 'priority', 'category', 'department', 'atmId', 'frId', 'owner', 'state']), ...textFilter(q.q, ['complaintId', 'atmId', 'title', 'franchiseName', 'docket']), ...frScope(req) }
  if (q.slaBreached) f.slaBreached = q.slaBreached === 'true'
  if (q.crmCheck) f.crmCheck = q.crmCheck === 'Pending' ? 'Pending' : { $ne: 'Pending' }
  if (q.mine) f.owner = req.auth!.employeeId ?? '__none__'
  if (await assignedComplaintsOnly(req.auth)) f.owner = req.auth!.employeeId ?? '__none__' // engineers see their own queue
  if (q.from || q.to) f.receivedAt = { ...(q.from ? { $gte: new Date(`${q.from}T00:00:00+05:30`) } : {}), ...(q.to ? { $lte: new Date(`${q.to}T23:59:59+05:30`) } : {}) }
  return f
}
complaintsRouter.get('/', VIEW, validate({ query: listQuery }), async (req, res) => {
  const page = await paginate(Complaint, await filterOf(req), req.valid.query, { defaultSort: '-receivedAt', projection: { ...HIDE, history: 0 } })
  res.json({ ...page, items: page.items.map((c) => ({ ...c, slaState: slaState(c) })) })
})
complaintsRouter.get('/export.csv', guard('export'), validate({ query: listQuery }), async (req, res) => {
  const rows = await Complaint.find(await filterOf(req), HIDE).sort('-receivedAt').limit(20_000).lean()
  sendCsv(res, 'complaints', [
    { key: 'complaintId', label: 'Complaint' }, { key: 'receivedAt', label: 'Received' }, { key: 'reportingAuthority', label: 'Reporting authority' }, { key: 'siteId', label: 'Site ID' }, { key: 'atmId', label: 'ATM ID' }, { key: 'franchiseName', label: 'Complainant / FR' }, { key: 'frMobile', label: 'FR mobile' }, { key: 'project', label: 'Project' }, { key: 'category', label: 'Category' }, { key: 'subcategory', label: 'Issue category' },
    { key: 'flm', label: 'FLM status' }, { key: 'title', label: 'Email subject' }, { key: 'priority', label: 'Priority' }, { key: 'slaHours', label: 'SLA (h)' }, { key: 'slaState', label: 'SLA status' }, { key: 'department', label: 'Department' }, { key: 'ownerName', label: 'Assigned to' }, { key: 'status', label: 'Status' }, { key: 'escalationLevel', label: 'Escalation' },
  ], rows.map((c) => ({ ...c, slaState: slaState(c) })))
})

/** Management / operations dashboard numbers. */
complaintsRouter.get('/dashboard', guard('view'), async (_req, res) => {
  const all = await Complaint.find({}, { status: 1, priority: 1, category: 1, department: 1, slaDueAt: 1, slaMet: 1, slaBreached: 1, escalationLevel: 1, atmId: 1 }).lean()
  const now = Date.now()
  const count = (key: 'priority' | 'category' | 'department', list = all) => list.reduce<Record<string, number>>((a, c) => ({ ...a, [c[key]]: (a[c[key]] ?? 0) + 1 }), {})
  const open = all.filter((c) => c.status === 'Open')
  const closed = all.filter((c) => c.status === 'Closed')
  const repeat = Object.entries(all.reduce<Record<string, number>>((a, c) => ({ ...a, [`${c.atmId}|${c.category}`]: (a[`${c.atmId}|${c.category}`] ?? 0) + 1 }), {})).filter(([, n]) => n >= 2).map(([k, n]) => ({ atmId: k.split('|')[0], category: k.split('|')[1], count: n }))
  res.json({
    total: all.length, open: open.length, resolved: all.filter((c) => c.status === 'Resolved').length, closed: closed.length,
    breached: open.filter((c) => c.slaDueAt.getTime() < now).length, atRisk: open.filter((c) => slaState(c, now) === 'At risk').length, escalated: open.filter((c) => c.escalationLevel > 1).length,
    slaMetPct: closed.length ? Math.round((closed.filter((c) => c.slaMet).length / closed.length) * 100) : null,
    openByPriority: count('priority', open), openByCategory: count('category', open), openByDepartment: count('department', open), repeatIssues: repeat,
  })
})

/** Asset view: Site Master details + complaint / maintenance history for one ATM. */
complaintsRouter.get('/assets/:atmId', VIEW, async (req, res) => {
  const site = await resolveSite(String(req.params.atmId))
  assertVisible(req, site, 'Asset')
  const [complaints, maintenance, full] = await Promise.all([
    Complaint.find({ atmId: site.atmId }, { ...HIDE, history: 0, updates: 0 }).sort('-receivedAt').limit(200).lean(),
    MaintenanceTask.find({ atmId: site.atmId }, HIDE).sort('-createdAt').lean(),
    Site.findOne({ atmId: site.atmId }, { siteId: 1, atmId: 1, frId: 1, projectId: 1, siteType: 1, machineType: 1, location: 1, address: 1, state: 1, district: 1, pin: 1, operational: 1, engineer: 1, installation: 1 }).lean(),
  ])
  const byCategory = complaints.reduce<Record<string, number>>((a, c) => ({ ...a, [c.category]: (a[c.category] ?? 0) + 1 }), {})
  res.json({
    asset: { ...full, _id: undefined }, complaints: complaints.map((c) => ({ ...c, slaState: slaState(c) })), maintenance,
    stats: { total: complaints.length, open: complaints.filter((c) => c.status === 'Open').length, byCategory, repeatCategories: Object.entries(byCategory).filter(([, n]) => n >= 2).map(([k]) => k), downtimeH: complaints.reduce((a, c) => a + (c.resolution?.downtimeH ?? 0), 0) },
  })
})

complaintsRouter.get('/maintenance', guard('view'), validate({ query: paginationQuery.extend({ atmId: z.string().toUpperCase().optional(), status: z.enum(['Open', 'Done']).optional() }) }), async (req, res) => {
  res.json(await paginate(MaintenanceTask, pickFilters(req.valid.query, ['atmId', 'status']), req.valid.query, { defaultSort: 'due', projection: HIDE }))
})
complaintsRouter.post('/maintenance', guard('work'), validate({ body: z.object({ atmOrSite: z.string().min(1), title: z.string().trim().min(3), ownerId: z.string().min(1), due: zIsoDate, source: z.string().optional(), complaintId: z.string().optional() }) }), async (req, res) => {
  res.status(201).json(await createMaintenance(req.valid.body))
})
complaintsRouter.post('/maintenance/:id/done', guard('work'), validate({ body: z.object({ note: z.string().max(500).default('') }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const m = await MaintenanceTask.findOne({ maintenanceId: String(req.params.id) }, null, sess())
    if (!m) throw notFound('Maintenance task')
    if (m.status === 'Done') return m.toObject()
    m.status = 'Done'
    m.doneAt = new Date()
    m.history.push(hist(`Done${req.valid.body.note ? `: ${req.valid.body.note}` : ''}`))
    await m.save(sess())
    await audit({ entity: 'MaintenanceTask', ref: m.maintenanceId, action: 'Maintenance task done', detail: req.valid.body.note })
    return m.toObject()
  })
  res.json(out)
})

const AUTHORITIES = [...REPORTING_AUTHORITIES, ...LEGACY_REPORTING_AUTHORITIES] as [string, ...string[]]
const createBody = z.object({
  // UAT 15.12.2026: priority "as per issue" (Complaint Type Master) and the e-mail subject (Site || ATM || Issue || date)
  // are filled by the server when not given; the old reporting-authority values are still accepted (mapped).
  atmOrSite: z.string().trim().min(1), category: z.string().min(1), subcategory: z.string().min(1), priority: z.enum(PRIORITIES).optional(), title: z.string().trim().min(3).max(200).optional(), details: z.string().trim().max(4000).default(''),
  reportingAuthority: z.enum(AUTHORITIES).optional(), submit: z.boolean().optional(),
  /** UAT 16.12.2026: Save → View → Submit — staff save a draft, then POST /:id/submit sends the level-1 e-mail. */
  draft: z.boolean().optional(), component: z.string().optional(), department: z.enum(DEPARTMENTS).optional(), impact: z.enum(IMPACTS).optional(),
  attachments: z.array(z.string()).max(10).optional(), receivedAt: z.coerce.date().optional(),
  flm: z.enum(['Done', 'Not Done']).optional(),
  evidenceGeo: z.array(z.object({ fileId: z.string().max(40).optional(), kind: z.enum(['photo', 'video']), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracyM: z.number().min(0).max(100_000).optional(), at: z.coerce.date().optional() })).max(10).optional(),
})
complaintsRouter.post('/', guard('raise', 'raise'), validate({ body: createBody }), async (req, res) => {
  res.status(201).json(await createComplaint(req.valid.body, req))
})

/** FLM fixed on the call (no complaint): franchise app logs it; CRM / ops see the per-ATM history. */
complaintsRouter.post('/flm', guard('raise', 'raise'), validate({ body: z.object({ atmOrSite: z.string().trim().min(1), category: z.string().min(1), subcategory: z.string().min(1), engineer: z.string().max(120).optional(), engineerType: z.string().max(40).optional(), remark: z.string().trim().min(3).max(1000) }) }), async (req, res) => {
  res.status(201).json(await logFlm(req.valid.body, req))
})
complaintsRouter.get('/flm', guard('view'), validate({ query: paginationQuery.extend({ atmId: z.string().toUpperCase().optional(), category: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  const scope = isFranchisee(req) ? { frId: req.auth!.franchiseId ?? '__none__' } : {}
  res.json(await paginate(FlmLog, { ...scope, ...pickFilters(q, ['atmId', 'category']) }, q, { defaultSort: '-at', projection: { _id: 0 } }))
})
/**
 * Site context for the Log complaint form (UAT 15.12.2026): FR name / mobile / e-mail, project (HPY-WLA / HPY-BM),
 * machine type and the RH / SSM / RM / engineer auto-selected from the Site Master, franchise and employee database.
 */
complaintsRouter.get('/site-context/:ref', guard('raise', 'raise'), async (req, res) => {
  const site = await resolveSite(String(req.params.ref))
  assertVisible(req, site, 'Site')
  const ctx = await complaintSiteContext({ siteId: site.siteId })
  res.json(ctx)
})

/** CRM Executive checks an app-raised complaint, modifies it if required and submits it → level-1 e-mail (no Admin approval). */
complaintsRouter.post('/:id/submit', guard('work'), validate({ body: z.object({ category: z.string().trim().min(2).max(60).optional(), subcategory: z.string().trim().min(2).max(80).optional(), details: z.string().trim().max(4000).optional(), flm: z.enum(['Done', 'Not Done']).optional(), reportingAuthority: z.enum(AUTHORITIES).optional(), department: z.enum(DEPARTMENTS).optional(), impact: z.enum(IMPACTS).optional(), note: z.string().trim().max(500).optional() }).strict() }), async (req, res) => {
  res.json(await submitComplaint(String(req.params.id), req.valid.body))
})

/** CRM records the external ticket number received by e-mail. */
complaintsRouter.post('/:id/ticket', guard('work'), validate({ body: z.object({ ticketNo: z.string().trim().min(2).max(60) }) }), async (req, res) => {
  res.json(await setTicketNo(String(req.params.id), req.valid.body.ticketNo))
})

complaintsRouter.get('/:id', VIEW, async (req, res) => {
  const c = await Complaint.findOne({ complaintId: String(req.params.id) }, HIDE).lean()
  assertVisible(req, c, 'Complaint')
  if ((await assignedComplaintsOnly(req.auth)) && c.owner !== req.auth!.employeeId) throw notFound('Complaint')
  const repeats = await Complaint.countDocuments({ atmId: c.atmId, category: c.category, complaintId: { $ne: c.complaintId } })
  res.json({ ...c, slaState: slaState(c), repeatCount: repeats })
})

/** AI assistance (read-only suggestion; never changes the complaint). */
complaintsRouter.get('/:id/ai', guard('view'), async (req, res) => {
  const c = await Complaint.findOne({ complaintId: String(req.params.id) }).lean()
  // same visibility as GET /:id (franchise scope; an Engineer only sees complaints they own)
  assertVisible(req, c, 'Complaint')
  if ((await assignedComplaintsOnly(req.auth)) && c.owner !== req.auth!.employeeId) throw notFound('Complaint')
  const repeatCount = await Complaint.countDocuments({ atmId: c.atmId, category: c.category })
  const advice = await aiProvider().adviseComplaint({ complaintId: c.complaintId, atmId: c.atmId, category: c.category, subcategory: c.subcategory, priority: c.priority, title: c.title, details: c.details, status: c.status, updates: c.updates.slice(-5).map((u) => `${u.kind}: ${u.text}`), repeatCount, slaBreached: c.slaBreached })
  const runId = await recordAiRun({
    module: 'Complaint', capability: 'Complaint assistance', source: 'Server', provider: advice.provider, model: advice.model ?? advice.provider, ruleVersion: SERVER_RULE_VERSION,
    inputsSummary: `${c.complaintId} · ${c.category} / ${c.subcategory} · ${c.priority} · ${c.status} · repeats ${repeatCount}`, inputCount: 1 + Math.min(5, c.updates.length),
    outputs: [{ text: advice.summary }, { text: `Next: ${advice.nextAction}` }, ...(advice.suggestedPriority ? [{ text: `Suggested priority ${advice.suggestedPriority}: ${advice.reason}` }] : [])],
  })
  res.json({ ...advice, runId })
})

/** Priority / department change (reason mandatory) — SLA deadline recomputed from the SLA start. */
/** Edit an open complaint (reason mandatory): priority / department / component, category (+ sub-category), title and details. */
complaintsRouter.patch('/:id', guard('work'), validate({ body: z.object({ priority: z.enum(PRIORITIES).optional(), department: z.enum(DEPARTMENTS).optional(), component: z.string().optional(), category: z.string().trim().min(2).max(60).optional(), subcategory: z.string().trim().min(2).max(80).optional(), title: z.string().trim().min(4).max(200).optional(), details: z.string().trim().max(4000).optional(), flm: z.enum(['Done', 'Not Done']).optional(), reason: z.string().trim().min(3) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const c = await loadComplaint(String(req.params.id))
    if (c.status !== 'Open') throw forbidden(`Complaint is ${c.status}`, 'LOCKED')
    const { reason, ...patch } = req.valid.body
    const category = patch.category ?? c.category
    const subcategory = patch.subcategory ?? c.subcategory
    if (patch.category || patch.subcategory) {
      // Complaint Type Master: a new value must be an active row; the complaint's current (possibly legacy) value stays valid
      const row = await assertComplaintType(category, subcategory, { category: c.category, subcategory: c.subcategory })
      if (row && (row.category !== c.category || row.type !== c.subcategory)) {
        if (patch.category) patch.category = row.category
        if (patch.subcategory) patch.subcategory = row.type
      }
      // a new category routes to its department unless one is given explicitly
      const dept = row?.department ?? DEPARTMENT_FOR[category]
      if (patch.category && patch.category !== c.category && !patch.department && dept) patch.department = dept
      // UAT 15.12.2026: an auto e-mail subject (Site || ATM || Issue || date) follows the new issue category
      const newSub = patch.subcategory ?? c.subcategory
      if (!patch.title && newSub !== c.subcategory && c.title === complaintSubject(c.siteId, c.atmId, c.subcategory, c.receivedAt)) patch.title = complaintSubject(c.siteId, c.atmId, newSub, c.receivedAt)
    }
    const keys = (Object.keys(patch) as (keyof typeof patch)[]).filter((k) => patch[k] !== undefined && patch[k] !== (c as any)[k])
    if (!keys.length) throw badRequest('Nothing changed', undefined, 'NO_CHANGE')
    const diff = keys.map((k) => ({ field: String(k), from: (c as any)[k], to: patch[k] }))
    const before = { ...Object.fromEntries(keys.map((k) => [k, (c as any)[k]])), slaDueAt: c.slaDueAt }
    for (const k of keys) (c as any)[k] = patch[k]
    if (keys.includes('priority')) {
      c.slaHours = await complaintSlaHoursFor(patch.priority as keyof typeof SLA_HOURS)
      c.slaDueAt = new Date(c.slaStartAt.getTime() + c.slaHours * HOUR)
    }
    c.history.push(hist(`Changed ${keys.join(', ')} — ${reason}`, diff))
    await c.save(sess())
    await audit({ entity: 'Complaint', ref: c.complaintId, action: 'Complaint updated', before, after: { ...Object.fromEntries(keys.map((k) => [k, (c as any)[k]])), slaDueAt: c.slaDueAt }, detail: reason })
    const { _id, ...view } = c.toObject()
    void _id
    return view
  })
  res.json(out)
})

complaintsRouter.post('/:id/assign', guard('assign'), validate({ body: z.object({ employeeId: z.string().min(1), note: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(await assignComplaint(String(req.params.id), req.valid.body.employeeId, req.valid.body.note))
})
complaintsRouter.post('/:id/updates', guard('work', 'raise'), validate({ body: z.object({ kind: z.enum(UPDATE_KINDS).default('Note'), text: z.string().trim().min(2).max(2000), subStatus: z.enum(SUB_STATUSES).optional(), proposedFix: z.string().max(1000).optional(), impact: z.enum(IMPACTS).optional(), fileIds: z.array(z.string()).max(10).optional() }) }), async (req, res) => {
  res.json(await addUpdate(String(req.params.id), req.valid.body, req))
})
complaintsRouter.post('/:id/resolve', guard('work'), validate({ body: z.object({ outcome: z.enum(OUTCOMES), note: z.string().trim().min(3).max(2000), replacement: z.string().optional(), downtimeH: z.number().min(0).max(10_000).optional() }) }), async (req, res) => {
  res.json(await resolveComplaint(String(req.params.id), req.valid.body))
})
/** CRM verify (§12): Resolved by Operations → CRM verifies → Closed, or returned to Operations with a reason. */
complaintsRouter.post('/:id/verify', chainGuard('ops.complaints.crm-check', 'Verify', guard('verify')), validate({ body: z.object({ decision: z.enum(['Verified', 'Returned']), hdValidation: z.boolean().default(false), frSignOff: z.boolean().default(false), note: z.string().trim().max(1000).optional() }) }), async (req, res) => {
  const b = req.valid.body
  res.json(b.decision === 'Verified' ? await closeComplaint(String(req.params.id), { hdValidation: b.hdValidation, frSignOff: b.frSignOff, note: b.note }) : await returnComplaint(String(req.params.id), b.note ?? ''))
})
/** Close = CRM verification with HD validation (kept for existing clients; same rules as /verify Verified). */
complaintsRouter.post('/:id/close', chainGuard('ops.complaints.crm-check', 'Verify', guard('verify')), validate({ body: z.object({ hdValidation: z.boolean(), frSignOff: z.boolean().default(false), note: z.string().max(1000).optional() }) }), async (req, res) => {
  res.json(await closeComplaint(String(req.params.id), req.valid.body))
})
complaintsRouter.post('/:id/reopen', guard('verify', 'raise'), validate({ body: z.object({ reason: z.string().trim().min(3).max(1000) }) }), async (req, res) => {
  res.json(await reopenComplaint(String(req.params.id), req.valid.body.reason, req))
})

// Record state kept for the complaint record (notes, email log, AI review, manual escalation): see extras.ts.
complaintsRouter.use(complaintExtrasRouter)
