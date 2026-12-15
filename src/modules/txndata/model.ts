import mongoose, { Schema } from 'mongoose'
import { HistSchema, VersionSchema, type FundingModel, type Hist, type VersionEntry } from '../opsintel/shared.js'

export const TXN_VERIFICATION = ['Pending Verification', 'Verified', 'Returned for Correction'] as const
export type TxnVerification = (typeof TXN_VERIFICATION)[number]

/** One ATM-day of transaction data (Operations spec §8). Amount = cash withdrawal amount in paise. */
export type TxnRecordDoc = {
  txnId: string
  siteId: string
  atmId: string
  frId: string
  franchiseName: string
  funding: FundingModel
  txnDate: string // YYYY-MM-DD
  month: string // YYYY-MM
  txnCount: number
  withdrawalCount: number
  depositCount: number
  nonFinancialCount: number
  amountPaise: number
  /** client 13.12.2026: the rest of Sumit's 11 TXN particulars (paise, optional) */
  depositAmountPaise?: number
  issuedIndentPaise?: number
  revisedIndentPaise?: number
  withdrawalAmountPaise?: number
  loadedAmountPaise?: number
  /**
   * client UAT 15.12.2026: card / UPI breakdown entered by the franchise (mobile app) or a CRM Executive. When present,
   * the totals above are computed from it server-side: withdrawalCount = card + UPI cash count, depositCount = card + UPI
   * deposit count, amountPaise = card + UPI dispensed, depositAmountPaise = card + UPI deposit amount,
   * txnCount = withdrawals + deposits + non-cash. Older records keep only the totals (breakdown absent).
   */
  cardWithdrawalCount?: number
  cardWithdrawalAmountPaise?: number
  cardDepositCount?: number
  cardDepositAmountPaise?: number
  upiWithdrawalCount?: number
  upiWithdrawalAmountPaise?: number
  upiDepositCount?: number
  upiDepositAmountPaise?: number
  sourceRef: string
  importBatch?: string
  entryMode: 'Manual' | 'Import'
  verification: TxnVerification
  verifiedBy?: string
  verifiedByName?: string
  verifiedAt?: Date
  returnReason?: string
  createdBy: string
  createdByName: string
  lastEditedBy?: string
  version: number
  versions: VersionEntry[]
  history: Hist[]
  createdAt: Date
  updatedAt: Date
}

const TxnSchema = new Schema<TxnRecordDoc>(
  {
    txnId: { type: String, required: true, unique: true },
    siteId: { type: String, required: true, index: true },
    atmId: { type: String, required: true },
    frId: { type: String, required: true, index: true },
    franchiseName: String,
    funding: String,
    txnDate: { type: String, required: true },
    month: { type: String, required: true, index: true },
    txnCount: { type: Number, required: true, min: 0 },
    withdrawalCount: { type: Number, default: 0, min: 0 },
    depositCount: { type: Number, default: 0, min: 0 },
    nonFinancialCount: { type: Number, default: 0, min: 0 },
    amountPaise: { type: Number, required: true, min: 0, validate: Number.isInteger },
    depositAmountPaise: { type: Number, min: 0 },
    issuedIndentPaise: { type: Number, min: 0 },
    revisedIndentPaise: { type: Number, min: 0 },
    withdrawalAmountPaise: { type: Number, min: 0 },
    loadedAmountPaise: { type: Number, min: 0 },
    cardWithdrawalCount: { type: Number, min: 0 },
    cardWithdrawalAmountPaise: { type: Number, min: 0 },
    cardDepositCount: { type: Number, min: 0 },
    cardDepositAmountPaise: { type: Number, min: 0 },
    upiWithdrawalCount: { type: Number, min: 0 },
    upiWithdrawalAmountPaise: { type: Number, min: 0 },
    upiDepositCount: { type: Number, min: 0 },
    upiDepositAmountPaise: { type: Number, min: 0 },
    sourceRef: String,
    importBatch: { type: String, index: true },
    entryMode: { type: String, enum: ['Manual', 'Import'] },
    verification: { type: String, enum: TXN_VERIFICATION, default: 'Pending Verification', index: true },
    verifiedBy: String,
    verifiedByName: String,
    verifiedAt: Date,
    returnReason: String,
    createdBy: String,
    createdByName: String,
    lastEditedBy: String,
    version: { type: Number, default: 1 },
    versions: [VersionSchema],
    history: [HistSchema],
  },
  { versionKey: false, timestamps: true },
)
TxnSchema.index({ atmId: 1, txnDate: 1 }, { unique: true })
TxnSchema.index({ txnDate: -1 })
export const TxnRecord = mongoose.model<TxnRecordDoc>('TxnRecord', TxnSchema, 'txn_records')

export type ImportBatchDoc = { batchId: string; fileName: string; at: Date; by: string; byName: string; total: number; accepted: number; rejected: number; rowErrors: { line: number; messages: string[] }[] }
const BatchSchema = new Schema<ImportBatchDoc>(
  { batchId: { type: String, required: true, unique: true }, fileName: String, at: Date, by: String, byName: String, total: Number, accepted: Number, rejected: Number, rowErrors: [{ _id: false, line: Number, messages: [String] }] },
  { versionKey: false },
)
export const TxnImportBatch = mongoose.model<ImportBatchDoc>('TxnImportBatch', BatchSchema, 'txn_import_batches')
