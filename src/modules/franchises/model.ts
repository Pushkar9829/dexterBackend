import mongoose, { Schema } from 'mongoose'

export const TIERS = ['Super Master', 'Master', 'Franchise'] as const
export type Tier = (typeof TIERS)[number]
export const TIER_CODE: Record<Tier, string> = { 'Super Master': 'SMF', Master: 'MF', Franchise: 'FR' }
export const ENTITY_TYPES = ['Individual', 'Partnership', 'Private Limited', 'Firm', 'Proprietorship', 'LLP', 'Public Limited'] as const
export type EntityType = (typeof ENTITY_TYPES)[number]
export const PARENT_KINDS = ['SMF', 'MF', 'Company', 'Team Leader'] as const
export type ParentKind = (typeof PARENT_KINDS)[number]
export type ParentRef = { kind: ParentKind; id: string; name: string }
export const COMPANY: ParentRef = { kind: 'Company', id: 'DEXTER', name: 'Dexter India (Direct Company)' }
export const NETWORK_STATUSES = ['Draft', 'Pending Approval', 'Active', 'Inactive', 'Hold', 'Suspended', 'Exited'] as const
export type NetworkStatus = (typeof NETWORK_STATUSES)[number]
export const KYC_STATUSES = ['Pending', 'In review', 'Verified'] as const

/** Dossier fields of the v1 franchise dossier (Sumit's numbered fields 1–46, unit franchise) and of the master form
 * (17 Proposed Operational Territory, 22 Applicant Type, 146 Dexter ERP User ID). Name (14), contact number (16), email (18)
 * and bank name / account / IFSC (20, 22, 23) are the franchise's own name / contactMobile / contactEmail / bank fields. */
export const DOSSIER_KEYS = [
  'siteName', 'district', 'pinCode', 'landmark', 'rbiCategory', 'siteAddress', 'latitude', 'longitude',
  'siteType', 'tisType', 'projectType', 'businessType', 'plan', 'existingAtmId',
  'nameOnCheque', 'alternateNumber', 'branchName',
  'shopStatus', 'totalArea', 'offeredArea', 'carpetArea', 'depth', 'width', 'height', 'totalFrontage', 'frontageOffered', 'signageWidth', 'signageHeight',
  'lSignage', 'vsat', 'acOdu', 'shutter', 'powerAvailable', 'powerHours',
  'craCoverage', 'craAgency', 'wlaBankName', 'proposedBranch', 'branchManager', 'branchManagerNumber', 'solIfsc', 'branchDistance',
  'proposedOperationalTerritory', 'applicantType', 'dexterErpUserId',
  // WLA Franchise Application Form items Sumit's dossier also shows (sections.tsx): the site's own State / City and
  // Circle / Zone, 19 Correspondence Address (+ Landmark / District / State / Pin), Shop Owner Name / Number,
  // 35 meter type + meter detail(s), Office Use (SSE / SSM details, Site Number, Site Sourced By, Site Sourcing Code).
  'siteState', 'siteCity', 'circle',
  'corrAddress', 'corrLandmark', 'corrDistrict', 'corrState', 'corrPin',
  'shopOwnerName', 'shopOwnerNumber', 'meterType', 'permanentMeter', 'meterDetail',
  'sourcedBy', 'siteNumber', 'siteSourcedBy', 'sourcingCode',
] as const
export type DossierKey = (typeof DOSSIER_KEYS)[number]
/** Master / Super Master franchises keep only the master-form fields. */
export const MASTER_DOSSIER_KEYS = ['proposedOperationalTerritory', 'applicantType', 'dexterErpUserId'] as const satisfies readonly DossierKey[]
/** Structured dossier fields (validated in dossier.ts): applicant photograph, 47 / 48 ATM tables, Franchise Signature,
 * the 8-document checklist and the 10 PPT images. Files are references to /files ({ name, size, fileId }). */
