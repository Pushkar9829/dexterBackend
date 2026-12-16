import mongoose, { Schema } from 'mongoose'

export const DAK_MODES = ['Courier', 'Speed Post', 'Registered Post', 'Ordinary Post', 'Hand Delivery'] as const
// Sumit's Daak build (8d8afe2) option lists come first; the older v2 values stay valid for stored records.
export const COURIER_COMPANIES = ['BlueDart', 'DTDC', 'Speed Post', 'Trackon', 'Professional Couriers', 'Hand Delivery', 'Delhivery', 'India Post', 'By Hand'] as const
/** Courier values that need no AWB / docket (hand delivery). */
export const BY_HAND_COURIERS: readonly string[] = ['Hand Delivery', 'By Hand']
export const ENVELOPE_TYPES = ['Sealed envelope', 'Tamper-evident bag', 'Window envelope', 'Parcel / box', 'Folder / file', 'Open document']
export const DOCUMENT_TYPES = ['Agreement / Stamp paper', 'Legal notice', 'Bank letter', 'NPCI / Network notice', 'Security cheque', 'KYC documents', 'Invoice / Bill', 'EOD / CBR physical copy', 'Government / Tax letter', 'Other']
export const DAK_DEPARTMENTS = ['Cheque Clearing Team', 'Legal & Compliance', 'ATM Operations & Logistics', 'Finance & Accounts', 'Franchise Onboarding Desk', 'Operations', 'Legal', 'Finance', 'Projects', 'Administration', 'HR', 'Management'] as const
/** Sumit's "Documents in this Dak" categories. */
export const DOCUMENT_CATEGORIES = ['Security Cheque', 'Franchise Agreement (Stamp Paper)', 'KYC Dossier (PAN, Aadhaar, Bank Details)', 'NOC & Bank Solvency Certificate', 'Affidavit & Indemnity Bond', 'ATM Key Handover Memo', 'Cash Loading Register physical copy', 'Welcome Kit & ATM Dongle', 'Termination & Legal Notice', 'Other Commercial Papers']
/** Sumit's outward "Document Dropdown Menu". */
export const ATTACHMENT_DOCUMENT_TYPES = ['Franchise Agreement (Stamp Paper)', 'WLA Franchise Application Form', 'Security Cheque Copy', 'KYC Dossier (PAN, Aadhaar, Bank Details)', 'NOC & Bank Solvency Certificate', 'Affidavit & Indemnity Bond', 'ATM Key Handover Memo', 'Cash Loading Register physical copy', 'Courier Booking Slip / Consignment Receipt (POD)', 'Postal Charges Receipt / Challan', 'Welcome Kit & ATM Dongle', 'Termination & Legal Notice', 'Tax Invoice / Bill of Supply', 'Board Resolution / Authority Letter', 'Other Commercial Document']
export const DAK_TAGS = ['Legal', 'Cheque', 'Agreement', 'KYC', 'Bank', 'NPCI', 'Franchise', 'Site', 'Urgent', 'Confidential', 'Original', 'Copy']
export const RACKS = ['Rack A / Shelf 1', 'Rack A / Shelf 2', 'Rack B / Shelf 1', 'Rack B / Shelf 3', 'Rack C / Box 4', 'Fireproof Safe 1', 'Fireproof Safe 2', 'Legal Cabinet L-2']
export const INWARD_STATUSES = ['Received', 'Inwarded', 'Assigned', 'Stored', 'Dispatched'] as const
export type InwardStatus = (typeof INWARD_STATUSES)[number]
export const DELIVERY_STATUSES = ['Dispatched', 'In Transit', 'Delivered', 'Returned'] as const
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number]
export const PAID_BY_KINDS = ['Employee', 'Department', 'Company'] as const
// Sumit build (8d8afe2) Daak fields: receiving / dispatching branch or hub, cheque link types and verification states
export const DAK_BRANCHES = ['Delhi Central Hub', 'Agra Zonal Office', 'Jaipur Regional Office', 'Mumbai Headquarters (BKC)', 'Lucknow Operations Hub', 'Patna Regional Office']
export const CHEQUE_LINK_TYPES = ['CONTAINS', 'REPLACEMENT_FOR', 'SUPPORTING_DOC'] as const
export const CHEQUE_VERIFICATION = ['Verified', 'Under Custody', 'Deposited', 'Awaiting Receipt', 'Discrepancy'] as const

export type DakFile = { fileId: string; name: string; kind: string; at: Date; by: string }
export type CustodyEvent = { at: Date; by: string; action: string; from?: string; to?: string; location?: string; note?: string }
const FileSchema = new Schema({ fileId: String, name: String, kind: String, at: Date, by: String }, { _id: false })
const CustodySchema = new Schema({ at: Date, by: String, action: String, from: String, to: String, location: String, note: String }, { _id: false })

