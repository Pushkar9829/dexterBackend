import mongoose, { Schema } from 'mongoose'

export const CATEGORY_KEYS = [
  'projectTypes', 'plans', 'siteTypes', 'settlementTypes', 'machineTypes', 'engineerTypes', 'tisCreatedBy',
  // Onboarding masters (UAT 06.12.2026): banks + branches (category = bank name), CRA agencies, registered vendors
  // (Source By), and the location master — states, districts (category = state), cities (category = "State|District").
  'banks', 'bankBranches', 'craAgencies', 'vendors', 'states', 'districts', 'cities',
  // UAT 07.12.2026: HPY and other vendors' account numbers (name = account number, category = vendor category,
  // description = bank / holder) for the Security Deposit form; `plans` carry the SD amount of each plan.
  'payeeAccounts',
] as const
/** Auto code prefix when an item is added without a code (vendors always get one: the unique vendor code). */
export const AUTO_CODE_PREFIX: Partial<Record<(typeof CATEGORY_KEYS)[number], string>> = { banks: 'BNK', bankBranches: 'BR', craAgencies: 'CRA', vendors: 'VEN', states: 'ST', districts: 'DT', cities: 'CT', plans: 'PL', payeeAccounts: 'PA' }
export type CategoryKey = (typeof CATEGORY_KEYS)[number]

/** Category masters (Master Data spec §8) — Admin can add more. */
export type CategoryDoc = { key: CategoryKey; code: string; name: string; description?: string; category?: string; active: boolean; createdBy?: string; contact?: string; mobile?: string; email?: string; gstin?: string; amount?: number }
const CategorySchema = new Schema<CategoryDoc>(
  {
    key: { type: String, enum: CATEGORY_KEYS, required: true },
    code: { type: String, required: true, uppercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    description: String,
    category: String,
    active: { type: Boolean, default: true },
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
