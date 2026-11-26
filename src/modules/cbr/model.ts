import mongoose, { Schema } from 'mongoose'
import { cashRecordSchema, DENOS, type CashRecordDoc } from './schema.js'

/** CBR Master — Full Funding sites only (separate collection from the Cash Loading Master). */
export const CbrRecord = mongoose.model<CashRecordDoc>('CbrRecord', cashRecordSchema(), 'cbr_records')

// ── Daily denomination-wise CBR (single source of truth for consolidated / summary views) ──
export const GROUP_KEYS = ['opening', 'dispensed', 'purge', 'overage', 'shortage', 'physical', 'replenishment', 'closing', 'switch'] as const
export type GroupKey = (typeof GROUP_KEYS)[number]
export const GROUP_LABELS: Record<GroupKey, string> = {
  opening: 'Opening Balance', dispensed: 'Cash Dispensed', purge: 'Cash in Purge Bin', overage: 'Overage', shortage: 'Shortage',
  physical: 'Physical Cash in ATM before Replenishment', replenishment: 'Cash Replenishment', closing: 'Closing Balance', switch: 'Switch Counter',
}
/** Note counts per DENOS entry (null = blank cell). */
export type Qty = (number | null)[]
export const qtyPaise = (q: Qty | undefined) => (q ?? []).reduce<number>((s, n, i) => s + (n ?? 0) * (DENOS[i] ?? 0) * 100, 0)

export type CbrDailyDoc = {
  dailyId: string // <siteId>-<yyyymmdd>
  siteId: string
  atmId: string
  frId: string
  date: string
  cra: string
  mfName: string
  bank: string
  atmLocation: string
  indentNo: string
  eodTime: string
  remarks: string
  groups: Record<GroupKey, Qty>
  fileId?: string
  uploadedBy: string
  uploadedByName: string
  updatedBy?: string
  /** Who last entered the row: a franchise user (self-service) or staff. Franchise users cannot overwrite staff rows. */
  source?: 'Franchise' | 'Staff'
  /** Changes after the row was locked (age / approved CBR): reason + previous values. */
  corrections?: { at: Date; by: string; byName: string; reason: string; before: Record<string, unknown> }[]
  createdAt: Date
  updatedAt: Date
}
const CbrDailySchema = new Schema<CbrDailyDoc>(
  {
    dailyId: { type: String, required: true, unique: true },
    siteId: { type: String, required: true, index: true },
    atmId: { type: String, required: true, index: true },
    frId: { type: String, required: true, index: true },
    date: { type: String, required: true, index: true },
    cra: String,
    mfName: String,
    bank: String,
    atmLocation: String,
    indentNo: { type: String, default: '' },
    eodTime: String,
    remarks: { type: String, default: '' },
    groups: { type: Schema.Types.Mixed, required: true },
    fileId: String,
    uploadedBy: String,
    uploadedByName: String,
    updatedBy: String,
    source: { type: String, enum: ['Franchise', 'Staff'] },
    corrections: [{ _id: false, at: Date, by: String, byName: String, reason: String, before: Schema.Types.Mixed }],
  },
  { versionKey: false, timestamps: true, minimize: false },
)
export const CbrDaily = mongoose.model<CbrDailyDoc>('CbrDaily', CbrDailySchema, 'cbr_daily')

/** Last switch-counter clear per ATM (CBR EOD Summary). */
export type CounterClearDoc = { atmId: string; siteId: string; frId: string; make: string; clearedAt: Date; eodAt?: Date; by: string; byName: string; remarks?: string }
const CounterClearSchema = new Schema<CounterClearDoc>(
  { atmId: { type: String, index: true }, siteId: String, frId: { type: String, index: true }, make: String, clearedAt: Date, eodAt: Date, by: String, byName: String, remarks: String },
  { versionKey: false, timestamps: true },
)
export const CbrCounterClear = mongoose.model<CounterClearDoc>('CbrCounterClear', CounterClearSchema, 'cbr_counter_clears')
