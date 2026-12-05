import mongoose, { Schema } from 'mongoose'

// Projects (frontend data/projects.ts) + Site Installation (frontend data/siteInstallation.ts).

// ── Project overlay on the Site Master (one per site) ──
export const LIFECYCLES = ['Pipeline', 'Active', 'Incomplete', 'Completed', 'Closed', 'Archived'] as const
export type Lifecycle = (typeof LIFECYCLES)[number]
export const PENDING_CATEGORIES = ['Legal – Incomplete', 'Agreement – Incomplete', 'Site Installation – Incomplete', 'Documentation – Incomplete', 'Account Setup – Incomplete'] as const
export const SITE_CATEGORIES = ['Metro', 'Urban', 'Semi-Urban', 'Rural'] as const
export type OwnershipChange = { at: Date; by: string; field: 'Project Executive' | 'Site Owner'; from: string; to: string; reason: string }
export type ProjectDoc = {
  projectId: string
  siteId: string
  loiNumber: string
  siteName: string
  siteCategory: string
  siteOwner: string
  executive: string
  /** Employee id of the assigned Project Executive (name above is the snapshot shown in lists). */
  executiveId?: string
  createdBy: string
  startDate?: string
  targetDate: string
  closure?: { status: 'Closed' | 'Archived'; at: Date; by: string; reason: string }
  ownership: OwnershipChange[]
  updatedBy: string
  createdAt: Date
  updatedAt: Date
}
const ProjectSchema = new Schema<ProjectDoc>(
  {
    projectId: { type: String, required: true, index: true },
    siteId: { type: String, required: true, unique: true },
    loiNumber: { type: String, default: '' },
    siteName: String,
    siteCategory: { type: String, default: '' },
    siteOwner: { type: String, default: '' },
    executive: { type: String, default: 'Unassigned' },
    executiveId: { type: String, index: true },
    createdBy: String,
    startDate: String,
    targetDate: String,
    closure: new Schema({ status: { type: String, enum: ['Closed', 'Archived'] }, at: Date, by: String, reason: String }, { _id: false }),
    ownership: [{ _id: false, at: Date, by: String, field: { type: String, enum: ['Project Executive', 'Site Owner'] }, from: String, to: String, reason: String }],
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
// controlled uniqueness of the LOI number (empty allowed for sites without one yet)
ProjectSchema.index({ loiNumber: 1 }, { unique: true, partialFilterExpression: { loiNumber: { $gt: '' } } })
export const BizProject = mongoose.model<ProjectDoc>('BizProject', ProjectSchema, 'projects')

export type ProjectEventDoc = { eventId: string; siteId: string; ref: string; at: Date; by: string; byUserId: string; action: string; detail?: string }
const ProjectEventSchema = new Schema<ProjectEventDoc>({ eventId: { type: String, unique: true }, siteId: { type: String, index: true }, ref: { type: String, index: true }, at: { type: Date, default: () => new Date() }, by: String, byUserId: String, action: String, detail: String }, { versionKey: false })
export const ProjectEvent = mongoose.model<ProjectEventDoc>('ProjectEvent', ProjectEventSchema, 'project_events')

// ── Configurable checklists (Setup) ──
export type ChecklistItem = { key: string; label: string; statuses: string[]; photos: 'Multiple' | 'Optional' | 'None'; mandatory: boolean; active: boolean }
export type ChecklistConfigDoc = { _id: string; readiness: ChecklistItem[]; equipment: ChecklistItem[]; updatedBy?: string; version: number }
const ItemSchema = new Schema({ key: String, label: String, statuses: [String], photos: { type: String, enum: ['Multiple', 'Optional', 'None'] }, mandatory: Boolean, active: Boolean }, { _id: false })
const ChecklistConfigSchema = new Schema<ChecklistConfigDoc>({ _id: String, readiness: [ItemSchema], equipment: [ItemSchema], updatedBy: String, version: { type: Number, default: 1 } }, { versionKey: false, timestamps: true })
export const InstallChecklistConfig = mongoose.model<ChecklistConfigDoc>('InstallChecklistConfig', ChecklistConfigSchema, 'install_checklists')

const CK = (key: string, label: string, statuses: string[], photos: ChecklistItem['photos'] = 'Multiple', mandatory = true): ChecklistItem => ({ key, label, statuses, photos, mandatory, active: true })
export const DEFAULT_CHECKLISTS: Pick<ChecklistConfigDoc, 'readiness' | 'equipment'> = {
  readiness: ['TIS Status', 'Electrical Work', 'DB Box', 'Signage Board', 'Lollypop', 'Grouting', 'Monkey Cage', 'Hitachi Branding'].map((l) => CK(l.toLowerCase().replace(/\W+/g, '_'), l, ['Complete', 'Pending', 'N/A'])),
  equipment: [
    CK('atm_type', 'ATM Machine Type', ['Delivered', 'Pending']),
    CK('atm_installed', 'ATM Machine', ['Installed', 'Pending']),
    CK('it', 'Isolation Transformer (IT)', ['Done', 'Pending']),
    CK('stabilizer', 'Stabilizer', ['Done', 'Pending']),
    CK('ups', 'UPS', ['Done', 'Pending']),
    CK('battery', 'Battery', ['Delivered', 'Pending']),
    CK('battery_cage', 'Battery Cage', ['Done', 'Pending']),
    CK('camera', 'Camera', ['Done', 'Pending']),
    CK('dvr', 'DVR', ['Done', 'Pending']),
    CK('vsat', 'V-SAT / Router', ['Installed', 'Pending']),
    CK('vsat_company', 'V-SAT / Router Company', ['Company name', 'N/A'], 'Optional', false),
  ],
}

// ── Site Installation ──
export const STAGES = [
  { key: 'info', n: 1, label: 'Franchise & Site Info' },
  { key: 'readiness', n: 2, label: 'Initial Readiness' },
  { key: 'equipment', n: 3, label: 'Equipment Installation' },
  { key: 'activation', n: 4, label: 'Operational Activation' },
  { key: 'documentation', n: 5, label: 'Documentation & Account' },
  { key: 'final', n: 6, label: 'Final Status' },
] as const
export type StageKey = (typeof STAGES)[number]['key']
export const PHOTO_STAGES = ['readiness', 'equipment', 'activation', 'documentation'] as const
export type PhotoStage = (typeof PHOTO_STAGES)[number]
export const ENTRY_STAGES = ['readiness', 'equipment', 'documentation'] as const
export type EntryStage = (typeof ENTRY_STAGES)[number]
export type ItemReview = 'Not Reviewed' | 'Verified' | 'Correction Requested'
export type ActorRole = 'Franchise' | 'CRM' | 'Admin' | 'System'
export const DOC_FIELDS: { key: string; label: string }[] = [
  { key: 'loi', label: 'LOI Status' },
  { key: 'affidavit', label: 'Affidavit Status' },
  { key: 'agreement', label: 'Agreement Status' },
  { key: 'apnaApp', label: 'Apna App Registration' },
  { key: 'wla', label: 'WLA Account Status' },
  { key: 'payout', label: 'Payout Account Status' },
  { key: 'gst', label: 'GST Status' },
]
export const DOC_STATUSES = ['Pending', 'Submitted', 'Complete', 'N/A'] as const
export const INSTALL_STATUSES = ['In Progress', 'Submitted by Franchise', 'Correction Requested', 'Pending Admin Approval', 'Rejected by Admin', 'Approved', 'Reopened'] as const
export type InstallStatus = (typeof INSTALL_STATUSES)[number]

export type ChecklistEntry = { status: string; value?: string; franchiseRemark?: string; crmReview: ItemReview; crmRemark?: string; updatedBy?: string; updatedAt?: Date; /** Set when the status is read live from its source module (Legal / Finance / TIS register). */ linked?: string }
export type InstallPhoto = {
  photoId: string
  stage: PhotoStage
  itemKey: string
  name: string
  fileId?: string
  source: 'GPS Camera' | 'Gallery' | 'CRM Upload'
  gps?: string
  uploadedBy: string
  uploadedByUserId: string
  uploadedByRole: ActorRole
  uploadedAt: Date
  review: 'Pending Review' | 'Accepted' | 'Rejected'
  reviewedBy?: string
  reviewedAt?: Date
  rejectReason?: string
  deleted?: { by: string; at: Date; reason: string }
  replacedById?: string
  replacesId?: string
  /** Rule-based photo checks (server-side, no external AI): file type / size / count / duplicate hash. */
  mime?: string
  sizeKb?: number
  hash?: string
  angle?: string
  checks?: PhotoCheck[]
}
export type PhotoCheck = { code: string; level: 'error' | 'warning'; message: string }
export type Activation = { techLive: 'Pending' | 'Live'; techLiveDate: string; cashLive: 'Pending' | 'Live'; cashLiveDate: string; projectionDate: string; remarks: string; crmReview: ItemReview; crmRemark?: string }
/** Sumit 8d8afe2 "6. Engineers Contact Details" (ATM / UPS / Network engineer name + number). */
export type InstallEngineers = { atmEngineerName: string; atmEngineerNumber: string; upsEngineerName: string; upsEngineerNumber: string; networkEngineerName: string; networkEngineerNumber: string }
export const ENGINEER_FIELDS = ['atmEngineerName', 'atmEngineerNumber', 'upsEngineerName', 'upsEngineerNumber', 'networkEngineerName', 'networkEngineerNumber'] as const
export type InstallHistory = { at: Date; by: string; role: ActorRole; action: string; detail?: string }
export type ApprovedVersion = { version: number; approvedAt: Date; approvedBy: string; remarks: string; snapshot: unknown; reopenedAt?: Date; reopenedBy?: string; reopenReason?: string }

export type InstallDoc = {
  installId: string
  siteId: string
  atmId: string
  frId: string
  executive: string
  crmExecutive: string
  /** Employee ids behind the name snapshots (tasks, e-mails and record scope follow these). */
  executiveId?: string
  crmExecutiveId?: string
  startedAt: Date
  startedBy: string
  targetDate: string
  readiness: Record<string, ChecklistEntry>
  equipment: Record<string, ChecklistEntry>
  documentation: Record<string, ChecklistEntry>
  activation: Activation
  photos: InstallPhoto[]
  finalRemarks: string
  /** Sumit 8d8afe2 "5. Final Status › Status Date" (free text, DD.MM.YYYY). */
  statusDate?: string
  engineers?: Partial<InstallEngineers>
  status: InstallStatus
  franchiseSubmittedAt?: Date
  submittedBy?: string
  submittedByUserId?: string
  submittedAt?: Date
  approval: 'Not Submitted' | 'Pending' | 'Approved' | 'Rejected'
  approvedBy?: string
  approvedAt?: Date
  adminRemarks?: string
  locked: boolean
  versions: ApprovedVersion[]
  history: InstallHistory[]
  createdAt: Date
  updatedAt: Date
}
const PhotoSchema = new Schema(
  {
    photoId: String, stage: { type: String, enum: PHOTO_STAGES }, itemKey: String, name: String, fileId: String, source: { type: String, enum: ['GPS Camera', 'Gallery', 'CRM Upload'] }, gps: String,
    uploadedBy: String, uploadedByUserId: String, uploadedByRole: String, uploadedAt: Date, review: { type: String, enum: ['Pending Review', 'Accepted', 'Rejected'] }, reviewedBy: String, reviewedAt: Date, rejectReason: String,
    deleted: new Schema({ by: String, at: Date, reason: String }, { _id: false }), replacedById: String, replacesId: String,
    mime: String, sizeKb: Number, hash: String, angle: String, checks: [{ _id: false, code: String, level: String, message: String }],
  },
  { _id: false },
)
const InstallSchema = new Schema<InstallDoc>(
  {
    installId: { type: String, required: true, unique: true },
    siteId: { type: String, required: true, index: true },
    atmId: String,
    frId: { type: String, required: true, index: true },
    executive: String,
    crmExecutive: String,
    executiveId: { type: String, index: true },
    crmExecutiveId: { type: String, index: true },
    startedAt: Date,
    startedBy: String,
    targetDate: String,
    readiness: { type: Schema.Types.Mixed, default: {} },
    equipment: { type: Schema.Types.Mixed, default: {} },
    documentation: { type: Schema.Types.Mixed, default: {} },
    activation: { type: Schema.Types.Mixed, default: {} },
    photos: [PhotoSchema],
    finalRemarks: { type: String, default: '' },
    statusDate: { type: String, default: '' },
    engineers: new Schema(Object.fromEntries(ENGINEER_FIELDS.map((k) => [k, { type: String, default: '' }])), { _id: false }),
    status: { type: String, enum: INSTALL_STATUSES, index: true },
    franchiseSubmittedAt: Date,
    submittedBy: String,
    submittedByUserId: String,
    submittedAt: Date,
    approval: { type: String, enum: ['Not Submitted', 'Pending', 'Approved', 'Rejected'], default: 'Not Submitted' },
    approvedBy: String,
    approvedAt: Date,
    adminRemarks: String,
    locked: { type: Boolean, default: false },
    versions: [{ _id: false, version: Number, approvedAt: Date, approvedBy: String, remarks: String, snapshot: Schema.Types.Mixed, reopenedAt: Date, reopenedBy: String, reopenReason: String }],
    history: [{ _id: false, at: Date, by: String, role: String, action: String, detail: String }],
  },
  { versionKey: false, timestamps: true, minimize: false },
)
export const SiteInstallation = mongoose.model<InstallDoc>('SiteInstallation', InstallSchema, 'site_installations')
