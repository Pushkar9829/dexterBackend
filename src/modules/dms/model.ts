// DMS Database (client UAT 16.12.2026, "DMS database – Operation only in admin & Super admin editable"): one row per
// ATM per Trans Date with the 11 columns of the "FFMODEL – Franchisee ATM Report for the Month" e-mail. All amounts are
// paise (integers); Customer Dispute and Recon Switch Issue may be negative. Rows are soft-deleted (with a reason) so the
// history (who / when / from → to) is never lost; ATM + Trans Date is unique (upload upserts on it).
//
// Report month: the client's sample report "for the Month of December2026" lists Trans Date 2026-11-30 (indent issued
// 2026-12-01): a Trans Date runs 11:00 PM → 11:00 PM, so it belongs to the month of the NEXT calendar day
// (reportMonth = month of transDate + 1). The month filter, the monthly summary, the e-mail, the franchise app and the
// Monthly EOD prefill all use reportMonth; the date range filter uses the Trans Date itself.
import mongoose, { Schema } from 'mongoose'
import { HistSchema, type Hist } from '../opsintel/shared.js'

/** Money columns (paise) in the client's column order. */
export const DMS_MONEY = ['dispensePaise', 'icdPaise', 'reconSwitchPaise', 'disputePaise', 'refundPaise', 'indentIssuedPaise', 'indentWithdrawnPaise', 'cashBalancePaise'] as const
export type DmsMoneyKey = (typeof DMS_MONEY)[number]
/** Money columns that may be negative (Customer Dispute in the sample; Recon Switch Issue adjustments). */
export const DMS_SIGNED: readonly DmsMoneyKey[] = ['disputePaise', 'reconSwitchPaise']

export type DmsRowDoc = {
  dmsId: string
  atmId: string
  siteId: string
  frId: string
  siteType: string // Site Master funding model at the time of the last write (FFM / SF / BM / CRA)
  transDate: string // YYYY-MM-DD
  reportMonth: string // YYYY-MM (month of transDate + 1 day)
  indentIssuedDate: string // '' or YYYY-MM-DD
  deleted: boolean
  deletedAt?: Date
  deletedByName?: string
  deleteReason?: string
  source: 'Manual' | 'Upload'
  createdBy?: string
  createdByName?: string
  updatedByName?: string
  history: Hist[]
  createdAt?: Date
  updatedAt?: Date
} & Record<DmsMoneyKey, number>

const DmsSchema = new Schema<DmsRowDoc>(
  {
    dmsId: { type: String, required: true, unique: true },
    atmId: { type: String, required: true, index: true },
    siteId: String,
    frId: { type: String, index: true },
    siteType: String,
    transDate: { type: String, required: true, index: true },
    reportMonth: { type: String, required: true, index: true },
    indentIssuedDate: { type: String, default: '' },
    ...Object.fromEntries(DMS_MONEY.map((k) => [k, { type: Number, default: 0 }])),
    deleted: { type: Boolean, default: false, index: true },
    deletedAt: Date,
    deletedByName: String,
    deleteReason: String,
    source: { type: String, enum: ['Manual', 'Upload'], default: 'Manual' },
    createdBy: String,
    createdByName: String,
    updatedByName: String,
    history: [HistSchema],
  },
  { versionKey: false, timestamps: true },
)
DmsSchema.index({ atmId: 1, transDate: 1 }, { unique: true })
DmsSchema.index({ reportMonth: 1, atmId: 1 })
export const DmsRow = mongoose.model<DmsRowDoc>('DmsRow', DmsSchema, 'dms_rows')

// ── "Franchisee ATM Report" e-mail status, one per ATM and report month ──
export const DMS_MAIL_STATUSES = ['Pending', 'Sent', 'Failed'] as const
export type DmsMailStatus = (typeof DMS_MAIL_STATUSES)[number]
export type DmsMailDoc = {
  mailKey: string // `${atmId}|${month}`
  atmId: string
  month: string
  siteId: string
  frId: string
  status: DmsMailStatus
  emailId?: string
  to: string[]
  subject: string
  rows: number
  error?: string
  sentAt?: Date
  sentBy?: string
  sentByName?: string
  attempts: number
  log: { at: Date; by: string; emailId?: string; status: string; to: string[] }[]
}
const DmsMailSchema = new Schema<DmsMailDoc>(
  {
    mailKey: { type: String, required: true, unique: true },
    atmId: { type: String, required: true, index: true },
    month: { type: String, required: true, index: true },
    siteId: String,
    frId: String,
    status: { type: String, enum: DMS_MAIL_STATUSES, default: 'Pending' },
    emailId: String,
    to: [String],
    subject: String,
    rows: Number,
    error: String,
    sentAt: Date,
    sentBy: String,
    sentByName: String,
    attempts: { type: Number, default: 0 },
    log: [{ _id: false, at: Date, by: String, emailId: String, status: String, to: [String] }],
  },
  { versionKey: false, timestamps: true },
)
export const DmsMail = mongoose.model<DmsMailDoc>('DmsMail', DmsMailSchema, 'dms_report_mails')
