// Centralized Workflow & Communication Engine — server port of frontend data/workflow.ts
// (emitWorkflow, runEscalations, hierarchy-resolved recipients, maker-checker).
import { env } from '../../config/env.js'
import { nextId } from '../../db/counter.js'
import { afterCommit, sess, withTransaction } from '../../db/transaction.js'
import { currentActor, type Actor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { HOUR } from '../../lib/misc.js'
import { logger } from '../../lib/logger.js'
import { providers } from '../../providers/index.js'
import { pushProvider } from '../../providers/push.js'
import { audit } from '../audit/service.js'
import { Employee, type EmployeeDoc } from '../employees/model.js'
import {
  EmailLog, EmailTemplate, Notification, Task, WF_MODULES, WorkflowConfig,
  type EmailTemplateDoc, type Priority, type TaskDoc, type WfEvent, type WfModule,
} from './model.js'
import { DEFAULT_MODULE_OWNERS, ESCALATION_LEVELS, seedTemplateList } from './templates.js'
import { moduleEscalationContacts, slaHoursFor } from '../setupcfg/service.js'

// ── Hierarchy ───────────────────────────────────────────────────────────
export async function getConfig() {
  const c = await WorkflowConfig.findById('default', null, sess()).lean()
  return c ?? { _id: 'default', escalation: [], moduleOwners: DEFAULT_MODULE_OWNERS, approverEmployeeId: 'EMP-002' }
}

/** Active employee for an id, following replacement on exit (§14.2 exit rule). */
export async function activeEmployee(id?: string): Promise<EmployeeDoc | undefined> {
  if (!id) return undefined
  let e = await Employee.findOne({ employeeId: id }, null, sess()).lean()
  let guard = 0
  while (e && e.status === 'Exited' && e.replacedBy && guard++ < 10) e = await Employee.findOne({ employeeId: e.replacedBy }, null, sess()).lean()
  return e && e.status === 'Active' ? e : undefined
}

/** Recipient chain L1..L5 for an owner (owner, then reportsTo upward). */
export async function chainFor(ownerId?: string): Promise<EmployeeDoc[]> {
  const out: EmployeeDoc[] = []
  let e = await activeEmployee(ownerId)
  let guard = 0
  while (e && guard++ < 6) {
    out.push(e)
    e = await activeEmployee(e.reportsTo)
  }
  return out
}

// ── Maker-checker (Operations §1.2 / §19) ───────────────────────────────
export type MakerTrail = { createdBy?: string; submittedBy?: string; requestedBy?: string }
/** The creator / submitter of a record can never verify or approve it. Compares user ids. */
export const isOwnRecord = (t: MakerTrail, actor: Pick<Actor, 'userId'> = currentActor()) => [t.createdBy, t.submittedBy, t.requestedBy].filter(Boolean).includes(actor.userId)
export function assertNotOwnRecord(t: MakerTrail, what = 'this record', actor: Pick<Actor, 'userId'> = currentActor()) {
  if (isOwnRecord(t, actor)) throw forbidden(`Maker-checker: you cannot verify or approve ${what} that you created or submitted.`, 'MAKER_CHECKER')
}
/**
 * Final approval of a multi-step record (create → verify → approve): the approver must differ from the creator,
 * submitter AND verifier — for every role, Super Admin included.
 */
export function assertIndependentApprover(t: MakerTrail & { verifiedBy?: string }, what = 'this record', actor: Pick<Actor, 'userId'> = currentActor()) {
  assertNotOwnRecord(t, what, actor)
  if (t.verifiedBy && t.verifiedBy === actor.userId) throw forbidden(`Maker-checker: you verified ${what} — another user must approve it.`, 'MAKER_CHECKER')
}

// ── Template rendering ──────────────────────────────────────────────────
export type RecordVars = Partial<Record<'Record_ID' | 'Site_ID' | 'ATM_ID' | 'Site_LOI_Number' | 'Franchise_Name' | 'Current_Status' | 'Pending_Action' | 'Approver_Name' | 'Due_Date' | 'Email_Subject', string>>
export const fillTemplate = (txt: string, vars: Record<string, string>) => txt.replace(/\{([A-Za-z_]+)\}/g, (m, k: string) => vars[k] ?? m)
const fmtDate = (d: Date) => d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })

