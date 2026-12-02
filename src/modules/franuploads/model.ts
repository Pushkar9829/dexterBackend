import mongoose, { Schema } from 'mongoose'
import { HistSchema, type Hist } from '../opsintel/shared.js'

/**
 * Franchise uploads from the mobile app: Upload Center files (site photos, operations documents, ATM readiness…)
 * and franchise KYC documents (Legal › KYC). The franchise submits, CRM / Operations verify (Approved / Rejected).
 */
export const UPLOAD_KINDS = ['Upload', 'KYC'] as const
export const UPLOAD_STATUSES = ['Pending Verification', 'Approved', 'Rejected'] as const
export type UploadKind = (typeof UPLOAD_KINDS)[number]
export type UploadStatus = (typeof UPLOAD_STATUSES)[number]

export type FranchiseUploadDoc = {
  uploadId: string
  kind: UploadKind
  frId: string
  franchiseName: string
  siteId: string
  atmId: string
  category: string
  title: string
  remarks: string
  docType: string
  docNumber: string
  file: { fileId: string; name: string; size: number; mimeType: string }
  uploadedBy: string
  uploadedByName: string
  uploadedAt: Date
  status: UploadStatus
  reviewedBy?: string
  reviewedByName?: string
  reviewedAt?: Date
  reviewRemark?: string
  history: Hist[]
}

const FranchiseUploadSchema = new Schema<FranchiseUploadDoc>(
  {
    uploadId: { type: String, required: true, unique: true },
    kind: { type: String, enum: UPLOAD_KINDS, required: true },
    frId: { type: String, required: true, index: true },
    franchiseName: { type: String, default: '' },
    siteId: { type: String, default: '' },
    atmId: { type: String, default: '' },
    category: { type: String, required: true },
    title: { type: String, default: '' },
    remarks: { type: String, default: '' },
    docType: { type: String, default: '' },
    docNumber: { type: String, default: '' },
    file: { type: new Schema({ fileId: String, name: String, size: Number, mimeType: String }, { _id: false }), required: true },
    uploadedBy: { type: String, required: true },
    uploadedByName: { type: String, default: '' },
    uploadedAt: { type: Date, required: true },
    status: { type: String, enum: UPLOAD_STATUSES, default: 'Pending Verification', index: true },
    reviewedBy: String,
    reviewedByName: String,
    reviewedAt: Date,
    reviewRemark: String,
    history: { type: [HistSchema], default: [] },
  },
  { versionKey: false },
)
FranchiseUploadSchema.index({ frId: 1, uploadedAt: -1 })

export const FranchiseUpload = mongoose.model<FranchiseUploadDoc>('FranchiseUpload', FranchiseUploadSchema, 'franchise_uploads')
