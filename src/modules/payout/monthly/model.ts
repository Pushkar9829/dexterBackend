import mongoose, { Schema } from 'mongoose'
import type { Trail } from '../common.js'
import type { Deductions, TxnData } from '../plans/calc.js'

const trailSchema = [{ _id: false, at: Date, by: String, byName: String, action: String, note: String }]

export const BATCH_TYPES = ['Manual Payout', 'File-Based Payout', 'Auto Reconciliation'] as const
export type BatchType = (typeof BATCH_TYPES)[number]
export const BATCH_STATUSES = ['Draft', 'Uploaded', 'Validated', 'Pending Approval', 'Approved', 'Released', 'Completed', 'On Hold', 'Rejected'] as const
export type BatchStatus = (typeof BATCH_STATUSES)[number]
export const PRE_APPROVAL: BatchStatus[] = ['Draft', 'Uploaded', 'Validated', 'Pending Approval']
export const RECON_STATUSES = ['Matched', 'Variance Found', 'PDF Only', 'Excel Only', 'Account Mismatch', 'Duplicate', 'Unmapped Site', 'Account Pending', 'Data Pending'] as const
export type ReconStatus = (typeof RECON_STATUSES)[number]
export type FileIssue = { row: number; atmId: string; kind: 'Unmapped Site' | 'Duplicate' | 'Data Pending' | 'Invalid Value'; detail: string }

export type ReleaseRec = { releaseId: string; paymentMode: 'NEFT' | 'RTGS' | 'IMPS'; debitAccount: string; valueDate: string; provider: string; providerRef: string; fileName: string; sha256: string; content: string; count: number; totalPaise: number; lineIds: string[]; heldLines: number; releasedAt: Date; releasedBy: string; releasedByName: string }
export type PayoutBatchDoc = {
  batchId: string
  name: string
  fy: string
  month: string
  type: BatchType
  vertical: 'Franchise Model' | 'Business Model'
  siteCategory?: string
  file?: { fileName: string; fileType: string; sizeBytes: number; sha256: string; rows: number; accepted: number; issues: FileIssue[]; uploadedAt: Date; uploadedBy: string }
  records: number
  gross: number
  tds: number
  net: number
  adjustments: number
  status: BatchStatus
  holdFrom?: BatchStatus
  maker: string
  makerName: string
  submittedBy?: string
  checker?: string
  checkerName?: string
  approvedAt?: Date
  rejectReason?: string
  releases: ReleaseRec[]
  resolutions: { atmId: string; accepted: 'Auto' | 'Manual' | 'File-Based' | 'Custom'; amount: number | null; reason: string; by: string; at: Date }[]
  /** Resolutions that were reopened (kept for the audit trail). */
  reopenedResolutions: { atmId: string; accepted: string; amount: number | null; reason: string; by: string; at: Date; reopenedBy: string; reopenedAt: Date; reopenReason: string }[]
  trail: Trail[]
  createdAt: Date
  updatedAt: Date
}
const BatchSchema = new Schema<PayoutBatchDoc>(
  {
    batchId: { type: String, required: true, unique: true },
    name: { type: String, required: true, unique: true, uppercase: true, trim: true },
    fy: String,
    month: { type: String, index: true },
    type: { type: String, enum: BATCH_TYPES },
    vertical: { type: String, enum: ['Franchise Model', 'Business Model'] },
    siteCategory: String,
    file: { type: Schema.Types.Mixed },
    records: { type: Number, default: 0 },
    gross: { type: Number, default: 0 },
    tds: { type: Number, default: 0 },
    net: { type: Number, default: 0 },
    adjustments: { type: Number, default: 0 },
    status: { type: String, enum: BATCH_STATUSES, default: 'Draft', index: true },
    holdFrom: String,
    maker: String,
    makerName: String,
    submittedBy: String,
    checker: String,
    checkerName: String,
    approvedAt: Date,
    rejectReason: String,
    releases: { type: [Schema.Types.Mixed] as any, default: [] },
    resolutions: [{ _id: false, atmId: String, accepted: String, amount: { type: Number, default: null }, reason: String, by: String, at: Date }],
    reopenedResolutions: [{ _id: false, atmId: String, accepted: String, amount: { type: Number, default: null }, reason: String, by: String, at: Date, reopenedBy: String, reopenedAt: Date, reopenReason: String }],
    trail: trailSchema,
  },
  { versionKey: false, timestamps: true },
)
export const PayoutBatch = mongoose.model<PayoutBatchDoc>('PayoutBatch', BatchSchema, 'payout_batches')

