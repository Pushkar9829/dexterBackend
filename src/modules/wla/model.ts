import mongoose, { Schema } from 'mongoose'
import { HistSchema, type Hist } from '../opsintel/shared.js'

/** "Action Taken" options of the source WLA statement register (Sumit 8d8afe2). */
export const WLA_ACTIONS = ['Verified', 'Send Reminder', 'Review', 'Follow Up'] as const
export const WLA_STATUSES = ['Pending Verification', 'Accepted', 'Returned', 'Rejected', 'Replaced', 'Processed', 'Withdrawn'] as const
/** Statuses from which the uploader may still withdraw (anything not yet processed / closed). */
export const WLA_WITHDRAWABLE: WlaStatus[] = ['Pending Verification', 'Returned', 'Accepted']
export type WlaStatus = (typeof WLA_STATUSES)[number]
export type WlaCheck = { key: string; label: string; ok: boolean; note?: string }
export type WlaReview = { readable: boolean; accountVisible: boolean; periodVisible: boolean; chequeVisible: boolean; documentCorrect: boolean }
export const REVIEW_KEYS = ['readable', 'accountVisible', 'periodVisible', 'chequeVisible', 'documentCorrect'] as const
export type OcrSnapshot = { provider: string; fields: Record<string, string>; confidence: number; confirmedBy: string; confirmedAt: Date; mismatches: string[] }

/** WLA Statement Master (Operations spec §6). Franchise uploads → CRM verifies → Finance processes. */
export type WlaStatementDoc = {
  wlaId: string
  version: number
  rootId: string
  replaces?: string
  replacedBy?: string
  frId: string
  franchiseName: string
  siteId: string
  atmId: string
  wlaAccount: string
  bank: string
  period: string
  periodFrom: string
  periodTo: string
  file: { fileId: string; name: string; size: number; mimeType: string }
  passwordProtected: boolean
  readable: boolean
  checks: WlaCheck[]
  ocr?: OcrSnapshot
  channel: 'Mobile App' | 'Web (on behalf)'
  uploadedBy: string
  uploadedByName: string
  uploadedAt: Date
  status: WlaStatus
  remarks?: string
  /** Sumit 8d8afe2 WLA statement register columns: Hitachi Code, CL Date, Action Taken. */
  hitachiCode?: string
  clDate?: string
  actionTaken?: (typeof WLA_ACTIONS)[number]
  review?: WlaReview
  reason?: string
  verifiedBy?: string
  verifiedByName?: string
  verifiedAt?: Date
  processedBy?: string
  processedByName?: string
  processedAt?: Date
  processNote?: string
  withdrawnBy?: string
  withdrawnByName?: string
  withdrawnAt?: Date
  withdrawReason?: string
  history: Hist[]
  access: { at: Date; by: string; action: 'View' | 'Download' | 'Withdraw' }[]
}

const WlaSchema = new Schema<WlaStatementDoc>(
  {
    wlaId: { type: String, required: true, unique: true },
    version: { type: Number, default: 1 },
    rootId: { type: String, index: true },
    replaces: String,
    replacedBy: String,
    frId: { type: String, required: true, index: true },
    franchiseName: String,
    siteId: { type: String, required: true, index: true },
    atmId: { type: String, required: true },
    wlaAccount: String,
    bank: String,
    period: { type: String, required: true, index: true },
    periodFrom: String,
    periodTo: String,
    file: { fileId: String, name: String, size: Number, mimeType: String },
    passwordProtected: Boolean,
    readable: Boolean,
    checks: [{ _id: false, key: String, label: String, ok: Boolean, note: String }],
    ocr: new Schema({ provider: String, fields: Schema.Types.Mixed, confidence: Number, confirmedBy: String, confirmedAt: Date, mismatches: [String] }, { _id: false }),
    channel: { type: String, enum: ['Mobile App', 'Web (on behalf)'] },
    uploadedBy: String,
    uploadedByName: String,
    uploadedAt: Date,
    status: { type: String, enum: WLA_STATUSES, default: 'Pending Verification', index: true },
    remarks: String,
    review: new Schema({ readable: Boolean, accountVisible: Boolean, periodVisible: Boolean, chequeVisible: Boolean, documentCorrect: Boolean }, { _id: false }),
    reason: String,
    hitachiCode: { type: String, index: true },
    clDate: String,
    actionTaken: { type: String, enum: WLA_ACTIONS },
    verifiedBy: String,
    verifiedByName: String,
    verifiedAt: Date,
    processedBy: String,
    processedByName: String,
    processedAt: Date,
    processNote: String,
    withdrawnBy: String,
    withdrawnByName: String,
    withdrawnAt: Date,
    withdrawReason: String,
    history: [HistSchema],
    access: [{ _id: false, at: Date, by: String, action: String }],
  },
  { versionKey: false, timestamps: true },
)
export const WlaStatement = mongoose.model<WlaStatementDoc>('WlaStatement', WlaSchema, 'wla_statements')
