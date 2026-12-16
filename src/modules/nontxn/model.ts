// Non-Transaction Sites & Penalty (client spec "Final Draft for Web CRM – 14.11.2026"). Three stores:
//  · non_txn_sites       — one row per ATM per day whose submitted Daily TXN count is 0 (unique ATM + date). Days with no
//                          Daily TXN data are NOT zero-transaction days and never get a row.
//  · nontxn_penalties    — one penalty record per ATM per month aggregating that month's Non-TXN days (unique ATM + month).
//  · nontxn_settings     — the per-day penalty rate used to pre-fill the amount (days × rate), managed by Penalty Control.
// Definitions (shown on the pages):
//  · Consecutive Non-TXN days = length of the run of back-to-back calendar days with a Non-TXN row that ends on this date
//    (the run may start in the previous month).
//  · Non-TXN days in month   = Non-TXN rows of this ATM from the 1st of the month up to and including this date.
//  · Penalty No. of Days     = all Non-TXN rows of the ATM in the month (or the No. of Days given by a historical import,
//                              whichever is larger).
import mongoose, { Schema } from 'mongoose'
import { HistSchema, type Hist } from '../opsintel/shared.js'

export const NON_TXN_SOURCES = ['Auto', 'Import'] as const
export type NonTxnSource = (typeof NON_TXN_SOURCES)[number]
export const PENALTY_STATUSES = ['Pending', 'Approved', 'Rejected'] as const
export type PenaltyStatus = (typeof PENALTY_STATUSES)[number]

/** A complaint docket linked to a Non-TXN day (complaint open on that date for that ATM). */
export type LinkedDocket = { docket: string; complaintId: string; status: string; openedOn: string; closedOn: string; reason: string; closure: string; remarks: string }
const DocketSchema = new Schema<LinkedDocket>({ docket: String, complaintId: String, status: String, openedOn: String, closedOn: String, reason: String, closure: String, remarks: String }, { _id: false })

export type NonTxnRowDoc = {
  rowId: string
  date: string // YYYY-MM-DD
  month: string // YYYY-MM
  atmId: string
  siteId: string
  frId: string
  franchiseeName: string
  city: string
  state: string
  txnCount: number
  txnId?: string // the Daily TXN record (absent for historical imports without daily data)
  source: NonTxnSource
  consecutiveDays: number
  monthDays: number
  dockets: LinkedDocket[]
  /** Docket numbers given in a historical import (kept beside the auto-linked ones). */
  importedDockets: string[]
  importRemark?: string
  note?: string // manual remark (Penalty Process)
  penaltyId?: string
  importBatch?: string
  history: Hist[]
  createdAt?: Date
  updatedAt?: Date
}
const NonTxnSchema = new Schema<NonTxnRowDoc>(
  {
    rowId: { type: String, required: true, unique: true },
    date: { type: String, required: true, index: true },
    month: { type: String, required: true, index: true },
    atmId: { type: String, required: true },
    siteId: String,
    frId: { type: String, index: true },
    franchiseeName: String,
    city: String,
    state: String,
    txnCount: { type: Number, default: 0 },
    txnId: String,
    source: { type: String, enum: NON_TXN_SOURCES, default: 'Auto' },
    consecutiveDays: { type: Number, default: 1 },
    monthDays: { type: Number, default: 1 },
    dockets: { type: [DocketSchema], default: [] },
    importedDockets: { type: [String], default: [] },
    importRemark: String,
    note: String,
    penaltyId: String,
    importBatch: String,
    history: [HistSchema],
  },
  { versionKey: false, timestamps: true },
)
NonTxnSchema.index({ atmId: 1, date: 1 }, { unique: true })
NonTxnSchema.index({ atmId: 1, month: 1 })
export const NonTxnRow = mongoose.model<NonTxnRowDoc>('NonTxnRow', NonTxnSchema, 'non_txn_sites')

export type PenaltyReview = { at: Date; by: string; byName: string; note: string }
export type PenaltyDoc = {
  penaltyId: string
  month: string
  atmId: string
  siteId: string
  frId: string
  franchiseeName: string
  city: string
  state: string
  days: number
  dates: string[]
  dockets: string[]
  autoRemark: string
  /** Historical import: No. of Days / dockets given in the sheet. */
  importedDays?: number
  importedDockets: string[]
  amountPaise?: number | null
  amountBy?: string
  amountByName?: string
  amountAt?: Date
  remarks: string
  status: PenaltyStatus
  decidedBy?: string
  decidedByName?: string
  decidedAt?: Date
  decisionNote?: string
  reviews: PenaltyReview[]
  source: NonTxnSource
  history: Hist[]
  createdAt?: Date
  updatedAt?: Date
}
const PenaltySchema = new Schema<PenaltyDoc>(
  {
    penaltyId: { type: String, required: true, unique: true },
    month: { type: String, required: true, index: true },
    atmId: { type: String, required: true },
    siteId: String,
    frId: { type: String, index: true },
    franchiseeName: String,
    city: String,
    state: String,
    days: { type: Number, default: 0 },
    dates: { type: [String], default: [] },
    dockets: { type: [String], default: [] },
    autoRemark: { type: String, default: '' },
    importedDays: Number,
    importedDockets: { type: [String], default: [] },
    amountPaise: { type: Number, default: null, min: 0 },
    amountBy: String,
    amountByName: String,
    amountAt: Date,
    remarks: { type: String, default: '' },
    status: { type: String, enum: PENALTY_STATUSES, default: 'Pending', index: true },
    decidedBy: String,
    decidedByName: String,
    decidedAt: Date,
    decisionNote: String,
    reviews: [{ _id: false, at: Date, by: String, byName: String, note: String }],
    source: { type: String, enum: NON_TXN_SOURCES, default: 'Auto' },
    history: [HistSchema],
  },
  { versionKey: false, timestamps: true },
)
PenaltySchema.index({ atmId: 1, month: 1 }, { unique: true })
export const Penalty = mongoose.model<PenaltyDoc>('NonTxnPenalty', PenaltySchema, 'nontxn_penalties')

export type NonTxnSettingsDoc = { _id: string; ratePaisePerDay: number; updatedBy?: string; updatedByName?: string; updatedAt?: Date; history: Hist[] }
const SettingsSchema = new Schema<NonTxnSettingsDoc>(
  { _id: String, ratePaisePerDay: { type: Number, default: 0, min: 0 }, updatedBy: String, updatedByName: String, updatedAt: Date, history: [HistSchema] },
  { versionKey: false },
)
export const NonTxnSettings = mongoose.model<NonTxnSettingsDoc>('NonTxnSettings', SettingsSchema, 'nontxn_settings')
