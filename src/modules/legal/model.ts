import mongoose, { Schema } from 'mongoose'
import type { LegalDocKey } from '../sites/model.js'

// Legal workspace (frontend data/legal.ts, legalCheques.ts, legalPvc.ts, legalOtherDocs.ts).

export const LEGAL_STATUSES = ['Action Required', 'Under Review', 'Approved', 'Resubmission Required'] as const
export type LegalStatus = (typeof LEGAL_STATUSES)[number]
/** LOI → Affidavit → Agreement → KYC → PVC is the per-site sequence; Bank Mandate is optional and outside it. */
/** client 14.12.2026: MF / SMF agreements follow the Franchise Agreement procedure (upload, link status, review) but sit outside the sequence. */
export const DOC_KINDS = ['LOI', 'AFF', 'AGR', 'KYC', 'PVC', 'BNK', 'MFA', 'SMFA'] as const
export type DocKind = (typeof DOC_KINDS)[number]
export const DOC_SEQUENCE: DocKind[] = ['LOI', 'AFF', 'AGR', 'KYC', 'PVC']
export const SITE_LEGAL_KEY: Partial<Record<DocKind, LegalDocKey>> = { LOI: 'LOI', AFF: 'Affidavit', AGR: 'Agreement', KYC: 'KYC', PVC: 'PVC' }
export const DOC_META: Record<DocKind, { title: string; short: string; pages: number; required: boolean; stem: string }> = {
  LOI: { title: 'Letter of Intent (LOI)', short: 'LOI', pages: 2, required: true, stem: 'LOI' },
  AFF: { title: 'Affidavit', short: 'Affidavit', pages: 3, required: true, stem: 'Affidavit' },
  AGR: { title: 'Franchise Agreement', short: 'Agreement', pages: 8, required: true, stem: 'Agreement' },
  KYC: { title: 'KYC Documents', short: 'KYC', pages: 3, required: true, stem: 'KYC' },
  PVC: { title: 'Police Verification Certificate', short: 'PVC', pages: 1, required: true, stem: 'PVC' },
  BNK: { title: 'Bank Mandate', short: 'Bank Mandate', pages: 2, required: false, stem: 'BankMandate' },
  MFA: { title: 'MF Agreement', short: 'MF Agreement', pages: 8, required: false, stem: 'MFAgreement' },
  SMFA: { title: 'SMF Agreement', short: 'SMF Agreement', pages: 8, required: false, stem: 'SMFAgreement' },
}
export const AUDIT_SOURCES = ['Mobile app', 'Workspace'] as const
export type AuditSource = (typeof AUDIT_SOURCES)[number]

export type DocVersion = { version: string; fileId?: string; file: string; pages: number; createdAt: Date; createdBy: string; sharedAt?: Date; superseded?: { on: Date; reason: string } }
export type SignedUpload = {
  uploadId: string
  version: string
  fileId?: string
  file: string
  sizeKb: number
  uploadedAt: Date
  by: string
  byUserId: string
  source: AuditSource
  /** Superseded = a revision was shared while this upload was still under review (never decided). */
  decision?: 'Approved' | 'Rejected' | 'Superseded'
  reason?: string
  reviewer?: string
  reviewerUserId?: string
  reviewedAt?: Date
}
export const COURIER_STATUSES = ['Dispatched', 'In Transit', 'Delivered', 'Returned'] as const
/** direction: master 'legalCourierDirections' (admin-editable; 'To Franchise' / 'From Franchise' are locked, the code branches on them) */
export type CourierEntry = { courierId: string; direction: string; courier: string; awb: string; dispatchedAt: Date; status: (typeof COURIER_STATUSES)[number]; deliveredAt?: Date; receivedBy?: string; remark?: string; by: string }

