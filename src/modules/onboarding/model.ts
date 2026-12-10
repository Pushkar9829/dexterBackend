import mongoose, { Schema } from 'mongoose'
import { softDeletePlugin, type SoftDeleteFields } from '../../db/softDelete.js'

// Onboarding: franchise applications (frontend data/applications.ts, applicationStore.ts), KYC verification
// (data/kyc.ts) and employee onboarding (data/employees.ts, employeeStore.ts).

export const APPLICANT_TYPES = ['Franchise', 'Master Franchise', 'Super Master Franchise'] as const
export const APP_STATUSES = ['Draft', 'Under review', 'KYC pending', 'Approved', 'Rejected'] as const
export type AppStatus = (typeof APP_STATUSES)[number]
export const GST_STATUSES = ['Pending', 'Uploaded', 'Verified'] as const
export type GstStatus = (typeof GST_STATUSES)[number]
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
  /** Admin verification of the submitted data and documents (maker-checker): KYC can start only after it. */
  adminApproval?: { by: string; byUserId: string; at: Date; note?: string }
  /**
   * GST certificate, which may come after registration (no hard validation): Pending (none yet) → Uploaded → Verified
   * by an Admin (or back to Pending with a reason). Mirrors the form's GST / MSME document when one was uploaded.
   */
  gst?: { status: GstStatus; fileId?: string; name?: string; gstin?: string; uploadedAt?: Date; uploadedBy?: string; uploadedByUserId?: string; verifiedAt?: Date; verifiedBy?: string; reason?: string; /** set when it was not checked on its own: approved together with the KYC case */ via?: string }
  /** Network records created when the application was approved (idempotent: never created twice). */
  network?: { frId: string; siteIds: string[]; skipped: { reason: string }[]; at: Date; by: string; /** form copied into the franchise dossier (approval / startup backfill) */ dossierCopied?: boolean; /** set when site installation started before final approval */ installation?: { siteId: string; atmId: string; installId?: string; at: Date; by: string; /** UAT 08.12 LOI gate: staff picked at start, the record opens once the LOI is verified */ pending?: { executive: string; crmExecutive: string; targetDate: string }; openedAt?: Date } }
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
    adminApproval: new Schema({ by: String, byUserId: String, at: Date, note: String }, { _id: false }),
    gst: new Schema({ status: { type: String, enum: GST_STATUSES }, fileId: String, name: String, gstin: String, uploadedAt: Date, uploadedBy: String, uploadedByUserId: String, verifiedAt: Date, verifiedBy: String, reason: String }, { _id: false }),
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
/** Client 08.12.2026: six KYC documents, each verified or rejected (with a reason) on its own. */
export const KYC_DOCS = ['PAN Card', 'Aadhaar', 'GST', 'MSME', 'Rent Agreement', 'EB Bill'] as const
export type KycDocType = (typeof KYC_DOCS)[number]
/** Needed before KYC can be approved; GST and MSME are optional but, once uploaded, must be verified too. */
export const KYC_REQUIRED_DOCS: KycDocType[] = ['PAN Card', 'Aadhaar', 'Rent Agreement', 'EB Bill']
export const KYC_DOC_REVIEW = ['Pending', 'Verified', 'Rejected'] as const
export type KycDocReview = { status: (typeof KYC_DOC_REVIEW)[number]; reason?: string; by?: string; byUserId?: string; at?: Date; method?: 'Manual' | 'API' }
// 'Awaiting admin approval': opened at submission so the record shows in KYC at once; no verification until the
// application is admin-approved (UAT 06.12.2026 §17–18).
export const KYC_CASE_STATUSES = ['Awaiting admin approval', 'Under Verification', 'Approved', 'Resubmission requested'] as const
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
  docs: { type: KycDocType; versions: KycDocVersion[]; checked: boolean; review?: KycDocReview }[]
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
    docs: [{ _id: false, type: { type: String, enum: KYC_DOCS }, checked: Boolean, versions: [{ _id: false, v: Number, fileId: String, file: String, at: Date, by: String }], review: new Schema({ status: { type: String, enum: KYC_DOC_REVIEW }, reason: String, by: String, byUserId: String, at: Date, method: { type: String, enum: ['Manual', 'API'] } }, { _id: false }) }],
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