async function pickTemplate(module: string, event: WfEvent) {
  return (
    // GENERIC_* are the fallbacks below; TASK_ESCALATION_MANUAL is read directly by the manual escalation (workflow/escalate.ts);
    // ACCESS_CHAIN_* by the approval-chain notifications (access/chains.ts).
    (await EmailTemplate.findOne({ module, event, status: 'Active', code: { $not: /^(GENERIC_|TASK_ESCALATION_MANUAL$|ACCESS_CHAIN_)/ } }, null, sess()).lean()) ??
    (await EmailTemplate.findOne({ code: `GENERIC_${event.toUpperCase()}`, status: 'Active' }, null, sess()).lean())
  )
}

async function recipientsFor(to: EmailTemplateDoc['to'], assignee: EmployeeDoc | undefined, franchiseEmail?: string): Promise<EmployeeDoc[] | string[]> {
  if (to === 'Franchise') return [franchiseEmail ?? 'franchise@partner.example']
  if (to === 'Approver') {
    const a = await activeEmployee((await getConfig()).approverEmployeeId)
    return a ? [a] : []
  }
  if (to === 'Assigned Employee') return assignee ? [assignee] : []
  const chain = await chainFor(assignee?.employeeId)
  const idx = to === 'Hierarchy L1' ? 0 : to === 'Hierarchy L2' ? 1 : 2
  const hit = chain[idx] ?? assignee
  return hit ? [hit] : []
}

/** Template "toList": explicit e-mail addresses and employee ids (resolved to the active employee, exit-aware). */
async function explicitRecipients(list?: string[]): Promise<(EmployeeDoc | string)[]> {
  const out: (EmployeeDoc | string)[] = []
  for (const x of list ?? []) {
    if (/^EMP-/.test(x)) {
      const e = await activeEmployee(x)
      if (e) out.push(e)
    } else out.push(x)
  }
  return out
}
/** Hierarchy-based CC (template ccRoles) → e-mail addresses. */
async function ccFor(roles: string[] | undefined, assignee: EmployeeDoc | undefined, franchiseEmail?: string): Promise<string[]> {
  const out: string[] = []
  for (const r of roles ?? []) for (const x of await recipientsFor(r as EmailTemplateDoc['to'], assignee, franchiseEmail)) out.push(typeof x === 'string' ? x : x.email)
  return [...new Set(out.filter(Boolean))]
}

/** Real test send of a template through the mail queue (email log + provider) to the given addresses. */
export async function testSendTemplate(code: string, to: string[], vars: Record<string, string>) {
  const doc = await EmailTemplate.findOne({ code }).lean()
  if (!doc) throw notFound('Template')
  const all = { Module_Name: doc.module, Record_ID: `TEST-${code}`, Portal_Link: `${env.PORTAL_URL}/`, Employee_Name: currentActor().name, ...vars }
  const emailId = await withTransaction(async () => {
    const id = await queueEmail({ tpl: { code: doc.code, version: doc.version, cc: [], bcc: [], push: false }, module: doc.module, refId: `TEST-${code}`, event: 'Test', subject: `[TEST] ${fillTemplate(doc.subject, all)}`, body: fillTemplate(doc.body, all), recipients: to })
    await audit({ entity: 'EmailTemplate', ref: code, action: 'Template test email sent', detail: to.join(', ') })
    return id
  })
  const log = await EmailLog.findOne({ emailId }, { _id: 0 }).lean()
  return { emailId, status: log?.status ?? 'Pending', to, subject: log?.subject, provider: log?.provider, error: log?.error }
}

