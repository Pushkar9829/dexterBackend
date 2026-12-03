// Manual escalation of one open workflow task (POST /workflow/tasks/:taskId/escalate) — the server side of the
// complaint record's "Escalate via hierarchy". One level up the module's escalation matrix (WorkflowConfig.escalation,
// or the default ladder), recipient = the assignee's reporting chain at that level plus the escalation contacts linked
// to the module at that level (same rule as the overdue job); the email is queued through the workflow mailer.
// Reason mandatory; recorded in the task history and the audit.
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { conflict, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import type { EmployeeDoc } from '../employees/model.js'
import { moduleEscalationContacts } from '../setupcfg/service.js'
import { EmailTemplate, Task } from './model.js'
import { chainFor, fillTemplate, getConfig, queueEmail } from './service.js'
import { ESCALATION_LEVELS } from './templates.js'

const OPEN = ['Pending', 'In Progress', 'Overdue']

export async function escalateTask(taskId: string, reason: string) {
  return withTransaction(async () => {
    const t = await Task.findOne({ taskId }, null, sess())
    if (!t) throw notFound('Task')
    if (!OPEN.includes(t.status)) throw conflict(`Task is ${t.status}`, 'TASK_NOT_OPEN')
    const cfg = await getConfig()
    const rules = cfg.escalation.filter((r) => r.module === t.module).sort((a, b) => a.level - b.level)
    const ladder = rules.length ? rules : ESCALATION_LEVELS.map(([level, designation, afterHours]) => ({ module: t.module, level, designation, afterHours }))
    const top = Math.max(...ladder.map((r) => r.level))
    const level = (t.escalationLevel || 1) + 1
    if (level > top) throw conflict(`The task is already at the highest escalation level (L${top})`, 'MAX_LEVEL')
    const step = ladder.find((r) => r.level === level)
    const chain = await chainFor(t.assignedTo)
    const rcpt = chain.length ? chain[Math.min(level - 1, chain.length - 1)] : undefined
    const contacts = (await moduleEscalationContacts()).filter((c) => c.level === level && c.modules.includes(t.module) && c.email.toLowerCase() !== rcpt?.email?.toLowerCase()).map((c) => c.email)
    const recipients: (EmployeeDoc | string)[] = [...(rcpt ? [rcpt] : []), ...new Set(contacts)]
    const a = currentActor()
    const who = `${rcpt ? rcpt.name : step?.designation ?? `L${level}`}${contacts.length ? ` + ${contacts.length} escalation contact(s)` : ''}`
    // Wording from the TASK_ESCALATION_MANUAL template when it is active (Setup › Email templates), else the built-in text.
    const tpl = await EmailTemplate.findOne({ code: 'TASK_ESCALATION_MANUAL', status: 'Active' }, null, sess()).lean()
    const vars: Record<string, string> = {
      Task_ID: t.taskId, Task_Title: t.title, Module_Name: t.module, Record_ID: t.refId, Escalation_Level: String(level),
      Escalation_Designation: step?.designation ?? `L${level}`, Escalated_By: a.name, Escalation_Reason: reason,
    }
    const emailId = await queueEmail({
      tpl: tpl ?? { code: 'TASK_ESCALATION_MANUAL', version: 1, cc: [], bcc: [] },
      module: t.module,
      refId: t.refId,
      event: 'Escalated',
      subject: tpl ? fillTemplate(tpl.subject, vars) : `Escalation L${level}: ${t.taskId} ${t.title} (${t.refId})`,
      body: tpl ? fillTemplate(tpl.body, vars) : `Task ${t.taskId} (${t.module} ${t.refId}) was escalated to L${level}${step ? ` — ${step.designation}` : ''} by ${a.name}.\nReason: ${reason}`,
      recipients,
      taskId: t.taskId,
    })
    const before = { escalationLevel: t.escalationLevel }
    t.escalationLevel = level
    t.emailRefs.push(emailId)
    t.history.push({ at: new Date(), by: a.name, text: `Manually escalated to L${level} (${who}) — ${reason}` })
    await t.save(sess())
    await audit({ category: 'workflow', entity: t.module, ref: t.refId, action: 'Task escalated (manual)', detail: `${t.taskId} → L${level} (${who}): ${reason}`, before, after: { escalationLevel: level } })
    const { _id, ...rest } = t.toObject()
    void _id
    return { task: rest, level, notified: recipients.map((r) => (typeof r === 'string' ? r : r.email)).filter(Boolean), emailId }
  })
}
