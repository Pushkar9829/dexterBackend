// Additional Loading Fund (ALF) Master — Operations §4. Separate collection; linked to Cash Loading Master records
// (Self Funding). Request → CRM / Ops verification → Submit for Email → Disbursement (Admin approval)
// → Cash Loading mapping → Recovery / Adjustment → Recovered → Closed.
import mongoose, { Schema } from 'mongoose'
import { SnapshotSchemaDef, type SiteSnapshot } from '../cbr/shared.js'

export const ALF_STATUSES = ['Draft', 'Submitted', 'Verified', 'Approved', 'Recovered', 'Closed', 'Rejected'] as const
export type AlfStatus = (typeof ALF_STATUSES)[number]
export const ALF_PURPOSES = ['High weekend / festival demand', 'Delayed settlement credit', 'Cash-out risk (low cassette balance)', 'Salary-day demand', 'Bank holiday buffer', 'Other'] as const

export type AlfRecovery = { recoveryId: string; date: string; amountPaise: number; mode: 'Recovery' | 'Adjustment'; clRef?: string; remarks: string; by: string; byName: string; at: Date }
export type AlfDoc = SiteSnapshot & {
  alfId: string
  requestDate: string
  requestedAmountPaise: number
  purpose: string
  remarks: string
  approvedAmountPaise?: number
  disbursementDate?: string
  disbursementRef?: string
  expectedRecoveryDate?: string
  actualRecoveryDate?: string
  clRefs: string[]
  recoveries: AlfRecovery[]
  status: AlfStatus
  channel: 'Franchise App' | 'Web – Authorized Entry'
  /** Staff (CRM / Admin) raised this request for the franchise — mandatory reason, shown on the record. */
  onBehalfReason?: string
  onBehalfBy?: string
  onBehalfByName?: string
  emailSubmittedAt?: Date
  emailRef?: string
  closedBy?: string
  closedAt?: Date
  rejectReason?: string
  trail: {
    createdBy: string; createdByName: string; createdAt: Date; submittedBy?: string; submittedByName?: string; submittedAt?: Date
    verifiedBy?: string; verifiedByName?: string; verifiedAt?: Date; approvedBy?: string; approvedByName?: string; approvedAt?: Date; returnedBy?: string; returnReason?: string
  }
  statusLog: { at: Date; by: string; status: AlfStatus; note?: string }[]
  taskRefs: string[]
  createdAt: Date
  updatedAt: Date
}

const AlfSchema = new Schema<AlfDoc>(
  {
    alfId: { type: String, required: true, unique: true },
    ...SnapshotSchemaDef,
    requestDate: { type: String, index: true },
    requestedAmountPaise: { type: Number, required: true },
    purpose: String,
    remarks: { type: String, default: '' },
    approvedAmountPaise: Number,
    disbursementDate: String,
    disbursementRef: String,
    expectedRecoveryDate: String,
    actualRecoveryDate: String,
    clRefs: [String],
    recoveries: [{ _id: false, recoveryId: String, date: String, amountPaise: Number, mode: { type: String, enum: ['Recovery', 'Adjustment'] }, clRef: String, remarks: String, by: String, byName: String, at: Date }],
    status: { type: String, enum: ALF_STATUSES, default: 'Draft', index: true },
    channel: String,
    onBehalfReason: String,
    onBehalfBy: String,
    onBehalfByName: String,
    emailSubmittedAt: Date,
    emailRef: String,
    closedBy: String,
    closedAt: Date,
    rejectReason: String,
    trail: new Schema(
      {
        createdBy: String, createdByName: String, createdAt: Date, submittedBy: String, submittedByName: String, submittedAt: Date,
        verifiedBy: String, verifiedByName: String, verifiedAt: Date, approvedBy: String, approvedByName: String, approvedAt: Date, returnedBy: String, returnReason: String,
      },
      { _id: false },
    ),
    statusLog: [{ _id: false, at: Date, by: String, status: String, note: String }],
    taskRefs: [String],
  },
  { versionKey: false, timestamps: true, minimize: false },
)
export const AlfRecord = mongoose.model<AlfDoc>('AlfRecord', AlfSchema, 'alf_records')

export const recoveredOf = (r: Pick<AlfDoc, 'recoveries'>) => r.recoveries.reduce((s, x) => s + x.amountPaise, 0)
export const outstandingOf = (r: Pick<AlfDoc, 'approvedAmountPaise' | 'recoveries'>) => (r.approvedAmountPaise == null ? 0 : Math.max(0, r.approvedAmountPaise - recoveredOf(r)))
export const overdueDays = (r: Pick<AlfDoc, 'status' | 'expectedRecoveryDate' | 'approvedAmountPaise' | 'recoveries'>, today: string) =>
  r.status === 'Approved' && r.expectedRecoveryDate && r.expectedRecoveryDate < today && outstandingOf(r) > 0 ? Math.round((Date.parse(today) - Date.parse(r.expectedRecoveryDate)) / 86_400_000) : 0
