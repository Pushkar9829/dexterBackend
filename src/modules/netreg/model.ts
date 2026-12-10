import mongoose, { Schema } from 'mongoose'
import { ENTITY_TYPES, PARENT_KINDS, TIERS, type EntityType, type ParentKind, type Tier } from '../franchises/model.js'

// Franchise network registrations (spec §13–§14 · v1 pages/franchise/network/model.ts `Registration`, browser store
// `dexter.networkMgmt.v1`): SMF / MF / FR onboarding by the CRM — Method A (basic info + app activation link + self
// KYC) or Method B (CRM completes the full form) — then a mandatory Admin / Super Admin approval. The franchise itself
// is created in the `franchises` collection only when the registration is approved.

export const NETREG_STAGES = ['Draft', 'Link Generated', 'Link Sent', 'KYC Uploaded', 'Documents Verified', 'Pending Approval', 'Approved', 'Rejected', 'Returned'] as const
export type NetRegStage = (typeof NETREG_STAGES)[number]
export const NETREG_METHODS = ['A', 'B'] as const
export type NetRegMethod = (typeof NETREG_METHODS)[number]
/** Stages in which the registration can no longer be edited (waiting for / after the Admin decision). */
export const LOCKED_STAGES: NetRegStage[] = ['Pending Approval', 'Approved', 'Rejected']
export const IN_PROGRESS_STAGES: NetRegStage[] = ['Draft', 'Link Generated', 'Link Sent', 'KYC Uploaded', 'Documents Verified']

/** Required KYC documents per entity type (v1 data/network.ts ENTITY_DOCS). */
export const ENTITY_DOCS: Record<EntityType, string[]> = {
  Individual: ['PAN', 'KYC (Aadhaar / permitted)'],
  Partnership: ['Partnership Deed', 'PAN', 'KYC'],
  'Private Limited': ['Certificate of Incorporation', 'PAN', 'GST', 'Authorized Signatory'],
  Firm: ['Firm Registration', 'PAN', 'GST'],
  Proprietorship: ['PAN', 'KYC (Aadhaar / permitted)', 'GST / MSME'],
  LLP: ['LLP Agreement', 'PAN', 'GST', 'Authorized Signatory'],
  'Public Limited': ['Certificate of Incorporation', 'PAN', 'GST', 'Authorized Signatory'],
}

/** The registration form — all 8 sections of the v1 / v2 form (basic, entity, business, address, bank, agreement, KYC, mapping). */
export type NetRegForm = {
  // 01 basic
  partnerCode: string
  contactName: string
  mobile: string
  email: string
  // 02 entity
  entity: EntityType | ''
  // 03 business
  companyName: string
  pan: string
  gst: string
  /** Aadhaar: last 4 digits only — a full Aadhaar number is never accepted or stored. */
  aadhaarLast4: string
  // 04 address
  address: string
  state: string
  district: string
  pin: string
  // 05 bank
  bankName: string
  accountNo: string
  ifsc: string
  // 06 agreement
  agreementNo: string
  agreementDate: string
  agreementValidTill: string
  // 08 mapping
  reportingManager: string
  assignedTeam: string
  parentKind: ParentKind | ''
  parentId: string
}
export const FORM_KEYS: (keyof NetRegForm)[] = [
  'partnerCode', 'contactName', 'mobile', 'email', 'entity', 'companyName', 'pan', 'gst', 'aadhaarLast4', 'address', 'state', 'district', 'pin',
  'bankName', 'accountNo', 'ifsc', 'agreementNo', 'agreementDate', 'agreementValidTill', 'reportingManager', 'assignedTeam', 'parentKind', 'parentId',
]
export const emptyForm = (): NetRegForm => Object.fromEntries(FORM_KEYS.map((k) => [k, ''])) as NetRegForm

