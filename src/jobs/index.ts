import cron, { type ScheduledTask } from 'node-cron'
import { env } from '../config/env.js'
import { logger } from '../lib/logger.js'
import { Session } from '../modules/auth/model.js'
import { getSettings } from '../modules/security/service.js'
import { runEscalations } from '../modules/workflow/service.js'
import { publishDue } from '../modules/broadcast/service.js'
import { deliverDue } from '../modules/mail/service.js'
import { escalateOverdue } from '../modules/privacy/service.js'
import { expireOtherDocs } from '../modules/legal/service.js'
import { runPvcDaily } from '../modules/legal/pvcService.js'
import { runDueSchedules } from '../modules/reports/service.js'
import { archiveOldAuditLogs } from '../modules/audit/retention.js'
import { runInstallReminders } from '../modules/projects/reminders.js'
import { backfillExecutiveIds } from '../modules/projects/service.js'
import { ensureMonthlyTask } from '../modules/finance/gst/monthly.js'
import { applyDueFundingChanges } from '../modules/sites/fundingChange.js'
import { monthlyMasterJob } from '../modules/eod/monthly.js'
import { pollMailbox } from '../modules/disputes/mailbox.js'
import { overLimitAlerts } from '../modules/finance/clfLimit.js'
import { ticketOverdueJob } from '../modules/complaints/service.js'
import { runCashDailyDigest } from '../modules/cbr/dailyDigest.js'

/** Run a job body, logging (never throwing). */
const safe = (name: string, fn: () => Promise<unknown>) => async () => {
  try {
    const r = await fn()
    logger.debug({ job: name, r }, 'job ran')
  } catch (err) {
    logger.error({ err, job: name }, 'job failed')
  }
}

let tasks: ScheduledTask[] = []
let running = false

/** Escalation scan: overdue tasks are escalated up the hierarchy (§14.4). */
export async function escalationJob() {
  if (running) return
  running = true
  try {
    const r = await runEscalations()
    if (r.escalated) logger.info(r, 'escalation run')
  } catch (err) {
    logger.error({ err }, 'escalation job failed')
  } finally {
    running = false
  }
}

/** Revoke sessions idle past the policy window (authentication also enforces this lazily). */
export async function idleSessionSweep() {
  try {
    const p = await getSettings()
    const r = await Session.updateMany(
      { status: 'Active', lastSeenAt: { $lt: new Date(Date.now() - p.sessionIdleMinutes * 60_000) } },
      { status: 'Revoked', revokedAt: new Date(), revokedReason: 'IDLE_TIMEOUT' },
    )
    if (r.modifiedCount) logger.info({ revoked: r.modifiedCount }, 'idle sessions revoked')
  } catch (err) {
    logger.error({ err }, 'idle session sweep failed')
  }
}

/** Site Installation reminders before / on the due date; the first run also links legacy executive names to employee ids. */
let execBackfilled = false
export async function installReminderJob(nowMs = Date.now()) {
  if (!execBackfilled) {
    execBackfilled = true
    const b = await backfillExecutiveIds()
    if (b.projects || b.installs) logger.info(b, 'executive ids backfilled')
  }
  return runInstallReminders(nowMs)
}

export function startJobs() {
  if (!env.JOBS_ENABLED) return
  tasks = [cron.schedule(env.ESCALATION_CRON, () => void escalationJob()), cron.schedule('*/5 * * * *', () => void idleSessionSweep()),
    cron.schedule('* * * * *', safe('broadcast.publishDue', () => publishDue())),
    cron.schedule('* * * * *', safe('mail.deliverDue', () => deliverDue())),
    cron.schedule('*/15 * * * *', safe('privacy.escalateOverdue', () => escalateOverdue())),
    cron.schedule('*/15 * * * *', safe('reports.runDueSchedules', () => runDueSchedules())),
    cron.schedule('*/15 * * * *', safe('projects.installReminders', () => installReminderJob())),
    // Finance spec §6: franchises whose open cash loading exceeds the approved CLF limit get a Finance task (daily).
    cron.schedule('30 8 * * *', safe('finance.clfOverLimit', () => overLimitAlerts())),
    cron.schedule('30 0 * * *', safe('legal.expireOtherDocs', () => expireOtherDocs()), { timezone: 'Asia/Kolkata' }),
    cron.schedule('45 0 * * *', safe('legal.pvcDaily', () => runPvcDaily()), { timezone: 'Asia/Kolkata' }), // PVC expiry, 30/15/7/daily reminders, escalation
    cron.schedule(env.AUDIT_RETENTION_CRON, safe('audit.retention', () => archiveOldAuditLogs()), { timezone: 'Asia/Kolkata' }),
    // GST billing cycle: on the 1st, the Finance executive gets the task to generate the previous month's GST invoices
    cron.schedule('0 9 1 * *', safe('gst.monthlyTask', () => ensureMonthlyTask()), { timezone: 'Asia/Kolkata' }),
    // Operations: approved Site Master funding changes take effect on their date; Monthly EOD master refresh after the
    // 10:30 PM cut-off; chargeback mailbox poll (no-op while the mailbox is disabled — the default)
    cron.schedule('5 0 * * *', safe('sites.applyFundingChanges', () => applyDueFundingChanges()), { timezone: 'Asia/Kolkata' }),
    cron.schedule('45 23 * * *', safe('eod.monthlyMaster', () => monthlyMasterJob()), { timezone: 'Asia/Kolkata' }),
    cron.schedule('*/15 * * * *', safe('disputes.pollMailbox', () => pollMailbox())),
    cron.schedule('*/15 * * * *', safe('complaints.ticketOverdue', () => ticketOverdueJob())), // no ticket no. 4 h after raising -> alert CRM
    // UAT 14.12.2026: approved CBR / Cash Loading entries of the day e-mailed to each franchise (+ CBR to the designated IDs)
    cron.schedule(env.CBR_DAILY_DIGEST_CRON, safe('cbr.dailyDigest', () => runCashDailyDigest()), { timezone: 'Asia/Kolkata' }),
  ]
  logger.info({ escalation: env.ESCALATION_CRON, cbrDailyDigest: env.CBR_DAILY_DIGEST_CRON }, 'background jobs started')
}

export async function stopJobs() {
  for (const t of tasks) await t.stop()
  tasks = []
}