/** Writes the email log (Pending), the in-app notifications, and dispatches through the provider after commit (call inside withTransaction). */
export async function queueEmail(input: { tpl: Pick<EmailTemplateDoc, 'code' | 'version' | 'cc' | 'bcc'> & { push?: boolean }; module: string; refId: string; event: string; subject: string; body: string; recipients: (EmployeeDoc | string)[]; taskId?: string; cc?: string[]; frId?: string; html?: string }) {
  const to = [...new Set(input.recipients.map((r) => (typeof r === 'string' ? r : r.email)).filter(Boolean))]
  const cc = [...new Set([...(input.tpl.cc ?? []), ...(input.cc ?? [])])].filter((e) => !to.includes(e))
  const emailId = await nextId('EML', 6)
  await EmailLog.create(
    [{ emailId, at: new Date(), templateCode: input.tpl.code, templateVersion: input.tpl.version, module: input.module, refId: input.refId, event: input.event, to, cc, bcc: input.tpl.bcc, subject: input.subject, body: input.body, status: to.length ? 'Pending' : 'Failed', error: to.length ? undefined : 'No recipient resolved', taskId: input.taskId }],
    sess(),
  )
  for (const r of input.recipients) {
    const email = typeof r === 'string' ? r : r.email
    if (!email) continue
    await Notification.create([{ notificationId: await nextId('NTF', 6), at: new Date(), to: email, userId: typeof r === 'string' ? undefined : r.userId, channel: 'In-app', module: input.module, refId: input.refId, text: input.subject, read: false }], sess())
  }
  if (to.length)
    await afterCommit(async () => {
      const res = await providers.email.send({ to, cc, bcc: input.tpl.bcc, subject: input.subject, text: input.body, ...(input.html ? { html: input.html } : {}) })
      await EmailLog.updateOne({ emailId }, { status: res.ok ? 'Sent' : 'Failed', provider: providers.email.name, providerId: res.providerId, error: res.error })
    })
  // §14.5 workflow alerts also go out as mobile push (registered devices of the employee users / the franchise topic)
  if (input.tpl.push !== false) {
    const topics = [...new Set([...input.recipients.flatMap((r) => (typeof r !== 'string' && r.userId ? [`user:${r.userId}`] : [])), ...(input.frId && input.recipients.some((r) => typeof r === 'string') ? [`fr:${input.frId}`] : [])])]
    if (topics.length)
      await afterCommit(async () => {
        await pushProvider().send({ to: topics, title: input.subject.slice(0, 120), body: input.body.replace(/\s+/g, ' ').slice(0, 240), data: { module: input.module, refId: input.refId, event: input.event, emailId }, priority: input.event === 'Overdue' ? 'high' : 'normal' }).catch((err) => logger.warn({ err, emailId }, 'workflow push failed'))
      })
  }
  return emailId
}

export type EmitInput = {
  module: WfModule
  event: WfEvent
  refId: string
  vars?: RecordVars
  frId?: string
  /** What is now pending and for whom (omit to just complete the open task of refId). */
  nextAction?: { title: string; ownerId?: string; dueHours?: number; priority?: Priority }
  franchiseEmail?: string
  /** Extra CC addresses (e.g. the module's escalation contacts at the level the mail goes to). */
  cc?: string[]
}

/**
 * Fire a workflow event: completes the record's open task, creates the next task, sends the active template's
 * email (module template, else GENERIC_<EVENT>) to hierarchy-resolved recipients, adds in-app notifications and
 * writes audit. Runs inside the caller's transaction when there is one.
 */