/** 07 KYC documents — one current file per document type (uploaded through /files). */
export type NetRegDoc = { type: string; name: string; size: number; fileId?: string; at: Date; by: string }
export type NetRegLog = { at: Date; by: string; byUserId: string; text: string }
export type NetRegStep = { key: string; label: string; done: boolean; at?: Date; by?: string }
export type NetRegDecision = { action: 'Approved' | 'Rejected' | 'Returned'; reason: string; by: string; byUserId: string; at: Date }
export type NetRegDelivery = { channel: 'SMS' | 'Email'; to: string; at: Date; by: string; provider: string; sent: boolean; providerId?: string; error?: string }
export type NetRegActivation = {
  /** HMAC of the token (lookup); the raw token is kept server-side only (select: false) so the link can be re-sent. */
  tokenHash: string
  token: string
  generatedAt: Date
  generatedBy: string
  expiresAt: Date
  usedAt?: Date
  revokedAt?: Date
}

export type NetRegDoc_ = {
  regId: string
  tier: Tier
  method: NetRegMethod
  stage: NetRegStage
  form: NetRegForm
  docs: NetRegDoc[]
  /** Method A: the franchisee's KYC documents were received; CRM verified them. */
  kycFromApp: boolean
  docsVerified: boolean
  docsVerifiedBy?: string
  activation?: NetRegActivation
  sentVia: ('SMS' | 'Email')[]
  deliveries: NetRegDelivery[]
  steps: NetRegStep[]
  log: NetRegLog[]
  decision?: NetRegDecision
  /** How many times the registration was returned for correction. */
  returnedCount: number
  /** Set when the registration is approved and the franchise is created (server-assigned). */
  frId?: string
  code?: string
  createdBy: string
  createdByName: string
  submittedBy?: string
  submittedByName?: string
  submittedAt?: Date
  updatedBy?: string
  updatedByName?: string
  createdAt: Date
  updatedAt: Date
}

const s = { type: String, default: '' }
const FormSchema = new Schema<NetRegForm>(
  {
    partnerCode: s, contactName: s, mobile: s, email: s,
    entity: { type: String, enum: [...ENTITY_TYPES, ''], default: '' },
    companyName: s, pan: s, gst: s, aadhaarLast4: s, address: s, state: s, district: s, pin: s,
    bankName: s, accountNo: s, ifsc: s, agreementNo: s, agreementDate: s, agreementValidTill: s,
    reportingManager: s, assignedTeam: s,
    parentKind: { type: String, enum: [...PARENT_KINDS, ''], default: '' },
    parentId: s,
  },
  { _id: false },
)

const NetRegSchema = new Schema<NetRegDoc_>(
  {
    regId: { type: String, required: true, unique: true },
    tier: { type: String, enum: TIERS, required: true, index: true },
    method: { type: String, enum: NETREG_METHODS, required: true, index: true },
    stage: { type: String, enum: NETREG_STAGES, required: true, index: true },
    form: { type: FormSchema, default: emptyForm },
    docs: [{ _id: false, type: { type: String }, name: String, size: Number, fileId: String, at: Date, by: String }],
    kycFromApp: { type: Boolean, default: false },
    docsVerified: { type: Boolean, default: false },
    docsVerifiedBy: String,
    activation: new Schema<NetRegActivation>(
      { tokenHash: { type: String, index: true }, token: { type: String, select: false }, generatedAt: Date, generatedBy: String, expiresAt: Date, usedAt: Date, revokedAt: Date },
      { _id: false },
    ),
    sentVia: [String],
    deliveries: [{ _id: false, channel: String, to: String, at: Date, by: String, provider: String, sent: Boolean, providerId: String, error: String }],
    steps: [{ _id: false, key: String, label: String, done: Boolean, at: Date, by: String }],
    log: [{ _id: false, at: Date, by: String, byUserId: String, text: String }],
    decision: new Schema<NetRegDecision>({ action: String, reason: String, by: String, byUserId: String, at: Date }, { _id: false }),
    returnedCount: { type: Number, default: 0 },
    frId: { type: String, index: true },
    code: String,
    createdBy: { type: String, required: true },
    createdByName: String,
    submittedBy: String,
    submittedByName: String,
    submittedAt: Date,
    updatedBy: String,
    updatedByName: String,
  },
  { versionKey: false, timestamps: true, minimize: false },
)
NetRegSchema.index({ updatedAt: -1 })
export const NetworkRegistration = mongoose.model<NetRegDoc_>('NetworkRegistration', NetRegSchema, 'network_registrations')
