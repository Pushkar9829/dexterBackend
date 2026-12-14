import mongoose, { Schema } from 'mongoose'
import { ROLES, type Role } from '../../config/constants.js'

// PVC mandatory compliance (spec "PVC – Police Verification Certificate – Mandatory Compliance", 05.10.2026).
// PVC is a condition on a PERSON: persons (pvc_persons) → versioned certificates (pvc_certificates) → reminders with
// acknowledgement (pvc_notifications) → time-limited overrides (pvc_overrides), driven by one policy (pvc_policy).
// The per-site PVC register (legal_pvc, model.ts) stays as it is; a site record may point at a person (personId).

// client 13.12.2026: police verification type FR / MF / SMF (super master franchisee) / Employee / Vendor.
// Franchise staff are Employee with the franchise's frId. Old values: scripts/migrate-pvc-types.ts.
export const PERSON_TYPES = ['FR', 'MF', 'SMF', 'Employee', 'Vendor'] as const
/** Old person type → new (client 13.12.2026). */
export const LEGACY_PERSON_TYPE: Record<string, PersonType> = { Franchisee: 'FR', 'Master Franchisee': 'MF', 'Franchise Staff': 'Employee', 'Team Member': 'Employee', 'Field Executive': 'Employee', 'Service Personnel': 'Vendor', Consultant: 'Vendor', Other: 'Vendor' }
/** Owners of a franchise (their PVC counts for the franchise's sites). */
export const OWNER_TYPES: readonly PersonType[] = ['FR', 'MF', 'SMF']
export type PersonType = (typeof PERSON_TYPES)[number]
export const PERSON_STATUSES = ['Active', 'Exited'] as const

/** Stored certificate workflow status. Expiring soon / Renewal required / Active are derived from the dates. */
export const CERT_STATUSES = ['Draft', 'Submitted', 'Under verification', 'Verified', 'Approved', 'Rejected', 'Modification required', 'Expired', 'Superseded'] as const
export type CertStatus = (typeof CERT_STATUSES)[number]
/** Statuses still moving through submit → verify → approve. */
export const IN_FLIGHT: CertStatus[] = ['Draft', 'Submitted', 'Under verification', 'Verified']
export const MODIFICATION_REASONS = ['WRONG_DOCUMENT', 'WRONG_PERSON', 'UNCLEAR_DOCUMENT', 'INCORRECT_DETAILS', 'INVALID_CERTIFICATE', 'EXPIRED_CERTIFICATE', 'VERIFICATION_ISSUE', 'OTHER'] as const

export const BLOCK_LEVELS = ['None', 'Warning', 'Restricted', 'Hard block'] as const
export type BlockLevel = (typeof BLOCK_LEVELS)[number]
/** Operations other modules guard with assertPvcCompliance (Restricted blocks only the ones listed in the policy). */
export const PVC_OPERATIONS = ['task.assign', 'franchise.activate', 'site.assign', 'cash.handling', 'field.visit'] as const
export type PvcOperation = (typeof PVC_OPERATIONS)[number]

