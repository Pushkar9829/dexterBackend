import mongoose, { Schema } from 'mongoose'

export const STEP_STATUSES = ['Not Started', 'Pending', 'In Progress', 'Email Submitted', 'Completed', 'On Hold'] as const
export type StepStatus = (typeof STEP_STATUSES)[number]
export const LEGAL_DOCS = ['LOI', 'Affidavit', 'Agreement', 'KYC', 'PVC'] as const
export type LegalDocKey = (typeof LEGAL_DOCS)[number]
export const LEGAL_UPLOAD = ['Uploaded', 'Pending'] as const
export const LEGAL_VERIFICATION = ['Pending', 'Verified', 'Rejected', 'Re-upload Required'] as const
export const LEGAL_FINAL = ['Complete', 'Pending'] as const
export type Department = 'Project' | 'Legal' | 'Finance' | 'Operations' | 'Technical'

/** Completion pipeline (Â§10.1) with the owning department (Â§11.1). */
export const COMPLETION_STEPS: { key: string; label: string; dept: Department }[] = [
  { key: 'onboarding', label: 'Franchise Onboarding (Registration, KYC, Basic info)', dept: 'Project' },
  { key: 'projectMapping', label: 'Project Mapping (Project ID, Site ID, Type, Plan)', dept: 'Project' },
  { key: 'tis', label: 'TIS Creation', dept: 'Project' },
  { key: 'siteSetup', label: 'Site Setup, Installation & Signage', dept: 'Project' },
  { key: 'assetsDelivery', label: 'Assets Delivery', dept: 'Project' },
  { key: 'sdMapping', label: 'SD Mapping', dept: 'Finance' },
  { key: 'accountMapping', label: 'Account Mapping (WLA / Axis Indent / ICICI + Payout)', dept: 'Finance' },
  { key: 'legal', label: 'Legal Completion (LOI, Affidavit, Agreement, CLF, Apna App, KYC, PVC)', dept: 'Legal' },
  { key: 'engineerMapping', label: 'Engineer Mapping', dept: 'Technical' },
  { key: 'firstTxn', label: '1st Transaction Starting', dept: 'Operations' },
  { key: 'final', label: 'Final Project Completion + Inauguration Photos', dept: 'Project' },
]

export type AccountMapping = { type: string; bank: string; holder: string; accountNo: string; ifsc: string; branch: string; mappedOn: string; approval: 'Pending' | 'Approved' | 'Rejected'; settlement: 'Active' | 'Pending' | 'Stopped'; mappedBy?: string; decidedBy?: string }
export type SettlementStatus = AccountMapping['settlement']
export type SettlementRequest = { to: SettlementStatus; reason: string; requestedBy: string; requestedByName: string; requestedAt: Date }
export type SettlementChange = { from: SettlementStatus; to: SettlementStatus; reason: string; requestedBy: string; requestedByName: string; requestedAt: Date; decision: 'Approved' | 'Rejected'; decidedBy: string; decidedByName: string; decidedAt: Date; remark?: string }
export type PayoutMapping = { bank: string; accountNo: string; ifsc: string; status: 'Mapped' | 'Pending'; requestedBy?: string; approvedBy?: string; approvedVia?: string; approvedAt?: Date }
export type PayoutRequest = { bank: string; accountNo: string; ifsc: string; status: 'Pending'; requestedBy: string; requestedByName: string; requestedAt: Date }
export type EngineerAssignment = { engineerId: string; name: string; mobile: string; type: string; assignedOn: string; assignedBy: string }
export type ManagerAssignment = { managerId: string; name: string; empCode: string; mobile: string; email: string; department: string; reportingManager: string; mappedOn: string }
export type TisDetails = { createdBy: string; otherName?: string; responsible: string; createdOn: string; photos: number; verification: 'Pending' | 'Verified' | 'Rejected'; verifiedBy?: string; remarks?: string }
export type StepState = { status: StepStatus; assignedTo: string; since: Date; remark?: string; updatedAt?: Date; updatedBy?: string }
export type LegalTrack = { upload: (typeof LEGAL_UPLOAD)[number]; verification: (typeof LEGAL_VERIFICATION)[number]; final: (typeof LEGAL_FINAL)[number]; fileId?: string; /** Original name of the stored file (from /files), shown on the Legal tab. */ fileName?: string; remark?: string; uploadedBy?: string; verifiedBy?: string; updatedAt?: Date; updatedBy?: string }