export const DOSSIER_STRUCT_KEYS = ['applicantPhoto', 'nearestAtms', 'hitachiAtms', 'signature', 'documents', 'images'] as const
export type DossierStructKey = (typeof DOSSIER_STRUCT_KEYS)[number]
export type DossierFileRef = { name: string; size: number; fileId?: string }
export type DossierAtmRow = { atmId?: string; bank?: string; siteType?: '' | 'Onsite' | 'Offsite'; distance?: string; direction?: string; avgTxn?: string }
export type FranchiseDossier = Partial<Record<DossierKey, string>> & {
  applicantPhoto?: DossierFileRef | null
  signature?: DossierFileRef | null
  nearestAtms?: DossierAtmRow[] | null
  hitachiAtms?: DossierAtmRow[] | null
  documents?: { status?: '' | 'Yes' | 'No'; file?: DossierFileRef | null }[] | null
  images?: (DossierFileRef | null)[] | null
}

export type MappingHistory = { id: string; from?: ParentRef; to: ParentRef; at: Date; by: string; approvedBy?: string; reason: string; transferId?: string }

/** Franchise registry + network node (frontend data/franchises.ts Franchise + data/network.ts NetworkNode). */
export type FranchiseDoc = {
  frId: string
  name: string
  tier: Tier
  code: string
  partnerCode: string
  state: string
  city: string
  atms: number
  kyc: (typeof KYC_STATUSES)[number]
  status: NetworkStatus
  owner: string
  entity: EntityType
  parent: ParentRef
  agreementNo?: string
  agreementDate?: string
  agreementValidTill?: string
  nocPending: boolean
  reportingManager?: string
  assignedTeam?: string
  contactEmail?: string
  contactMobile?: string
  /** Profile extras (Network profile): validated formats; bank.accountNo is select:false and returned masked except to Finance / Admin. */
  pan?: string
  gstin?: string
  registeredAddress?: string
  pin?: string
  bank?: { name?: string; ifsc?: string; accountNo?: string }
  dossier?: FranchiseDossier
  mappingHistory: MappingHistory[]
  entityHistory: { at: Date; from: EntityType; to: EntityType; by: string }[]
  statusHistory: { at: Date; from: NetworkStatus; to: NetworkStatus; by: string; reason?: string }[]
  createdBy?: string
  createdAt: Date
  updatedAt: Date
}

const ParentSchema = new Schema<ParentRef>({ kind: { type: String, enum: PARENT_KINDS, required: true }, id: { type: String, required: true }, name: String }, { _id: false })

// Structured fields are Mixed: their shape is enforced by the zod schemas in dossier.ts (PATCH and approval copy).
const DossierSchema = new Schema<FranchiseDossier>(
  { ...Object.fromEntries(DOSSIER_KEYS.map((k) => [k, String])), ...Object.fromEntries(DOSSIER_STRUCT_KEYS.map((k) => [k, Schema.Types.Mixed])) },
  { _id: false },
)

const FranchiseSchema = new Schema<FranchiseDoc>(
  {
    frId: { type: String, required: true, unique: true },
    name: { type: String, required: true, trim: true },
    tier: { type: String, enum: TIERS, required: true, index: true },
    code: { type: String, required: true },
    partnerCode: String,
    state: { type: String, required: true, index: true },
    city: { type: String, required: true },
    atms: { type: Number, default: 0 },
    kyc: { type: String, enum: KYC_STATUSES, default: 'Pending' },
    status: { type: String, enum: NETWORK_STATUSES, default: 'Pending Approval', index: true },
    owner: String,
    entity: { type: String, enum: ENTITY_TYPES, default: 'Individual' },
    parent: { type: ParentSchema, required: true },
    agreementNo: String,
    agreementDate: String,
    agreementValidTill: String,
    nocPending: { type: Boolean, default: false },
    reportingManager: String,
    assignedTeam: String,
    contactEmail: String,
    contactMobile: String,
    pan: String,
    gstin: String,
    registeredAddress: String,
    pin: String,
    bank: { name: String, ifsc: String, accountNo: { type: String, select: false } },
    dossier: { type: DossierSchema, default: undefined },
    mappingHistory: [{ _id: false, id: String, from: ParentSchema, to: ParentSchema, at: Date, by: String, approvedBy: String, reason: String, transferId: String }],
    entityHistory: [{ _id: false, at: Date, from: String, to: String, by: String }],
    statusHistory: [{ _id: false, at: Date, from: String, to: String, by: String, reason: String }],
    createdBy: String,
  },
  { versionKey: false, timestamps: true },
)
FranchiseSchema.index({ 'parent.id': 1 })
FranchiseSchema.index({ name: 'text' })
export const Franchise = mongoose.model<FranchiseDoc>('Franchise', FranchiseSchema)
