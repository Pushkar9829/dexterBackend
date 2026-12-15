// Background jobs for Operations B: chargeback 24-hour response window reminders + escalation, complaint SLA escalation.
import cron, { type ScheduledTask } from 'node-cron'
import { env } from '../../config/env.js'
import { afterCommit, sess, withTransaction } from '../../db/transaction.js'
import { SYSTEM_ACTOR } from '../../lib/context.js'
import { logger } from '../../lib/logger.js'
import { HOUR } from '../../lib/misc.js'
import { providers } from '../../providers/index.js'
import { pushProvider } from '../../providers/push.js'
import { audit } from '../audit/service.js'
import { Franchise } from '../franchises/model.js'
import { pushTargets } from '../devices/push.js'
import { User } from '../users/model.js'
import { Task } from '../workflow/model.js'
import { activeEmployee, emitWorkflow, getConfig, queueEmail } from '../workflow/service.js'
import { runComplaintSla } from '../complaints/service.js'
import { storedReminderPlan } from '../setupcfg/service.js'
import { Chargeback, RESPONSE_WINDOW_HOURS, type ChargebackDoc } from './model.js'

// ── Response-window reminders ────────────────────────────────────────────
export type ReminderPlan = { franchise: number; crm: number }
/** Env defaults — the seed of Setup › Notifications › Schedules (chargeback_franchise / chargeback_crm). */
export const reminderPlan = (): ReminderPlan => ({ franchise: env.CHARGEBACK_REMINDERS_FRANCHISE, crm: env.CHARGEBACK_REMINDERS_CRM })

/**
 * n reminders are spread evenly inside the window: slot k (1..n) is due at start + k·W/(n+1)
 * (3/day → +6 h, +12 h, +18 h; 2/day → +8 h, +16 h). Returns the highest slot already due (0 = none yet).
 */
export function dueReminderSlot(windowStartMs: number, windowEndMs: number, n: number, nowMs: number): number {
  if (n <= 0 || nowMs >= windowEndMs || nowMs < windowStartMs) return 0
  const w = windowEndMs - windowStartMs
  return Math.min(n, Math.floor(((nowMs - windowStartMs) * (n + 1)) / w))
}

async function franchiseRecipients(frId: string): Promise<{ emails: string[]; mobile?: string; userIds: string[] }> {
  const fr = await Franchise.findOne({ frId }, { contactEmail: 1, contactMobile: 1 }).lean()
  const users = await User.find({ role: 'Franchisee', franchiseId: frId, status: 'Active' }, { email: 1, userId: 1 }).lean()
  return {
    emails: [...new Set([fr?.contactEmail, ...users.map((u) => u.email)].filter((e): e is string => !!e))],
    mobile: fr?.contactMobile,
    userIds: users.map((u) => u.userId),
  }
}

/** CRM recipient: the employee owning the chargeback's open task, else the Reconciliation module owner, else the CRM desk (EMP-005). */
async function crmRecipient(cbId: string) {
  const task = await Task.findOne({ refId: cbId, status: { $in: ['Pending', 'In Progress', 'Overdue'] } }, { assignedTo: 1 }).sort({ createdAt: -1 }).lean()
  const cfg = await getConfig()
  return (await activeEmployee(task?.assignedTo)) ?? (await activeEmployee(cfg.moduleOwners['Reconciliation'])) ?? (await activeEmployee('EMP-005'))
}

const fmt = (d: Date) => d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })

