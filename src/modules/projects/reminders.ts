// Site Installation reminders before / on the due date (Site spec §8.4, §12). Overdue tasks stay with the
// escalation job (workflow runEscalations); completing a task stops its reminders because only open tasks are read.
import mongoose, { Schema } from 'mongoose'
import { env } from '../../config/env.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { DAY } from '../../lib/misc.js'
import { logger } from '../../lib/logger.js'
import { User } from '../users/model.js'
import { EmailTemplate, Task, type TaskDoc } from '../workflow/model.js'
import { activeEmployee, fillTemplate, queueEmail } from '../workflow/service.js'
import { notifyRecipients } from './common.js'
import { SiteInstallation } from './model.js'
import { getProjectSettings } from './settings.js'

type ReminderDoc = { taskId: string; kind: 'before' | 'due'; at: Date; to: string }
const schema = new Schema<ReminderDoc>({ taskId: String, kind: String, at: Date, to: String }, { versionKey: false })
schema.index({ taskId: 1, kind: 1 }, { unique: true })
export const InstallReminder = (mongoose.models.InstallReminder as mongoose.Model<ReminderDoc>) ?? mongoose.model<ReminderDoc>('InstallReminder', schema, 'install_reminders')

const IST = 5.5 * 3600_000
/** Start of the IST calendar day of a timestamp. */
const istDayStart = (ms: number) => Math.floor((ms + IST) / DAY) * DAY - IST
const FRANCHISE_PENDING = ['In Progress', 'Correction Requested', 'Reopened']

/** Which reminder (if any) is due now for a task. */
export function reminderKind(dueMs: number, nowMs: number, beforeDueDays: number, onDue: boolean): 'before' | 'due' | null {
  if (nowMs >= dueMs) return null // overdue → escalation job
  const dueDay = istDayStart(dueMs)
  if (onDue && nowMs >= dueDay) return 'due'
  if (beforeDueDays > 0 && nowMs >= dueMs - beforeDueDays * DAY && nowMs < dueDay) return 'before'
  return null
}

export async function runInstallReminders(nowMs = Date.now()) {
  const cfg = (await getProjectSettings()).reminders
  const horizon = new Date(nowMs + Math.max(1, cfg.beforeDueDays) * DAY + DAY)
  const tasks = await Task.find({ module: 'Site Installation', status: { $in: ['Pending', 'In Progress'] }, dueAt: { $gt: new Date(nowMs), $lte: horizon } }).lean<TaskDoc[]>()
  const tpl = (await EmailTemplate.findOne({ module: 'Site Installation', event: 'Due', status: 'Active' }).lean()) ?? (await EmailTemplate.findOne({ code: 'GENERIC_DUE', status: 'Active' }).lean())
  let sent = 0
  for (const t of tasks) {
    const kind = reminderKind(new Date(t.dueAt).getTime(), nowMs, cfg.beforeDueDays, cfg.onDue)
    if (!kind) continue
    if (await InstallReminder.exists({ taskId: t.taskId, kind })) continue
    try {
      await withTransaction(async () => {
        const owner = await activeEmployee(t.assignedTo)
        const due = new Date(t.dueAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
        const vars: Record<string, string> = {
          Module_Name: t.module, Record_ID: t.refId, Task_ID: t.taskId, Site_ID: t.siteId ?? '—', ATM_ID: t.atmId ?? '—', Site_LOI_Number: t.siteId ?? '—', Assigned_To: owner?.name ?? '—',
          Current_Status: kind === 'due' ? 'Due today' : 'Due soon', Pending_Action: t.title, Due_Date: due, Portal_Link: `${env.PORTAL_URL}/`, Pending_Days: '0', Escalation_Level: String(t.escalationLevel),
        }
        const subject = tpl ? fillTemplate(tpl.subject, vars) : `Reminder: ${t.title} — due ${due}`
        const body = tpl ? fillTemplate(tpl.body, vars) : `Task ${t.taskId} (${t.title}) is due ${due}.`
        if (owner) await queueEmail({ tpl: tpl ?? { code: 'INSTALL_REMINDER', version: 1, cc: [], bcc: [] }, module: t.module, refId: t.refId, event: kind === 'due' ? 'Due' : 'Due soon', subject: `${kind === 'due' ? 'Due today' : 'Reminder'}: ${subject}`, body, recipients: [owner], taskId: t.taskId })
        // franchise-side reminder while the franchise still has work to do (§12 initial checklist pending)
        if (cfg.franchiseReminder && t.frId) {
          const rec = await SiteInstallation.findOne({ installId: t.refId }, { status: 1, siteId: 1 }, sess()).lean()
          if (rec && FRANCHISE_PENDING.includes(rec.status)) {
            const users = await User.find({ franchiseId: t.frId, role: 'Franchisee', status: 'Active' }, { userId: 1, email: 1 }, sess()).lean()
            await notifyRecipients({ module: 'Site Installation', refId: t.refId, text: `Reminder: site ${rec.siteId} — pending checklist / photos ${kind === 'due' ? 'are due today' : `are due ${due}`}`, recipients: users.map((u) => ({ userId: u.userId, email: u.email })), push: true })
          }
        }
        await InstallReminder.create([{ taskId: t.taskId, kind, at: new Date(nowMs), to: owner?.employeeId ?? t.assignedTo }], sess())
        await Task.updateOne({ taskId: t.taskId }, { $push: { history: { at: new Date(nowMs), by: 'System', text: `${kind === 'due' ? 'On-due' : 'Before-due'} reminder sent${owner ? ` to ${owner.name}` : ''}` } } }, sess())
      })
      sent++
    } catch (err) {
      logger.error({ err, taskId: t.taskId }, 'installation reminder failed')
    }
  }
  return { scanned: tasks.length, sent }
}