// ── Address Master (§10.1) ──────────────────────────────────────────────
export type AddressDoc = { addressId: string; name: string; organization: string; line1: string; city: string; state: string; pin: string; phone: string; tags: string[]; active: boolean; history: { at: Date; by: string; snapshot: string; reason?: string }[] }
const AddressSchema = new Schema<AddressDoc>(
  {
    addressId: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    organization: { type: String, required: true },
    line1: String,
    city: String,
    state: String,
    pin: String,
    phone: String,
    tags: [String],
    active: { type: Boolean, default: true },
    history: [{ _id: false, at: Date, by: String, snapshot: String, reason: String }],
  },
  { versionKey: false, timestamps: true },
)
export const DakAddress = mongoose.model<AddressDoc>('DakAddress', AddressSchema, 'dak_addresses')
export const addressSnapshot = (a: Pick<AddressDoc, 'name' | 'organization' | 'line1' | 'city' | 'state' | 'pin' | 'phone'>) => `${a.name}, ${a.organization}, ${a.line1}, ${a.city}, ${a.state} - ${a.pin} (${a.phone})`

// ── Inward dak (§9) ─────────────────────────────────────────────────────
export type InwardDakDoc = {
  dakId: string
  receivedAt: Date
  /** Receiving Branch / Hub */
  branch?: string
  mode: (typeof DAK_MODES)[number]
  courierCompany: string
  docketNo: string
  sender: { name: string; organization: string; address: string; phone: string; email?: string }
  envelope: { number: string; type: string; identification: string }
  documentType: string
  description: string
  scans: DakFile[]
  receivedBy: string
  department: string
  owner: string
  rack: string
  register: string
  mapping: { legalRef: string; siteId: string; atmId: string; frId: string }
  tags: string[]
  /** Cheque Included? */
  chequeIncluded?: boolean
  /** Remarks / Condition Notes */
  remarks?: string
  status: InwardStatus
  custodian: string
  outwardRef?: string
  createdBy: string
  history: CustodyEvent[]
}
const InwardSchema = new Schema<InwardDakDoc>(
  {
    dakId: { type: String, required: true, unique: true },
    receivedAt: { type: Date, required: true },
    branch: { type: String, default: '' },
    mode: { type: String, enum: DAK_MODES },
    courierCompany: String,
    docketNo: { type: String, index: true },
    sender: { name: String, organization: String, address: String, phone: String, email: String },
    envelope: { number: String, type: { type: String }, identification: String },
    documentType: String,
    description: String,
    scans: [FileSchema],
    receivedBy: String,
    department: String,
    owner: String,
    rack: String,
    register: String,
    mapping: { legalRef: String, siteId: String, atmId: String, frId: String },
    tags: [String],
    chequeIncluded: { type: Boolean, default: false },
    remarks: { type: String, default: '' },
    status: { type: String, enum: INWARD_STATUSES, index: true },
    custodian: String,
    outwardRef: String,
    createdBy: String,
    history: [CustodySchema],
  },
  { versionKey: false, timestamps: true },
)
export const InwardDak = mongoose.model<InwardDakDoc>('InwardDak', InwardSchema, 'dak_inward')

// ── Outward dak (§10) ───────────────────────────────────────────────────
/** One cheque sent in an outward dak (UAT 16.12 "Cheque details", box-wise in sequence). */
export type OutwardCheque = { seq: number; chequeNo: string; chequeDate: string; bankName: string; amountPaise: number; payee: string; purpose: string }
const OutwardChequeSchema = new Schema<OutwardCheque>(
  { seq: Number, chequeNo: String, chequeDate: String, bankName: String, amountPaise: { type: Number, min: 0 }, payee: String, purpose: { type: String, default: '' } },
  { _id: false },
)
export type OutwardDakDoc = {
  dakId: string
  dispatchDate: string
  /** Dispatching Branch / Hub */
  branch?: string
  recipientName: string
  recipientPhone?: string
  recipientEmail?: string
  addressId: string
  addressSnapshot: string
  document: { name: string; type: string; reference: string; particulars?: string }
  copy?: DakFile
  courierCompany: string
  awb: string
  chargesPaise: number
  paidBy: { kind: (typeof PAID_BY_KINDS)[number]; name: string }
  paymentProof?: DakFile
  department: string
  costCentre: string
  /** Handled By Staff */
  handledBy?: string
  /** Employee code of the Handled By staff (e.g. EMP-013), filled automatically from the Employee master (UAT 16.12). */
  handledByCode?: string
  /** "Cheque enclosed?" (UAT 16.12): when true, `cheques` lists the cheques sent in this dak, in sequence. */
  chequeEnclosed?: boolean
  cheques?: OutwardCheque[]
  /** Dispatch Remarks / Bag Barcode */
  remarks?: string
  mapping?: { siteId?: string; atmId?: string; frId?: string }
  deliveryStatus: DeliveryStatus
  deliveredAt?: Date
  returnReason?: string
  pod?: DakFile
  expense?: { ref?: string; status: 'Created' | 'Pending HRMS' | 'Not applicable'; amountPaise: number; at: Date }
  inwardRef?: string
  dispatchedBy: string
  dispatchedByName: string
  approval: 'Pending' | 'Approved'
  approvedBy?: string
  approvedByName?: string
  approvedAt?: Date
  history: CustodyEvent[]
}
const OutwardSchema = new Schema<OutwardDakDoc>(
  {
    dakId: { type: String, required: true, unique: true },
    dispatchDate: { type: String, required: true, index: true },
    branch: { type: String, default: '' },
    recipientName: String,
    recipientPhone: { type: String, default: '' },
    recipientEmail: { type: String, default: '' },
    addressId: String,
    addressSnapshot: String,
    document: { name: String, type: { type: String }, reference: String, particulars: String },
    copy: FileSchema,
    courierCompany: String,
    awb: { type: String, index: true },
    chargesPaise: { type: Number, min: 0, default: 0 },
    paidBy: { kind: { type: String, enum: PAID_BY_KINDS }, name: String },
    paymentProof: FileSchema,
    department: String,
    costCentre: String,
    handledBy: { type: String, default: '' },
    handledByCode: { type: String, default: '' },
    chequeEnclosed: { type: Boolean, default: false },
    cheques: { type: [OutwardChequeSchema], default: [] },
    remarks: { type: String, default: '' },
    mapping: { siteId: String, atmId: String, frId: String },
    deliveryStatus: { type: String, enum: DELIVERY_STATUSES, index: true },
    deliveredAt: Date,
    returnReason: String,
    pod: FileSchema,
    expense: { ref: String, status: { type: String }, amountPaise: Number, at: Date },
    inwardRef: String,
    dispatchedBy: String,
    dispatchedByName: String,
    approval: { type: String, enum: ['Pending', 'Approved'], default: 'Pending' },
    approvedBy: String,
    approvedByName: String,
    approvedAt: Date,
    history: [CustodySchema],
  },
  { versionKey: false, timestamps: true },
)
export const OutwardDak = mongoose.model<OutwardDakDoc>('OutwardDak', OutwardSchema, 'dak_outward')