export type Adjustment = { adjId: string; kind: 'Adjustment' | 'Reversal'; before: number; after: number; delta: number; reason: string; by: string; byName: string; at: Date; status?: 'Pending' | 'Approved' | 'Rejected'; decidedBy?: string; decidedByName?: string; decidedAt?: Date; decisionRemark?: string }
export type PayoutLineDoc = {
  lineId: string
  batchId: string
  source: 'Manual' | 'File-Based' | 'Auto'
  month: string
  vertical: 'Franchise Model' | 'Business Model'
  row?: number
  atmId: string
  siteId: string
  frId: string
  frName: string
  mfName: string
  smfName: string
  city: string
  state: string
  model: string
  planCode?: string
  planVersion?: number
  planSource?: string
  txn: TxnData
  ded: Deductions
  taxPct: number
  gross: number
  mfRevenue: number
  tlBase: number
  netFranchisee: number
  withoutTds: number
  taxAmt: number
  net: number
  pan?: string
  fileAccountNo?: string
  flags: ReconStatus[]
  adjustments: Adjustment[]
  adjTotal: number
  pay: 'Ready' | 'Released' | 'Failed' | 'On Hold'
  holdReason?: string
  /** Manual line-level hold before release (release skips the line until a checker lifts it). */
  manualHold?: { reason: string; by: string; byName: string; at: Date } | null
  utrStatus: 'Pending' | 'Paid' | 'Reconciled'
  utr?: string
  paidDate?: string
  failReason?: string
  /** Who reported the failure: the bank (provider sync / signed webhook), a payout user (Manual) or Manual + second-user confirmation. */
  failSource?: 'Provider' | 'Manual' | 'Confirmed'
  failMarkedBy?: string
  /** Current bank attempt (1-based) and the provider payout id of that attempt; older attempts' callbacks are ignored. */
  attempt?: number
  providerPayoutId?: string
  attempts?: { attempt: number; releaseRef: string; providerPayoutId?: string; at: Date }[]
  payAccount?: { holder: string; bank?: string; accountNo: string; ifsc: string; source: string }
  remarks?: string
}
const n0 = { type: Number, default: 0 }
const LineSchema = new Schema<PayoutLineDoc>(
  {
    lineId: { type: String, required: true, unique: true },
    batchId: { type: String, required: true, index: true },
    source: { type: String, enum: ['Manual', 'File-Based', 'Auto'] },
    month: { type: String, index: true },
    vertical: String,
    row: Number,
    atmId: { type: String, index: true },
    siteId: String,
    frId: { type: String, index: true },
    frName: String,
    mfName: String,
    smfName: String,
    city: String,
    state: String,
    model: String,
    planCode: String,
    planVersion: Number,
    planSource: String,
    txn: { _id: false, cash: n0, nonCash: n0, postCash: n0, postNonCash: n0, deposit: n0 },
    ded: { _id: false, fixedFee: n0, negativeFixedFee: n0, iciciSr: n0, ntPenalty: n0, alf: n0, recovery: n0, waiver: n0, additionalRecovery: n0, credit: n0 },
    taxPct: Number,
    gross: Number,
    mfRevenue: Number,
    tlBase: Number,
    netFranchisee: Number,
    withoutTds: Number,
    taxAmt: Number,
    net: Number,
    pan: String,
    fileAccountNo: String,
    flags: [String],
    adjustments: [{ _id: false, adjId: String, kind: String, before: Number, after: Number, delta: Number, reason: String, by: String, byName: String, at: Date, status: String, decidedBy: String, decidedByName: String, decidedAt: Date, decisionRemark: String }],
    adjTotal: n0,
    pay: { type: String, enum: ['Ready', 'Released', 'Failed', 'On Hold'], default: 'Ready' },
    holdReason: String,
    manualHold: { type: Schema.Types.Mixed, default: null },
    utrStatus: { type: String, enum: ['Pending', 'Paid', 'Reconciled'], default: 'Pending' },
    utr: String,
    paidDate: String,
    failReason: String,
    failSource: { type: String, enum: ['Provider', 'Manual', 'Confirmed'] },
    failMarkedBy: String,
    attempt: Number,
    providerPayoutId: String,
    attempts: [{ _id: false, attempt: Number, releaseRef: String, providerPayoutId: String, at: Date }],
    payAccount: { type: Schema.Types.Mixed },
    remarks: String,
  },
  { versionKey: false, timestamps: true },
)
LineSchema.index({ batchId: 1, atmId: 1 })
export const PayoutLine = mongoose.model<PayoutLineDoc>('PayoutLine', LineSchema, 'payout_lines')
export const effNet = (l: Pick<PayoutLineDoc, 'net' | 'adjTotal'>) => l.net + (l.adjTotal ?? 0)

/** Processed bank-webhook event ids (replay / re-delivery de-duplication); expire after 30 days. */
export type BankWebhookEventDoc = { eventId: string; provider: string; at: Date }
const BankWebhookEventSchema = new Schema<BankWebhookEventDoc>({ eventId: { type: String, required: true, unique: true }, provider: String, at: { type: Date, default: () => new Date() } }, { versionKey: false })
BankWebhookEventSchema.index({ at: 1 }, { expireAfterSeconds: 30 * 86_400 })
export const BankWebhookEvent = mongoose.model<BankWebhookEventDoc>('BankWebhookEvent', BankWebhookEventSchema, 'bank_webhook_events')
