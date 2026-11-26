import type { Role } from '../../config/constants.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { HOUR, MIN } from '../../lib/misc.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { bizId, notifyRecipients } from '../projects/common.js'
import { canIn } from '../rbac/service.js'
import { activeEmployee, getConfig, emitWorkflow } from '../workflow/service.js'
import { DEPTS, REGIONS, WorkTask, type PersonRef, type TaskStatus, type WorkTaskDoc } from './model.js'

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
export const withSla = <T extends WorkTaskDoc>(t: T) => ({ ...t, sla: slaOf(t) })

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
  return (!!a.employeeId && t.approver?.employeeId === a.employeeId) || (await canIn('Tasks', 'Approve', a.role as Role))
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
  const cells = DEPTS.flatMap((dept) => REGIONS.map((region) => ({ dept, region, total: 0, closed: 0, breaches: 0, tatSumHours: 0 })))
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