// ── Cheques in custody (Sumit 8d8afe2 "Cheque Linking Studio") ─────────
// A physical cheque found in an inward dak, linked back to its originating dak / docket / courier.
export type DakChequeDoc = {
  chequeId: string
  chequeNumber: string
  bankName: string
  branchName: string
  amountPaise: number
  partyName: string
  franchiseeId: string
  atmId: string
  chequeDate: string
  linkType: (typeof CHEQUE_LINK_TYPES)[number]
  verificationStatus: (typeof CHEQUE_VERIFICATION)[number]
  custodian: string
  vaultLocation: string
  notes: string
  originatingDakId: string
  originatingDocket: string
  courier: string
  receivedDate: string
  createdBy: string
  createdByName: string
}
const ChequeSchema = new Schema<DakChequeDoc>(
  {
    chequeId: { type: String, required: true, unique: true },
    chequeNumber: { type: String, required: true },
    bankName: { type: String, required: true },
    branchName: { type: String, default: '' },
    amountPaise: { type: Number, min: 0, required: true },
    partyName: { type: String, required: true },
    franchiseeId: { type: String, default: '' },
    atmId: { type: String, default: '' },
    chequeDate: { type: String, default: '' },
    linkType: { type: String, enum: CHEQUE_LINK_TYPES, required: true },
    verificationStatus: { type: String, enum: CHEQUE_VERIFICATION, default: 'Verified' },
    custodian: { type: String, default: '' },
    vaultLocation: { type: String, default: '' },
    notes: { type: String, default: '' },
    originatingDakId: { type: String, required: true, index: true },
    originatingDocket: { type: String, default: '' },
    courier: { type: String, default: '' },
    receivedDate: { type: String, default: '' },
    createdBy: String,
    createdByName: String,
  },
  { versionKey: false, timestamps: true },
)
export const DakCheque = mongoose.model<DakChequeDoc>('DakCheque', ChequeSchema, 'dak_cheques')

// ── Dak masters added from the outward form (UAT 16.12 "Search + add + dropdown") ──
// Built-in lists stay in code (COURIER_COMPANIES / ATTACHMENT_DOCUMENT_TYPES); values users add are kept here and
// merged into GET /courier/meta, so they appear in the dropdown next time.
export const DAK_MASTER_KINDS = ['courier', 'documentType'] as const
export type DakMasterKind = (typeof DAK_MASTER_KINDS)[number]
export type DakMasterValueDoc = { kind: DakMasterKind; value: string; key: string; createdBy: string; createdByName: string }
const DakMasterValueSchema = new Schema<DakMasterValueDoc>(
  {
    kind: { type: String, enum: DAK_MASTER_KINDS, required: true },
    value: { type: String, required: true, trim: true },
    /** lower-cased value: one entry per kind regardless of case */
    key: { type: String, required: true },
    createdBy: String,
    createdByName: String,
  },
  { versionKey: false, timestamps: true },
)
DakMasterValueSchema.index({ kind: 1, key: 1 }, { unique: true })
export const DakMasterValue = mongoose.model<DakMasterValueDoc>('DakMasterValue', DakMasterValueSchema, 'dak_master_values')
