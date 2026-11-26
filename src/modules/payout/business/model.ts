import mongoose, { Schema } from 'mongoose'
import type { Trail } from '../common.js'

export const EXPENSE_HEADS = ['Rent', 'Electricity Bill', 'Housekeeping', 'Staff Expenses', 'Partner Share', 'Other Expenses'] as const
export type ExpenseHead = (typeof EXPENSE_HEADS)[number]
export const MANDATORY_HEADS: ExpenseHead[] = ['Rent', 'Electricity Bill', 'Housekeeping', 'Staff Expenses']
const trailSchema = [{ _id: false, at: Date, by: String, byName: String, action: String, note: String }]

/** Site categories of both verticals (§6.2) — the two verticals never share masters. */
export type CategoryDoc = {
  code: string
  vertical: 'Franchise Model' | 'Business Model'
  name: string
  description: string
  businessModel?: string
  applicablePayout?: boolean
  expenseRules: ExpenseHead[]
  partnerShareRule?: string
  effectiveFrom: string
  status: 'Active' | 'Inactive'
  createdBy: string
}
const CategorySchema = new Schema<CategoryDoc>(
  {
    code: { type: String, required: true, unique: true },
    vertical: { type: String, enum: ['Franchise Model', 'Business Model'], required: true },
    name: { type: String, required: true },
    description: String,
    businessModel: String,
    applicablePayout: Boolean,
    expenseRules: [String],
    partnerShareRule: String,
    effectiveFrom: String,
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
    createdBy: String,
  },
  { versionKey: false, timestamps: true },
)
CategorySchema.index({ vertical: 1, name: 1 }, { unique: true })
export const SiteCategory = mongoose.model<CategoryDoc>('PayoutSiteCategory', CategorySchema, 'payout_site_categories')

/** BM site master (§6.3): only MF / Super MF may own BM sites — never a Franchisee. */
export type BmSiteDoc = {
  code: string
  atmId: string
  siteId: string
  category: string
  mfId?: string
  mfName: string
  superMfId?: string
  superMfName: string
  businessModel: string
  effectiveFrom: string
  effectiveTo: string | null
  agreementFileId?: string
  approval: 'Pending' | 'Approved' | 'Rejected'
  status: 'Active' | 'Inactive'
  city: string
  state: string
  maker: string
  checker?: string
  /** Mapping version (1 = as first approved); every approved edit snapshots the previous mapping into `versions`. */
  version: number
  versions: { version: number; snapshot: Record<string, unknown>; replacedAt: Date; replacedBy: string; reason: string }[]
  /** Proposed mapping change (maker) awaiting a checker. */
  pendingChange?: { changes: Record<string, unknown>; reason: string; requestedBy: string; requestedByName: string; requestedAt: Date } | null
  history: Trail[]
}
const BmSiteSchema = new Schema<BmSiteDoc>(
  {
    code: { type: String, required: true, unique: true },
    atmId: { type: String, required: true, index: true },
    siteId: String,
    category: String,
    mfId: String,
    mfName: String,
    superMfId: String,
    superMfName: String,
    businessModel: String,
    effectiveFrom: String,
    effectiveTo: { type: String, default: null },
    agreementFileId: String,
    approval: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Pending' },
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
    city: String,
    state: String,
    maker: String,
    checker: String,
    version: { type: Number, default: 1 },
    versions: { type: [Schema.Types.Mixed] as any, default: [] },
    pendingChange: { type: Schema.Types.Mixed, default: null },
    history: trailSchema,
  },
  { versionKey: false, timestamps: true },
)
export const BmSite = mongoose.model<BmSiteDoc>('PayoutBmSite', BmSiteSchema, 'payout_bm_sites')

/** Payout received for a BM site from the WLA operator (§6.4). */
export type BmPayoutDoc = { payoutId: string; fy: string; month: string; atmId: string; gross: number; rentDeductedAtSource: number; otherSourceDeductions: number; received: number; reference: string; date: string; documentFileId?: string; createdBy: string }
const BmPayoutSchema = new Schema<BmPayoutDoc>(
  {
    payoutId: { type: String, required: true, unique: true },
    fy: String,
    month: { type: String, index: true },
    atmId: { type: String, index: true },
    gross: Number,
    rentDeductedAtSource: Number,
    otherSourceDeductions: Number,
    received: Number,
    reference: String,
    date: String,
    documentFileId: String,
    createdBy: String,
  },
  { versionKey: false, timestamps: true },
)
BmPayoutSchema.index({ atmId: 1, month: 1 }, { unique: true })
export const BmPayout = mongoose.model<BmPayoutDoc>('PayoutBmPayout', BmPayoutSchema, 'payout_bm_payouts')

export const EXPENSE_STATUSES = ['Recorded', 'Approved', 'Partially Paid', 'Paid', 'Rejected'] as const
export type BmExpenseDoc = {
  expenseId: string
  fy: string
  month: string
  atmId: string
  head: ExpenseHead
  amount: number
  paid: number
  billDate: string
  dueDate?: string
  paymentDate?: string
  paymentMode?: string
  vendor?: string
  invoiceNo?: string
  billFileId?: string
  status: (typeof EXPENSE_STATUSES)[number]
  remarks?: string
  maker: string
  checker?: string
  history: Trail[]
}
const BmExpenseSchema = new Schema<BmExpenseDoc>(
  {
    expenseId: { type: String, required: true, unique: true },
    fy: String,
    month: { type: String, index: true },
    atmId: { type: String, index: true },
    head: { type: String, enum: EXPENSE_HEADS },
    amount: Number,
    paid: { type: Number, default: 0 },
    billDate: String,
    dueDate: String,
    paymentDate: String,
    paymentMode: String,
    vendor: String,
    invoiceNo: String,
    billFileId: String,
    status: { type: String, enum: EXPENSE_STATUSES, default: 'Recorded' },
    remarks: String,
    maker: String,
    checker: String,
    history: trailSchema,
  },
  { versionKey: false, timestamps: true },
)
export const BmExpense = mongoose.model<BmExpenseDoc>('PayoutBmExpense', BmExpenseSchema, 'payout_bm_expenses')