export async function emitWorkflow(input: EmitInput) {
  return withTransaction(async () => {
    const actor = currentActor()
    const { module, event, refId, vars = {} } = input
    const now = new Date()
    // 1) close the open task(s) of this record
    const open = await Task.find({ refId, status: { $in: ['Pending', 'In Progress', 'Overdue'] } }, null, sess())
    for (const t of open) {
      t.status = 'Completed'
      t.completedAt = now
      t.history.push({ at: now, by: actor.name, text: `Completed by ${event}` })
      await t.save(sess())
    }
    // 2) create the next task
    const cfg = await getConfig()
    let task: TaskDoc | undefined
    if (input.nextAction) {
      // due time: the caller's, else the active SLA rule linked to this module (Setup › SLA rules), else 24 h
      const dueHours = input.nextAction.dueHours ?? (await slaHoursFor(module)) ?? 24
      const ownerId = input.nextAction.ownerId ?? cfg.moduleOwners[module] ?? cfg.approverEmployeeId
      const owner = await activeEmployee(ownerId)
      const [created] = await Task.create(
        [{
          taskId: await nextId('TSK', 6), module, refId, siteId: vars.Site_ID, atmId: vars.ATM_ID, frId: input.frId, title: input.nextAction.title,
          assignedTo: owner?.employeeId ?? ownerId, assignedBy: actor.name, createdAt: now, dueAt: new Date(now.getTime() + dueHours * HOUR),
          priority: input.nextAction.priority ?? 'Medium', status: 'Pending', escalationLevel: 1, emailRefs: [], history: [{ at: now, by: actor.name, text: `Created on ${event}` }],
        }],
        sess(),
      )
      task = created!.toObject()
    }
    // 3) email via active template + hierarchy recipients
    const tpl = await pickTemplate(module, event)
    let emailId: string | undefined
    if (tpl) {
      const assignee = task ? await activeEmployee(task.assignedTo) : await activeEmployee(cfg.moduleOwners[module])
      const approver = await activeEmployee(cfg.approverEmployeeId)
      let recipients: (EmployeeDoc | string)[] = [...(await recipientsFor(tpl.to, assignee, input.franchiseEmail)), ...(await explicitRecipients(tpl.toList))]
      // Never drop a workflow email: fall back to the module owner, then the configured approver (Admin).
      if (!recipients.some((r) => (typeof r === 'string' ? r : r.email))) {
        const owner = await activeEmployee(cfg.moduleOwners[module])
        recipients = [owner ?? approver].filter((e): e is EmployeeDoc => !!e?.email)
      }
      const all: Record<string, string> = {
        Module_Name: module, Record_ID: refId, Site_ID: vars.Site_ID ?? '—', ATM_ID: vars.ATM_ID ?? '—', Site_LOI_Number: vars.Site_LOI_Number ?? vars.Site_ID ?? '—',
        Franchise_Name: vars.Franchise_Name ?? '—', Employee_Name: actor.name, Assigned_To: assignee?.name ?? '—', Approver_Name: vars.Approver_Name ?? approver?.name ?? '—',
        Submission_Date: now.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }), Due_Date: task ? fmtDate(task.dueAt) : (vars.Due_Date ?? '—'),
        Current_Status: vars.Current_Status ?? event, Pending_Action: vars.Pending_Action ?? task?.title ?? '—', Escalation_Level: String(task?.escalationLevel ?? 1),
        Portal_Link: `${env.PORTAL_URL}/`, Task_ID: task?.taskId ?? '—', Pending_Days: '0', Email_Subject: vars.Email_Subject ?? `${module} ${refId}`,
      }
      const cc = [...new Set([...(await ccFor(tpl.ccRoles, assignee, input.franchiseEmail)), ...(input.cc ?? [])].filter(Boolean))]
      emailId = await queueEmail({ tpl, module, refId, event, subject: fillTemplate(tpl.subject, all), body: fillTemplate(tpl.body, all), recipients, taskId: task?.taskId, cc, frId: input.frId })
      if (task) {
        await Task.updateOne({ taskId: task.taskId }, { $push: { emailRefs: emailId } }, sess())
        task.emailRefs.push(emailId)
      }
    }
    await audit({ category: 'workflow', entity: module, ref: refId, action: `Workflow event: ${event}`, detail: task ? `Task ${task.taskId} → ${task.assignedTo}` : open.length ? `Closed ${open.length} task(s)` : undefined })
    return { task, emailId, closedTasks: open.map((t) => t.taskId) }
  })
}

/**
 * Reminder for an overdue task that stays at its escalation level: sent when the last email for the task is older than
 * the template's reminderEveryHours (§14.1 reminder frequency). Returns true when a reminder went out.
 */
async function sendReminderIfDue(t: TaskDoc, nowMs: number, fallback: EmailTemplateDoc | null): Promise<boolean> {
  const tpl = (await EmailTemplate.findOne({ module: t.module, event: 'Overdue', status: 'Active' }).lean()) ?? fallback
  const everyH = Math.max(1, tpl?.reminderEveryHours ?? 24)
  const last = await EmailLog.findOne({ taskId: t.taskId }, { at: 1 }).sort('-at').lean()
  if (last && nowMs - new Date(last.at).getTime() < everyH * HOUR) return false
  try {
    await withTransaction(async () => {
      const chain = await chainFor(t.assignedTo)
      const rcpt = chain[Math.min(t.escalationLevel - 1, chain.length - 1)]
      const vars: Record<string, string> = {
        Module_Name: t.module, Record_ID: t.refId, Task_ID: t.taskId, Site_ID: t.siteId ?? '—', ATM_ID: t.atmId ?? '—', Pending_Days: String(Math.max(0, Math.floor((nowMs - new Date(t.dueAt).getTime()) / 86_400_000))),
        Escalation_Level: String(t.escalationLevel), Assigned_To: chain[0]?.name ?? '—', Current_Status: 'Overdue', Pending_Action: t.title, Due_Date: fmtDate(new Date(t.dueAt)), Portal_Link: `${env.PORTAL_URL}/`,
      }
      const subject = `Reminder: ${tpl ? fillTemplate(tpl.subject, vars) : `Overdue: ${t.taskId} ${t.title}`}`
      const body = tpl ? fillTemplate(tpl.body, vars) : `Task ${t.taskId} is still overdue.`
      const recipients = [...(chain[0] ? [chain[0]] : []), ...(rcpt && rcpt.employeeId !== chain[0]?.employeeId ? [rcpt] : [])]
      const emailId = await queueEmail({ tpl: tpl ?? { code: 'TASK_OVERDUE', version: 1, cc: [], bcc: [] }, module: t.module, refId: t.refId, event: 'Overdue', subject, body, recipients, taskId: t.taskId, frId: t.frId })
      await Task.updateOne({ taskId: t.taskId }, { $push: { emailRefs: emailId, history: { at: new Date(), by: 'System', text: `Reminder sent (every ${everyH} h, L${t.escalationLevel})` } } }, sess())
    })
    return true
  } catch (err) {
    logger.error({ err, taskId: t.taskId }, 'reminder failed')
    return false
  }
}