export type PvcPolicyDoc = {
  _id: string
  name: string
  active: boolean
  mandatory: boolean
  applicablePersonTypes: PersonType[]
  reminders: { d30: boolean; d15: boolean; d7: boolean; daily: boolean; afterExpiry: boolean; notSubmitted: boolean }
  expiringSoonDays: number
  escalationEnabled: boolean
  /** Unacknowledged reminders go to the manager after this many days, to compliance after twice as many. */
  escalateAfterDays: number
  acknowledgementRequired: boolean
  reuploadAfterApprovalRestricted: boolean
  overrideAllowed: boolean
  maxOverrideDays: number
  waiverCountsAsCompliant: boolean
  blockingEnabled: boolean
  levels: { notSubmitted: BlockLevel; pendingVerification: BlockLevel; rejected: BlockLevel; modificationRequired: BlockLevel; expired: BlockLevel; expiringSoon: BlockLevel }
  restrictedOperations: PvcOperation[]
  verifierRoles: Role[]
  approverRoles: Role[]
  overrideRoles: Role[]
  /** Compliance escalation contacts (employee ids). */
  complianceEmployeeIds: string[]
  updatedBy?: string
  updatedAt?: Date
}
export const DEFAULT_PVC_POLICY: Omit<PvcPolicyDoc, '_id'> = {
  name: 'Standard PVC compliance',
  active: true,
  mandatory: true,
  applicablePersonTypes: ['FR', 'MF', 'SMF', 'Employee', 'Vendor'],
  reminders: { d30: true, d15: true, d7: true, daily: true, afterExpiry: true, notSubmitted: true },
  expiringSoonDays: 30,
  escalationEnabled: true,
  escalateAfterDays: 2,
  acknowledgementRequired: true,
  reuploadAfterApprovalRestricted: true,
  overrideAllowed: true,
  maxOverrideDays: 90,
  waiverCountsAsCompliant: true,
  blockingEnabled: true,
  levels: { notSubmitted: 'Restricted', pendingVerification: 'Warning', rejected: 'Restricted', modificationRequired: 'Restricted', expired: 'Hard block', expiringSoon: 'Warning' },
  restrictedOperations: ['task.assign', 'franchise.activate'],
  verifierRoles: ['Legal Team'],
  approverRoles: ['Super Admin', 'Admin', 'Project Head'],
  overrideRoles: ['Super Admin', 'Admin'],
  complianceEmployeeIds: ['EMP-011'],
}
const lvl = { type: String, enum: BLOCK_LEVELS }
const PolicySchema = new Schema<PvcPolicyDoc>(
  {
    _id: { type: String, default: 'default' },
    name: String,
    active: Boolean,
    mandatory: Boolean,
    applicablePersonTypes: [{ type: String, enum: PERSON_TYPES }],
    reminders: { d30: Boolean, d15: Boolean, d7: Boolean, daily: Boolean, afterExpiry: Boolean, notSubmitted: Boolean },
    expiringSoonDays: Number,
    escalationEnabled: Boolean,
    escalateAfterDays: Number,
    acknowledgementRequired: Boolean,
    reuploadAfterApprovalRestricted: Boolean,
    overrideAllowed: Boolean,
    maxOverrideDays: Number,
    waiverCountsAsCompliant: Boolean,
    blockingEnabled: Boolean,
    levels: { notSubmitted: lvl, pendingVerification: lvl, rejected: lvl, modificationRequired: lvl, expired: lvl, expiringSoon: lvl },
    restrictedOperations: [{ type: String, enum: PVC_OPERATIONS }],
    verifierRoles: [{ type: String, enum: ROLES }],
    approverRoles: [{ type: String, enum: ROLES }],
    overrideRoles: [{ type: String, enum: ROLES }],
    complianceEmployeeIds: [String],
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const PvcPolicy = mongoose.model<PvcPolicyDoc>('PvcPolicy', PolicySchema, 'pvc_policy')

export type PvcPersonDoc = {
  personId: string
  personType: PersonType
  name: string
  mobile?: string
  email?: string
  employeeId?: string
  userId?: string
  frId?: string
  masterFrId?: string
  franchiseName?: string
  managerEmployeeId?: string
  status: (typeof PERSON_STATUSES)[number]
  pvcMandatory: boolean
  /** Cached result of the last compliance evaluation (the live value is always recomputed on read). */
  complianceStatus: string
  complianceReason?: string
  complianceUpdatedAt?: Date
  /** Set by "request modification": the person may upload a replacement while an approved PVC is locked. */
  reuploadAllowed: boolean
  joinedAt?: string
  exitedAt?: string
  exitReason?: string
  createdBy: string
  createdAt: Date
  updatedAt: Date
}
const PersonSchema = new Schema<PvcPersonDoc>(
  {
    personId: { type: String, required: true, unique: true },
    personType: { type: String, enum: PERSON_TYPES, required: true, index: true },
    name: { type: String, required: true, trim: true },
    mobile: String,
    email: { type: String, lowercase: true, trim: true },
    employeeId: { type: String, index: true, sparse: true },
    userId: { type: String, index: true, sparse: true },
    frId: { type: String, index: true },
    masterFrId: String,
    franchiseName: String,
    managerEmployeeId: String,
    status: { type: String, enum: PERSON_STATUSES, default: 'Active', index: true },
    pvcMandatory: { type: Boolean, default: true },
    complianceStatus: { type: String, default: 'NOT_REQUIRED' },
    complianceReason: String,
    complianceUpdatedAt: Date,
    reuploadAllowed: { type: Boolean, default: false },
    joinedAt: String,
    exitedAt: String,
    exitReason: String,
    createdBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const PvcPerson = mongoose.model<PvcPersonDoc>('PvcPerson', PersonSchema, 'pvc_persons')

export type Stamp = { userId: string; name: string; role: string; at: Date }
export type PvcCertDoc = {
  certId: string
  personId: string
  versionNo: number
  isCurrent: boolean
  certificateNumber: string
  issuingAuthority: string
  policeStation: string
  issueDate: string
  expiryDate: string
  fileId?: string
  fileName: string
  fileSizeKb?: number
  status: CertStatus
  verificationStatus: 'Pending' | 'Verified' | 'Rejected'
  approvalStatus: 'Pending' | 'Approved' | 'Rejected'
  locked: boolean
  source: 'Workspace' | 'Self-service' | 'Mobile app'
  submitted?: Stamp
  verificationStarted?: Stamp
  verified?: Stamp
  approved?: Stamp
  rejectionReason?: string
  modificationCode?: string
  modificationReason?: string
  modificationRequested?: Stamp
  /** Previous version this one replaces (renewal / modification). */
  replaces?: string
  supersededBy?: string
  /** Linked per-site PVC register record (legal_pvc), when there is one. */
  sitePvcId?: string
  remark?: string
  deleted: boolean
  createdBy: string
  createdAt: Date
  updatedAt: Date
}
const StampSchema = new Schema({ userId: String, name: String, role: String, at: Date }, { _id: false })
const CertSchema = new Schema<PvcCertDoc>(
  {
    certId: { type: String, required: true, unique: true },
    personId: { type: String, required: true, index: true },
    versionNo: { type: Number, default: 1 },
    isCurrent: { type: Boolean, default: false, index: true },
    certificateNumber: { type: String, default: '' },
    issuingAuthority: { type: String, default: '' },
    policeStation: { type: String, default: '' },
    issueDate: { type: String, default: '' },
    expiryDate: { type: String, default: '', index: true },
    fileId: String,
    fileName: { type: String, default: '' },
    fileSizeKb: Number,
    status: { type: String, enum: CERT_STATUSES, required: true, index: true },
    verificationStatus: { type: String, enum: ['Pending', 'Verified', 'Rejected'], default: 'Pending' },
    approvalStatus: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Pending' },
    locked: { type: Boolean, default: false },
    source: { type: String, enum: ['Workspace', 'Self-service', 'Mobile app'], default: 'Workspace' },
    submitted: StampSchema,
    verificationStarted: StampSchema,
    verified: StampSchema,
    approved: StampSchema,
    rejectionReason: String,
    modificationCode: String,
    modificationReason: String,
    modificationRequested: StampSchema,
    replaces: String,
    supersededBy: String,
    sitePvcId: String,
    remark: String,
    deleted: { type: Boolean, default: false },
    createdBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const PvcCertificate = mongoose.model<PvcCertDoc>('PvcCertificate', CertSchema, 'pvc_certificates')

export const NOTIFICATION_TYPES = ['30_DAY', '15_DAY', '7_DAY', 'DAILY', 'EXPIRY_DAY', 'EXPIRED_DAILY', 'NOT_SUBMITTED', 'MANUAL'] as const
export type PvcNotificationType = (typeof NOTIFICATION_TYPES)[number]
export type PvcNotificationDoc = {
  notificationId: string
  personId: string
  certId?: string
  type: PvcNotificationType
  priority: 'Medium' | 'High' | 'Critical'
  daysRemaining?: number
  /** Idempotency key: one notification per person + type + key (a day, or a certificate for 30 / 15-day alerts). */
  dedupeKey: string
  text: string
  recipients: { userId?: string; email?: string; name?: string }[]
  scheduledAt: Date
  sentAt?: Date
  deliveredAt?: Date
  viewedAt?: Date
  acknowledgedAt?: Date
  acknowledgedBy?: string
  acknowledgedNote?: string
  status: 'Pending' | 'Sent' | 'Delivered' | 'Viewed' | 'Acknowledged' | 'Cancelled'
  escalationLevel: number
  escalations: { level: number; at: Date; to: string[] }[]
  inAppIds: string[]
  createdAt: Date
}
const NotificationSchema = new Schema<PvcNotificationDoc>(
  {
    notificationId: { type: String, required: true, unique: true },
    personId: { type: String, required: true, index: true },
    certId: String,
    type: { type: String, enum: NOTIFICATION_TYPES, required: true },
    priority: { type: String, enum: ['Medium', 'High', 'Critical'], default: 'Medium' },
    daysRemaining: Number,
    dedupeKey: { type: String, required: true },
    text: String,
    recipients: [{ _id: false, userId: String, email: String, name: String }],
    scheduledAt: Date,
    sentAt: Date,
    deliveredAt: Date,
    viewedAt: Date,
    acknowledgedAt: Date,
    acknowledgedBy: String,
    acknowledgedNote: String,
    status: { type: String, enum: ['Pending', 'Sent', 'Delivered', 'Viewed', 'Acknowledged', 'Cancelled'], default: 'Pending', index: true },
    escalationLevel: { type: Number, default: 0 },
    escalations: [{ _id: false, level: Number, at: Date, to: [String] }],
    inAppIds: [String],
  },
  { versionKey: false, timestamps: { createdAt: true, updatedAt: false } },
)
NotificationSchema.index({ personId: 1, type: 1, dedupeKey: 1 }, { unique: true })
export const PvcNotification = mongoose.model<PvcNotificationDoc>('PvcNotification', NotificationSchema, 'pvc_notifications')

export type PvcOverrideDoc = {
  overrideId: string
  personId: string
  kind: 'Override' | 'Waiver'
  reason: string
  remarks?: string
  startDate: string
  endDate: string
  approvedBy: Stamp
  status: 'Active' | 'Scheduled' | 'Expired' | 'Revoked'
  revoked?: Stamp & { reason: string }
  createdAt: Date
}
const OverrideSchema = new Schema<PvcOverrideDoc>(
  {
    overrideId: { type: String, required: true, unique: true },
    personId: { type: String, required: true, index: true },
    kind: { type: String, enum: ['Override', 'Waiver'], default: 'Override' },
    reason: { type: String, required: true },
    remarks: String,
    startDate: { type: String, required: true },
    endDate: { type: String, required: true },
    approvedBy: StampSchema,
    status: { type: String, enum: ['Active', 'Scheduled', 'Expired', 'Revoked'], default: 'Active', index: true },
    revoked: new Schema({ userId: String, name: String, role: String, at: Date, reason: String }, { _id: false }),
  },
  { versionKey: false, timestamps: { createdAt: true, updatedAt: false } },
)
export const PvcOverride = mongoose.model<PvcOverrideDoc>('PvcOverride', OverrideSchema, 'pvc_overrides')
