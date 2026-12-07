import mongoose, { Schema } from 'mongoose'

/**
 * Apna app user registrations (Franchise › Apna app; frontend data/apnaAppStore.ts ApnaAppRegistration).
 * One row per site / ATM: site, franchise and master franchise contacts plus the Apna app login.
 * The login password is write-only: only a bcrypt hash is kept, it is never returned or exported.
 */
export type ApnaAppDoc = {
  appId: string
  sn: string
  siteLoiNumber: string
  atmId: string
  location: string
  franchiseName: string
  franchiseContact: string
  franchiseEmail: string
  masterFranchise: string
  masterContact: string
  masterEmail: string
  userId: string
  /** UAT 07.12.2026 p20: whether the login was shared with the franchise, and a remark. */
  sharedStatus: 'Shared' | 'Not shared'
  remark: string
  passwordHash: string
  passwordSetAt: Date
  passwordSetBy: string
  createdBy: string
  updatedBy: string
  createdAt: Date
  updatedAt: Date
}

const ApnaAppSchema = new Schema<ApnaAppDoc>(
  {
    appId: { type: String, required: true, unique: true },
    sn: { type: String, required: true, unique: true },
    siteLoiNumber: { type: String, required: true, index: true },
    atmId: { type: String, required: true, index: true },
    location: { type: String, required: true },
    franchiseName: { type: String, required: true, index: true },
    franchiseContact: { type: String, required: true },
    franchiseEmail: { type: String, default: '' },
    masterFranchise: { type: String, default: '', index: true },
    masterContact: { type: String, default: '' },
    masterEmail: { type: String, default: '' },
    userId: { type: String, required: true },
    sharedStatus: { type: String, enum: ['Shared', 'Not shared'], default: 'Not shared' },
    remark: { type: String, default: '' },
    passwordHash: { type: String, required: true },
    passwordSetAt: { type: Date, required: true },
    passwordSetBy: { type: String, default: '' },
    createdBy: { type: String, default: '' },
    updatedBy: { type: String, default: '' },
  },
  { versionKey: false, timestamps: true },
)

export const ApnaApp = mongoose.model<ApnaAppDoc>('ApnaApp', ApnaAppSchema, 'apna_app_registrations')