async function sendOne(cb: ChargebackDoc, audience: 'Franchise' | 'CRM', seq: number, of: number, nowMs: number) {
  const due = cb.responseDueAt
  const hoursLeft = Math.max(0, Math.round((due.getTime() - nowMs) / HOUR))
  let recipients: string[] = []
  let employee: Awaited<ReturnType<typeof crmRecipient>>
  let mobile: string | undefined
  let appUsers: string[] = []
  if (audience === 'Franchise') ({ emails: recipients, mobile, userIds: appUsers } = await franchiseRecipients(cb.frId))
  else {
    employee = await crmRecipient(cb.cbId)
    recipients = employee?.email ? [employee.email] : []
  }
  const subject =
    audience === 'Franchise'
      ? `Reminder ${seq}/${of}: chargeback ${cb.cbId} (${cb.atmId}) needs your evidence — ${hoursLeft} h left`
      : `Reminder ${seq}/${of}: chase franchise evidence for chargeback ${cb.cbId} — ${hoursLeft} h left`
  const body =
    audience === 'Franchise'
      ? `Dear ${cb.franchiseName || 'Partner'},\n\nA ${cb.source} chargeback was raised for ATM ${cb.atmId} (RRN ${cb.rrn}, txn date ${cb.txnDate}). Upload the transaction confirmation and EOD details before ${fmt(due)} (IST). Without a response the case is escalated and may be decided without your evidence.\n\n${env.PORTAL_URL}/\n\nDexter India`
      : `Chargeback ${cb.cbId} (${cb.franchiseName} / ${cb.atmId}, RRN ${cb.rrn}) has no franchise evidence yet. The response window closes at ${fmt(due)} (IST). Please follow up with the franchise.\n\n${env.PORTAL_URL}/`
  const sent = await withTransaction(async () => {
    const reminder = { at: new Date(nowMs), audience, seq, of, windowDueAt: due, to: recipients }
    // guard: one reminder per (window, audience, slot) even with concurrent runners
    const r = await Chargeback.updateOne(
      { cbId: cb.cbId, status: 'Awaiting Franchise Response', responseDueAt: due, reminders: { $not: { $elemMatch: { audience, windowDueAt: due, seq: { $gte: seq } } } } },
      { $push: { reminders: reminder, history: { at: new Date(nowMs), by: 'System', text: `Reminder ${seq}/${of} sent to ${audience === 'Franchise' ? 'franchise' : 'CRM'}${recipients.length ? '' : ' (no recipient resolved)'}` } } },
      sess(),
    )
    if (!r.modifiedCount) return false
    const emailId = await queueEmail({ tpl: { code: 'CHARGEBACK_REMINDER', version: 1, cc: [], bcc: [] }, module: 'Reconciliation', refId: cb.cbId, event: 'Reminder', subject, body, recipients: employee ? [employee] : recipients })
    await Chargeback.updateOne({ cbId: cb.cbId }, { $set: { 'reminders.$[r].emailId': emailId } }, { ...sess(), arrayFilters: [{ 'r.audience': audience, 'r.seq': seq, 'r.windowDueAt': due }] })
    // franchise app: the e-mail above already leaves an in-app notice (Bell feed → Charge-back); also push it to the
    // franchise users' registered devices (or their user:<id> topic) so the phone rings / vibrates every 3 hours
    if (audience === 'Franchise' && appUsers.length) {
      const t = await pushTargets(appUsers)
      const to = [...t.tokens, ...t.topics]
      if (to.length)
        await afterCommit(async () => {
          try {
            await pushProvider().send({ to, title: `Charge-back ${cb.cbId}: respond within ${hoursLeft} h`, body: `ATM ${cb.atmId} · RRN ${cb.rrn}. Upload the transaction confirmation and EOD details (reminder ${seq}/${of}).`, data: { module: 'Reconciliation', screen: 'chargeback', refId: cb.cbId, kind: 'CHARGEBACK_REMINDER' }, priority: 'high' })
          } catch (err) {
            logger.error({ err, cbId: cb.cbId }, 'chargeback reminder push failed')
          }
        })
    }
    if (audience === 'Franchise' && mobile)
      await afterCommit(() => providers.sms.send({ to: mobile!, templateId: 'CHARGEBACK_REMINDER', text: `Dexter: chargeback ${cb.cbId} for ATM ${cb.atmId} needs your evidence within ${hoursLeft} h. Log in to respond.`, vars: { var1: cb.cbId, var2: cb.atmId, var3: String(hoursLeft) } }))
    return true
  })
  return sent
}

/**
 * Sends due reminders for chargebacks still awaiting the franchise response (inside the 24-hour window).
 * Per-day counts come from the stored notification schedules (Setup › Notifications › Schedules) unless a plan is given.
 */