/**
 * Scan open tasks: mark overdue, escalate up the hierarchy and send reminder emails (§14.4).
 * Reads the stored settings on every run: the per-module ladder (level / designation / afterHours) from
 * WorkflowConfig.escalation (Setup › Hierarchy & escalation › Escalation Matrix, PATCH /workflow/config; seeded from
 * ESCALATION_LEVELS, which is only used for a module with no stored rows), and the escalation contacts linked to the
 * task's module at the reached level (Setup › Escalation matrix › Hierarchy, /setup-config/escalation-contacts),
 * who are added to the overdue email.
 */
export async function runEscalations(nowMs = Date.now()) {
  const due = await Task.find({ status: { $in: ['Pending', 'In Progress', 'Overdue'] }, dueAt: { $lte: new Date(nowMs) } }).lean()
  const cfg = await getConfig()
  const contacts = due.length ? await moduleEscalationContacts() : []
  const tpl = await EmailTemplate.findOne({ code: 'TASK_OVERDUE', status: 'Active' }).lean()
  let escalated = 0
  let reminded = 0
  for (const t of due) {
    const hoursLate = (nowMs - new Date(t.dueAt).getTime()) / HOUR
    const rules = cfg.escalation.filter((r) => r.module === t.module).sort((a, b) => a.level - b.level)
    const ladder = rules.length ? rules : ESCALATION_LEVELS.map(([level, designation, afterHours]) => ({ module: t.module, level, designation, afterHours }))
    const target = ladder.filter((r) => r.level > 1 && hoursLate >= r.afterHours - 24).pop()
    const level = Math.max(t.escalationLevel, target?.level ?? 2)
    if (t.status === 'Overdue' && level === t.escalationLevel) {
      // same level: repeat the reminder at the template's reminder frequency (module Overdue template, else TASK_OVERDUE)
      if (await sendReminderIfDue(t, nowMs, tpl)) reminded++
      continue
    }
    try {
      await withTransaction(async () => {
        const chain = await chainFor(t.assignedTo)
        const rcpt = chain[Math.min(level - 1, chain.length - 1)]
        const vars: Record<string, string> = {
          Module_Name: t.module, Record_ID: t.refId, Task_ID: t.taskId, Site_ID: t.siteId ?? '—', ATM_ID: t.atmId ?? '—', Pending_Days: String(Math.max(0, Math.floor(hoursLate / 24))),
          Escalation_Level: String(level), Assigned_To: chain[0]?.name ?? '—', Current_Status: 'Overdue', Pending_Action: t.title, Due_Date: fmtDate(new Date(t.dueAt)), Portal_Link: `${env.PORTAL_URL}/`,
        }
        const subject = tpl ? fillTemplate(tpl.subject, vars) : `Overdue: ${t.taskId} ${t.title} – escalation L${level}`
        const body = tpl ? fillTemplate(tpl.body, vars) : `Task ${t.taskId} is overdue.`
        const extra = contacts.filter((c) => c.level === level && c.modules.includes(t.module) && c.email.toLowerCase() !== rcpt?.email?.toLowerCase()).map((c) => c.email)
        const recipients: (EmployeeDoc | string)[] = [...(rcpt ? [rcpt] : []), ...new Set(extra)]
        const emailId = await queueEmail({ tpl: tpl ?? { code: 'TASK_OVERDUE', version: 1, cc: [], bcc: [] }, module: t.module, refId: t.refId, event: 'Overdue', subject, body, recipients, taskId: t.taskId })
        await Task.updateOne(
          { taskId: t.taskId },
          { status: 'Overdue', escalationLevel: level, $push: { emailRefs: emailId, history: { at: new Date(), by: 'System', text: `Overdue → escalated to L${level}${rcpt ? ` (${rcpt.name})` : ''}${extra.length ? ` + ${extra.length} escalation contact(s)` : ''}` } } },
          sess(),
        )
        await audit({ category: 'workflow', entity: t.module, ref: t.refId, action: 'Task escalated', detail: `${t.taskId} → L${level}${rcpt ? ` (${rcpt.employeeId})` : ''}`, actor: { userId: 'SYSTEM', name: 'System', role: 'System' } })
      })
      escalated++
    } catch (err) {
      logger.error({ err, taskId: t.taskId }, 'escalation failed')
    }
  }
  return { scanned: due.length, escalated, reminded }
}