export type SiteDoc = {
  siteId: string
  atmId: string
  /** When the current ATM ID was mapped to the site (set on create / ATM ID change; lazily backfilled for older sites). */
  atmMappedAt?: Date
  /** Who mapped it (actor name; "System" for a backfill from createdAt). */
  atmMappedBy?: string
  projectId: string
  frId: string
  projectType: string
  plan: string
  siteType: string
  machineType: string
  /** Sumit 8d8afe2 "Model No." (ATM model, e.g. HYN0108947) — shown on the franchise EOD form. */
  modelNo?: string
  location: string
  address: string
  state: string
  district: string
  /** City (Site spec §4.4 site details); optional for sites created before it existed. */
  city?: string
  pin: string
  investment: number
  operational: boolean
  monthlyTxns: number
  account?: AccountMapping
  accountHistory: (AccountMapping & { replacedOn: Date; replacedBy: string })[]
  /** Pending settlement status change (maker) awaiting a Finance checker. */
  settlementRequest?: SettlementRequest
  settlementHistory: SettlementChange[]
  payout?: PayoutMapping
  /** Pending payout mapping change awaiting a different Finance checker (maker-checker). */
  payoutRequest?: PayoutRequest
  payoutHistory: (PayoutMapping & { replacedOn: Date; replacedBy: string })[]
  engineer?: EngineerAssignment
  engineerHistory: (EngineerAssignment & { removedOn: Date; removedBy?: string })[]
  manager?: ManagerAssignment
  managerHistory: (ManagerAssignment & { removedOn: Date; removedBy?: string })[]
  franchiseHistory: { from: string; to: string; at: Date; by: string; transferId?: string; reason?: string }[]
  tis?: TisDetails
  steps: Record<string, StepState>
  legal: Record<LegalDocKey, LegalTrack>
  installation: StepStatus
  createdBy?: string
  createdAt: Date
  updatedAt: Date
}

const AccountSchema = { type: { type: String }, bank: String, holder: String, accountNo: String, ifsc: String, branch: String, mappedOn: String, approval: { type: String, enum: ['Pending', 'Approved', 'Rejected'] }, settlement: { type: String, enum: ['Active', 'Pending', 'Stopped'] }, mappedBy: String, decidedBy: String }
const PayoutSchema = { bank: String, accountNo: String, ifsc: String, status: { type: String, enum: ['Mapped', 'Pending'] }, requestedBy: String, approvedBy: String, approvedVia: String, approvedAt: Date }
const EngineerSchema = { engineerId: String, name: String, mobile: String, type: { type: String }, assignedOn: String, assignedBy: String }
const ManagerSchema = { managerId: String, name: String, empCode: String, mobile: String, email: String, department: String, reportingManager: String, mappedOn: String }

const SiteSchema = new Schema<SiteDoc>(
  {
    siteId: { type: String, required: true, unique: true, trim: true },
    atmId: { type: String, required: true, unique: true, trim: true, uppercase: true },
    atmMappedAt: Date,
    atmMappedBy: String,
    projectId: { type: String, index: true },
    frId: { type: String, required: true, index: true },
    projectType: String,
    plan: String,
    siteType: { type: String, index: true },
    machineType: String,
    modelNo: String,
    location: String,
    address: String,
    state: { type: String, index: true },
    district: String,
    city: { type: String, trim: true },
    pin: String,
    investment: { type: Number, default: 0 },
    operational: { type: Boolean, default: false },
    monthlyTxns: { type: Number, default: 0 },
    account: new Schema(AccountSchema, { _id: false }),
    accountHistory: [new Schema({ ...AccountSchema, replacedOn: Date, replacedBy: String }, { _id: false })],
    settlementRequest: new Schema({ to: { type: String, enum: ['Active', 'Pending', 'Stopped'] }, reason: String, requestedBy: String, requestedByName: String, requestedAt: Date }, { _id: false }),
    settlementHistory: [{ _id: false, from: String, to: String, reason: String, requestedBy: String, requestedByName: String, requestedAt: Date, decision: String, decidedBy: String, decidedByName: String, decidedAt: Date, remark: String }],
    payout: new Schema(PayoutSchema, { _id: false }),
    payoutRequest: new Schema({ bank: String, accountNo: String, ifsc: String, status: { type: String, enum: ['Pending'] }, requestedBy: String, requestedByName: String, requestedAt: Date }, { _id: false }),
    payoutHistory: [new Schema({ ...PayoutSchema, replacedOn: Date, replacedBy: String }, { _id: false })],
    engineer: new Schema(EngineerSchema, { _id: false }),
    engineerHistory: [new Schema({ ...EngineerSchema, removedOn: Date, removedBy: String }, { _id: false })],
    manager: new Schema(ManagerSchema, { _id: false }),
    managerHistory: [new Schema({ ...ManagerSchema, removedOn: Date, removedBy: String }, { _id: false })],
    franchiseHistory: [{ _id: false, from: String, to: String, at: Date, by: String, transferId: String, reason: String }],
    tis: new Schema({ createdBy: String, otherName: String, responsible: String, createdOn: String, photos: Number, verification: { type: String, enum: ['Pending', 'Verified', 'Rejected'] }, verifiedBy: String, remarks: String }, { _id: false }),
    steps: { type: Schema.Types.Mixed, default: {} },
    legal: { type: Schema.Types.Mixed, default: {} },
    installation: { type: String, enum: STEP_STATUSES, default: 'Not Started' },
    createdBy: String,
  },
  { versionKey: false, timestamps: true, minimize: false },
)
export const Site = mongoose.model<SiteDoc>('Site', SiteSchema)

export const projectStatusOf = (s: Pick<SiteDoc, 'steps'>) => (COMPLETION_STEPS.every((c) => s.steps?.[c.key]?.status === 'Completed') ? 'Completed' : 'Incomplete')
export const legalStatusOf = (s: Pick<SiteDoc, 'legal'>) => (LEGAL_DOCS.every((d) => s.legal?.[d]?.final === 'Complete') ? 'Complete' : 'Pending')
export const accountStatusOf = (s: Pick<SiteDoc, 'account'>) => (s.account?.approval === 'Approved' ? 'Mapped' : s.account ? 'Approval Pending' : 'Pending')
