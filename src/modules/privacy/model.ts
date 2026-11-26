import mongoose, { Schema } from 'mongoose'

// DPDP compliance (frontend data/privacy.ts, pages/governance/privacy/*).

export const PRIORITIES = ['High', 'Medium', 'Low'] as const
export type Priority = (typeof PRIORITIES)[number]
export type PrivacySettingsDoc = {
  _id: string
  dpo: { name: string; designation: string; email: string; phone: string; address: string }
  grievanceSlaDays: Record<Priority, number>
  escalationAuthority: string
  rightsSlaDays: number
  /** DPDP Rules 2025, Rule 7 — detailed report to the Board within 72 h unless the Board allows more. */
  breachDetailedReportHours: number
  breachAlertRecipients: string[]
  updatedBy: string
  updatedAt: Date
}
const SettingsSchema = new Schema<PrivacySettingsDoc>({ _id: String, dpo: { name: String, designation: String, email: String, phone: String, address: String }, grievanceSlaDays: { High: Number, Medium: Number, Low: Number }, escalationAuthority: String, rightsSlaDays: Number, breachDetailedReportHours: Number, breachAlertRecipients: [String], updatedBy: String }, { versionKey: false, timestamps: true })
export const PrivacySettings = mongoose.model<PrivacySettingsDoc>('PrivacySettings', SettingsSchema, 'privacy_settings')
export const DEFAULT_PRIVACY_SETTINGS: Omit<PrivacySettingsDoc, '_id' | 'updatedAt'> = {
  dpo: { name: 'Kavita Rao', designation: 'Data Protection Officer / Grievance Officer', email: 'dpo@dexterindia.com', phone: '0120-4111111', address: 'A-12, Sector 63, Noida, Uttar Pradesh 201309' },
  grievanceSlaDays: { High: 7, Medium: 15, Low: 30 },
  escalationAuthority: 'Meera Iyer (Admin)',
  rightsSlaDays: 30,
  breachDetailedReportHours: 72,
  breachAlertRecipients: ['security@dexterindia.com', 'dpo@dexterindia.com', 'admin@dexterindia.com'],
  updatedBy: 'System',
}

export const LEGAL_BASES = ['Consent', 'Legitimate use — employment', 'Legitimate use — legal obligation', 'Legitimate use — voluntarily provided'] as const
export const CONSENT_CHANNELS = ['Mobile App', 'Web Portal', 'Paper form', 'Email', 'Self-service'] as const
export type ConsentDoc = { consentId: string; principal: string; principalRef: string; contact: string; principalType: 'Employee' | 'Franchisee' | 'Applicant' | 'Customer'; purpose: string; legalBasis: (typeof LEGAL_BASES)[number]; givenOn: Date; channel: string; noticeVersion: string; status: 'Active' | 'Withdrawn' | 'Expired'; withdrawnOn?: Date; createdAt: Date; updatedAt: Date }
const ConsentSchema = new Schema<ConsentDoc>({ consentId: { type: String, unique: true }, principal: String, principalRef: { type: String, index: true }, contact: String, principalType: { type: String, enum: ['Employee', 'Franchisee', 'Applicant', 'Customer'] }, purpose: String, legalBasis: { type: String, enum: LEGAL_BASES }, givenOn: Date, channel: String, noticeVersion: String, status: { type: String, enum: ['Active', 'Withdrawn', 'Expired'], default: 'Active', index: true }, withdrawnOn: Date }, { versionKey: false, timestamps: true })
export const PrivacyConsent = mongoose.model<ConsentDoc>('PrivacyConsent', ConsentSchema, 'privacy_consents')