// ── Tasks ───────────────────────────────────────────────────────────────
export async function updateTask(taskId: string, patch: { status?: 'In Progress' | 'Completed' | 'Cancelled'; remarks?: string; assignedTo?: string; reason?: string; dueAt?: Date; priority?: Priority }) {
  return withTransaction(async () => {
    const t = await Task.findOne({ taskId }, null, sess())
    if (!t) throw notFound('Task')
    if (t.status === 'Completed' || t.status === 'Cancelled') throw conflict(`Task is already ${t.status.toLowerCase()}`, 'INVALID_STATE')
    const before = t.toObject()
    const actor = currentActor()
    if (patch.assignedTo) {
      const e = await activeEmployee(patch.assignedTo)
      if (!e) throw badRequest('Assignee is not an active employee', undefined, 'INVALID_ASSIGNEE')
      const why = patch.reason?.trim()
      t.history.push({ at: new Date(), by: actor.name, text: `Reassigned ${t.assignedTo} → ${e.employeeId}${why ? `: ${why}` : ''}` })
      t.assignedTo = e.employeeId
    }
    if (patch.status) {
      t.history.push({ at: new Date(), by: actor.name, text: `Status ${t.status} → ${patch.status}` })
      t.status = patch.status
      if (patch.status === 'Completed') t.completedAt = new Date()
    }
    if (patch.remarks !== undefined) t.remarks = patch.remarks
    if (patch.dueAt) t.dueAt = patch.dueAt
    if (patch.priority) t.priority = patch.priority
    await t.save(sess())
    const reassigned = !!patch.assignedTo && before.assignedTo !== t.assignedTo
    await audit({
      category: 'workflow', entity: 'Task', ref: taskId, action: reassigned ? 'Task reassigned' : 'Task updated', before, after: t.toObject(),
      ...(reassigned ? { detail: `${before.assignedTo} → ${t.assignedTo}${patch.reason?.trim() ? `: ${patch.reason.trim()}` : ''}` } : {}),
    })
    return t.toObject()
  })
}

// ── Templates (CRUD + versioning) ───────────────────────────────────────
type TemplateInput = Pick<EmailTemplateDoc, 'code' | 'name' | 'module' | 'event' | 'subject' | 'body' | 'to' | 'cc' | 'bcc' | 'escalationLevel' | 'timing' | 'reminderEveryHours'> & Partial<Pick<EmailTemplateDoc, 'toList' | 'ccRoles' | 'push'>>

export async function createTemplate(input: TemplateInput) {
  return withTransaction(async () => {
    if (await EmailTemplate.exists({ code: input.code.toUpperCase() }).session(sess().session ?? null)) throw conflict('Template code already exists', 'DUPLICATE')
    const by = currentActor().name
    const [doc] = await EmailTemplate.create(
      [{ ...input, version: 1, status: 'Active', updatedBy: by, history: [{ version: 1, at: new Date(), by, subject: input.subject, body: input.body, to: input.to, cc: input.cc, bcc: input.bcc, note: 'Created' }] }],
      sess(),
    )
    await audit({ entity: 'EmailTemplate', ref: doc!.code, action: 'Template created', after: doc!.toObject() })
    return doc!.toObject()
  })
}

