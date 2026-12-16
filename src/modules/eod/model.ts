// EOD Management (Operations spec §5) — Common EOD Master for CRM machines (Routine / Cash Audit), the CBR /
// Cash Loading history ledgers it writes to, and the Monthly EOD reconciliation meta.
import mongoose, { Schema } from 'mongoose'
import { AckSchemaDef, type Ack } from '../cbr/shared.js'

export const EOD_TYPES = ['Routine', 'Cash Audit'] as const
export type EodType = (typeof EOD_TYPES)[number]
export type EodFunding = 'Full Funding' | 'Self Funding'
export type Ledger = 'CBR History' | 'Cash Loading History'
export const ledgerOf = (f: EodFunding): Ledger => (f === 'Full Funding' ? 'CBR History' : 'Cash Loading History')

/** §5.1.3 — mandatory for CRM + Full Funding sites. */
export const EOD_CATEGORIES = ['Routine Clearance', 'Cash Jam', 'Dispute', 'Reconciliation', 'Balance Difference', 'Other'] as const
/** §5.4 — when a Cash Audit EOD is done. */
export const AUDIT_REASONS = [
  'Cash jam during cash loading', 'Customer cash stuck during deposit', 'Customer cash stuck during withdrawal', 'Cash tear / damage',
  'Cash balance difference', 'Random audit', 'Other operational requirement / dispute',
] as const

/**
 * client UAT 16.12.2026 (Form 01): the CRM EOD "Purpose" list, in the client's order. Stored as `purpose`; the workflow
 * still runs on `type` (Routine / Cash Audit), mapped by purposeType(). Older records have no purpose (derived from type).
 */
export const EOD_PURPOSES = [
  'Cash Audit', 'Cash Loading', 'Monthly Cash Audit EOD', 'Routine EOD', 'Remote Support', 'Machine Installation', 'De-Installation',
  'Grouting/De-Grouting', 'Engineer Request for SLM Visit', 'De-activation of the Lock', 'Lock Activation Request', 'Date & Time Error',
  'Reset Code Required', 'OTC/Schedule Received, but Lock is Not Opening', 'SSM and Engineer Joint Visit', 'High-Priority Cash Audit',
] as const
export type EodPurpose = (typeof EOD_PURPOSES)[number]
/** Purposes that run the Cash Audit workflow (audit reason, repeated vault openings); every other purpose runs as Routine. */
export const CASH_AUDIT_PURPOSES: readonly EodPurpose[] = ['Cash Audit', 'Monthly Cash Audit EOD', 'High-Priority Cash Audit']
export const purposeType = (p: EodPurpose): EodType => (CASH_AUDIT_PURPOSES.includes(p) ? 'Cash Audit' : 'Routine')
/** Purpose of a record without one (franchise app / older records). */
export const defaultPurpose = (t: EodType): EodPurpose => (t === 'Routine' ? 'Routine EOD' : 'Cash Audit')

/** client UAT 16.12.2026 (Form 04): "EOD Data" table — one row per denomination, amounts in paise. */
export const EOD_DATA_DENOMS = [100, 200, 500] as const
export const EOD_DATA_COLS = ['openingPaise', 'rejectBinPaise', 'cassettePaise', 'loadingPaise', 'closingPaise', 'overagePaise', 'shortagePaise'] as const
export type EodDataCol = (typeof EOD_DATA_COLS)[number]
export type EodDataRow = { denom: (typeof EOD_DATA_DENOMS)[number] } & Record<EodDataCol, number>
export type EodData = { at?: string; rows: EodDataRow[]; totals: Record<EodDataCol, number> }
export type FileRef = { fileId: string; name: string; size: number }

export const EOD_STAGES = ['Exception Review', 'Pending Verification', 'Returned for Correction', 'Docket Generated', 'OTC Generated', 'Vault Opened', 'Cash Acknowledged', 'Approved', 'Rejected'] as const
export type EodStage = (typeof EOD_STAGES)[number]
export const EOD_STATUSES = ['In Progress', 'Pending Verification', 'Returned for Correction', 'Verified', 'Pending Approval', 'Locked', 'Rejected'] as const
export type EodStatus = (typeof EOD_STATUSES)[number]

