import { AuditLog, type AuditCategory } from './model.js'
import { currentActor, getContext } from '../../lib/context.js'
import { diff, redact } from '../../lib/diff.js'
import { sess } from '../../db/transaction.js'
import { logger } from '../../lib/logger.js'

export type AuditInput = {
  entity: string
  ref: string
  action: string
  category?: AuditCategory
  detail?: string
  before?: unknown
  after?: unknown
  outcome?: 'success' | 'failure'
  /** Override the actor (e.g. a failed login has no authenticated actor yet). */
  actor?: { userId: string; name: string; role: string }
}

/** Append an audit entry (joins the current transaction when there is one). */
export async function audit(e: AuditInput) {
  const ctx = getContext()
  const actor = e.actor ?? currentActor()
  const before = e.before === undefined ? undefined : redact(e.before)
  const after = e.after === undefined ? undefined : redact(e.after)
  const doc = {
    at: new Date(),
    category: e.category ?? 'data',
    actor: { userId: actor.userId, name: actor.name, role: actor.role },
    ip: ctx?.ip,
    userAgent: ctx?.userAgent,
    deviceId: ctx?.deviceId,
    requestId: ctx?.requestId,
    outcome: e.outcome ?? 'success',
    entity: e.entity,
    ref: e.ref,
    action: e.action,
    detail: e.detail,
    before,
    after,
    diff: before !== undefined || after !== undefined ? diff(before, after) : undefined,
  }
  if (ctx) ctx.auditWritten = true
  await AuditLog.create([doc], sess())
}

/** Security events must never break the request that triggered them. */
export async function securityEvent(e: Omit<AuditInput, 'category'>) {
  try {
    await audit({ ...e, category: 'security' })
  } catch (err) {
    logger.error({ err }, 'failed to write security audit event')
  }
}

/** Fallback entry for a mutating request that wrote no entity-level audit (see middleware/audit). */
export async function auditRequest(r: { method: string; path: string; statusCode: number }) {
  const ctx = getContext()
  const actor = currentActor()
  await AuditLog.create({
    at: new Date(),
    category: 'request',
    actor: { userId: actor.userId, name: actor.name, role: actor.role },
    ip: ctx?.ip,
    userAgent: ctx?.userAgent,
    deviceId: ctx?.deviceId,
    requestId: ctx?.requestId,
    method: r.method,
    path: r.path,
    statusCode: r.statusCode,
    outcome: r.statusCode < 400 ? 'success' : 'failure',
    entity: 'Request',
    ref: r.path,
    action: `${r.method} ${r.path}`,
  })
}
