import mongoose, { Schema } from 'mongoose'
import { HistSchema, VersionSchema, type FundingModel, type Hist, type VersionEntry } from '../opsintel/shared.js'
import type { CashSource } from '../cbr/lookup.js'

/** How a chargeback reached Dexter: pasted email, uploaded file, manual entry, a bank's dispute file or the NPCI DMS portal. */
export const INTAKE_KINDS = ['Email', 'File', 'Manual', 'Bank File', 'NPCI', 'Mailbox'] as const
export type IntakeKind = (typeof INTAKE_KINDS)[number]
const CashSourceSchema = new Schema({ kind: String, refId: String, atmId: String, date: String, funding: String, status: String }, { _id: false })
const FileRefSchema = new Schema({ fileId: String, name: String, kind: String, at: Date, by: String }, { _id: false })
export type FileRef = { fileId: string; name: string; kind: string; at: Date; by: string }

// ── Field / failed transaction disputes (§11.1) ─────────────────────────
export const FTD_STATUSES = ['Draft', 'Pending Verification', 'Returned for Correction', 'Verified', 'Processed', 'Approved', 'Sent to Bank', 'Resolved', 'Rejected', 'Closed'] as const
export type FtdStatus = (typeof FTD_STATUSES)[number]
export const FTD_TXN_TYPES = ['Withdrawal - Card', 'Withdrawal - UPI', 'Deposit - Card', 'Deposit - UPI', 'Balance Enquiry'] as const
export const FTD_OUTCOMES = ['Amount reversed to customer', 'Customer credited by bank', 'Claim rejected — txn successful (EJ proof)', 'Settled with franchise', 'Withdrawn by customer'] as const
export const RESPONSE_FROM = ['Bank', 'NPCI', 'Recipient', 'Customer'] as const

export type FtdDoc = {
  disputeId: string
  raisedVia: 'CRM Web' | 'Franchise Mobile'
  frId: string
  franchiseName: string
  atmId: string
  siteId: string
  funding: FundingModel
  machineType: string
  txnType: string
  txnId: string
  utr: string
  txnDate: string
  txnTime: string
  customerName: string
  customerMobile: string
  accountNo: string
  bankName: string
  ifscCode: string
  cardDetails: string
  branch: string
  rrn: string
  amountPaise: number
  slip?: FileRef
  remarks: string
  recipient: { name: string; email: string }
  status: FtdStatus
  cashSource?: CashSource | null
  trail: { createdBy: string; createdByName: string; submittedBy?: string; verifiedBy?: string; verifiedByName?: string; processedBy?: string; processedByName?: string; processNote?: string; approvedBy?: string; approvedByName?: string; approvedAt?: Date; sentBy?: string; sentAt?: Date; returnedBy?: string; returnReason?: string }
  emails: { at: Date; to: string[]; subject: string; providerId?: string; ok: boolean }[]
  responses: { id: string; at: Date; by: string; from: string; text: string; attachment?: FileRef }[]
  resolution?: { outcome: string; note: string; at: Date; by: string }
  version: number
  versions: VersionEntry[]
  history: Hist[]
  createdAt: Date
  updatedAt: Date
}
const FtdSchema = new Schema<FtdDoc>(
  {
    disputeId: { type: String, required: true, unique: true },
    raisedVia: { type: String, enum: ['CRM Web', 'Franchise Mobile'] },
    frId: { type: String, required: true, index: true },
    franchiseName: String,
    atmId: { type: String, required: true, index: true },
    siteId: { type: String, required: true },
    funding: { type: String, index: true },
    machineType: String,
    txnType: String,
    txnId: String,
    utr: String,
    txnDate: { type: String, index: true },
    txnTime: String,
    customerName: String,
    customerMobile: String,
    accountNo: String,
    bankName: String,
    ifscCode: String,
    cardDetails: String,
    branch: String,
    rrn: { type: String, index: true },
    amountPaise: { type: Number, min: 0 },
    slip: FileRefSchema,
    remarks: String,
    recipient: { name: String, email: String },
    status: { type: String, enum: FTD_STATUSES, index: true },
    cashSource: CashSourceSchema,
    trail: { type: Schema.Types.Mixed, default: {} },
    emails: [{ _id: false, at: Date, to: [String], subject: String, providerId: String, ok: Boolean }],
    responses: [{ _id: false, id: String, at: Date, by: String, from: String, text: String, attachment: FileRefSchema }],
    resolution: new Schema({ outcome: String, note: String, at: Date, by: String }, { _id: false }),
    version: { type: Number, default: 1 },
    versions: [VersionSchema],
    history: [HistSchema],
  },
  { versionKey: false, timestamps: true, minimize: false },
)
export const FailedTxnDispute = mongoose.model<FtdDoc>('FailedTxnDispute', FtdSchema, 'disputes_ftd')