export type AuditEvent = {
  eventId: string
  seq: number
  at: Date
  boltOpenedAt: string
  boltClosedAt?: string
  authorizedBy: string
  countedBy: string
  expectedCashPaise: number
  actualCashPaise: number
  differencePaise: number
  diffType: 'Overage' | 'Shortage' | 'Nil'
  fileIds: string[]
  remarks?: string
  recordedBy: string
  recordedByName: string
  recordedAt: Date
  verifiedBy?: string
  verifiedByName?: string
  verifiedAt?: Date
  approvedBy?: string
  approvedAt?: Date
}
export type Otc = { code: string; generatedAt: Date; generatedBy: string; generatedByUserId: string; designation: string; mobile: string; purpose: string; linkToken: string }

/** "CBR - For Physical Cash Summary": note counts per particular for ₹200 / ₹100 / ₹500 / ₹2,000 (in that column order). */
export const CBR_PARTICULARS = ['opening', 'dispensed', 'purge', 'cassettes', 'physical', 'overage', 'shortage', 'replenishment', 'closing', 'switch'] as const
export const CBR_DENOMS = [200, 100, 500, 2000] as const
export type CbrSummary = {
  matrix: Partial<Record<(typeof CBR_PARTICULARS)[number], number[]>>
  remarks?: string
  physicalTotal: number
  replenishTotal: number
  dispensedTotal: number
  closingTotal: number
  submittedAt: Date
}

export type EodRecordDoc = {
  eodId: string
  type: EodType
  siteId: string
  atmId: string
  frId: string
  franchiseName: string
  siteType: string
  funding: EodFunding
  machineType: 'CRM'
  eodDate: string
  /** client UAT 16.12.2026: the CRM "Purpose" (EOD_PURPOSES); absent on older records → defaultPurpose(type). */
  purpose?: EodPurpose
  category?: string
  auditReason?: string
  auditReasonOther?: string
  channel: 'Mobile App' | 'Web (CRM exceptional)'
  exceptionalReason?: string
  /** slipNo / slipDate / amountPaise are absent on CRM-created requests since client UAT 16.12.2026 (only the slip file). */
  counterSlip: { fileId: string; name: string; size: number; slipNo?: string; slipDate?: string; amountPaise?: number }
  declaredCashPaise?: number
  /** CRM EOD docket fields (Sumit 8d8afe2 CrmEodDocketForm): franchise mobile, remark, counter reading file, CBR physical cash summary. */
  mobileNo?: string
  remark?: string
  /** "Counter" reading file; since client UAT 16.12.2026 shown as "Counter 1" next to counter2File. */
  counterFile?: FileRef
  counter2File?: FileRef
  /** client UAT 16.12.2026: EOD data table entered by the CRM (per denomination, with totals). */
  eodData?: EodData
  cbrSummary?: CbrSummary
  /** UAT 15.12.2026: the CBR / cash loading register entry (same ATM + EOD date) attached as "Available & Attached". */
  cbrRecord?: { recordId: string; ledger: 'CBR' | 'Cash Loading'; date: string; status: string }
  rule: { passed: boolean; skipped?: boolean; message: string; checkedAt: Date; reviewedBy?: string; reviewedByName?: string; reviewedAt?: Date; decision?: 'Cleared' | 'Returned'; remark?: string }
  docket?: { no: string; at: Date; by: string; byName: string; emailId?: string }
  otcLinkToken?: string
  otcLinkIssuedAt?: Date
  otc?: Otc
  events: AuditEvent[]
  cash?: { mode: 'Cash Replacement' | 'Cash Loading'; amountPaise: number; remarks?: string; ack: Ack; at: Date; by: string; byName: string }
  historyRef?: { ledger: Ledger; entryId: string; at: Date }
  stage: EodStage
  status: EodStatus
  trail: {
    createdBy: string; createdByName: string; createdAt: Date; submittedBy?: string; submittedByName?: string; submittedAt?: Date; acknowledgement?: Ack
    verifiedBy?: string; verifiedByName?: string; verifiedAt?: Date; approvedBy?: string; approvedByName?: string; approvedAt?: Date; returnedBy?: string; returnedByName?: string; returnReason?: string
  }
  modifications: { at: Date; by: string; field: string; oldValue: string; newValue: string; reason: string }[]
  /** Controlled correction of an approved / locked record (Admin / EOD Approve-Control): version + snapshot history. */
  version: number
  versions: { version: number; at: Date; by: string; byName: string; reason: string; snapshot: Record<string, unknown> }[]
  corrections: { version: number; at: Date; by: string; byName: string; field: string; label: string; oldValue: string; newValue: string; reason: string }[]
  log: { at: Date; by: string; text: string }[]
  taskRefs: string[]
  createdAt: Date
  updatedAt: Date
}

