import { moduleRight } from '../access/enforce.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { HOUR, MIN } from '../../lib/misc.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { bizId, notifyRecipients } from '../projects/common.js'
import { assertPvcCompliance } from '../legal/pvcService.js'
import { activeEmployee, getConfig, emitWorkflow } from '../workflow/service.js'
import { masterValues } from '../../lib/masters.js'
import { REGIONS, WorkTask, type PersonRef, type TaskStatus, type WorkTaskDoc } from './model.js'

// ── SLA (never pauses) ──
export function slaOf(t: Pick<WorkTaskDoc, 'createdAt' | 'closedAt' | 'tatHours' | 'status'>, now = Date.now()) {
  const created = new Date(t.createdAt).getTime()
  const end = t.closedAt ? new Date(t.closedAt).getTime() : now
  const elapsedMin = Math.max(0, Math.round((end - created) / MIN))
  const targetMin = t.tatHours * 60
  const remainingMin = targetMin - elapsedMin
  const closed = t.status === 'Closed'
  const overdue = remainingMin < 0
  const tone = closed ? (overdue ? 'red' : 'green') : overdue ? 'red' : remainingMin <= 240 ? 'red' : remainingMin <= 720 ? 'amber' : 'blue'
  return { elapsedMin, targetMin, remainingMin, pct: targetMin ? elapsedMin / targetMin : 0, due: new Date(created + targetMin * MIN), overdue, closed, breached: overdue, tone }
}
export const withSla = <T extends WorkTaskDoc>(t: T) => ({ ...t, sla: slaOf(t), risk: riskOf(t) })

// ── Rule-based risk (same formula as the v2 list, people/tasks/taskExtras.ts riskOf; no AI, nothing stored) ──
export const PRIORITY_POINTS = { Critical: 18, High: 10, Medium: 4, Low: 0 } as const
/** 0 for closed tasks, otherwise 5-97: 62 × share of SLA used + priority points + waiting (12) / awaiting approval (8). */
export function riskOf(t: Pick<WorkTaskDoc, 'createdAt' | 'closedAt' | 'tatHours' | 'status' | 'priority'>, now = Date.now()) {
  if (t.status === 'Closed') return 0
  const st = t.status === 'Waiting/Blocked' ? 12 : t.status === 'Pending Approval' ? 8 : 0
  return Math.max(5, Math.min(97, Math.round(slaOf(t, now).pct * 62 + (PRIORITY_POINTS[t.priority] ?? 0) + st)))
}
/** The same score as an aggregation expression (so `sort=risk` pages on the server). JS Math.round = floor(x + 0.5). */
export function riskExpr(now = Date.now()) {
  const round = (x: unknown) => ({ $floor: { $add: [x, 0.5] } })
  const targetMin = { $multiply: [{ $ifNull: ['$tatHours', 0] }, 60] }
  const elapsedMin = { $max: [0, round({ $divide: [{ $subtract: [{ $ifNull: ['$closedAt', new Date(now)] }, '$createdAt'] }, MIN] })] }
  const pct = { $cond: [{ $gt: [targetMin, 0] }, { $divide: [elapsedMin, targetMin] }, 0] }
  const prio = { $switch: { branches: Object.entries(PRIORITY_POINTS).map(([k, v]) => ({ case: { $eq: ['$priority', k] }, then: v })), default: 0 } }
  const st = { $switch: { branches: [{ case: { $eq: ['$status', 'Waiting/Blocked'] }, then: 12 }, { case: { $eq: ['$status', 'Pending Approval'] }, then: 8 }], default: 0 } }
  return { $cond: [{ $eq: ['$status', 'Closed'] }, 0, { $max: [5, { $min: [97, round({ $add: [{ $multiply: [pct, 62] }, prio, st] })] }] }] }
}

// ── List filters (shared by GET /tasks and /tasks/export.csv) ──
export const DUE_BUCKETS = ['today', 'next48h', 'week', 'overdue'] as const
export type DueBucket = (typeof DUE_BUCKETS)[number]
const istDay = (ms: number) => new Date(ms + 330 * MIN).toISOString().slice(0, 10)
/**
 * Due-date bucket, as the v2 list computes it (taskExtras matchesDue): open tasks only; "today" = due on today's IST
 * calendar day; "next48h" / "week" = due within 48 hours / 7 days (overdue ones count as due soon); "overdue" = past due.
 */