export type LegalDocDoc = {
  docId: string
  siteId: string
  atmId: string
  frId: string
  siteLoi?: string
  kind: DocKind
  status: LegalStatus
  version: string
  dueDate: string
  instructions: string
  feedback?: string
  versions: DocVersion[]
  uploads: SignedUpload[]
  couriers: CourierEntry[]
  esign?: { requestId: string; status: string; requestedAt: Date; requestedBy: string; signedAt?: Date }
  locked: boolean
  approvedAt?: Date
  approvedBy?: string
  createdBy: string
  createdAt: Date
  updatedAt: Date
}

const VersionSchema = new Schema({ version: String, fileId: String, file: String, pages: Number, createdAt: Date, createdBy: String, sharedAt: Date, superseded: new Schema({ on: Date, reason: String }, { _id: false }) }, { _id: false })
const UploadSchema = new Schema({ uploadId: String, version: String, fileId: String, file: String, sizeKb: Number, uploadedAt: Date, by: String, byUserId: String, source: { type: String, enum: AUDIT_SOURCES }, decision: { type: String, enum: ['Approved', 'Rejected', 'Superseded'] }, reason: String, reviewer: String, reviewerUserId: String, reviewedAt: Date }, { _id: false })
const CourierSchema = new Schema({ courierId: String, direction: String, courier: String, awb: String, dispatchedAt: Date, status: { type: String, enum: COURIER_STATUSES }, deliveredAt: Date, receivedBy: String, remark: String, by: String }, { _id: false })

const LegalDocSchema = new Schema<LegalDocDoc>(
  {
    docId: { type: String, required: true, unique: true },
    siteId: { type: String, required: true, index: true },
    atmId: { type: String, index: true },
    frId: { type: String, required: true, index: true },
    siteLoi: String,
    kind: { type: String, enum: DOC_KINDS, required: true },
    status: { type: String, enum: LEGAL_STATUSES, required: true, index: true },
    version: { type: String, default: 'v1.0' },
    dueDate: String,
    instructions: { type: String, default: '' },
    feedback: String,
    versions: [VersionSchema],
    uploads: [UploadSchema],
    couriers: [CourierSchema],
    esign: new Schema({ requestId: String, status: String, requestedAt: Date, requestedBy: String, signedAt: Date }, { _id: false }),
    locked: { type: Boolean, default: false },
    approvedAt: Date,
    approvedBy: String,
    createdBy: String,
  },
  { versionKey: false, timestamps: true },
)
LegalDocSchema.index({ siteId: 1, kind: 1 }, { unique: true })
export const LegalDocument = mongoose.model<LegalDocDoc>('LegalDocument', LegalDocSchema, 'legal_documents')

/** Immutable legal audit trail (frontend AuditEvent; ref = docId / cheque / pvc / other-doc id). */
export type LegalEventDoc = { eventId: string; ref: string; siteId?: string; at: Date; actor: string; actorUserId: string; role: string; event: string; outcome: string; context: string; version?: string; source: AuditSource; note?: string; ip?: string; userAgent?: string }
const LegalEventSchema = new Schema<LegalEventDoc>(
  {
    eventId: { type: String, required: true, unique: true },
    ref: { type: String, required: true, index: true },
    siteId: { type: String, index: true },
    at: { type: Date, default: () => new Date(), index: true },
    actor: String,
    actorUserId: String,
    role: String,
    event: String,
    outcome: String,
    context: String,
    version: String,
    source: { type: String, enum: AUDIT_SOURCES, default: 'Workspace' },
    note: String,
    ip: String,
    userAgent: String,
  },
  { versionKey: false },
)
export const LegalEvent = mongoose.model<LegalEventDoc>('LegalEvent', LegalEventSchema, 'legal_events')