export type ConsentEventDoc = { eventId: string; consentId: string; principal: string; principalRef: string; at: Date; action: 'Given' | 'Withdrawn' | 'Renewed'; purpose: string; channel: string; by: string; note?: string }
const ConsentEventSchema = new Schema<ConsentEventDoc>({ eventId: { type: String, unique: true }, consentId: { type: String, index: true }, principal: String, principalRef: { type: String, index: true }, at: Date, action: String, purpose: String, channel: String, by: String, note: String }, { versionKey: false })
export const PrivacyConsentEvent = mongoose.model<ConsentEventDoc>('PrivacyConsentEvent', ConsentEventSchema, 'privacy_consent_events')

export type NoticeDoc = { noticeId: string; version: string; title: string; language: string; publishedOn?: Date; status: 'Draft' | 'Published' | 'Superseded'; summary: string; updatedBy: string }
const NoticeSchema = new Schema<NoticeDoc>({ noticeId: { type: String, unique: true }, version: String, title: String, language: String, publishedOn: Date, status: { type: String, enum: ['Draft', 'Published', 'Superseded'] }, summary: String, updatedBy: String }, { versionKey: false, timestamps: true })
export const PrivacyNotice = mongoose.model<NoticeDoc>('PrivacyNotice', NoticeSchema, 'privacy_notices')