export function dueFilter(due: DueBucket, now = Date.now()): Record<string, unknown> {
  const open = { status: { $ne: 'Closed' } }
  if (due === 'overdue') return { ...open, dueAt: { $lt: new Date(now) } }
  if (due === 'today') {
    const start = Date.parse(`${istDay(now)}T00:00:00+05:30`)
    return { ...open, dueAt: { $gte: new Date(start), $lt: new Date(start + 24 * HOUR) } }
  }
  return { ...open, dueAt: { $lte: new Date(now + (due === 'next48h' ? 48 : 7 * 24) * HOUR) } }
}

export type TaskListQuery = {
  view: 'all' | 'mine' | 'approvals' | 'created'; status?: string; priority?: string; department?: string; region?: string; kind?: string; entityId?: string; parentId?: string
  overdue?: 'true' | 'false'; open?: 'true' | 'false'; slaRisk?: 'true' | 'false'; due?: DueBucket; assignee?: string; q?: string
}
/** "SLA risk" window: an open task not yet overdue with under this many minutes left to its due time. */
export const SLA_RISK_MIN = 120
export function listFilter(q: TaskListQuery, a: { employeeId?: string; userId: string }, now = Date.now()) {
  const pick: Record<string, unknown> = {}
  for (const k of ['status', 'priority', 'department', 'region', 'kind', 'entityId', 'parentId'] as const) if (q[k]) pick[k] = q[k]
  const filter: Record<string, unknown> = { ...pick }
  const and: Record<string, unknown>[] = []
  if (q.q) {
    const rx = new RegExp(q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    and.push({ $or: ['taskId', 'title', 'entityLabel', 'entityId', 'assignee.name'].map((f) => ({ [f]: rx })) })
  }
  if (q.view === 'mine') filter['assignee.employeeId'] = a.employeeId ?? '__none__'
  if (q.view === 'approvals') Object.assign(filter, { 'approver.employeeId': a.employeeId ?? '__none__', status: 'Pending Approval' })
  if (q.view === 'created') filter['owner.userId'] = a.userId
  if (q.assignee) and.push({ 'assignee.employeeId': q.assignee === 'none' ? null : q.assignee }) // "none" = unassigned
  if (q.open === 'true') filter.status = filter.status ?? { $ne: 'Closed' }
  if (q.overdue === 'true') Object.assign(filter, { status: { $ne: 'Closed' }, dueAt: { $lt: new Date(now) } })
  if (q.slaRisk === 'true') and.push({ status: { $ne: 'Closed' }, dueAt: { $gte: new Date(now), $lt: new Date(now + SLA_RISK_MIN * MIN) } })
  if (q.due) and.push(dueFilter(q.due, now))
  if (and.length) filter.$and = and
  return filter
}

/** Paged list; `sort=risk` (highest first, then soonest due) is computed by the database for the current time. */
export async function listTasks(filter: Record<string, unknown>, p: { page: number; limit: number; sort?: string }, now = Date.now()) {
  const sortKey = p.sort ?? 'dueAt'
  const total = await WorkTask.countDocuments(filter)
  let items: WorkTaskDoc[]
  if (sortKey === 'risk' || sortKey === '-risk') {
    items = await WorkTask.aggregate<WorkTaskDoc>([
      { $match: filter },
      { $addFields: { _risk: riskExpr(now) } },
      { $sort: { _risk: sortKey === 'risk' ? -1 : 1, dueAt: 1, taskId: 1 } },
      { $skip: (p.page - 1) * p.limit },
      { $limit: p.limit },
      { $project: { audit: 0, comments: 0, _risk: 0 } },
    ])
  } else items = await WorkTask.find(filter, { audit: 0, comments: 0 }).sort(sortKey).skip((p.page - 1) * p.limit).limit(p.limit).lean<WorkTaskDoc[]>()
  return { items: items.map((t) => withSla(t)), page: p.page, limit: p.limit, total, pages: Math.max(1, Math.ceil(total / p.limit)) }
}

/** Every task matching the list filters, in list order (export). */
export async function exportRows(filter: Record<string, unknown>, sort?: string, now = Date.now()) {
  const rows = await WorkTask.find(filter, { audit: 0, comments: 0, evidence: 0 }).sort(sort && sort !== 'risk' && sort !== '-risk' ? sort : 'taskId').lean<WorkTaskDoc[]>()
  if (sort === 'risk' || sort === '-risk') {
    const dir = sort === 'risk' ? 1 : -1
    rows.sort((x, y) => dir * (riskOf(y, now) - riskOf(x, now)) || x.dueAt.getTime() - y.dueAt.getTime() || x.taskId.localeCompare(y.taskId))
  }
  return rows
}

async function person(employeeId?: string): Promise<PersonRef | undefined> {
  if (!employeeId) return undefined
  const e = await activeEmployee(employeeId)
  if (!e) throw badRequest(`Employee ${employeeId} is not active`, undefined, 'INVALID_ASSIGNEE')
  return { employeeId: e.employeeId, name: e.name }
}
const regionOf = (entityId = ''): (typeof REGIONS)[number] => {
  const st = entityId.match(/-(MH|GJ|KA|TN|TS|KL|GA|RJ|MP|CG|UP|DL|HR|PB|UK|HP|JK|WB|OR|BR|JH|AS)-/)?.[1]
  if (!st) return 'West'
  if (['MH', 'GJ', 'RJ', 'GA', 'MP', 'CG'].includes(st)) return 'West'
  if (['KA', 'TN', 'TS', 'KL'].includes(st)) return 'South'
  if (['WB', 'OR', 'BR', 'JH', 'AS'].includes(st)) return 'East'
  return 'North'
}

async function load(taskId: string) {
  const t = await WorkTask.findOne({ taskId }, null, sess())
  if (!t) throw notFound('Task')
  return t
}
const log = (t: { audit: WorkTaskDoc['audit'] }, kind: string, title: string, detail: string) => t.audit.push({ at: new Date(), kind, title, detail, by: currentActor().name })

async function notifyAssignee(t: Pick<WorkTaskDoc, 'taskId' | 'title' | 'dueAt'>, to?: PersonRef) {
  if (!to?.employeeId) return
  const e = await Employee.findOne({ employeeId: to.employeeId }, { email: 1, userId: 1 }, sess()).lean()
  await notifyRecipients({ module: 'Work Management', refId: t.taskId, text: `${t.taskId} assigned to you: ${t.title}`, recipients: [{ email: e?.email, userId: e?.userId }], push: true })
  await emitWorkflow({ module: 'Work Management', event: 'Assign', refId: t.taskId, vars: { Record_ID: t.taskId, Current_Status: 'Assigned', Pending_Action: `${t.title} — assigned to ${to.name}`, Due_Date: t.dueAt.toISOString().slice(0, 10) }, nextAction: { title: t.title, ownerId: to.employeeId, dueHours: Math.max(1, Math.round((t.dueAt.getTime() - Date.now()) / HOUR)) } })
}

export type CreateTaskInput = {
  title: string; description?: string; expectedOutcome?: string; priority: WorkTaskDoc['priority']; department: WorkTaskDoc['department']; assigneeId?: string; approverId?: string; reviewerId?: string
  dueAt: string; parentId?: string; entityId?: string; entityLabel?: string; source?: string; kind?: WorkTaskDoc['kind']; blockedBy?: string[]; depLabel?: string
}
export async function createTask(x: CreateTaskInput) {
  return withTransaction(async () => {
    const a = currentActor()
    const due = new Date(x.dueAt)
    if (Number.isNaN(due.getTime()) || due.getTime() <= Date.now()) throw badRequest('Due date must be in the future', undefined, 'INVALID_DUE')
    if (x.parentId && !(await WorkTask.exists({ taskId: x.parentId }).session(sess().session ?? null))) throw badRequest(`Parent task ${x.parentId} not found`, undefined, 'PARENT_NOT_FOUND')
    for (const b of x.blockedBy ?? []) if (!(await WorkTask.exists({ taskId: b }).session(sess().session ?? null))) throw badRequest(`Blocking task ${b} not found`, undefined, 'BLOCKER_NOT_FOUND')
    const cfg = await getConfig()
    const assignee = await person(x.assigneeId)
    if (assignee?.employeeId) await assertPvcCompliance(assignee.employeeId, 'task.assign') // PVC policy (Restricted / Hard block)
    const approver = (await person(x.approverId)) ?? (x.kind && x.kind !== 'Ad-hoc' ? undefined : await person(cfg.approverEmployeeId))
    const taskId = await bizId('WORKTASK', 'WT', 4, 1000)
    const tatHours = Math.max(1, Math.ceil((due.getTime() - Date.now()) / HOUR))
    const blocked = !!x.blockedBy?.length && (await WorkTask.countDocuments({ taskId: { $in: x.blockedBy }, status: { $ne: 'Closed' } }).session(sess().session ?? null)) > 0
    const status: TaskStatus = blocked ? 'Waiting/Blocked' : assignee ? 'Assigned' : 'New'
    const ownerEmp = a.employeeId ? await Employee.findOne({ employeeId: a.employeeId }, { name: 1 }, sess()).lean() : null
    const t = new WorkTask({
      taskId, title: x.title, description: x.description || x.title, expectedOutcome: x.expectedOutcome ?? '', priority: x.priority, status, department: x.department, region: regionOf(x.entityId), kind: x.kind ?? 'Ad-hoc', source: x.source ?? 'Manual',
      entityId: x.entityId, entityLabel: x.entityLabel || x.entityId || x.department, assignee, owner: { employeeId: a.employeeId, name: ownerEmp?.name ?? a.name, userId: a.userId }, reviewer: await person(x.reviewerId), approver,
      tatHours, dueAt: due, parentId: x.parentId, subtask: !!x.parentId, depLabel: x.depLabel, blockedBy: x.blockedBy ?? [], approved: false, evidence: [], comments: [], audit: [],
    })
    log(t, 'create', 'Task created', `${a.name} created ${taskId}${x.source && x.source !== 'Manual' ? ` from ${x.source}` : ''}. SLA started: ${tatHours} hours.`)
    if (assignee) log(t, 'assign', `Assigned to ${assignee.name}`, 'Status: New → Assigned.')
    await t.save(sess())
    await audit({ entity: 'WorkTask', ref: taskId, action: 'Task created', after: t.toObject() })
    if (assignee) await notifyAssignee(t, assignee)
    return t.toObject()
  })
}

export async function reassign(taskId: string, toId: string | undefined, reason: string) {
  return withTransaction(async () => {
    const t = await load(taskId)
    if (t.status === 'Closed') throw conflict('Task is closed', 'INVALID_STATE')
    const to = await person(toId)
    if (to?.employeeId) await assertPvcCompliance(to.employeeId, 'task.assign') // PVC policy (Restricted / Hard block)
    if (to?.employeeId === t.assignee?.employeeId) throw badRequest('Task is already assigned to this person', undefined, 'NO_CHANGE')
    const from = t.assignee?.name ?? 'Unassigned'
    t.assignee = to
    if (t.status === 'New' && to) t.status = 'Assigned'
    log(t, 'reassign', `Reassigned to ${to?.name ?? 'Unassigned'}`, `${currentActor().name} reassigned from ${from}: ${reason}. Original SLA retained.`)
    await t.save(sess())
    await audit({ entity: 'WorkTask', ref: taskId, action: 'Task reassigned', detail: reason, before: { assignee: from }, after: { assignee: to } })
    if (to) await notifyAssignee(t, to)
    return t.toObject()
  })
}

export type TaskAction = 'assign' | 'start' | 'submit' | 'approve' | 'return' | 'close' | 'resume' | 'block'

async function canApprove(t: WorkTaskDoc) {
  const a = currentActor()
  return (!!a.employeeId && t.approver?.employeeId === a.employeeId) || (await moduleRight(a, 'Tasks', 'Approve'))
}

/** Lifecycle engine: New → Assigned → In Progress → Pending Approval → Closed. SLA never pauses. */
export async function transition(taskId: string, action: TaskAction, note = '') {
  return withTransaction(async () => {
    const t = await load(taskId)
    const a = currentActor()
    const before = { status: t.status, approved: t.approved }
    const openBlockers = await WorkTask.find({ taskId: { $in: t.blockedBy }, status: { $ne: 'Closed' } }, { taskId: 1, title: 1, depLabel: 1 }, sess()).lean()
    const isAssignee = !!a.employeeId && t.assignee?.employeeId === a.employeeId
    const unblocked: string[] = []
    let event: 'Submit' | 'Approve' | 'Return' | 'Close' | undefined
    switch (action) {
      case 'assign':
        if (t.status !== 'New') throw conflict('Only New tasks can be assigned', 'INVALID_STATE')
        if (!t.assignee) throw badRequest('Choose an assignee first (reassign)', undefined, 'NO_ASSIGNEE')
        t.status = 'Assigned'
        log(t, 'assign', `Assigned to ${t.assignee.name}`, `${a.name} confirmed the assignment. Status: New → Assigned.`)
        break
      case 'start':
        if (t.status !== 'Assigned') throw conflict('Only Assigned tasks can be started', 'INVALID_STATE')
        if (openBlockers.length) throw conflict(`Blocked by ${openBlockers.map((b) => b.taskId).join(', ')}`, 'BLOCKED')
        t.status = 'In Progress'
        log(t, 'start', 'Work started', `${a.name} started work. Status: Assigned → In Progress.`)
        break
      case 'block':
        if (!['Assigned', 'In Progress'].includes(t.status)) throw conflict('Only active tasks can be put on hold', 'INVALID_STATE')
        if (!note.trim()) throw badRequest('Say what the task is waiting for', undefined, 'REASON_REQUIRED')
        t.status = 'Waiting/Blocked'
        log(t, 'block', 'Waiting / blocked', `${a.name}: ${note}. SLA continues to run.`)
        break
      case 'resume':
        if (t.status !== 'Waiting/Blocked') throw conflict('Task is not waiting', 'INVALID_STATE')
        if (openBlockers.length) throw conflict(`Still blocked by ${openBlockers.map((b) => b.taskId).join(', ')}`, 'BLOCKED')
        t.status = 'In Progress'
        log(t, 'start', 'Resumed', `${a.name} resumed work. Status: Waiting/Blocked → In Progress.`)
        break
      case 'submit':
        if (t.status !== 'In Progress') throw conflict('Only In Progress tasks can be submitted', 'INVALID_STATE')
        if (!t.evidence.length) throw badRequest('Upload at least one evidence file before submitting for approval', undefined, 'EVIDENCE_REQUIRED')
        t.status = 'Pending Approval'
        t.approved = false
        log(t, 'submit', 'Submitted for approval', `${a.name} submitted to ${t.approver?.name ?? 'approver'}. Status: In Progress → Pending Approval.${note ? ` Note: ${note}` : ''}`)
        event = 'Submit'
        break
      case 'approve': {
        if (t.status !== 'Pending Approval') throw conflict('Nothing to approve', 'INVALID_STATE')
        if (isAssignee) throw forbidden('Maker-checker: the assignee cannot approve their own submission.', 'MAKER_CHECKER')
        if (!(await canApprove(t))) throw forbidden(`Only ${t.approver?.name ?? 'the approver'} or a role with Tasks approval can approve`, 'NOT_APPROVER')
        const subs = await WorkTask.find({ parentId: t.taskId, subtask: true, status: 'Pending Approval' }, null, sess())
        for (const s of subs) {
          s.status = 'Closed'
          s.closedAt = new Date()
          s.approved = true
          log(s, 'approve', 'Approved', `${a.name} signed off with parent ${t.taskId}. Status: Pending Approval → Closed.`)
          await s.save(sess())
        }
        t.approved = true
        log(t, 'approve', `Approved by ${a.name}`, `${a.name} approved the submission${note ? `: ${note}` : ''}.${subs.length ? ` Sub-task ${subs.map((s) => s.taskId).join(', ')} completed.` : ''} Ready to close.`)
        event = 'Approve'
        break
      }
      case 'return':
        if (t.status !== 'Pending Approval') throw conflict('Nothing to return', 'INVALID_STATE')
        if (isAssignee) throw forbidden('Maker-checker: the assignee cannot return their own submission.', 'MAKER_CHECKER')
        if (!(await canApprove(t))) throw forbidden('Only the approver can return the task', 'NOT_APPROVER')
        if (!note.trim()) throw badRequest('Say what needs rework', undefined, 'REASON_REQUIRED')
        t.status = 'In Progress'
        t.approved = false
        log(t, 'return', `Returned by ${a.name}`, `Sent back for rework: ${note}. Status: Pending Approval → In Progress. SLA continues to run.`)
        event = 'Return'
        break
      case 'close': {
        if (t.status === 'Closed') throw conflict('Already closed', 'INVALID_STATE')
        if (openBlockers.length) throw conflict(`Cannot close: ${openBlockers.map((b) => `${b.taskId} ${b.depLabel ?? b.title}`).join(', ')} is still open`, 'BLOCKED')
        const needsApproval = t.kind === 'Ad-hoc' && !!t.approver
        if (needsApproval && !(t.status === 'Pending Approval' && t.approved)) throw conflict(`Approval from ${t.approver!.name} is required before closing`, 'APPROVAL_REQUIRED')
        if (!needsApproval && !['In Progress', 'Pending Approval'].includes(t.status)) throw conflict('Start the task before closing it', 'INVALID_STATE')
        const from = t.status
        t.status = 'Closed'
        t.closedAt = new Date()
        const s = slaOf(t)
        log(t, 'close', 'Task closed', `${a.name} closed the task. Status: ${from} → Closed. ${s.overdue ? 'SLA breached' : 'Within SLA'}.`)
        event = 'Close'
        break
      }
    }
    await t.save(sess())
    if (action === 'close') {
      // auto-unblock dependents
      for (const d of await WorkTask.find({ blockedBy: t.taskId, status: 'Waiting/Blocked' }, null, sess())) {
        const still = await WorkTask.countDocuments({ taskId: { $in: d.blockedBy }, status: { $ne: 'Closed' } }).session(sess().session ?? null)
        if (still) continue
        d.status = d.assignee ? 'Assigned' : 'New'
        log(d, 'unblock', 'Unblocked automatically', `${t.taskId} closed; dependency cleared. Status: Waiting/Blocked → ${d.status}.`)
        await d.save(sess())
        unblocked.push(d.taskId)
      }
    }
    if (action === 'assign') await notifyAssignee(t, t.assignee)
    await audit({ entity: 'WorkTask', ref: taskId, action: `Task ${action}`, detail: note || undefined, before, after: { status: t.status, approved: t.approved } })
    if (event)
      await emitWorkflow({ module: 'Work Management', event, refId: taskId, vars: { Record_ID: taskId, Current_Status: t.status, Pending_Action: event === 'Submit' ? `Approve ${t.title}` : event === 'Return' ? note : undefined }, nextAction: event === 'Submit' && t.approver?.employeeId ? { title: `Approve ${taskId}: ${t.title}`, ownerId: t.approver.employeeId, dueHours: 24 } : undefined })
    return { task: withSla(t.toObject()), unblocked }
  })
}

export async function addEvidence(taskId: string, f: { name: string; size: number; fileId?: string; label?: string }) {
  return withTransaction(async () => {
    const t = await load(taskId)
    if (t.status === 'Closed') throw conflict('Task is closed', 'INVALID_STATE')
    const ext = (f.name.split('.').pop() ?? '').toUpperCase()
    const label = f.label ?? (['JPG', 'JPEG', 'PNG'].includes(ext) ? 'Photo' : ext === 'XLSX' ? 'Report' : 'Document')
    const ev = { evId: `${taskId}-E${t.evidence.length + 1}`, name: f.name, fileId: f.fileId, type: ext, size: f.size, label, by: currentActor().name, at: new Date(), verified: false }
    t.evidence.push(ev)
    log(t, 'evidence', 'Evidence added', `${ev.by} uploaded ${f.name}. Awaiting verification.`)
    await t.save(sess())
    await audit({ entity: 'WorkTask', ref: taskId, action: 'Evidence added', after: ev })
    return withSla(t.toObject())
  })
}

export async function verifyEvidence(taskId: string, evId: string, verified: boolean) {
  return withTransaction(async () => {
    const t = await load(taskId)
    const ev = t.evidence.find((e) => e.evId === evId)
    if (!ev) throw notFound('Evidence')
    const a = currentActor()
    if (ev.by === a.name && t.assignee?.employeeId === a.employeeId) throw forbidden('Maker-checker: you cannot verify your own evidence.', 'MAKER_CHECKER')
    ev.verified = verified
    ev.verifiedBy = verified ? a.name : undefined
    t.markModified('evidence')
    log(t, 'verify', verified ? 'Evidence verified' : 'Verification withdrawn', `${a.name} ${verified ? 'verified' : 'unverified'} ${ev.name}.`)
    await t.save(sess())
    await audit({ entity: 'WorkTask', ref: taskId, action: verified ? 'Evidence verified' : 'Evidence unverified', detail: ev.name })
    return withSla(t.toObject())
  })
}

export async function addComment(taskId: string, text: string) {
  return withTransaction(async () => {
    const t = await load(taskId)
    const a = currentActor()
    const role = a.employeeId && t.assignee?.employeeId === a.employeeId ? 'Current Assignee' : a.employeeId && t.approver?.employeeId === a.employeeId ? 'Approver' : a.employeeId && t.reviewer?.employeeId === a.employeeId ? 'Reviewer' : String(a.role)
    const mentioned = await Employee.find({ status: 'Active' }, { employeeId: 1, name: 1, email: 1, userId: 1 }, sess()).lean()
    const mentions = mentioned.filter((e) => text.includes(`@${e.name}`))
    t.comments.push({ commentId: `${taskId}-C${t.comments.length + 1}`, by: a.name, byUserId: a.userId, role, at: new Date(), text, mentions: mentions.map((m) => m.employeeId) })
    log(t, 'comment', `Comment · ${a.name}`, `“${text}”`)
    await t.save(sess())
    if (mentions.length) await notifyRecipients({ module: 'Work Management', refId: taskId, text: `${a.name} mentioned you on ${taskId}: ${text.slice(0, 120)}`, recipients: mentions.map((m) => ({ email: m.email, userId: m.userId })) })
    await audit({ entity: 'WorkTask', ref: taskId, action: 'Comment added' })
    return withSla(t.toObject())
  })
}

/** Command center (tasksCommand.ts): KPIs and dept × region cells over a period. */
export async function commandCenter(period: 'today' | 'week' | 'month', depts?: string[], regions?: string[], now = Date.now()) {
  const from = new Date(now - (period === 'today' ? 1 : period === 'week' ? 7 : 30) * 24 * HOUR)
  const filter: Record<string, unknown> = { $or: [{ createdAt: { $gte: from } }, { status: { $ne: 'Closed' } }, { closedAt: { $gte: from } }] }
  if (depts?.length) filter.department = { $in: depts }
  if (regions?.length) filter.region = { $in: regions }
  const tasks = await WorkTask.find(filter, { evidence: 0, comments: 0, audit: 0 }).lean<WorkTaskDoc[]>()
  // rows: the requested departments, else the active 'departments' master values (plus any department a task still holds)
  const deptRows = depts?.length ? depts : [...new Set([...(await masterValues('departments')), ...tasks.map((t) => t.department).filter(Boolean)])]
  const cells = deptRows.flatMap((dept) => REGIONS.map((region) => ({ dept, region, total: 0, closed: 0, breaches: 0, tatSumHours: 0 })))
  let total = 0, closed = 0, breaches = 0, overdueOpen = 0, pendingApproval = 0, blocked = 0, tatSum = 0
  for (const t of tasks) {
    const s = slaOf(t, now)
    const c = cells.find((x) => x.dept === t.department && x.region === t.region)
    total++
    if (c) c.total++
    if (t.status === 'Closed') {
      closed++
      const tat = s.elapsedMin / 60
      tatSum += tat
      if (c) { c.closed++; c.tatSumHours += tat }
    }
    if (s.overdue) {
      breaches++
      if (c) c.breaches++
      if (t.status !== 'Closed') overdueOpen++
    }
    if (t.status === 'Pending Approval') pendingApproval++
    if (t.status === 'Waiting/Blocked') blocked++
  }
  const blockers = await WorkTask.aggregate([{ $match: { status: 'Waiting/Blocked' } }, { $group: { _id: '$department', n: { $sum: 1 }, tasks: { $push: '$taskId' } } }])
  return {
    period, from, total, closed, open: total - closed, overdueOpen, pendingApproval, blocked,
    completionPct: total ? Math.round((closed / total) * 1000) / 10 : 0,
    slaCompliancePct: total ? Math.round(((total - breaches) / total) * 1000) / 10 : 100,
    avgTatHours: closed ? Math.round((tatSum / closed) * 10) / 10 : 0,
    cells: cells.filter((c) => c.total),
    blockers: blockers.map((b) => ({ department: b._id, count: b.n, tasks: b.tasks.slice(0, 10) })),
  }
}
