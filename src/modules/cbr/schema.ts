// Cash master record (CBR = Full Funding, Cash Loading = Self Funding). One schema shape, two SEPARATE
// collections / models (cbr_records, cash_loading_records) — the masters never mix (§3.2, §19.1).
import { Schema } from 'mongoose'
import { AckSchemaDef, DocSchemaDef, SnapshotSchemaDef, type Ack, type CashKind, type DocRef, type SiteSnapshot } from './shared.js'

export const DENOS = [100, 200, 500, 1000, 2000] as const
export type Denomination = { denomination: number; count: number }
/** Sumit's "Cash & Transaction Details" grid: particular key → note counts for Type 1-4 (₹200, ₹100, ₹500, ₹2,000). */
export const CASH_DETAIL_TYPES = [200, 100, 500, 2000] as const
export const CASH_DETAIL_KEYS = ['opening', 'dispensed', 'purge', 'cassettes', 'physical', 'overage', 'shortage', 'replenishment', 'loading', 'closing', 'switch'] as const
export type CashDetails = Partial<Record<(typeof CASH_DETAIL_KEYS)[number], (number | null)[]>>
/** Σ denomination × count, in paise. */
export const denominationsPaise = (d: Denomination[]) => d.reduce((s, x) => s + x.denomination * x.count * 100, 0)

export const CASH_STATUSES = ['Draft', 'Pending Verification', 'Returned for Correction', 'Pending Approval', 'Approved', 'Rejected'] as const
export type CashStatus = (typeof CASH_STATUSES)[number]
export const CASH_CHANNELS = ['Franchise App', 'Web – on behalf of Franchise', 'Web – Authorized Entry'] as const
export type CashChannel = (typeof CASH_CHANNELS)[number]

export type CashTrail = {
  createdBy: string
  createdByName: string
  createdAt: Date
  submittedBy?: string
  submittedByName?: string
  submittedAt?: Date
  acknowledgement?: Ack
  verifiedBy?: string
  verifiedByName?: string
  verifiedAt?: Date
  approvedBy?: string
  approvedByName?: string
  approvedAt?: Date
  returnedBy?: string
  returnedByName?: string
  returnReason?: string
}
export type Modification = { at: Date; by: string; byName: string; field: string; oldValue: string; newValue: string; reason: string; version: number }
export type VersionEntry = { version: number; at: Date; by: string; byName: string; reason: string; snapshot: Record<string, unknown> }
export type StatusLog = { at: Date; by: string; status: string; note?: string }
export type DocHistory = { at: Date; by: string; name: string; fileId: string; action: 'Uploaded' | 'Replaced' | 'Deleted'; reason?: string }

/** UAT 15.12.2026: upper box of the daily form. */
export const BOX_TYPES = ['Axis Indent', 'WLA Account'] as const
export type BoxType = (typeof BOX_TYPES)[number]

export type CashRecordDoc = SiteSnapshot & {
  recordId: string
  kind: CashKind
  formName: string
  date: string
  lastDate?: string
  amountPaise: number
  denominations: Denomination[]
  dailyIndentPaise: number
  cashWithdrawalPaise: number
  openingBalancePaise: number
  remarks: string
  // Web form fields matched to Sumit's build (8d8afe2) — all optional so the franchise app keeps working
  eodTime?: string // CBR Time / Loading Time (HH:mm)
  craName?: string
  lastDayTxnCount?: number
  lastDayTxnAmountPaise?: number
  withdrawalIndent?: string
  cashDetails?: CashDetails
  // UAT 15.12.2026 upper box type: Axis Indent Based (default) or WLA Account Based (opening balance, given
  // settlement, closing balance — the closing balance is the ATM's next-day opening balance)
  boxType?: BoxType
  boxOpeningBalancePaise?: number
  givenSettlementPaise?: number
  closingBalancePaise?: number
  documents: DocRef[]
  docHistory: DocHistory[]
  status: CashStatus
  locked: boolean
  version: number
  channel: CashChannel
  trail: CashTrail
  statusLog: StatusLog[]
  modifications: Modification[]
  versions: VersionEntry[]
  rejectReason?: string
  taskRefs: string[]
  /** Daily approved digest (cbr/dailyDigest.ts): when / in which run the approved record was e-mailed (never twice). */
  dailyMailAt?: Date
  dailyMailRun?: string
  createdAt: Date
  updatedAt: Date
}

export function cashRecordSchema() {
  const s = new Schema<CashRecordDoc>(
    {
      recordId: { type: String, required: true, unique: true },
      kind: { type: String, enum: ['CBR', 'Cash Loading'], required: true },
      ...SnapshotSchemaDef,
      formName: String,
      date: { type: String, required: true, index: true },
      lastDate: String,
      amountPaise: { type: Number, default: 0 },
      denominations: [{ _id: false, denomination: { type: Number, enum: DENOS }, count: Number }],
      dailyIndentPaise: { type: Number, default: 0 },
      cashWithdrawalPaise: { type: Number, default: 0 },
      openingBalancePaise: { type: Number, default: 0 },
      remarks: { type: String, default: '' },
      eodTime: String,
      craName: String,
      lastDayTxnCount: Number,
      lastDayTxnAmountPaise: Number,
      withdrawalIndent: String,
      cashDetails: Schema.Types.Mixed,
      boxType: { type: String, enum: BOX_TYPES },
      boxOpeningBalancePaise: Number,
      givenSettlementPaise: Number,
      closingBalancePaise: Number,
      documents: [new Schema(DocSchemaDef, { _id: false })],
      docHistory: [{ _id: false, at: Date, by: String, name: String, fileId: String, action: String, reason: String }],
      status: { type: String, enum: CASH_STATUSES, default: 'Draft', index: true },
      locked: { type: Boolean, default: false },
      version: { type: Number, default: 1 },
      channel: { type: String, enum: CASH_CHANNELS },
      trail: new Schema(
        {
          createdBy: String, createdByName: String, createdAt: Date, submittedBy: String, submittedByName: String, submittedAt: Date,
          acknowledgement: new Schema(AckSchemaDef, { _id: false }),
          verifiedBy: String, verifiedByName: String, verifiedAt: Date, approvedBy: String, approvedByName: String, approvedAt: Date,
          returnedBy: String, returnedByName: String, returnReason: String,
        },
        { _id: false },
      ),
      statusLog: [{ _id: false, at: Date, by: String, status: String, note: String }],
      modifications: [{ _id: false, at: Date, by: String, byName: String, field: String, oldValue: String, newValue: String, reason: String, version: Number }],
      versions: [{ _id: false, version: Number, at: Date, by: String, byName: String, reason: String, snapshot: Schema.Types.Mixed }],
      rejectReason: String,
      taskRefs: [String],
      dailyMailAt: Date,
      dailyMailRun: { type: String, index: true, sparse: true },
    },
    { versionKey: false, timestamps: true, minimize: false },
  )
  s.index({ atmId: 1, date: 1 })
  s.index({ frId: 1, date: -1 })
  return s
}
