import mongoose, { Schema } from 'mongoose'
import type { Trail } from '../common.js'

const trailSchema = [{ _id: false, at: Date, by: String, byName: String, action: String, note: String }]

export const BENEFICIARY_TYPES = ['Franchisee', 'MF', 'Super MF', 'Team Leader', 'Other'] as const
export type BeneficiaryType = (typeof BENEFICIARY_TYPES)[number]
export const ACCOUNT_STATUSES = ['Draft', 'Pending', 'Active', 'Rejected', 'Superseded'] as const

/** Beneficiary bank account (§8) — maker-checker; a newer approved account supersedes the old one (kept). */
export type BeneficiaryDoc = {
  accountId: string
  beneficiaryType: BeneficiaryType
  beneficiaryId: string
  name: string
  vertical: 'Franchise Model' | 'Business Model'
  atmId?: string
  siteId?: string
  pan: string
  bank: string
  holder: string
  accountNo: string
  ifsc: string
  /** Masters: 'bankAccountTypes' (admin-editable; checked in the service). */
  accountType: string
  documentFileId?: string
  effectiveFrom: string
  status: (typeof ACCOUNT_STATUSES)[number]
  kycVerified: boolean
  maker: string
  makerName: string
  submittedBy?: string
  checker?: string
  checkerName?: string
  supersededBy?: string
  history: Trail[]
}
const BeneficiarySchema = new Schema<BeneficiaryDoc>(
  {
    accountId: { type: String, required: true, unique: true },
    beneficiaryType: { type: String, enum: BENEFICIARY_TYPES, required: true },
    beneficiaryId: { type: String, required: true, index: true },
    name: String,
    vertical: { type: String, enum: ['Franchise Model', 'Business Model'] },
    atmId: { type: String, index: true },
    siteId: String,
    pan: String,
    bank: String,
    holder: String,
    accountNo: { type: String, index: true },
    ifsc: String,
    accountType: String,
    documentFileId: String,
    effectiveFrom: String,
    status: { type: String, enum: ACCOUNT_STATUSES, default: 'Pending', index: true },
    kycVerified: { type: Boolean, default: false },
    maker: String,
    makerName: String,
    submittedBy: String,
    checker: String,
    checkerName: String,
    supersededBy: String,
    history: trailSchema,
  },
  { versionKey: false, timestamps: true },
)
export const BeneficiaryAccount = mongoose.model<BeneficiaryDoc>('PayoutBeneficiary', BeneficiarySchema, 'payout_beneficiaries')

/** Team Leader profit-sharing rule (§5.4). `value` is a % (Percentage) or integer paise per month (Fixed). */
export type TlRuleDoc = {
  ruleId: string
  tlId: string
  tlName: string
  reportingMf: string
  siteAtmIds: string[]
  type: 'Percentage' | 'Fixed'
  value: number
  effectiveFrom: string
  effectiveTo: string | null
  status: 'Draft' | 'Pending' | 'Approved' | 'Rejected'
  maker: string
  makerName: string
  submittedBy?: string
  checker?: string
  history: Trail[]
}
const TlRuleSchema = new Schema<TlRuleDoc>(
  {
    ruleId: { type: String, required: true, unique: true },
    tlId: { type: String, index: true },
    tlName: String,
    reportingMf: String,
    siteAtmIds: [String],
    type: { type: String, enum: ['Percentage', 'Fixed'] },
    value: Number,
    effectiveFrom: String,
    effectiveTo: { type: String, default: null },
    status: { type: String, enum: ['Draft', 'Pending', 'Approved', 'Rejected'], default: 'Pending' },
    maker: String,
    makerName: String,
    submittedBy: String,
    checker: String,
    history: trailSchema,
  },
  { versionKey: false, timestamps: true },
)
export const TlRule = mongoose.model<TlRuleDoc>('PayoutTlRule', TlRuleSchema, 'payout_tl_rules')

export type TlShareDoc = {
  shareId: string
  month: string
  tlId: string
  tlName: string
  ruleIds: string[]
  batchId: string
  sites: { atmId: string; eligible: number }[]
  eligibleProfit: number
  share: number
  basis: string
  provisional: boolean
  approval: 'Pending' | 'Approved' | 'Rejected'
  payment: 'Pending' | 'Paid' | 'Hold'
  utr?: string
  maker: string
  checker?: string
  history: Trail[]
}
const TlShareSchema = new Schema<TlShareDoc>(
  {
    shareId: { type: String, required: true, unique: true },
    month: String,
    tlId: String,
    tlName: String,
    ruleIds: [String],
    batchId: String,
    sites: [{ _id: false, atmId: String, eligible: Number }],
    eligibleProfit: Number,
    share: Number,
    basis: String,
    provisional: Boolean,
    approval: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Pending' },
    payment: { type: String, enum: ['Pending', 'Paid', 'Hold'], default: 'Pending' },
    utr: String,
    maker: String,
    checker: String,
    history: trailSchema,
  },
  { versionKey: false, timestamps: true },
)
TlShareSchema.index({ month: 1, tlId: 1 }, { unique: true })
export const TlShare = mongoose.model<TlShareDoc>('PayoutTlShare', TlShareSchema, 'payout_tl_shares')