// ── Chargeback disputes (§11.2 / §11.3) ─────────────────────────────────
export const CB_STATUSES = ['Awaiting Franchise Response', 'Escalated', 'Evidence Submitted', 'Evidence Verified', 'Pending Approval', 'Approved', 'Submitted to Bank', 'Closed'] as const
export type CbStatus = (typeof CB_STATUSES)[number]
export const EVIDENCE_KINDS = ['Transaction confirmation', 'EOD details', 'Video evidence', 'Document'] as const
export const TXN_CONFIRMATIONS = ['Successful — cash dispensed', 'Failed — cash not dispensed', 'Partial dispense', 'Not sure — see EOD'] as const
export const REVIEW_DECISIONS = ['Representment — transaction successful', 'Accept chargeback — debit franchise', 'Accept chargeback — overage found', 'Partial representment'] as const
export const CB_OUTCOMES = ['Won — representment accepted', 'Lost — chargeback debited', 'Partially accepted', 'Withdrawn by issuer'] as const
export const RESPONSE_WINDOW_HOURS = 24
/** Nature of Incident (Full Funding / FFM only); Self Funding cases are recorded as "Chargeback Raised". */
export const NATURES_OF_INCIDENT = ['Pre-Arbitration Raise', 'Good Faith Claim', 'Chargeback Representation'] as const
export const SF_NATURE_OF_INCIDENT = 'Chargeback Raised'