const AckSub = new Schema(AckSchemaDef, { _id: false })
const EodSchema = new Schema<EodRecordDoc>(
  {
    eodId: { type: String, required: true, unique: true },
    type: { type: String, enum: EOD_TYPES, required: true },
    siteId: { type: String, index: true },
    atmId: { type: String, index: true },
    frId: { type: String, index: true },
    franchiseName: String,
    siteType: String,
    funding: { type: String, enum: ['Full Funding', 'Self Funding'] },
    machineType: { type: String, default: 'CRM' },
    eodDate: { type: String, index: true },
    purpose: { type: String, enum: EOD_PURPOSES },
    category: String,
    auditReason: String,
    auditReasonOther: String,
    channel: { type: String, enum: ['Mobile App', 'Web (CRM exceptional)'] },
    exceptionalReason: String,
    counterSlip: { fileId: String, name: String, size: Number, slipNo: String, slipDate: String, amountPaise: Number },
    declaredCashPaise: Number,
    mobileNo: String,
    remark: String,
    counterFile: new Schema({ fileId: String, name: String, size: Number }, { _id: false }),
    counter2File: new Schema({ fileId: String, name: String, size: Number }, { _id: false }),
    eodData: new Schema(
      {
        at: String,
        rows: [{ _id: false, denom: Number, ...Object.fromEntries(EOD_DATA_COLS.map((k) => [k, Number])) }],
        totals: new Schema(Object.fromEntries(EOD_DATA_COLS.map((k) => [k, Number])), { _id: false }),
      },
      { _id: false },
    ),
    cbrSummary: new Schema({ matrix: Schema.Types.Mixed, remarks: String, physicalTotal: Number, replenishTotal: Number, dispensedTotal: Number, closingTotal: Number, submittedAt: Date }, { _id: false }),
    cbrRecord: new Schema({ recordId: String, ledger: String, date: String, status: String }, { _id: false }),
    rule: { passed: Boolean, skipped: Boolean, message: String, checkedAt: Date, reviewedBy: String, reviewedByName: String, reviewedAt: Date, decision: String, remark: String },
    docket: new Schema({ no: String, at: Date, by: String, byName: String, emailId: String }, { _id: false }),
    otcLinkToken: { type: String, index: true, sparse: true },
    otcLinkIssuedAt: Date,
    otc: new Schema({ code: { type: String }, generatedAt: Date, generatedBy: String, generatedByUserId: String, designation: String, mobile: String, purpose: String, linkToken: String }, { _id: false }),
    events: [
      {
        _id: false, eventId: String, seq: Number, at: Date, boltOpenedAt: String, boltClosedAt: String, authorizedBy: String, countedBy: String,
        expectedCashPaise: Number, actualCashPaise: Number, differencePaise: Number, diffType: String, fileIds: [String], remarks: String,
        recordedBy: String, recordedByName: String, recordedAt: Date, verifiedBy: String, verifiedByName: String, verifiedAt: Date, approvedBy: String, approvedAt: Date,
      },
    ],
    cash: new Schema({ mode: String, amountPaise: Number, remarks: String, ack: AckSub, at: Date, by: String, byName: String }, { _id: false }),
    historyRef: new Schema({ ledger: String, entryId: String, at: Date }, { _id: false }),
    stage: { type: String, enum: EOD_STAGES, index: true },
    status: { type: String, enum: EOD_STATUSES },
    trail: new Schema(
      {
        createdBy: String, createdByName: String, createdAt: Date, submittedBy: String, submittedByName: String, submittedAt: Date, acknowledgement: AckSub,
        verifiedBy: String, verifiedByName: String, verifiedAt: Date, approvedBy: String, approvedByName: String, approvedAt: Date, returnedBy: String, returnedByName: String, returnReason: String,
      },
      { _id: false },
    ),
    modifications: [{ _id: false, at: Date, by: String, field: String, oldValue: String, newValue: String, reason: String }],
    version: { type: Number, default: 1 },
    versions: [{ _id: false, version: Number, at: Date, by: String, byName: String, reason: String, snapshot: Schema.Types.Mixed }],
    corrections: [{ _id: false, version: Number, at: Date, by: String, byName: String, field: String, label: String, oldValue: String, newValue: String, reason: String }],
    log: [{ _id: false, at: Date, by: String, text: String }],
    taskRefs: [String],
  },
  { versionKey: false, timestamps: true, minimize: false },
)
EodSchema.index({ siteId: 1, eodDate: 1, type: 1 })
EodSchema.index({ 'otc.code': 1 }, { unique: true, partialFilterExpression: { 'otc.code': { $type: 'string' } } })
export const EodRecord = mongoose.model<EodRecordDoc>('EodRecord', EodSchema, 'eod_records')

