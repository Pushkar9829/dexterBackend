import { Router } from 'express'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { sendCsv } from '../projects/common.js'
import { DEPTS, REGIONS, TASK_KINDS, TASK_PRIORITIES, TASK_STATUSES, WorkTask, type WorkTaskDoc } from './model.js'
import * as svc from './service.js'

/** Work Management (tasks + command center). Rights: right(Tasks, …). */
export const tasksRouter = Router()
const p = (v: unknown) => String(v)

const listQ = paginationQuery.extend({
  view: z.enum(['all', 'mine', 'approvals', 'created']).default('all'),
  status: z.enum(TASK_STATUSES).optional(), priority: z.enum(TASK_PRIORITIES).optional(), department: z.enum(DEPTS).optional(), region: z.enum(REGIONS).optional(), kind: z.enum(TASK_KINDS).optional(),
  entityId: z.string().optional(), parentId: z.string().optional(), overdue: z.enum(['true', 'false']).optional(), open: z.enum(['true', 'false']).optional(),
})
tasksRouter.get('/', requireRight('Tasks', 'View'), validate({ query: listQ }), async (req, res) => {
  const q = req.valid.query
  const a = req.auth!
  const filter: Record<string, unknown> = { ...pickFilters(q, ['status', 'priority', 'department', 'region', 'kind', 'entityId', 'parentId']), ...textFilter(q.q, ['taskId', 'title', 'entityLabel', 'entityId', 'assignee.name']) }
  if (q.view === 'mine') filter['assignee.employeeId'] = a.employeeId ?? '__none__'
  if (q.view === 'approvals') Object.assign(filter, { 'approver.employeeId': a.employeeId ?? '__none__', status: 'Pending Approval' })
  if (q.view === 'created') filter['owner.userId'] = a.userId
  if (q.open === 'true') filter.status = filter.status ?? { $ne: 'Closed' }
  if (q.overdue === 'true') Object.assign(filter, { status: { $ne: 'Closed' }, dueAt: { $lt: new Date() } })
  const page = await paginate(WorkTask, filter, q, { defaultSort: 'dueAt', projection: { audit: 0, comments: 0 } })
  res.json({ ...page, items: page.items.map((t) => svc.withSla(t as WorkTaskDoc)) })
})
tasksRouter.get('/command-center', requireRight('Tasks', 'View'), validate({ query: z.object({ period: z.enum(['today', 'week', 'month']).default('month'), departments: z.string().optional(), regions: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await svc.commandCenter(q.period, q.departments?.split(',').filter(Boolean), q.regions?.split(',').filter(Boolean)))
})
tasksRouter.get('/export.csv', requireRight('Tasks', 'Export'), async (_req, res) => {
  const rows = await WorkTask.find({}, { audit: 0, comments: 0, evidence: 0 }).sort('taskId').lean<WorkTaskDoc[]>()
  sendCsv(res, 'tasks', ['Task ID', 'Title', 'Priority', 'Status', 'Department', 'Region', 'Kind', 'Entity', 'Assignee', 'Approver', 'Created', 'Due', 'Closed', 'SLA'], rows.map((t) => { const s = svc.slaOf(t); return [t.taskId, t.title, t.priority, t.status, t.department, t.region, t.kind, t.entityLabel, t.assignee?.name, t.approver?.name, t.createdAt, t.dueAt, t.closedAt, s.overdue ? 'Breached' : 'Within SLA'] }))
})
tasksRouter.get('/:id', requireRight('Tasks', 'View'), async (req, res) => {
  const t = await WorkTask.findOne({ taskId: p(req.params.id) }).lean<WorkTaskDoc>()
  if (!t) throw notFound('Task')
  const [subtasks, blockers, blocks] = await Promise.all([
    WorkTask.find({ parentId: t.taskId, subtask: true }, { taskId: 1, title: 1, status: 1, assignee: 1, depLabel: 1 }).lean(),
    WorkTask.find({ taskId: { $in: t.blockedBy } }, { taskId: 1, title: 1, status: 1, depLabel: 1 }).lean(),
    WorkTask.find({ blockedBy: t.taskId }, { taskId: 1, title: 1, status: 1 }).lean(),
  ])
  res.json({ ...svc.withSla(t), subtasks, blockers, blocks })
})
const createBody = z.object({
  title: z.string().trim().min(3).max(200), description: z.string().max(4000).optional(), expectedOutcome: z.string().max(1000).optional(), priority: z.enum(TASK_PRIORITIES), department: z.enum(DEPTS),
  assigneeId: z.string().max(40).optional(), approverId: z.string().max(40).optional(), reviewerId: z.string().max(40).optional(), dueAt: z.string().datetime({ offset: true }),
  parentId: z.string().max(40).optional(), entityId: z.string().max(60).optional(), entityLabel: z.string().max(200).optional(), source: z.string().max(60).optional(), kind: z.enum(TASK_KINDS).optional(), blockedBy: z.array(z.string().max(40)).max(20).optional(), depLabel: z.string().max(80).optional(),
})
tasksRouter.post('/', requireRight('Tasks', 'Create'), validate({ body: createBody }), async (req, res) => {
  res.status(201).json(svc.withSla(await svc.createTask(req.valid.body)))
})
tasksRouter.post('/:id/reassign', requireRight('Tasks', 'Assign'), validate({ body: z.object({ assigneeId: z.string().max(40).optional(), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(svc.withSla(await svc.reassign(p(req.params.id), req.valid.body.assigneeId, req.valid.body.reason)))
})
const actionBody = z.object({ note: z.string().max(1000).default('') })
const act = (action: svc.TaskAction) => async (req: any, res: any) => res.json(await svc.transition(p(req.params.id), action, req.valid.body.note))
tasksRouter.post('/:id/assign', requireRight('Tasks', 'Assign'), validate({ body: actionBody }), act('assign'))
tasksRouter.post('/:id/start', requireRight('Tasks', 'Edit'), validate({ body: actionBody }), act('start'))
tasksRouter.post('/:id/block', requireRight('Tasks', 'Edit'), validate({ body: actionBody }), act('block'))
tasksRouter.post('/:id/resume', requireRight('Tasks', 'Edit'), validate({ body: actionBody }), act('resume'))
tasksRouter.post('/:id/submit', requireRight('Tasks', 'Edit'), validate({ body: actionBody }), act('submit'))
tasksRouter.post('/:id/approve', requireRight('Tasks', 'Edit'), validate({ body: actionBody }), act('approve'))
tasksRouter.post('/:id/return', requireRight('Tasks', 'Edit'), validate({ body: actionBody }), act('return'))
tasksRouter.post('/:id/close', requireRight('Tasks', 'Close'), validate({ body: actionBody }), act('close'))
tasksRouter.post('/:id/evidence', requireRight('Tasks', 'Edit'), validate({ body: z.object({ name: z.string().trim().min(1).max(200), size: z.number().int().min(0).max(100_000_000), fileId: z.string().max(40).optional(), label: z.string().max(40).optional() }) }), async (req, res) => {
  res.status(201).json(await svc.addEvidence(p(req.params.id), req.valid.body))
})
tasksRouter.post('/:id/evidence/:evId/verify', requireRight('Tasks', 'Edit'), validate({ body: z.object({ verified: z.boolean() }) }), async (req, res) => {
  res.json(await svc.verifyEvidence(p(req.params.id), p(req.params.evId), req.valid.body.verified))
})
tasksRouter.post('/:id/comments', requireRight('Tasks', 'View'), validate({ body: z.object({ text: z.string().trim().min(1).max(2000) }) }), async (req, res) => {
  res.status(201).json(await svc.addComment(p(req.params.id), req.valid.body.text))
})
