import mongoose, { Schema } from 'mongoose'
import type { Trail } from '../common.js'

export const VERTICALS = ['Franchise Model', 'Business Model'] as const
export type Vertical = (typeof VERTICALS)[number]
export const PLAN_TYPES = ['Upfront Fee Model', 'Revenue Share Model', 'Fixed Rental Model'] as const
export const MODEL_TYPES = ['ATM', 'CRM'] as const
export const APPLICABLE_FOR = ['Franchisee', 'MF', 'Both'] as const
export const PLAN_CATEGORIES = ['Flat rate per TXN', 'Slab Wise Per TXN'] as const
export const INCENTIVE_TYPES = ['One-Time', 'Per Transaction', 'Threshold-Based'] as const
export const INCENTIVE_TO = ['MF', 'Franchisee', 'Team Leader'] as const
export const TXN_TYPES = ['Cash', 'Non Cash', 'Both'] as const
export const FREQUENCIES = ['One-Time', 'Monthly', 'Quarterly'] as const
export const RENTAL_KINDS = ['Rental', 'Rental Waiver', 'MG', 'MG Waiver'] as const
export const GUARANTEE_TYPES = ['Rental / MG Slab Based', 'Fixed Rental', 'Fixed MG', 'None'] as const
export const PLAN_STATUSES = ['Draft', 'Pending Approval', 'Active', 'Inactive'] as const
export type PlanStatus = (typeof PLAN_STATUSES)[number]

/** Rates are INTEGER PAISE per transaction (frontend decimal rupees × 100). */
export type RatePair = { cash: number; nonCash: number }
export type TxnSlab = { from: number; to: number | null; fr: RatePair; mf: RatePair; tl: RatePair }
export type DepositSlab = { from: number; to: number | null; fr: number; mf: number; tl: number }
export type Incentive = { name: string; type: (typeof INCENTIVE_TYPES)[number]; applicableTo: (typeof INCENTIVE_TO)[number]; basis: string; /** Masters: 'incentiveTxnTypes' (TXN_TYPES is its seed) */ txnType: string; threshold: number | null; amount: number; frequency: (typeof FREQUENCIES)[number] }
export type RentalMg = { kind: (typeof RENTAL_KINDS)[number]; from: number; to: number | null; amount: number; applicableTo: 'Franchisee' | 'MF' }

export type PlanDoc = {
  code: string
  version: number
  name: string
  vertical: Vertical
  siteCategory: string
  /** Masters: 'payoutPlanTypes' (admin-editable; PLAN_TYPES is its seed). */
  planType: string
  modelType: (typeof MODEL_TYPES)[number]
  applicableFor: (typeof APPLICABLE_FOR)[number]
  eligibility: string
  investment: { initial: number; refundableDeposit: number; upfrontFee: number; gstRate: number }
  planCategory: (typeof PLAN_CATEGORIES)[number]
  txnSlabs: TxnSlab[]
  depositSlabs: DepositSlab[]
  incentives: Incentive[]
  incentiveEligibility?: string
  incentiveRemarks?: string
  gstApplicable: boolean
  rentalMg: RentalMg[]
  guaranteeType: (typeof GUARANTEE_TYPES)[number]
  noFixedMonthlyGuarantee: boolean
  fixedFee: number
  tdsPct: number
  effectiveFrom: string
  effectiveTo: string | null
  status: PlanStatus
  /** true once a version has ever been Active — used for historical plan resolution. */
  wasActive: boolean
  createdBy: string
  createdByName: string
  submittedBy?: string
  approvedBy?: string
  approvedByName?: string
  approvedAt?: Date
  supersededBy?: number
  /** Pending re-activation of an Inactive version (maker-checker). */
  reactivation?: { reason: string; requestedBy: string; requestedByName: string; requestedAt: Date } | null
  /** Periods in which this version was actually Active (closed on deactivation / supersession, new one on re-activation). */
  activePeriods?: { from: string; to: string | null }[]
  history: Trail[]
  createdAt: Date
  updatedAt: Date
}