// ── CBR / Cash Loading history ledgers written by EOD (§19.1: the two ledgers never mix) ──
export type HistoryDoc = {
  entryId: string
  ledger: Ledger
  siteId: string
  atmId: string
  frId: string
  machineType: string
  date: string
  source: 'CRM Routine EOD' | 'CRM Cash Audit EOD' | 'NCR / Perto EOD mark'
  refId: string
  docketNo?: string
  otc?: string
  amountPaise?: number
  text: string
  at: Date
  by: string
  byName: string
}
const HistorySchema = new Schema<HistoryDoc>(
  {
    entryId: { type: String, required: true, unique: true }, ledger: { type: String, index: true }, siteId: String, atmId: { type: String, index: true }, frId: { type: String, index: true },
    machineType: String, date: { type: String, index: true }, source: String, refId: { type: String, index: true }, docketNo: String, otc: String, amountPaise: Number, text: String, at: Date, by: String, byName: String,
  },
  { versionKey: false },
)
HistorySchema.index({ refId: 1, source: 1 }, { unique: true, partialFilterExpression: { source: 'NCR / Perto EOD mark' } })
export const EodHistory = mongoose.model<HistoryDoc>('EodHistory', HistorySchema, 'eod_history')

// ── Monthly EOD (§5.5): only reviews / corrections / sign-offs are persisted; rows are derived on the fly ──
// client UAT 16.12.2026 adds the HPY DMS fund movements (ICD deposit, DMS dispense, recon switch issue, customer dispute,
// refund) and Cash in Hand / WLA A/C; apnaDispense / actualMachine stay stored for older records (no longer in the form).
export const BALANCE_KEYS = [
  'openDms', 'openPhys', 'openOverage', 'hpyFund', 'frLoading', 'apnaDispense', 'actualMachine', 'closeDms', 'closePhys', 'closeOverage',
  'icdDeposit', 'dmsDispense', 'reconSwitch', 'customerDispute', 'refundAmount', 'cashInHand',
] as const
/** "FFM - CRM" / "FFM - ATM" / "SF - CRM" / "SF - ATM": the funding comes from the site, the machine type is stored. */
export const MONTHLY_MACHINE_TYPES = ['CRM', 'ATM'] as const
export type MonthlyMachineType = (typeof MONTHLY_MACHINE_TYPES)[number]
export type MonthlyBalances = Partial<Record<(typeof BALANCE_KEYS)[number], number>> & {
  state?: string; machineType?: MonthlyMachineType; remarks?: string
  attachmentFileId?: string; attachmentFileName?: string; counterFileId?: string; counterFileName?: string
  at?: Date; by?: string; byName?: string
}
export type MoneyKey = 'opening' | 'loaded' | 'dispensed' | 'closing'
export type MonthlyMetaDoc = {
  monthlyId: string
  month: string
  siteId: string
  atmId: string
  frId: string
  corrections: { date: string; field: MoneyKey; oldPaise: number; valuePaise: number; reason: string; by: string; byName: string; at: Date }[]
  accepted: { date: string; reason: string; by: string; byName: string; at: Date }[]
  reviews: { at: Date; by: string; byName: string; text: string; kind: 'Review' | 'Reconcile' }[]
  /** Month-end balance positions (Sumit 8d8afe2 MonthlyEodList "Add Monthly EOD Record"), all in paise. */
  balances?: MonthlyBalances
  reconciledBy?: string
  reconciledByName?: string
  reconciledAt?: Date
  verifiedBy?: string
  verifiedByName?: string
  verifiedAt?: Date
  approvedBy?: string
  approvedByName?: string
  approvedAt?: Date
}
const MonthlySchema = new Schema<MonthlyMetaDoc>(
  {
    monthlyId: { type: String, required: true, unique: true }, month: { type: String, index: true }, siteId: { type: String, index: true }, atmId: String, frId: { type: String, index: true },
    corrections: [{ _id: false, date: String, field: String, oldPaise: Number, valuePaise: Number, reason: String, by: String, byName: String, at: Date }],
    accepted: [{ _id: false, date: String, reason: String, by: String, byName: String, at: Date }],
    reviews: [{ _id: false, at: Date, by: String, byName: String, text: String, kind: String }],
    balances: new Schema(
      {
        ...Object.fromEntries(BALANCE_KEYS.map((k) => [k, Number])), state: String, machineType: String, remarks: String,
        attachmentFileId: String, attachmentFileName: String, counterFileId: String, counterFileName: String, at: Date, by: String, byName: String,
      },
      { _id: false },
    ),
    reconciledBy: String, reconciledByName: String, reconciledAt: Date, verifiedBy: String, verifiedByName: String, verifiedAt: Date, approvedBy: String, approvedByName: String, approvedAt: Date,
  },
  { versionKey: false, timestamps: true },
)
export const MonthlyEod = mongoose.model<MonthlyMetaDoc>('MonthlyEod', MonthlySchema, 'eod_monthly')