export async function sendChargebackReminders(nowMs = Date.now(), given?: ReminderPlan) {
  const plan = given ?? (await storedReminderPlan())
  if (!plan.franchise && !plan.crm) return { scanned: 0, sent: 0 }
  const open = await Chargeback.find({ status: 'Awaiting Franchise Response', responseDueAt: { $gt: new Date(nowMs) } }).lean()
  let sent = 0
  for (const cb of open) {
    const end = cb.responseDueAt.getTime()
    const start = end - RESPONSE_WINDOW_HOURS * HOUR
    for (const [audience, n] of [['Franchise', plan.franchise], ['CRM', plan.crm]] as const) {
      const slot = dueReminderSlot(start, end, n, nowMs)
      if (!slot) continue
      const last = Math.max(0, ...(cb.reminders ?? []).filter((r) => r.audience === audience && r.windowDueAt?.getTime() === end).map((r) => r.seq))
      if (slot <= last) continue
      try {
        // a missed slot (server down) is not replayed: only the latest due reminder goes out
        if (await sendOne(cb as ChargebackDoc, audience, slot, n, nowMs)) sent++
      } catch (err) {
        logger.error({ err, cbId: cb.cbId, audience }, 'chargeback reminder failed')
      }
    }
  }
  return { scanned: open.length, sent }
}

/** Chargebacks whose franchise response window lapsed without evidence are escalated (L2 → Operations Team Leader). */
export async function escalateLapsedChargebacks(nowMs = Date.now()) {
  const due = await Chargeback.find({ status: 'Awaiting Franchise Response', responseDueAt: { $lte: new Date(nowMs) } }, { cbId: 1 }).lean()
  let escalated = 0
  for (const { cbId } of due) {
    try {
      await withTransaction(async () => {
        const r = await Chargeback.findOne({ cbId, status: 'Awaiting Franchise Response' }, null, sess())
        if (!r) return
        const hoursLate = Math.round((nowMs - r.responseDueAt.getTime()) / 3_600_000)
        r.status = 'Escalated'
        r.escalation = { at: new Date(nowMs), level: 2, note: `Franchise did not respond within the 24 h window (${hoursLate} h late)` }
        r.history.push({ at: new Date(nowMs), by: 'System', text: `Auto-escalated: franchise response window lapsed (${hoursLate} h late)` })
        await r.save(sess())
        await audit({ entity: 'Chargeback', ref: cbId, action: 'Chargeback auto-escalated', detail: r.escalation.note, actor: SYSTEM_ACTOR })
        await emitWorkflow({
          module: 'Reconciliation', event: 'Overdue', refId: cbId, frId: r.frId, vars: { Site_ID: r.siteId, ATM_ID: r.atmId, Franchise_Name: r.franchiseName, Current_Status: 'Escalated — no franchise response' },
          nextAction: { title: `ESCALATED: chargeback ${cbId} has no franchise response — decide without evidence or chase`, ownerId: 'EMP-004', dueHours: 6, priority: 'Critical' },
        })
      })
      escalated++
    } catch (err) {
      logger.error({ err, cbId }, 'chargeback escalation failed')
    }
  }
  return { scanned: due.length, escalated }
}

let tasks: ScheduledTask[] = []
let running = false
export async function opsBJobTick(nowMs = Date.now()) {
  if (running) return
  running = true
  try {
    const rem = await sendChargebackReminders(nowMs)
    const cb = await escalateLapsedChargebacks(nowMs)
    const cmp = await runComplaintSla(nowMs)
    if (rem.sent || cb.escalated || cmp.escalated) logger.info({ reminders: rem, chargebacks: cb, complaints: cmp }, 'operations-b escalation run')
  } catch (err) {
    logger.error({ err }, 'operations-b job failed')
  } finally {
    running = false
  }
}
/** Started from the phase mount when JOBS_ENABLED (off in tests). Every 10 minutes. */
export function startOpsBJobs() {
  if (!env.JOBS_ENABLED || tasks.length) return
  tasks = [cron.schedule('*/10 * * * *', () => void opsBJobTick())]
}
export async function stopOpsBJobs() {
  for (const t of tasks) await t.stop()
  tasks = []
}
