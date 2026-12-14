import mongoose, { Schema } from 'mongoose'
import { HistSchema, type Hist } from '../opsintel/shared.js'
import type { OcrSnapshot } from '../wla/model.js'

export const TDS_DOC_TYPES = ['TDS Certificate (Form 16A)', 'TDS Deduction Letter', 'TDS Statement Summary'] as const
export const TDS_PERIODS = ['Q1 (Apr–Jun)', 'Q2 (Jul–Sep)', 'Q3 (Oct–Dec)', 'Q4 (Jan–Mar)', 'Annual'] as const
export const TDS_STATUSES = ['Active', 'Superseded', 'Withdrawn'] as const
/** "Action Taken" options of the source TDS letters register (Sumit 8d8afe2). */
export const TDS_ACTIONS = ['Verified', 'Send Reminder', 'Review', 'Follow Up'] as const
export type TdsAccess = { at: Date; by: string; action: 'View' | 'Download'; channel: 'Mobile App' | 'Web'; frId?: string }

/** TDS Document Master (Operations spec §7). Visible only to the mapped franchise; every access is logged. */
export type TdsDocDoc = {
  tdsId: string
  frId: string
  franchiseName: string
  fy: string
  period: (typeof TDS_PERIODS)[number]
  /** client 14.12.2026: the letter's month (YYYY-MM); FY and quarter are derived from it. Older letters have none. */
  month?: string
  docType: (typeof TDS_DOC_TYPES)[number]
  tdsAmountPaise?: number
  file: { fileId: string; name: string; size: number; mimeType: string }
  checks: { label: string; ok: boolean; note?: string }[]
  ocr?: OcrSnapshot
  uploadedBy: string
  uploadedByName: string
  uploaderRole: string
  uploadedAt: Date
  status: (typeof TDS_STATUSES)[number]
  version: number
  replaces?: string
  supersededBy?: string
  remarks?: string
  /** Sumit 8d8afe2 TDS letters register columns: Hitachi Code, CL Date, Action Taken. */
  hitachiCode?: string
  /** client 13.12.2026: the ATM the letter was uploaded for (Sumit's TDS list is per ATM) */
  atmId?: string
  siteId?: string
  clDate?: string
  actionTaken?: (typeof TDS_ACTIONS)[number]
  withdrawnReason?: string
  reviewedBy?: string
  reviewedByName?: string
  reviewedAt?: Date
  reviewNote?: string
  history: Hist[]
  access: TdsAccess[]
}

const TdsSchema = new Schema<TdsDocDoc>(
  {
    tdsId: { type: String, required: true, unique: true },
    frId: { type: String, required: true, index: true },
    franchiseName: String,
    fy: { type: String, required: true, index: true },
    period: { type: String, enum: TDS_PERIODS },
    month: { type: String, index: true },
    docType: { type: String, enum: TDS_DOC_TYPES },
    tdsAmountPaise: { type: Number, min: 0 },
    file: { fileId: String, name: String, size: Number, mimeType: String },
    checks: [{ _id: false, label: String, ok: Boolean, note: String }],
    ocr: new Schema({ provider: String, fields: Schema.Types.Mixed, confidence: Number, confirmedBy: String, confirmedAt: Date, mismatches: [String] }, { _id: false }),
    uploadedBy: String,
    uploadedByName: String,
    uploaderRole: String,
    uploadedAt: Date,
    status: { type: String, enum: TDS_STATUSES, default: 'Active', index: true },
    version: { type: Number, default: 1 },
    replaces: String,
    supersededBy: String,
    remarks: String,
    hitachiCode: { type: String, index: true },
    atmId: { type: String, index: true },
    siteId: String,
    clDate: String,
    actionTaken: { type: String, enum: TDS_ACTIONS },
    withdrawnReason: String,
    reviewedBy: String,
    reviewedByName: String,
    reviewedAt: Date,
    reviewNote: String,
    history: [HistSchema],
    access: [{ _id: false, at: Date, by: String, action: String, channel: String, frId: String }],
  },
  { versionKey: false, timestamps: true },
)
export const TdsDoc = mongoose.model<TdsDocDoc>('TdsDoc', TdsSchema, 'tds_documents')
