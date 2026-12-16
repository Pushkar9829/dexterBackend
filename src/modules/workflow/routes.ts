import { Router } from 'express'
import { limitedTo, requireAccess } from '../access/enforce.js'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireRight, scopeFilter } from '../../middleware/rbac.js'
import { Employee } from '../employees/model.js'
import { User } from '../users/model.js'
import { EmailLog, EmailTemplate, Notification, PRIORITIES, Task, TASK_STATUSES, TEMPLATE_TIMING, TEMPLATE_TO, TEMPLATE_VARS, WF_EVENTS, WF_MODULES } from './model.js'
import * as svc from './service.js'
import { escalateTask } from './escalate.js'

export const workflowRouter = Router()

// ── Templates ──
const templateBody = z.object({
  code: z.string().trim().regex(/^[A-Z0-9_]{3,40}$/, 'Use A-Z, 0-9 and _ (3-40 chars)'),
  name: z.string().trim().min(3).max(120),
  module: z.enum(WF_MODULES),
  event: z.enum(WF_EVENTS),
  subject: z.string().trim().min(3).max(300),
  body: z.string().min(3).max(10_000),
  to: z.enum(TEMPLATE_TO),
  cc: z.array(z.string().email()).max(20).default([]),
  bcc: z.array(z.string().email()).max(20).default([]),
  escalationLevel: z.number().int().min(0).max(5).default(1),
  timing: z.enum(TEMPLATE_TIMING).default('Immediate'),
  reminderEveryHours: z.number().int().min(1).max(720).default(24),
  toList: z.array(z.string().trim().refine((v) => /^EMP-\d{3,}$/.test(v) || z.string().email().safeParse(v).success, 'E-mail address or employee id (EMP-…)')).max(20).default([]),
  ccRoles: z.array(z.enum(TEMPLATE_TO)).max(6).default([]),
  push: z.boolean().default(true),
})
const templatePatch = templateBody.omit({ code: true, module: true, event: true }).partial().extend({ note: z.string().max(300).optional() }).strict()

