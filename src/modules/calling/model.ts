// Calling Module (client UAT 16.12.2026, Operations › Calling Module): one row per call to a franchisee / site for a
// Date of Calling — SPOC, ATM, franchise name and mobile are filled from the Site Master at creation; Call Status,
// Next Calling Date and Call Summary are edited inline, every change kept in the row history (who / when / what).
import mongoose, { Schema } from 'mongoose'
import { HistSchema, type Hist } from '../opsintel/shared.js'

/** Purpose / Topic options in the client's order. */
export const CALL_PURPOSES = [
  'Monthly EOD', 'Counter Slip', 'EOD Reconciliation', 'Pending Documentation', 'Cash Loading (WLA)', 'Settlement / Payout', 'CBR Data Update', 'HAMP Status',
  'Security Deposit', 'Account Mapping', 'KYC / PVC Status', 'Agreement / LOI', 'TDS / GST Compliance', 'Payout Update', 'CBR / Cash Replenishment',
  'Site Activation Status', 'Installation / Equipment', 'Operational Activation', 'Final Status / Closure', 'Documentation Status',
  // client spec 14.11.2026 "Calling Sheet – Remarks Database": appended (existing order kept)
  'Calling For EOD', 'Camera Installation',
] as const
/** master 'callPurposes' (admin-editable; CALL_PURPOSES is the seed) */
export type CallPurpose = string
/** '' = not called yet. */
export const CALL_STATUSES = ['Connected', 'Not Connected'] as const
export type CallStatus = (typeof CALL_STATUSES)[number] | ''
/** Site Type (client spec 14.11.2026): FFM / SF from the Site Master funding, editable; '' = neither (BM / CRA / unknown). */
export const CALL_SITE_TYPES = ['FFM', 'SF'] as const
export type CallSiteType = (typeof CALL_SITE_TYPES)[number] | ''

export type CallingRecordDoc = {
  callId: string
  date: string // Date of Calling (YYYY-MM-DD)
  atmId: string
  siteId: string
  frId: string
  franchiseeName: string
  siteType?: CallSiteType
  spoc: string
  mobile: string
  purpose: CallPurpose
  callStatus: CallStatus
  nextCallingDate: string // '' or YYYY-MM-DD
  callSummary: string
  createdBy: string
  createdByName: string
  updatedByName?: string
  history: Hist[]
  createdAt?: Date
  updatedAt?: Date
}
const CallingSchema = new Schema<CallingRecordDoc>(
  {
    callId: { type: String, required: true, unique: true },
    date: { type: String, required: true, index: true },
    atmId: { type: String, required: true, index: true },
    siteId: String,
    frId: { type: String, index: true },
    franchiseeName: String,
    siteType: { type: String, enum: [...CALL_SITE_TYPES, ''], default: undefined },
    spoc: { type: String, default: '' },
    mobile: { type: String, default: '' },
    purpose: { type: String, required: true },
    callStatus: { type: String, enum: [...CALL_STATUSES, ''], default: '' },
    nextCallingDate: { type: String, default: '', index: true },
    callSummary: { type: String, default: '' },
    createdBy: String,
    createdByName: String,
    updatedByName: String,
    history: [HistSchema],
  },
  { versionKey: false, timestamps: true },
)
CallingSchema.index({ date: 1, atmId: 1, purpose: 1 })
export const CallingRecord = mongoose.model<CallingRecordDoc>('CallingRecord', CallingSchema, 'calling_records')
