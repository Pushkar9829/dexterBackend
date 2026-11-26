import mongoose, { Schema } from 'mongoose'
import type { DiffEntry } from '../../lib/diff.js'

export type AuditCategory = 'data' | 'security' | 'request' | 'workflow'
export type AuditEntry = {
  at: Date
  category: AuditCategory
  actor: { userId: string; name: string; role: string }
  ip?: string
  userAgent?: string
  deviceId?: string
  requestId?: string
  method?: string
  path?: string
  statusCode?: number
  outcome: 'success' | 'failure'
  entity: string
  ref: string
  action: string
  detail?: string
  before?: unknown
  after?: unknown
  diff?: DiffEntry[]
}

const AuditSchema = new Schema<AuditEntry>(
  {
    at: { type: Date, default: () => new Date(), index: true },
    category: { type: String, enum: ['data', 'security', 'request', 'workflow'], required: true, index: true },
    actor: { userId: { type: String, index: true }, name: String, role: String },
    ip: String,
    userAgent: String,
    deviceId: String,
    requestId: { type: String, index: true },
    method: String,
    path: String,
    statusCode: Number,
    outcome: { type: String, enum: ['success', 'failure'], default: 'success' },
    entity: { type: String, required: true, index: true },
    ref: { type: String, index: true },
    action: { type: String, required: true },
    detail: String,
    before: Schema.Types.Mixed,
    after: Schema.Types.Mixed,
    diff: [{ _id: false, path: String, before: Schema.Types.Mixed, after: Schema.Types.Mixed }],
  },
  { versionKey: false, minimize: false },
)
AuditSchema.index({ entity: 1, ref: 1, at: -1 })

// Immutable: the audit trail can only be appended to.
const block = function () {
  throw new Error('Audit log is immutable')
}
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace', 'deleteOne', 'deleteMany', 'findOneAndDelete'] as const) {
  AuditSchema.pre(op, block)
}
AuditSchema.pre('save', function (next) {
  if (!this.isNew) return next(new Error('Audit log is immutable'))
  next()
})

export const AuditLog = mongoose.model<AuditEntry>('AuditLog', AuditSchema)