// ── Monthly EOD master (§5): one stored row per site and month, refreshed on demand and by the daily job ──
export type MonthlyMoney = { opening: number; loaded: number; dispensed: number; closing: number }
export type MonthlyRowDoc = {
  monthlyId: string
  month: string
  siteId: string
  atmId: string
  frId: string
  franchiseName: string
  funding: EodFunding
  source: 'CBR Master' | 'Cash Loading Master'
  sourceOrigin: string
  days: { date: string; source: MonthlyMoney; eod: MonthlyMoney; eodAcknowledged: boolean; mismatch: boolean; afterCutoff: string[] }[]
  totals: { source: MonthlyMoney; eod: MonthlyMoney }
  mismatchDays: number
  afterCutoff: number
  status: string
  generatedAt: Date
  generatedBy: string
}
const MoneyDef = { _id: false, opening: Number, loaded: Number, dispensed: Number, closing: Number }
const MonthlyRowSchema = new Schema<MonthlyRowDoc>(
  {
    monthlyId: { type: String, required: true, unique: true }, month: { type: String, index: true }, siteId: String, atmId: { type: String, index: true }, frId: { type: String, index: true }, franchiseName: String,
    funding: { type: String, index: true }, source: String, sourceOrigin: String,
    days: [{ _id: false, date: String, source: MoneyDef, eod: MoneyDef, eodAcknowledged: Boolean, mismatch: Boolean, afterCutoff: [String] }],
    totals: { source: MoneyDef, eod: MoneyDef }, mismatchDays: Number, afterCutoff: { type: Number, default: 0 }, status: { type: String, index: true }, generatedAt: Date, generatedBy: String,
  },
  { versionKey: false },
)
export const MonthlyEodRow = mongoose.model<MonthlyRowDoc>('MonthlyEodRow', MonthlyRowSchema, 'eod_monthly_rows')