// ── Cheques register (FM checks) ──
/** client 13.12.2026: FR / SMF / MF / Employee / Vendor ('Party Vendor' kept for older records). */
export const CHEQUE_TYPES = ['Employee', 'SMF', 'MF', 'FR', 'Vendor', 'Party Vendor'] as const
/** client 13.12.2026: cheques are dispatched to Hitachi, BOI or BOB. */
export const CHEQUE_DISPATCH_TO = ['Hitachi', 'BOI', 'BOB'] as const
export const CHEQUE_ACK = ['Acknowledged', 'Pending', 'Received', 'Rejected'] as const
export const CHEQUE_ALLOTTED = ['Hitachi', 'Dexter', 'Bank', 'Both'] as const
export type FileRef = { fileId?: string; name: string; sizeKb: number; type: string }
/**
 * Site Closure & FNF (client spec 14.11.2026): the cheque was sent back to the franchise under an outward dak. Written by
 * the closure module and kept in step with the dak's delivery status (courier delivery hook) — never edited by hand.
 */
export const CHEQUE_RETURN_STATUSES = ['Return Dispatched', 'In Transit', 'Returned to FR', 'Dak Returned'] as const
export type ChequeReturnState = { status: (typeof CHEQUE_RETURN_STATUSES)[number]; closureId: string; dakId: string; awb: string; courier: string; dispatchDate: string; sentBy: string; deliveredOn?: string; updatedAt: Date }
const ChequeReturnSchema = new Schema<ChequeReturnState>({ status: { type: String, enum: CHEQUE_RETURN_STATUSES }, closureId: String, dakId: String, awb: String, courier: String, dispatchDate: String, sentBy: String, deliveredOn: String, updatedAt: Date }, { _id: false })
export type ChequeDoc = {
  chequeId: string
  siteId: string
  atmId: string
  frId: string
  franchiseeName: string
  mobileNumber: string
  model: string
  /** master 'chequePartyTypes' (CHEQUE_TYPES is the seed; 'FR' locked) */
  type: string
  frBankName: string
  frPod: string
  frPodDate: string
  hitachiChequeNumber: string
  dexterChequeNumber: string
  podToBank: string
  bankPodDate: string
  acknowledgement: (typeof CHEQUE_ACK)[number]
  dispatchedBy: string
  receivedBy: string
  /** master 'chequeDocTypes' ('Cheque Scan PDF' locked: the default) */
  documentType: string
  documents: FileRef[]
  handoverStaff: string
  remark: string
  /** Courier / Speed Post the franchisee sent the cheques with (frPod = its POD / docket no.) + receipt photo. */
  courierName?: string
  courierReceipt?: FileRef
  /** client 13.12.2026: postal service the cheques were dispatched with (podToBank = its POD no.) and to whom. */
  dispatchCourier?: string
  /** master 'chequeDispatchTo' (CHEQUE_DISPATCH_TO is the seed); '' = not dispatched */
  dispatchedTo?: string
  chequeEntries: { sn: number; bankName: string; accountNumber: string; chequeNumber: string; allottedTo: (typeof CHEQUE_ALLOTTED)[number]; purpose?: string; amount?: number; source?: string; return?: ChequeReturnState }[]
  deleted: boolean; deletedAt?: Date; deletedBy?: string; deleteReason?: string
  createdBy: string
  updatedBy?: string
  createdAt: Date
  updatedAt: Date
}
const FileRefSchema = new Schema({ fileId: String, name: String, sizeKb: Number, type: { type: String } }, { _id: false })
const ChequeSchema = new Schema<ChequeDoc>(
  {
    chequeId: { type: String, required: true, unique: true },
    siteId: { type: String, required: true, index: true },
    atmId: { type: String, index: true },
    frId: { type: String, index: true },
    franchiseeName: String,
    mobileNumber: String,
    model: String,
    type: String,
    frBankName: String,
    frPod: String,
    frPodDate: String,
    hitachiChequeNumber: String,
    dexterChequeNumber: String,
    podToBank: String,
    bankPodDate: String,
    acknowledgement: { type: String, enum: CHEQUE_ACK, default: 'Pending' },
    dispatchedBy: String,
    receivedBy: String,
    documentType: String,
    documents: [FileRefSchema],
    handoverStaff: String,
    remark: String,
    courierName: String,
    courierReceipt: FileRefSchema,
    dispatchCourier: String,
    dispatchedTo: { type: String, default: '' },
    chequeEntries: [{ _id: false, sn: Number, bankName: String, accountNumber: String, chequeNumber: String, allottedTo: { type: String, enum: CHEQUE_ALLOTTED }, purpose: String, amount: Number, source: String, return: { type: ChequeReturnSchema, default: undefined } }],
    deleted: { type: Boolean, default: false, index: true },
    deletedAt: Date,
    deletedBy: String,
    deleteReason: String,
    createdBy: String,
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const LegalCheque = mongoose.model<ChequeDoc>('LegalCheque', ChequeSchema, 'legal_cheques')

// ── PVC register ──
/** Expired is set by the daily PVC job. Active and Expired records are LOCKED (no edit / delete; request a modification). */
export const PVC_STATUSES = ['Active', 'Pending', 'Not Generated', 'Signature Pending', 'Expired'] as const
export const PVC_LOCKED_STATUSES: readonly string[] = ['Active', 'Expired']
export type PvcSnapshot = { pvcDate: string; expiryDate: string; status: string; fileId?: string; fileName?: string; fileSizeKb?: number; remark: string; at: Date; by: string; reason: string }
export type PvcDoc = { pvcId: string; siteId: string; siteLoi: string; atmId: string; frId: string; franchiseName: string; mobileNumber: string; model: string; /** client 13.12.2026: FR / MF / SMF / Employee / Vendor */ type?: string; email: string; pvcDate: string; expiryDate: string; status: (typeof PVC_STATUSES)[number]; fileId?: string; fileName?: string; fileSizeKb?: number; remark: string; personId?: string; versions?: PvcSnapshot[]; modificationReason?: string; deleted: boolean; deletedAt?: Date; deletedBy?: string; deleteReason?: string; createdBy: string; updatedBy?: string; createdAt: Date; updatedAt: Date }
const PvcSchema = new Schema<PvcDoc>(
  {
    pvcId: { type: String, required: true, unique: true },
    /** client 14.12.2026: MF / SMF / Employee / Vendor PVCs belong to a PVC person (personId) and have no site. */
    siteId: { type: String, required(this: { personId?: string }) { return !this.personId }, default: '', index: true },
    siteLoi: String,
    atmId: String,
    frId: { type: String, index: true },
    franchiseName: String,
    mobileNumber: String,
    model: String,
    type: String,
    email: String,
    pvcDate: String,
    expiryDate: { type: String, index: true },
    status: { type: String, enum: PVC_STATUSES, default: 'Pending' },
    fileId: String,
    fileName: String,
    fileSizeKb: Number,
    remark: String,
    /** Person-level PVC record (pvc_persons) this site certificate belongs to, when linked. */
    personId: { type: String, index: true, sparse: true },
    /** Locked values kept when a modification was requested (history; never overwritten). */
    versions: [{ _id: false, pvcDate: String, expiryDate: String, status: String, fileId: String, fileName: String, fileSizeKb: Number, remark: String, at: Date, by: String, reason: String }],
    modificationReason: String,
    deleted: { type: Boolean, default: false },
    deletedAt: Date,
    deletedBy: String,
    deleteReason: String,
    createdBy: String,
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const LegalPvc = mongoose.model<PvcDoc>('LegalPvc', PvcSchema, 'legal_pvc')

// ── Other legal documents ──
export const OTHER_CATEGORIES = ['Bank Mandate', 'Power of Attorney', 'NOC Clearance', 'Indemnity Bond', 'Rent Agreement', 'Board Resolution', 'Property Deed', 'Legal Notice', 'Other', 'MF Agreement', 'SMF Agreement'] as const
/** 'Action Required' is shown as "Returned" in the UI. Archived = kept for the record, no longer in use. */
/** client 14.12.2026: notice types (Notice upload). */
export const NOTICE_TYPES = ['Legal Notice', 'Demand Notice', 'Show Cause Notice', 'Termination Notice', 'Other'] as const
export const OTHER_STATUSES = ['Verified', 'Pending Review', 'Action Required', 'Expired', 'Archived'] as const
export type OtherStatus = (typeof OTHER_STATUSES)[number]
/** Statuses that need a reason when set by hand. */
export const OTHER_REASON_STATUSES: OtherStatus[] = ['Action Required', 'Archived']
export type OtherDocDoc = {
  otherId: string
  siteId: string
  atmId: string
  frId: string
  franchiseeName: string
  mobileNumber: string
  model: string
  /** client 14.12.2026: Email (ATM ID → Site ID → FR name → mobile → model → email) */
  email?: string
  /** Notice only (category Legal Notice): type, date received and reply due date (issueDate = notice date, expiryDate = validity). */
  noticeType?: string
  receivedDate?: string
  replyDueDate?: string
  /** master 'legalOtherCategories' (OTHER_CATEGORIES is the seed; 'Legal Notice' locked) */
  category: string
  docTitle: string
  docRefNumber: string
  issuingAuthority: string
  issueDate: string
  expiryDate: string
  status: (typeof OTHER_STATUSES)[number]
  verifiedBy?: string
  verificationDate?: string
  /** Reason given with the last manual status change (Returned / Archived …). */
  statusReason?: string
  statusChangedAt?: Date
  statusChangedBy?: string
  documents: FileRef[]
  remark: string
  deleted: boolean; deletedAt?: Date; deletedBy?: string; deleteReason?: string
  createdBy: string
  updatedBy?: string
  createdAt: Date
  updatedAt: Date
}
const OtherSchema = new Schema<OtherDocDoc>(
  {
    otherId: { type: String, required: true, unique: true },
    siteId: { type: String, required: true, index: true },
    atmId: String,
    frId: { type: String, index: true },
    franchiseeName: String,
    mobileNumber: String,
    model: String,
    email: { type: String, default: '' },
    noticeType: String,
    receivedDate: String,
    replyDueDate: String,
    category: String,
    docTitle: String,
    docRefNumber: String,
    issuingAuthority: String,
    issueDate: String,
    expiryDate: String,
    status: { type: String, enum: OTHER_STATUSES, default: 'Pending Review' },
    verifiedBy: String,
    verificationDate: String,
    statusReason: String,
    statusChangedAt: Date,
    statusChangedBy: String,
    documents: [FileRefSchema],
    remark: String,
    deleted: { type: Boolean, default: false },
    deletedAt: Date,
    deletedBy: String,
    deleteReason: String,
    createdBy: String,
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const LegalOtherDoc = mongoose.model<OtherDocDoc>('LegalOtherDoc', OtherSchema, 'legal_other_docs')

// ── Legal profile of a franchise site: the authorised signatory who signs the site's legal documents ──
export type Signatory = { name: string; designation: string; mobile: string; email: string }
export type LegalSiteProfileDoc = { siteId: string; frId: string; signatory?: Signatory & { updatedAt: Date; updatedBy: string; updatedByUserId: string }; createdAt: Date; updatedAt: Date }
const LegalSiteProfileSchema = new Schema<LegalSiteProfileDoc>(
  {
    siteId: { type: String, required: true, unique: true },
    frId: { type: String, required: true, index: true },
    signatory: new Schema({ name: String, designation: String, mobile: String, email: String, updatedAt: Date, updatedBy: String, updatedByUserId: String }, { _id: false }),
  },
  { versionKey: false, timestamps: true },
)
LegalSiteProfileSchema.index({ 'signatory.name': 1 })
export const LegalSiteProfile = mongoose.model<LegalSiteProfileDoc>('LegalSiteProfile', LegalSiteProfileSchema, 'legal_site_profiles')