const pair = { _id: false, cash: Number, nonCash: Number }
const PlanSchema = new Schema<PlanDoc>(
  {
    code: { type: String, required: true },
    version: { type: Number, required: true },
    name: { type: String, required: true, trim: true },
    vertical: { type: String, enum: VERTICALS, required: true },
    siteCategory: { type: String, required: true },
    planType: String,
    modelType: { type: String, enum: MODEL_TYPES },
    applicableFor: { type: String, enum: APPLICABLE_FOR },
    eligibility: String,
    investment: { _id: false, initial: Number, refundableDeposit: Number, upfrontFee: Number, gstRate: Number },
    planCategory: { type: String, enum: PLAN_CATEGORIES },
    txnSlabs: [{ _id: false, from: Number, to: { type: Number, default: null }, fr: pair, mf: pair, tl: pair }],
    depositSlabs: [{ _id: false, from: Number, to: { type: Number, default: null }, fr: Number, mf: Number, tl: Number }],
    incentives: [{ _id: false, name: String, type: { type: String }, applicableTo: String, basis: String, txnType: String, threshold: { type: Number, default: null }, amount: Number, frequency: String }],
    incentiveEligibility: String,
    incentiveRemarks: String,
    gstApplicable: Boolean,
    rentalMg: [{ _id: false, kind: String, from: Number, to: { type: Number, default: null }, amount: Number, applicableTo: String }],
    guaranteeType: { type: String, enum: GUARANTEE_TYPES },
    noFixedMonthlyGuarantee: Boolean,
    fixedFee: Number,
    tdsPct: Number,
    effectiveFrom: { type: String, required: true },
    effectiveTo: { type: String, default: null },
    status: { type: String, enum: PLAN_STATUSES, default: 'Draft', index: true },
    wasActive: { type: Boolean, default: false },
    createdBy: String,
    createdByName: String,
    submittedBy: String,
    approvedBy: String,
    approvedByName: String,
    approvedAt: Date,
    supersededBy: Number,
    reactivation: { type: Schema.Types.Mixed, default: null },
    activePeriods: [{ _id: false, from: String, to: { type: String, default: null } }],
    history: [{ _id: false, at: Date, by: String, byName: String, action: String, note: String }],
  },
  { versionKey: false, timestamps: true },
)
PlanSchema.index({ code: 1, version: 1 }, { unique: true })
export const PayoutPlan = mongoose.model<PlanDoc>('PayoutPlan', PlanSchema, 'payout_plans')

export const MAPPING_BENEFICIARIES = ['Franchisee', 'MF', 'Super MF'] as const
export type PlanMappingDoc = {
  mappingId: string
  vertical: Vertical
  siteCategory: string
  planCode: string
  planVersion: number
  atmId: string
  siteId: string
  beneficiaryType: (typeof MAPPING_BENEFICIARIES)[number]
  beneficiaryId: string
  beneficiaryName: string
  effectiveFrom: string
  effectiveTo: string | null
  status: 'Pending Approval' | 'Active' | 'Rejected'
  source: 'Individual' | 'Bulk' | 'Rule-based'
  rule?: string
  maker: string
  makerName: string
  checker?: string
  checkerName?: string
  remarks?: string
  decidedAt?: Date
  createdAt: Date
}
const MappingSchema = new Schema<PlanMappingDoc>(
  {
    mappingId: { type: String, required: true, unique: true },
    vertical: { type: String, enum: VERTICALS },
    siteCategory: String,
    planCode: { type: String, index: true },
    planVersion: Number,
    atmId: { type: String, index: true },
    siteId: String,
    beneficiaryType: { type: String, enum: MAPPING_BENEFICIARIES },
    beneficiaryId: String,
    beneficiaryName: String,
    effectiveFrom: String,
    effectiveTo: { type: String, default: null },
    status: { type: String, enum: ['Pending Approval', 'Active', 'Rejected'], index: true },
    source: { type: String, enum: ['Individual', 'Bulk', 'Rule-based'] },
    rule: String,
    maker: String,
    makerName: String,
    checker: String,
    checkerName: String,
    remarks: String,
    decidedAt: Date,
  },
  { versionKey: false, timestamps: true },
)
export const PlanMapping = mongoose.model<PlanMappingDoc>('PayoutPlanMapping', MappingSchema, 'payout_plan_mappings')