export const GRIEVANCE_CATEGORIES = ['Consent', 'Data Leak', 'Unauthorized Access', 'Data Correction', 'Data Deletion', 'Other'] as const
export const GRIEVANCE_STATUSES = ['Open', 'Under Review', 'In Progress', 'Resolved', 'Closed'] as const
export type GrievanceStatus = (typeof GRIEVANCE_STATUSES)[number]
export const OPEN_STATES: GrievanceStatus[] = ['Open', 'Under Review', 'In Progress']
export type HistoryEntry = { at: Date; actor: string; action: string; detail?: string }
export type GrievanceDoc = {
  grievanceId: string
  draft: boolean
  complainant: { name: string; mobile: string; email: string; ref?: string; userId?: string }
  verification: { method: '' | 'Registered account' | 'Email OTP' | 'Mobile OTP' | 'ID document'; verified: boolean; verifiedAt?: Date; by?: string }
  category: string
  subject: string
  description: string
  evidence: { fileId?: string; name: string; size: number }[]
  acknowledgedAt?: Date
  department: string
  officer: string
  priority: Priority
  status: GrievanceStatus
  slaDays: number
  dueAt: Date
  escalated: boolean
  escalatedAt?: Date
  escalatedTo?: string
  resolutionRemarks?: string
  closure?: { details: string; at: Date; by: string; userInformed: boolean }
  reopenCount: number
  communications: { at: Date; channel: 'Email' | 'SMS' | 'In-app' | 'Phone'; message: string; by: string }[]
  history: HistoryEntry[]
  source: 'Admin portal' | 'Self-service' | 'Mobile App'
  createdBy: string
  createdAt: Date
  updatedAt: Date
}
const Hist = [{ _id: false, at: Date, actor: String, action: String, detail: String }]
const GrievanceSchema = new Schema<GrievanceDoc>(
  {
    grievanceId: { type: String, unique: true },
    draft: { type: Boolean, default: false },
    complainant: { name: String, mobile: String, email: String, ref: String, userId: String },
    verification: new Schema({ method: String, verified: Boolean, verifiedAt: Date, by: String }, { _id: false }),
    category: String,
    subject: String,
    description: String,
    evidence: [{ _id: false, fileId: String, name: String, size: Number }],
    acknowledgedAt: Date,
    department: String,
    officer: String,
    priority: { type: String, enum: PRIORITIES, default: 'Medium' },
    status: { type: String, enum: GRIEVANCE_STATUSES, default: 'Open', index: true },
    slaDays: Number,
    dueAt: { type: Date, index: true },
    escalated: { type: Boolean, default: false },
    escalatedAt: Date,
    escalatedTo: String,
    resolutionRemarks: String,
    closure: new Schema({ details: String, at: Date, by: String, userInformed: Boolean }, { _id: false }),
    reopenCount: { type: Number, default: 0 },
    communications: [{ _id: false, at: Date, channel: String, message: String, by: String }],
    history: Hist,
    source: { type: String, enum: ['Admin portal', 'Self-service', 'Mobile App'] },
    createdBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const PrivacyGrievance = mongoose.model<GrievanceDoc>('PrivacyGrievance', GrievanceSchema, 'privacy_grievances')

export const BREACH_SEVERITIES = ['Critical', 'High', 'Medium', 'Low'] as const
export const BREACH_STATUSES = ['Open', 'Contained', 'Under Investigation', 'Closed'] as const
export type BreachDoc = {
  breachId: string
  draft: boolean
  title: string
  detectedAt: Date
  reportedAt: Date
  source: string
  description: string
  severity: (typeof BREACH_SEVERITIES)[number]
  dataTypes: string[]
  systems: string
  status: (typeof BREACH_STATUSES)[number]
  alert?: { at: Date; recipients: string[]; by: string }
  accessBlocks: { at: Date; kind: 'Account' | 'API' | 'System'; target: string; by: string }[]
  evidence: { at: Date; item: string; location: string; by: string }[]
  rootCause?: string
  securityGap?: string
  affectedUsers: { name: string; contact: string; dataTypes: string }[]
  userNotification?: { at: Date; channel: string; count: number; message: string; by: string }
  boardInitial?: { at: Date; ref: string; by: string }
  boardDetailed?: { at: Date; ref: string; by: string }
  boardExtension?: { until: Date; letterRef: string }
  correctiveActions: { actionId: string; action: string; owner: string; due: string; done: boolean }[]
  closure?: { at: Date; by: string; summary: string }
  history: HistoryEntry[]
  createdBy: string
  createdAt: Date
  updatedAt: Date
}
const BreachSchema = new Schema<BreachDoc>(
  {
    breachId: { type: String, unique: true },
    draft: { type: Boolean, default: false },
    title: String,
    detectedAt: { type: Date, index: true },
    reportedAt: Date,
    source: String,
    description: String,
    severity: { type: String, enum: BREACH_SEVERITIES },
    dataTypes: [String],
    systems: String,
    status: { type: String, enum: BREACH_STATUSES, default: 'Open', index: true },
    alert: new Schema({ at: Date, recipients: [String], by: String }, { _id: false }),
    accessBlocks: [{ _id: false, at: Date, kind: String, target: String, by: String }],
    evidence: [{ _id: false, at: Date, item: String, location: String, by: String }],
    rootCause: String,
    securityGap: String,
    affectedUsers: [{ _id: false, name: String, contact: String, dataTypes: String }],
    userNotification: new Schema({ at: Date, channel: String, count: Number, message: String, by: String }, { _id: false }),
    boardInitial: new Schema({ at: Date, ref: String, by: String }, { _id: false }),
    boardDetailed: new Schema({ at: Date, ref: String, by: String }, { _id: false }),
    boardExtension: new Schema({ until: Date, letterRef: String }, { _id: false }),
    correctiveActions: [{ _id: false, actionId: String, action: String, owner: String, due: String, done: Boolean }],
    closure: new Schema({ at: Date, by: String, summary: String }, { _id: false }),
    history: Hist,
    createdBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const PrivacyBreach = mongoose.model<BreachDoc>('PrivacyBreach', BreachSchema, 'privacy_breaches')

export const RIGHT_TYPES = ['Access', 'Correction', 'Erasure', 'Grievance redressal', 'Withdraw consent', 'Nominate'] as const
export const RIGHTS_STATUSES = ['Submitted', 'Identity Verification', 'In Progress', 'Completed', 'Rejected'] as const
export type RightsDoc = {
  requestId: string
  principal: string
  principalRef: string
  userId?: string
  contact: string
  type: (typeof RIGHT_TYPES)[number]
  details: string
  nominee?: { name: string; relation: string; contact: string }
  status: (typeof RIGHTS_STATUSES)[number]
  dueAt: Date
  response?: string
  closedAt?: Date
  history: HistoryEntry[]
  source: 'Admin portal' | 'Self-service' | 'Mobile App'
  createdAt: Date
  updatedAt: Date
}
const RightsSchema = new Schema<RightsDoc>({ requestId: { type: String, unique: true }, principal: String, principalRef: { type: String, index: true }, userId: { type: String, index: true }, contact: String, type: { type: String, enum: RIGHT_TYPES }, details: String, nominee: new Schema({ name: String, relation: String, contact: String }, { _id: false }), status: { type: String, enum: RIGHTS_STATUSES, default: 'Submitted', index: true }, dueAt: Date, response: String, closedAt: Date, history: Hist, source: String }, { versionKey: false, timestamps: true })
export const PrivacyRightsRequest = mongoose.model<RightsDoc>('PrivacyRightsRequest', RightsSchema, 'privacy_rights_requests')

export type RetentionDoc = { policyId: string; category: string; purpose: string; legalBasis: string; periodMonths: number; afterExpiry: 'Secure delete' | 'Anonymise' | 'Archive (encrypted)' | 'Review'; owner: string; updatedBy?: string }
const RetentionSchema = new Schema<RetentionDoc>({ policyId: { type: String, unique: true }, category: String, purpose: String, legalBasis: String, periodMonths: Number, afterExpiry: { type: String, enum: ['Secure delete', 'Anonymise', 'Archive (encrypted)', 'Review'] }, owner: String, updatedBy: String }, { versionKey: false, timestamps: true })
export const PrivacyRetention = mongoose.model<RetentionDoc>('PrivacyRetention', RetentionSchema, 'privacy_retention')

export type DeletionDoc = { itemId: string; category: string; recordRef: string; principal: string; collectedOn: string; expiresOn: string; status: 'Due' | 'Approved' | 'Deleted' | 'Legal Hold'; requestedBy?: string; approvedBy?: string; approvedAt?: Date; deletedAt?: Date; deletedBy?: string; certificate?: string; hold?: { reason: string; by: string; at: Date } }
const DeletionSchema = new Schema<DeletionDoc>({ itemId: { type: String, unique: true }, category: String, recordRef: String, principal: String, collectedOn: String, expiresOn: String, status: { type: String, enum: ['Due', 'Approved', 'Deleted', 'Legal Hold'], default: 'Due' }, requestedBy: String, approvedBy: String, approvedAt: Date, deletedAt: Date, deletedBy: String, certificate: String, hold: new Schema({ reason: String, by: String, at: Date }, { _id: false }) }, { versionKey: false, timestamps: true })
export const PrivacyDeletion = mongoose.model<DeletionDoc>('PrivacyDeletion', DeletionSchema, 'privacy_deletion_queue')

export const VENDOR_SERVICES = ['Cloud', 'Hosting', 'SMS Gateway', 'Email', 'Payment', 'Analytics', 'Backup / DR', 'Other'] as const
export type VendorDoc = { vendorId: string; name: string; service: (typeof VENDOR_SERVICES)[number]; dataShared: string; location: string; dpaStatus: 'Signed' | 'Pending' | 'Expired' | 'Not required'; dpaSignedOn?: string; dpaExpiry?: string; lastReview?: string; contact: string; notes?: string; updatedBy?: string }
const VendorSchema = new Schema<VendorDoc>({ vendorId: { type: String, unique: true }, name: String, service: { type: String, enum: VENDOR_SERVICES }, dataShared: String, location: String, dpaStatus: { type: String, enum: ['Signed', 'Pending', 'Expired', 'Not required'] }, dpaSignedOn: String, dpaExpiry: String, lastReview: String, contact: String, notes: String, updatedBy: String }, { versionKey: false, timestamps: true })
export const PrivacyVendor = mongoose.model<VendorDoc>('PrivacyVendor', VendorSchema, 'privacy_vendors')
