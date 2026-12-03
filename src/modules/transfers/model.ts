import mongoose, { Schema } from 'mongoose'
import { PARENT_KINDS, type ParentRef } from '../franchises/model.js'

export const TRANSFER_TYPES = ['MF to MF', 'SMF to SMF', 'SMF to Team Leader', 'SMF to Company', 'MF to Company', 'FR to FR/MF', 'Team Leader to Company'] as const
export type TransferType = (typeof TRANSFER_TYPES)[number]
export const TRANSFER_SCOPES = ['SMF', 'MF', 'FR', 'Selected Sites', 'Entire Network'] as const
export const TRANSFER_STATUSES = ['Pending', 'Under Review', 'Approved', 'Rejected', 'Completed'] as const
/** NOC-based workflow (§3.4) — `stage` is the index of the step currently awaited. */
export const TRANSFER_STAGES = ['Transfer Request', 'NOC Submission', 'New Parent Acceptance', 'CRM / Admin Verification', 'Final Approval (Super Admin)', 'New Mapping', 'History Preserved'] as const
/** Types that move the subject's network (its children) rather than the subject itself. */
export const NETWORK_TYPES: TransferType[] = ['SMF to SMF', 'SMF to Team Leader', 'SMF to Company', 'MF to Company', 'Team Leader to Company']

type LogEntry = { at: Date; by: string; text: string }
export type TransferDoc = {
  transferId: string
  type: TransferType
  requestedOn: Date
  requestedBy: string
  requestedByUserId?: string
  subjectIds: string[]
  siteIds: string[]
  /** SMF subject with scope "MF": only these MFs of the SMF move (empty = the SMF's whole network). */
  memberIds: string[]
  targetFrId?: string
  scope: (typeof TRANSFER_SCOPES)[number]
  current: ParentRef
  next: ParentRef
  reason: string
  documents: { noc?: string; requestLetter?: string; supporting: string[] }
  emailRef?: string
  correspondence?: string
  crmVerified: boolean
  crmVerifiedBy?: string
  crmVerifiedByUserId?: string
  newParentAccepted: boolean
  adminApproval?: { by: string; userId?: string; at: Date; decision: 'Approved' | 'Rejected'; remark: string }
  nocOverride: boolean
  effectiveDate: string
  stage: number
  status: (typeof TRANSFER_STATUSES)[number]
  result?: { remapped: string[]; sitesMoved: string[] }
  log: LogEntry[]
}

const Parent = new Schema({ kind: { type: String, enum: PARENT_KINDS }, id: String, name: String }, { _id: false })
const Log = new Schema({ at: Date, by: String, text: String }, { _id: false })

const TransferSchema = new Schema<TransferDoc>(
  {
    transferId: { type: String, required: true, unique: true },
    type: { type: String, enum: TRANSFER_TYPES, required: true },
    requestedOn: { type: Date, default: () => new Date() },
    requestedBy: String,
    requestedByUserId: { type: String, index: true },
    subjectIds: { type: [String], index: true },
    siteIds: { type: [String], default: [] },
    memberIds: { type: [String], default: [] },
    targetFrId: String,
    scope: { type: String, enum: TRANSFER_SCOPES, required: true },
    current: Parent,
    next: Parent,
    reason: String,
    documents: { noc: String, requestLetter: String, supporting: { type: [String], default: [] } },
    emailRef: String,
    correspondence: String,
    crmVerified: { type: Boolean, default: false },
    crmVerifiedBy: String,
    crmVerifiedByUserId: String,
    newParentAccepted: { type: Boolean, default: false },
    adminApproval: { by: String, userId: String, at: Date, decision: { type: String, enum: ['Approved', 'Rejected'] }, remark: String },
    nocOverride: { type: Boolean, default: false },
    effectiveDate: String,
    stage: { type: Number, default: 1 },
    status: { type: String, enum: TRANSFER_STATUSES, default: 'Pending', index: true },
    result: { remapped: [String], sitesMoved: [String] },
    log: [Log],
  },
  { versionKey: false, timestamps: true },
)
export const Transfer = mongoose.model<TransferDoc>('Transfer', TransferSchema)

export const EXIT_STATUSES = ['Requested', 'Under Review', 'Approved', 'Rejected', 'Exited'] as const
export type ExitDoc = {
  exitId: string
  frId: string
  tier: string
  requestedOn: Date
  requestedBy: string
  requestedByUserId?: string
  reason: string
  /** Requested effective date (YYYY-MM-DD) and remark, as entered on the exit form. */
  effectiveDate?: string
  remark?: string
  networkTo?: ParentRef
  settlementCleared: boolean
  documentsReturned: boolean
  nocIssued: boolean
  status: (typeof EXIT_STATUSES)[number]
  approvedBy?: string
  approvedByUserId?: string
  decidedAt?: Date
  result?: { remapped: string[] }
  log: LogEntry[]
}
const ExitSchema = new Schema<ExitDoc>(
  {
    exitId: { type: String, required: true, unique: true },
    frId: { type: String, required: true, index: true },
    tier: String,
    requestedOn: { type: Date, default: () => new Date() },
    requestedBy: String,
    requestedByUserId: String,
    reason: String,
    effectiveDate: String,
    remark: String,
    networkTo: Parent,
    settlementCleared: { type: Boolean, default: false },
    documentsReturned: { type: Boolean, default: false },
    nocIssued: { type: Boolean, default: false },
    status: { type: String, enum: EXIT_STATUSES, default: 'Requested', index: true },
    approvedBy: String,
    approvedByUserId: String,
    decidedAt: Date,
    result: { remapped: [String] },
    log: [Log],
  },
  { versionKey: false, timestamps: true },
)
export const Exit = mongoose.model<ExitDoc>('Exit', ExitSchema, 'exits')
