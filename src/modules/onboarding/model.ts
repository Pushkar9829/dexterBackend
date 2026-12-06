import mongoose, { Schema } from 'mongoose'
import { softDeletePlugin, type SoftDeleteFields } from '../../db/softDelete.js'

// Onboarding: franchise applications (frontend data/applications.ts, applicationStore.ts), KYC verification
// (data/kyc.ts) and employee onboarding (data/employees.ts, employeeStore.ts).

export const APPLICANT_TYPES = ['Franchise', 'Master Franchise', 'Super Master Franchise'] as const
export const APP_STATUSES = ['Draft', 'Under review', 'KYC pending', 'Approved', 'Rejected'] as const
export type AppStatus = (typeof APP_STATUSES)[number]
export type AppHistory = { at: Date; by: string; byUserId: string; from?: AppStatus; to: AppStatus; note?: string }
export type ApplicationDoc = {
  appId: string
  applicantName: string
  applicantEmail: string
  type: (typeof APPLICANT_TYPES)[number]
  status: AppStatus
  /** The wizard form as submitted (all sections; free-form keys from the frontend ApplicationForm). */
  form: Record<string, unknown>
  state?: string
  city?: string
  source?: string
  kycCaseId?: string
  decision?: { by: string; byUserId: string; at: Date; reason?: string }
  /** Network records created when the application was approved (idempotent: never created twice). */
  network?: { frId: string; siteIds: string[]; skipped: { reason: string }[]; at: Date; by: string; /** form copied into the franchise dossier (approval / startup backfill) */ dossierCopied?: boolean }
  history: AppHistory[]
  createdBy: string
  submittedAt?: Date
  createdAt: Date
  updatedAt: Date
}
const ApplicationSchema = new Schema<ApplicationDoc>(
  {
    appId: { type: String, required: true, unique: true },
    applicantName: { type: String, required: true },
    applicantEmail: String,
    type: { type: String, enum: APPLICANT_TYPES, default: 'Franchise' },
    status: { type: String, enum: APP_STATUSES, required: true, index: true },
    form: { type: Schema.Types.Mixed, default: {} },
    state: { type: String, index: true },
    city: String,
    source: String,
    kycCaseId: String,
    decision: new Schema({ by: String, byUserId: String, at: Date, reason: String }, { _id: false }),
    network: { type: Schema.Types.Mixed },
    history: [{ _id: false, at: Date, by: String, byUserId: String, from: String, to: String, note: String }],
    createdBy: String,
    submittedAt: Date,
  },
  { versionKey: false, timestamps: true, minimize: false },
)
ApplicationSchema.plugin(softDeletePlugin)
export const OnboardingApplication = mongoose.model<ApplicationDoc & SoftDeleteFields>('OnboardingApplication', ApplicationSchema, 'onboarding_applications')

// ── KYC verification cases ──
export const KYC_DOCS = ['PAN Card', 'Aadhaar', 'Rent Agreement'] as const
export const KYC_CASE_STATUSES = ['Under Verification', 'Approved', 'Resubmission requested'] as const
export type KycCaseStatus = (typeof KYC_CASE_STATUSES)[number]
export type KycDocVersion = { v: number; fileId?: string; file: string; at: Date; by: string }
export type KycCaseDoc = {
  caseId: string
  franchiseId?: string
  applicationId?: string
  applicant: string
  loi: string
  region: string
  status: KycCaseStatus
  docs: { type: (typeof KYC_DOCS)[number]; versions: KycDocVersion[]; checked: boolean }[]
  /** Aadhaar is never stored in full (last 4 digits only — DPDP data minimisation). */
  fields: { pan: string; entityType: string; nameOnPan: string; fatherName?: string; dob: string; aadhaarLast4: string; address: string }
  note: string
  checklist: { panActive: boolean; aadhaarConsent: boolean; addressLegible: boolean; rentValid: boolean }
  api?: { at: Date; nameMatch: number; panStatus: string; providerRef: string; provider: string }
  decision?: { by: string; byUserId: string; at: Date; reason?: string }
  submittedBy?: string
  submittedAt: Date
  history: { at: Date; by: string; action: string; detail?: string }[]
  createdAt: Date
  updatedAt: Date
}
const KycCaseSchema = new Schema<KycCaseDoc>(
  {
    caseId: { type: String, required: true, unique: true },
    franchiseId: { type: String, index: true },
    applicationId: { type: String, index: true },
    applicant: String,
    loi: String,
    region: String,
    status: { type: String, enum: KYC_CASE_STATUSES, default: 'Under Verification', index: true },
    docs: [{ _id: false, type: { type: String, enum: KYC_DOCS }, checked: Boolean, versions: [{ _id: false, v: Number, fileId: String, file: String, at: Date, by: String }] }],
    fields: { pan: String, entityType: String, nameOnPan: String, fatherName: String, dob: String, aadhaarLast4: String, address: String },
    note: { type: String, default: '' },
    checklist: { panActive: Boolean, aadhaarConsent: Boolean, addressLegible: Boolean, rentValid: Boolean },
    api: new Schema({ at: Date, nameMatch: Number, panStatus: String, providerRef: String, provider: String }, { _id: false }),
    decision: new Schema({ by: String, byUserId: String, at: Date, reason: String }, { _id: false }),
    submittedBy: String,
    submittedAt: Date,
    history: [{ _id: false, at: Date, by: String, action: String, detail: String }],
  },
  { versionKey: false, timestamps: true },
)
export const KycCase = mongoose.model<KycCaseDoc>('KycCase', KycCaseSchema, 'kyc_cases')

// ── Employee onboarding ──
export const EMP_STATUSES = ['Pending', 'Active', 'Probation', 'Inactive'] as const
export type OnbEmployeeDoc = {
  onboardingId: string
  employeeCode: string
  tpCode: string
  onboardAs: 'Permanent' | 'Contractual'
  fullName: string
  mobile: string
  email: string
  dateOfJoining: string
  status: (typeof EMP_STATUSES)[number]
  department: string
  designation: string
  reportingManager: string
  project?: string
  /** Remaining wizard sections (personal, address, education, experience, training, bank) as entered. */
  profile: Record<string, unknown>
  /** Phase-1 hierarchy employee created on activation. */
  employeeId?: string
  history: { at: Date; by: string; action: string; detail?: string }[]
  createdBy: string
  createdAt: Date
  updatedAt: Date
}
const OnbEmployeeSchema = new Schema<OnbEmployeeDoc>(
  {
    onboardingId: { type: String, required: true, unique: true },
    employeeCode: { type: String, required: true, unique: true },
    tpCode: { type: String, required: true, unique: true },
    onboardAs: { type: String, enum: ['Permanent', 'Contractual'], default: 'Permanent' },
    fullName: { type: String, required: true },
    mobile: String,
    email: { type: String, lowercase: true },
    dateOfJoining: String,
    status: { type: String, enum: EMP_STATUSES, default: 'Pending', index: true },
    department: { type: String, index: true },
    designation: String,
    reportingManager: String,
    project: String,
    profile: { type: Schema.Types.Mixed, default: {} },
    employeeId: String,
    history: [{ _id: false, at: Date, by: String, action: String, detail: String }],
    createdBy: String,
  },
  { versionKey: false, timestamps: true, minimize: false },
)
OnbEmployeeSchema.plugin(softDeletePlugin)
export const OnboardingEmployee = mongoose.model<OnbEmployeeDoc & SoftDeleteFields>('OnboardingEmployee', OnbEmployeeSchema, 'onboarding_employees')