/** Content changes create a new version (old content kept in history). */
export async function updateTemplate(code: string, patch: Partial<Omit<TemplateInput, 'code' | 'module' | 'event'>> & { note?: string }) {
  return withTransaction(async () => {
    const doc = await EmailTemplate.findOne({ code }, null, sess())
    if (!doc) throw notFound('Template')
    const before = doc.toObject()
    const { note, ...fields } = patch
    Object.assign(doc, fields)
    const contentChanged = ['subject', 'body', 'to', 'cc', 'bcc', 'toList', 'ccRoles'].some((k) => JSON.stringify((before as any)[k]) !== JSON.stringify((doc as any)[k]))
    const by = currentActor().name
    if (contentChanged) {
      doc.version += 1
      doc.history.push({ version: doc.version, at: new Date(), by, subject: doc.subject, body: doc.body, to: doc.to, cc: doc.cc, bcc: doc.bcc, note })
    }
    doc.updatedBy = by
    await doc.save(sess())
    await audit({ entity: 'EmailTemplate', ref: code, action: contentChanged ? `Template updated (v${doc.version})` : 'Template settings updated', before, after: doc.toObject() })
    return doc.toObject()
  })
}

export async function setTemplateStatus(code: string, status: 'Active' | 'Inactive') {
  return withTransaction(async () => {
    const doc = await EmailTemplate.findOne({ code }, null, sess())
    if (!doc) throw notFound('Template')
    if (status === 'Inactive' && code.startsWith('GENERIC_')) throw badRequest('Generic fallback templates cannot be deactivated (no event may go without an email)', undefined, 'GENERIC_REQUIRED')
    const before = doc.status
    doc.status = status
    await doc.save(sess())
    await audit({ entity: 'EmailTemplate', ref: code, action: `Template ${status === 'Active' ? 'activated' : 'deactivated'}`, before: { status: before }, after: { status } })
    return doc.toObject()
  })
}

/** Restores an older version's content as a new version. */
export async function restoreTemplateVersion(code: string, version: number) {
  const doc = await EmailTemplate.findOne({ code }).lean()
  if (!doc) throw notFound('Template')
  const v = doc.history.find((h) => h.version === version)
  if (!v) throw notFound('Template version')
  return updateTemplate(code, { subject: v.subject, body: v.body, to: v.to as EmailTemplateDoc['to'], cc: v.cc, bcc: v.bcc, note: `Restored from v${version}` })
}

export async function previewTemplate(code: string, vars: Record<string, string>) {
  const doc = await EmailTemplate.findOne({ code }).lean()
  if (!doc) throw notFound('Template')
  return { subject: fillTemplate(doc.subject, vars), body: fillTemplate(doc.body, vars) }
}

export async function updateConfig(patch: { moduleOwners?: Record<string, string>; approverEmployeeId?: string; escalation?: { module: string; level: number; designation: string; afterHours: number }[] }) {
  return withTransaction(async () => {
    const before = await getConfig()
    for (const id of [...Object.values(patch.moduleOwners ?? {}), patch.approverEmployeeId].filter(Boolean) as string[])
      if (!(await activeEmployee(id))) throw badRequest(`Employee ${id} is not active`, undefined, 'INVALID_EMPLOYEE')
    const after = await WorkflowConfig.findOneAndUpdate(
      { _id: 'default' },
      { ...(patch.moduleOwners ? { moduleOwners: { ...before.moduleOwners, ...patch.moduleOwners } } : {}), ...(patch.approverEmployeeId ? { approverEmployeeId: patch.approverEmployeeId } : {}), ...(patch.escalation ? { escalation: patch.escalation } : {}), updatedBy: currentActor().name },
      { new: true, upsert: true, ...sess() },
    ).lean()
    await audit({ entity: 'WorkflowConfig', ref: 'default', action: 'Workflow configuration changed', before, after })
    return after
  })
}

/** Seed templates + escalation ladder + module owners. */
export async function seedWorkflow() {
  for (const t of seedTemplateList()) await EmailTemplate.updateOne({ code: t.code }, { $setOnInsert: { ...t, updatedBy: 'System' } }, { upsert: true })
  const escalation = WF_MODULES.flatMap((module) => ESCALATION_LEVELS.map(([level, designation, afterHours]) => ({ module, level, designation, afterHours })))
  await WorkflowConfig.updateOne({ _id: 'default' }, { $setOnInsert: { escalation, moduleOwners: DEFAULT_MODULE_OWNERS, approverEmployeeId: 'EMP-002', updatedBy: 'System' } }, { upsert: true })
}
