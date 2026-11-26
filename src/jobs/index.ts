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
import { runDueSchedules } from '../modules/reports/service.js'
import { archiveOldAuditLogs } from '../modules/audit/retention.js'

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

export function startJobs() {
  if (!env.JOBS_ENABLED) return
  tasks = [cron.schedule(env.ESCALATION_CRON, () => void escalationJob()), cron.schedule('*/5 * * * *', () => void idleSessionSweep()),
    cron.schedule('* * * * *', safe('broadcast.publishDue', () => publishDue())),
    cron.schedule('* * * * *', safe('mail.deliverDue', () => deliverDue())),
    cron.schedule('*/15 * * * *', safe('privacy.escalateOverdue', () => escalateOverdue())),
    cron.schedule('*/15 * * * *', safe('reports.runDueSchedules', () => runDueSchedules())),
    cron.schedule('30 0 * * *', safe('legal.expireOtherDocs', () => expireOtherDocs()), { timezone: 'Asia/Kolkata' }),
    cron.schedule(env.AUDIT_RETENTION_CRON, safe('audit.retention', () => archiveOldAuditLogs()), { timezone: 'Asia/Kolkata' }),
  ]
  logger.info({ escalation: env.ESCALATION_CRON }, 'background jobs started')
}

export async function stopJobs() {
  for (const t of tasks) await t.stop()
  tasks = []
}
