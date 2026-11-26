import mongoose, { Schema } from 'mongoose'

export const CATEGORY_KEYS = ['projectTypes', 'plans', 'siteTypes', 'settlementTypes', 'machineTypes', 'engineerTypes', 'tisCreatedBy'] as const
export type CategoryKey = (typeof CATEGORY_KEYS)[number]

/** Category masters (Master Data spec §8) — Admin can add more. */
export type CategoryDoc = { key: CategoryKey; code: string; name: string; description?: string; category?: string; active: boolean; createdBy?: string }
const CategorySchema = new Schema<CategoryDoc>(
  {
    key: { type: String, enum: CATEGORY_KEYS, required: true },
    code: { type: String, required: true, uppercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    description: String,
    category: String,
    active: { type: Boolean, default: true },
    createdBy: String,
  },
  { versionKey: false, timestamps: true },
)
CategorySchema.index({ key: 1, code: 1 }, { unique: true })
export const Category = mongoose.model<CategoryDoc>('Category', CategorySchema)
