// Soft delete: `deleted` + who / when / why. Queries (find*, count*, aggregate, update*) skip deleted documents unless
// the filter itself mentions `deleted` — so every existing read path hides them without changes.
import type { Schema } from 'mongoose'

export type SoftDeleteFields = { deleted?: boolean; deletedAt?: Date; deletedBy?: string; deletedByName?: string; deleteReason?: string }

export function softDeletePlugin(schema: Schema) {
  schema.add({ deleted: { type: Boolean, default: false, index: true }, deletedAt: Date, deletedBy: String, deletedByName: String, deleteReason: String })
  const hide = function (this: { getFilter(): Record<string, unknown>; where(f: Record<string, unknown>): unknown }) {
    if (!('deleted' in this.getFilter())) this.where({ deleted: { $ne: true } })
  }
  for (const op of ['find', 'findOne', 'findOneAndUpdate', 'countDocuments', 'updateOne', 'updateMany'] as const) schema.pre(op as 'find', hide)
  schema.pre('aggregate', function () {
    const first = this.pipeline()[0] as { $match?: Record<string, unknown> } | undefined
    if (!first?.$match || !('deleted' in first.$match)) this.pipeline().unshift({ $match: { deleted: { $ne: true } } })
  })
}
