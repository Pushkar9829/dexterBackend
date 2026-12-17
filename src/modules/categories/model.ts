import mongoose, { Schema } from 'mongoose'
import { MASTER_DEFS, isMasterKey } from '../masters/registry.js'

/**
 * Master keys come from the masters registry (src/modules/masters/registry.ts → MASTER_DEFS); this used to be a fixed
 * enum of 15 keys. Kept as a list for older callers.
 */
export const CATEGORY_KEYS: readonly string[] = MASTER_DEFS.map((d) => d.key)
/** Auto code prefix when an item is added without a code (vendors always get one: the unique vendor code). */
export const AUTO_CODE_PREFIX: Record<string, string> = Object.fromEntries(MASTER_DEFS.filter((d) => d.legacy?.autoPrefix).map((d) => [d.key, d.legacy!.autoPrefix!]))
export type CategoryKey = string

/**
 * Category masters (Master Data spec §8) = the dynamic dropdown masters.
 * - code: row id inside the key (unique, upper-case, never changes)
 * - name: the label users see (admin can rename it)
 * - value: the stable string records store (seeded rows + rows added through /masters). Rows created before the
 *   registry have none: records store `name` (or `code` for siteTypes / settlementTypes / tisCreatedBy) — see
 *   lib/masters.ts rowValue().
 * - locked: reserved value (code branches on it): cannot be deactivated, value never changes
 * - sort: display order (ascending; rows without one follow, by label)
 * - meta: behaviour flags read by code (dispatch, gstStateCode, icon / hint …)
 */
export type CategoryDoc = {
  key: CategoryKey; code: string; name: string; value?: string; description?: string; category?: string; active: boolean
  locked?: boolean; sort?: number; meta?: Record<string, unknown>; seeded?: boolean
  createdBy?: string; contact?: string; mobile?: string; email?: string; gstin?: string; amount?: number
}
const CategorySchema = new Schema<CategoryDoc>(
  {
    key: { type: String, required: true, validate: { validator: (k: string) => isMasterKey(k), message: 'Unknown master key' } },
    code: { type: String, required: true, uppercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    value: { type: String, trim: true },
    description: String,
    category: String,
    active: { type: Boolean, default: true },
    locked: Boolean,
    sort: Number,
    meta: Schema.Types.Mixed,
    /** inserted by the registry seed (today's values) */
    seeded: Boolean,
    createdBy: String,
    // vendor registration details
    contact: String,
    mobile: String,
    email: String,
    gstin: String,
    /** SD plan amount in paise (`plans`) — the Required SD of a site on that plan. */
    amount: Number,
  },
  { versionKey: false, timestamps: true },
)
CategorySchema.index({ key: 1, code: 1 }, { unique: true })
export const Category = mongoose.model<CategoryDoc>('Category', CategorySchema)