export type CbReminder = { at: Date; audience: 'Franchise' | 'CRM'; seq: number; of: number; windowDueAt: Date; to: string[]; emailId?: string }
export type CbEvidence = { txnConfirmation: string; eodDetails: string; files: FileRef[]; remarks: string; submittedAt: Date; submittedBy: string; submittedByName: string; late: boolean; returnedReason?: string; onBehalf?: boolean; onBehalfReason?: string }
export type ChargebackDoc = {
  cbId: string
  source: 'NPCI' | 'Bank'
  caseRef: string
  receivedAt: Date
  responseDueAt: Date
  intake: { kind: IntakeKind; fileName?: string; raw: string; importedBy: string; importedByName: string; row?: number; extractor?: string; messageId?: string; from?: string; subject?: string }
  extracted: Record<string, string>
  atmId: string
  siteId: string
  frId: string
  franchiseName: string
  funding: FundingModel
  cardNumber: string
  rrn: string
  txnAmountPaise: number
  disputeAmountPaise: number
  txnDate: string
  txnTime: string
  txnType: string
  reason: string
  /** Sumit's "Charge Back Dispute Details" / "Communication & Remarks" fields (franchise app + CRM web). */
  natureOfIncident?: string
  adjustedAmountPaise?: number
  hitachiEmailDate?: string
  emailResponseDate?: string
  frRemark?: string
  wlaoRemark?: string
  /** client 14.12.2026 (Sumit's form): Send Status and documents attached by the CRM when the dispute is added. */
  sendStatus?: string
  documents?: FileRef[]
  /** Sumit 8d8afe2 "Send Email Now": the system-generated dispute email logged as sent (not mailed by the server). */
  disputeEmail?: { at: Date; by: string; byName: string; to: string; template: string; subject: string }
  status: CbStatus
  dataVerified?: { by: string; byName: string; at: Date }
  escalation?: { at: Date; level: number; note: string }
  evidence?: CbEvidence
  priorEvidence: (CbEvidence & { returnedReason: string })[]
  cashSource?: CashSource | null
  /** §11.3: the EOD of the transaction date, checked together with the CBR / Cash Loading record. */
  eodSource?: CashSource | null
  evidenceCheck?: { against: string; result: 'Matched' | 'Mismatch'; note: string; by: string; byName: string; at: Date; cashRef?: string; eodRef?: string; sourcesComplete?: boolean }
  review?: { decision: string; summary: string; recoveryPaise: number; by: string; byName: string; at: Date }
  approval?: { by: string; byName: string; at: Date; note?: string }
  submission?: { at: Date; by: string; channel: string; reference: string; withinSla: boolean }
  followUps: { at: Date; by: string; note: string; bankStatus: string }[]
  /** Scheduled reminders sent during the franchise response window (jobs.ts sendChargebackReminders). */
  reminders?: CbReminder[]
  closure?: { outcome: string; note: string; at: Date; by: string }
  version: number
  versions: VersionEntry[]
  history: Hist[]
}
const EvidenceSchema = new Schema({ txnConfirmation: String, eodDetails: String, files: [FileRefSchema], remarks: String, submittedAt: Date, submittedBy: String, submittedByName: String, late: Boolean, returnedReason: String, onBehalf: Boolean, onBehalfReason: String }, { _id: false })
const CbSchema = new Schema<ChargebackDoc>(
  {
    cbId: { type: String, required: true, unique: true },
    source: { type: String, enum: ['NPCI', 'Bank'] },
    caseRef: { type: String, index: true },
    receivedAt: Date,
    responseDueAt: { type: Date, index: true },
    intake: { kind: { type: String }, fileName: String, raw: String, importedBy: String, importedByName: String, row: Number, extractor: String, messageId: String, from: String, subject: String },
    extracted: { type: Schema.Types.Mixed, default: {} },
    atmId: { type: String, required: true, index: true },
    siteId: { type: String, required: true },
    frId: { type: String, required: true, index: true },
    franchiseName: String,
    funding: { type: String, index: true },
    cardNumber: String,
    rrn: { type: String, index: true },
    txnAmountPaise: { type: Number, min: 0 },
    disputeAmountPaise: { type: Number, min: 0 },
    txnDate: String,
    txnTime: String,
    txnType: String,
    reason: String,
    natureOfIncident: String,
    adjustedAmountPaise: { type: Number, min: 0 },
    hitachiEmailDate: String,
    emailResponseDate: String,
    frRemark: String,
    wlaoRemark: String,
    sendStatus: String,
    documents: { type: [FileRefSchema], default: undefined },
    disputeEmail: { type: new Schema({ at: Date, by: String, byName: String, to: String, template: String, subject: String }, { _id: false }), default: undefined },
    status: { type: String, enum: CB_STATUSES, index: true },
    dataVerified: new Schema({ by: String, byName: String, at: Date }, { _id: false }),
    escalation: new Schema({ at: Date, level: Number, note: String }, { _id: false }),
    evidence: EvidenceSchema,
    priorEvidence: [EvidenceSchema],
    cashSource: CashSourceSchema,
    eodSource: CashSourceSchema,
    evidenceCheck: new Schema({ against: String, result: String, note: String, by: String, byName: String, at: Date, cashRef: String, eodRef: String, sourcesComplete: Boolean }, { _id: false }),
    review: new Schema({ decision: String, summary: String, recoveryPaise: Number, by: String, byName: String, at: Date }, { _id: false }),
    approval: new Schema({ by: String, byName: String, at: Date, note: String }, { _id: false }),
    submission: new Schema({ at: Date, by: String, channel: String, reference: String, withinSla: Boolean }, { _id: false }),
    followUps: [{ _id: false, at: Date, by: String, note: String, bankStatus: String }],
    reminders: [{ _id: false, at: Date, audience: String, seq: Number, of: Number, windowDueAt: Date, to: [String], emailId: String }],
    closure: new Schema({ outcome: String, note: String, at: Date, by: String }, { _id: false }),
    version: { type: Number, default: 1 },
    versions: [VersionSchema],
    history: [HistSchema],
  },
  { versionKey: false, timestamps: true, minimize: false },
)
CbSchema.index({ rrn: 1, atmId: 1, caseRef: 1 })
CbSchema.index({ 'intake.messageId': 1 }, { sparse: true })
export const Chargeback = mongoose.model<ChargebackDoc>('Chargeback', CbSchema, 'disputes_chargeback')
