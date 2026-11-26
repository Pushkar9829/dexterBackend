// Audit-log retention: entries older than the retention period are copied to `audit_logs_archive` and only then
// removed from the live collection. The live AuditLog model blocks every update / delete (immutable trail), so this job
// is the single sanctioned path and uses the native driver. Idempotent: a re-run after a crash skips entries already
// archived (same _id) and finishes the delete. Writes one audit entry per run.
import mongoose from 'mongoose'
import { env } from '../../config/env.js'
import { SYSTEM_ACTOR } from '../../lib/context.js'
import { DAY } from '../../lib/misc.js'
import { getSettings } from '../security/service.js'
import { AuditLog } from './model.js'
import { audit } from './service.js'

export const AUDIT_ARCHIVE_COLLECTION = 'audit_logs_archive'

/** AUDIT_RETENTION_DAYS when set (> 0), else the security policy's auditRetentionDays. */
export async function retentionDays(): Promise<number> {
  if (env.AUDIT_RETENTION_DAYS > 0) return env.AUDIT_RETENTION_DAYS
  return (await getSettings()).auditRetentionDays
}

export async function archiveOldAuditLogs(opts: { nowMs?: number; days?: number; batchSize?: number } = {}) {
  const days = opts.days ?? (await retentionDays())
  if (!days || days <= 0) return { days, cutoff: null, archived: 0, deleted: 0 }
  const cutoff = new Date((opts.nowMs ?? Date.now()) - days * DAY)
  const live = AuditLog.collection
  const archive = mongoose.connection.collection(AUDIT_ARCHIVE_COLLECTION)
  const batchSize = opts.batchSize ?? 1000
  let archived = 0
  let deleted = 0
  for (;;) {
    const docs = await live.find({ at: { $lt: cutoff } }).sort({ at: 1 }).limit(batchSize).toArray()
    if (!docs.length) break
    const archivedAt = new Date()
    try {
      const r = await archive.insertMany(docs.map((d) => ({ ...d, archivedAt })), { ordered: false })
      archived += r.insertedCount
    } catch (err) {
      // duplicate _id = archived by an earlier interrupted run; anything else aborts before deleting
      const e = err as { code?: number; writeErrors?: { code?: number }[]; result?: { insertedCount?: number }; insertedCount?: number }
      const dupOnly = e.code === 11000 || (e.writeErrors?.length && e.writeErrors.every((w) => w.code === 11000))
      if (!dupOnly) throw err
      archived += e.insertedCount ?? e.result?.insertedCount ?? 0
    }
    const ids = docs.map((d) => d._id)
    // delete only what is now present in the archive
    const inArchive = await archive.find({ _id: { $in: ids } }, { projection: { _id: 1 } }).toArray()
    const del = await live.deleteMany({ _id: { $in: inArchive.map((d) => d._id) } })
    deleted += del.deletedCount
    if (docs.length < batchSize) break
  }
  if (deleted) await audit({ category: 'security', entity: 'AuditLog', ref: 'retention', action: 'Audit log retention run', detail: `${deleted} entr(ies) older than ${days} days (before ${cutoff.toISOString()}) archived to ${AUDIT_ARCHIVE_COLLECTION}`, actor: SYSTEM_ACTOR })
  return { days, cutoff, archived, deleted }
}