workflowRouter.get('/templates/variables', (_req, res) => {
  res.json({ variables: TEMPLATE_VARS })
})
workflowRouter.get('/templates', requireRight('Setup', 'View'), validate({ query: paginationQuery.extend({ module: z.enum(WF_MODULES).optional(), event: z.enum(WF_EVENTS).optional(), status: z.enum(['Active', 'Inactive']).optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(EmailTemplate, { ...pickFilters(q, ['module', 'event', 'status']), ...textFilter(q.q, ['code', 'name', 'subject']) }, { ...q, limit: Math.max(q.limit, 100) }, { defaultSort: 'code', projection: { history: 0 } }))
})
workflowRouter.get('/templates/:code', requireRight('Setup', 'View'), async (req, res) => {
  const doc = await EmailTemplate.findOne({ code: String(req.params.code).toUpperCase() }).lean()
  if (!doc) throw notFound('Template')
  res.json(doc)
})
workflowRouter.get('/templates/:code/versions', requireRight('Setup', 'View'), async (req, res) => {
  const doc = await EmailTemplate.findOne({ code: String(req.params.code).toUpperCase() }, { history: 1, code: 1, version: 1 }).lean()
  if (!doc) throw notFound('Template')
  res.json({ code: doc.code, current: doc.version, versions: [...doc.history].reverse() })
})
workflowRouter.post('/templates', requireRight('Setup', 'Create'), validate({ body: templateBody }), async (req, res) => {
  res.status(201).json(await svc.createTemplate(req.valid.body))
})
workflowRouter.patch('/templates/:code', requireRight('Setup', 'Edit'), validate({ body: templatePatch }), async (req, res) => {
  res.json(await svc.updateTemplate(String(req.params.code).toUpperCase(), req.valid.body))
})
workflowRouter.post('/templates/:code/status', requireRight('Setup', 'Edit'), validate({ body: z.object({ status: z.enum(['Active', 'Inactive']) }) }), async (req, res) => {
  res.json(await svc.setTemplateStatus(String(req.params.code).toUpperCase(), req.valid.body.status))
})
workflowRouter.post('/templates/:code/restore', requireRight('Setup', 'Edit'), validate({ body: z.object({ version: z.number().int().min(1) }) }), async (req, res) => {
  res.json(await svc.restoreTemplateVersion(String(req.params.code).toUpperCase(), req.valid.body.version))
})
/** Real test send through the mail queue (email log + provider), to the given addresses only. */
workflowRouter.post('/templates/:code/test-send', requireRight('Setup', 'Edit'), validate({ body: z.object({ to: z.array(z.string().email()).min(1).max(5), vars: z.record(z.string(), z.string().max(500)).default({}) }) }), async (req, res) => {
  res.status(201).json(await svc.testSendTemplate(String(req.params.code).toUpperCase(), req.valid.body.to, req.valid.body.vars))
})
workflowRouter.post('/templates/:code/preview', requireRight('Setup', 'View'), validate({ body: z.object({ vars: z.record(z.string(), z.string().max(500)).default({}) }) }), async (req, res) => {
  res.json(await svc.previewTemplate(String(req.params.code).toUpperCase(), req.valid.body.vars))
})

// ── Events (generic emit — used by modules that are still client-side until Phase 2/3) ──
workflowRouter.post(
  '/events',
  requireRight('Tasks', 'Create'),
  validate({
    body: z.object({
      module: z.enum(WF_MODULES),
      event: z.enum(WF_EVENTS),
      refId: z.string().trim().min(1).max(80),
      frId: z.string().max(40).optional(),
      vars: z.record(z.string(), z.string().max(300)).optional(),
      nextAction: z.object({ title: z.string().min(3).max(200), ownerId: z.string().max(40).optional(), dueHours: z.number().min(0).max(24 * 90).optional(), priority: z.enum(PRIORITIES).optional() }).optional(),
      franchiseEmail: z.string().email().optional(),
    }),
  }),
  async (req, res) => {
    res.status(201).json(await svc.emitWorkflow(req.valid.body))
  },
)

// ── Tasks ──
const taskQuery = paginationQuery.extend({
  status: z.enum(TASK_STATUSES).optional(),
  module: z.enum(WF_MODULES).optional(),
  assignedTo: z.string().optional(),
  refId: z.string().optional(),
  mine: z.coerce.boolean().optional(),
})
workflowRouter.get('/tasks', requireRight('Tasks', 'View'), validate({ query: taskQuery }), async (req, res) => {
  const q = req.valid.query
  const filter: Record<string, unknown> = { ...pickFilters(q, ['status', 'module', 'assignedTo', 'refId']), ...textFilter(q.q, ['title', 'taskId', 'refId', 'siteId', 'atmId']), ...(await scopeFilter(req)) }
  if (q.mine) filter.assignedTo = req.auth!.employeeId ?? '__none__'
  res.json(await paginate(Task, filter, q, { defaultSort: 'dueAt' }))
})
workflowRouter.get('/tasks/:taskId', requireRight('Tasks', 'View'), async (req, res) => {
  const t = await Task.findOne({ taskId: String(req.params.taskId), ...(await scopeFilter(req)) }).lean()
  if (!t) throw notFound('Task')
  res.json(t)
})
workflowRouter.patch(
  '/tasks/:taskId',
  requireRight('Tasks', 'Edit'),
  validate({ body: z.object({ status: z.enum(['In Progress', 'Cancelled']).optional(), remarks: z.string().max(1000).optional(), dueAt: z.coerce.date().optional(), priority: z.enum(PRIORITIES).optional() }).strict() }),
  async (req, res) => {
    res.json(await svc.updateTask(String(req.params.taskId), req.valid.body))
  },
)
// reason is optional for the v1 app; v2 always sends one
workflowRouter.post('/tasks/:taskId/assign', requireRight('Tasks', 'Assign'), validate({ body: z.object({ assignedTo: z.string().min(1), reason: z.string().trim().min(3, 'Give a reason for the reassignment (at least 3 characters)').max(500).optional() }) }), async (req, res) => {
  res.json(await svc.updateTask(String(req.params.taskId), { assignedTo: req.valid.body.assignedTo, reason: req.valid.body.reason }))
})
/** Manual escalation one level up the escalation matrix (reason mandatory; history + audit + email to the next level). */
workflowRouter.post('/tasks/:taskId/escalate', requireRight('Tasks', 'Assign'), validate({ body: z.object({ reason: z.string().trim().min(3, 'Give a reason for the escalation (at least 3 characters)').max(500) }).strict() }), async (req, res) => {
  res.json(await escalateTask(String(req.params.taskId), req.valid.body.reason))
})
workflowRouter.post('/tasks/:taskId/complete', requireRight('Tasks', 'Close'), validate({ body: z.object({ remarks: z.string().max(1000).optional() }) }), async (req, res) => {
  res.json(await svc.updateTask(String(req.params.taskId), { status: 'Completed', remarks: req.valid.body.remarks }))
})

// ── Email log ──
workflowRouter.get('/emails', requireRight('Email', 'View'), validate({ query: paginationQuery.extend({ module: z.string().optional(), refId: z.string().optional(), status: z.enum(['Sent', 'Failed', 'Pending']).optional(), templateCode: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(EmailLog, { ...pickFilters(q, ['module', 'refId', 'status', 'templateCode']), ...textFilter(q.q, ['subject', 'to']) }, q, { defaultSort: '-at' }))
})

// ── Config: escalation ladder, module owners, approver ──
workflowRouter.get('/config', requireRight('Setup', 'View'), async (_req, res) => {
  res.json(await svc.getConfig())
})
workflowRouter.patch(
  '/config',
  requireAccess('system.setup-config', 'Edit', limitedTo(['Super Admin', 'Admin'])),
  validate({
    body: z.object({
      moduleOwners: z.record(z.enum(WF_MODULES), z.string()).optional(),
      approverEmployeeId: z.string().optional(),
      escalation: z.array(z.object({ module: z.enum(WF_MODULES), level: z.number().int().min(1).max(5), designation: z.string().max(80), afterHours: z.number().min(0).max(24 * 60) })).optional(),
    }).strict(),
  }),
  async (req, res) => {
    res.json(await svc.updateConfig(req.valid.body))
  },
)
workflowRouter.post('/escalations/run', requireAccess('system.setup-config', 'Edit', limitedTo(['Super Admin', 'Admin'])), async (_req, res) => {
  res.json(await svc.runEscalations())
})

// ── Notifications (own) ──
export const notificationsRouter = Router()
async function myAddresses(userId: string) {
  const u = await User.findOne({ userId }).lean()
  const e = u?.employeeId ? await Employee.findOne({ employeeId: u.employeeId }).lean() : null
  return { $or: [{ userId }, { to: { $in: [u?.email, e?.email].filter(Boolean) } }] }
}
notificationsRouter.get('/', validate({ query: paginationQuery.extend({ unread: z.enum(['true', 'false', '1', '0']).optional().transform((v) => (v === undefined ? undefined : v === 'true' || v === '1')) }) }), async (req, res) => {
  const q = req.valid.query
  const filter: Record<string, unknown> = { ...(await myAddresses(req.auth!.userId)), ...(q.unread ? { read: false } : {}) }
  res.json(await paginate(Notification, filter, q, { defaultSort: '-at' }))
})
notificationsRouter.post('/:id/read', async (req, res) => {
  const r = await Notification.updateOne({ notificationId: String(req.params.id), ...(await myAddresses(req.auth!.userId)) }, { read: true, readAt: new Date() })
  if (!r.matchedCount) throw notFound('Notification')
  res.json({ read: true })
})
notificationsRouter.post('/read-all', async (req, res) => {
  const r = await Notification.updateMany({ ...(await myAddresses(req.auth!.userId)), read: false }, { read: true, readAt: new Date() })
  res.json({ updated: r.modifiedCount })
})
