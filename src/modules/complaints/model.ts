import mongoose, { Schema } from 'mongoose'
import { HistSchema, type Hist } from '../opsintel/shared.js'

// Copied from frontend data/complaints.ts
export const PRIORITIES = ['Critical', 'High', 'Medium', 'Low'] as const
export type Priority = (typeof PRIORITIES)[number]
export const SLA_HOURS: Record<Priority, number> = { Critical: 24, High: 48, Medium: 72, Low: 120 }
export const RESPONSE_MIN: Record<Priority, number> = { Critical: 30, High: 60, Medium: 120, Low: 240 }
export const DEPARTMENTS = ['HD Team', 'Field Service', 'Network Operations', 'Cash Management', 'Vendor Management'] as const
export type Department = (typeof DEPARTMENTS)[number]
export const ESCALATION_MATRIX: Record<Department, [string, string, string]> = {
  'HD Team': ['HD Team', 'RM', 'Operations Head'],
  'Field Service': ['Field Service desk', 'Service Manager', 'Operations Head'],
  'Network Operations': ['NOC Team', 'NOC Lead', 'Operations Head'],
  'Cash Management': ['Cash Ops Team', 'RM', 'Operations Head'],
  'Vendor Management': ['Vendor Desk', 'Procurement Manager', 'Operations Head'],
}
/**
 * Reporting authority (client UAT 15.12.2026): a complaint is registered by the app (franchise / field officer) or by the
 * CRM Executive. App complaints land with the CRM Executive to check, edit if required and submit; CRM complaints are
 * submitted directly. On submit the level-1 e-mail goes out automatically (no Admin approval).
 */
export const REPORTING_AUTHORITIES = ['Franchise (by App)', 'CRM Executive (by CRM)', 'Field Officer (by App)']
export const APP_AUTHORITIES = ['Franchise (by App)', 'Field Officer (by App)']
/** Values used before UAT 15.12.2026: still accepted from older clients (mapped to the new list) and shown on old records. */
export const LEGACY_REPORTING_AUTHORITIES = ['Franchise representative (FR)', 'Field Officer', 'Site engineer', 'Bank / sponsor', 'Customer', 'Internal monitoring (NOC)']
/** Old value → new value (new values pass through). */
export const normalizeAuthority = (a?: string) =>
  !a ? undefined : REPORTING_AUTHORITIES.includes(a) ? a : a.startsWith('Franchise') ? 'Franchise (by App)' : a === 'Field Officer' ? 'Field Officer (by App)' : 'CRM Executive (by CRM)'
/** Receiving source: App or CRM for the current values; the old wording for old records. */
export const channelFor = (authority: string) =>
  APP_AUTHORITIES.includes(authority) ? 'Mobile App' : authority === 'CRM Executive (by CRM)' ? 'CRM'
    : authority.startsWith('Franchise') || authority === 'Field Officer' ? 'FR / Field Officer Mobile App' : authority === 'Site engineer' ? 'Engineer app' : authority.startsWith('Bank') ? 'Email' : authority === 'Customer' ? 'Call centre' : 'Remote monitoring'
/** Project of a site (UAT 15.12.2026): HPY-BM for Business Model sites, HPY-WLA for the others. */
export const projectOf = (siteType?: string) => (siteType === 'BM' ? 'HPY-BM' : 'HPY-WLA')
/** dd.mm.yyyy in IST. */
export const dmy = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }).format(d).replace(/\//g, '.')
/** E-mail subject (UAT 15.12.2026): "<Site ID> || <ATM ID> || <Issue Category> || <dd.mm.yyyy>". */
export const complaintSubject = (siteId: string, atmId: string, issue: string, at: Date) => `${siteId} || ${atmId} || ${issue} || ${dmy(at)}`
export type Contact = { name: string; mobile?: string; email?: string; type?: string }
/** Pre-master categories (before the client Complaint Type Master): kept as INACTIVE legacy rows in complaint_types (typeMaster.ts) and used by the demo seed. */
export const CATEGORIES: Record<string, string[]> = {
  'Power & UPS': ['Battery failure', 'UPS alarm', 'Mains power outage'],
  Network: ['Network offline', 'Network unstable', 'Router fault'],
  'Cash dispenser': ['Dispenser jam', 'Cash sensor error', 'Note reject'],
  'Card reader': ['Card reader fault', 'Card capture'],
  'Receipt printer': ['Printer fault', 'Paper jam'],
  'Cooling & environment': ['Cooling fan alarm', 'AC failure'],
  'Software & EJ': ['Application hang', 'EJ upload failure'],
}
export const COMPONENTS = ['UPS battery · Exide 12V 42Ah', 'UPS unit · APC 2kVA', 'Router · Airtel 4G router', 'Dispenser module · NCR S2', 'Cash sensor · NCR S2', 'Card reader · NCR-CR22', 'Receipt printer · TP-07', 'Cooling fan · 120mm', 'Air conditioner · 1.5T split', 'Application software · EJ module']
export const DEFAULT_COMPONENT: Record<string, string> = {
  'Battery failure': COMPONENTS[0]!, 'UPS alarm': COMPONENTS[1]!, 'Mains power outage': COMPONENTS[1]!, 'Network offline': COMPONENTS[2]!, 'Network unstable': COMPONENTS[2]!, 'Router fault': COMPONENTS[2]!,
  'Dispenser jam': COMPONENTS[3]!, 'Cash sensor error': COMPONENTS[4]!, 'Note reject': COMPONENTS[3]!, 'Card reader fault': COMPONENTS[5]!, 'Card capture': COMPONENTS[5]!, 'Printer fault': COMPONENTS[6]!,
  'Paper jam': COMPONENTS[6]!, 'Cooling fan alarm': COMPONENTS[7]!, 'AC failure': COMPONENTS[8]!, 'Application hang': COMPONENTS[9]!, 'EJ upload failure': COMPONENTS[9]!,
  // Complaint Type Master (client sheet) types that match a component
  'Battery Backup Issue': COMPONENTS[0]!, 'UPS Issue': COMPONENTS[1]!, 'Router Issue': COMPONENTS[2]!, 'Network Issue': COMPONENTS[2]!, 'Network Flapping Issue': COMPONENTS[2]!,
  'ATM Dispenser Issue': COMPONENTS[3]!, 'Card Reader Issue': COMPONENTS[5]!, 'Printer Issue': COMPONENTS[6]!, 'RP Roll Issue': COMPONENTS[6]!, 'ATM Software Issue': COMPONENTS[9]!,
}
export const DEPARTMENT_FOR: Record<string, Department> = { 'Power & UPS': 'HD Team', Network: 'Network Operations', 'Cash dispenser': 'Field Service', 'Card reader': 'Field Service', 'Receipt printer': 'HD Team', 'Cooling & environment': 'Field Service', 'Software & EJ': 'HD Team' }
export const SUB_STATUSES = ['New', 'Assigned', 'In progress', 'Pending', 'Awaiting spare', 'Awaiting vendor', 'Awaiting repair', 'Resolved'] as const
export const OUTCOMES = ['Resolved', 'Partially resolved', 'Not resolved'] as const
export const IMPACTS = ['Down', 'Degraded', 'None'] as const
export const UPDATE_KINDS = ['Engineer', 'Field', 'Note', 'Visit', 'Spare', 'Vendor'] as const

export type ComplaintUpdate = { at: Date; by: string; byRole: string; kind: (typeof UPDATE_KINDS)[number]; text: string; subStatus?: string; fileIds: string[] }
export type ComplaintDoc = {
  complaintId: string
  receivedAt: Date
  reportingAuthority: string
  channel: string
  raisedVia: 'Staff' | 'Franchise'
  raisedBy: string
  raisedByName: string
  atmId: string
  siteId: string
  frId: string
  franchiseName: string
  state: string
  component: string
  category: string
  subcategory: string
  priority: Priority
  slaHours: number
  slaStartAt: Date
  slaDueAt: Date
  responseDueAt: Date
  respondedAt?: Date
  title: string
  details: string
  attachments: string[]
  department: Department
  docket: string
  /** External ticket number (bank / MSP / vendor) received by e-mail, usually within 3–5 h (UAT 04.12.2026). */
  ticketNo?: string
  ticketAt?: Date
  /** When the CRM was alerted that no ticket number came within 4 h. */
  ticketAlertAt?: Date
  /** FLM tried by the franchisee with the engineer on the phone before raising (Done / Not Done). */
  flm?: 'Done' | 'Not Done'
  /** UAT 15.12.2026 — franchise contact (from the franchise mapping of the ATM) and project (HPY-WLA / HPY-BM). */
  frMobile?: string
  frEmail?: string
  project?: string
  machineType?: string
  /** Routing contacts auto-selected from the Site Master / franchise / employee database at registration (UAT 15.12.2026). */
  contacts?: { rh?: Contact; ssm?: Contact; rm?: Contact; engineer?: Contact }
  /** App-raised complaints wait for the CRM Executive to check / edit / submit; absent on older records (= submitted). */
  crmCheck?: 'Pending' | 'Submitted'
  /** UAT 16.12.2026 (Save → View → Submit): saved from the web form, not yet submitted. No e-mail, ticket alert or escalation until submitted. */
  draft?: boolean
  submittedAt?: Date
  submittedBy?: string
  submittedByName?: string
  /** GPS where the photo / video evidence was captured in the app. */
  evidenceGeo?: { fileId?: string; kind: 'photo' | 'video'; lat: number; lng: number; accuracyM?: number; at: Date }[]
  owner?: string
  ownerName?: string
  assignedAt?: Date
  status: 'Open' | 'Resolved' | 'Closed'
  subStatus: string
  impact: (typeof IMPACTS)[number]
  updates: ComplaintUpdate[]
  proposedFix: string
  resolution?: { outcome: (typeof OUTCOMES)[number]; note: string; at: Date; by: string; byId?: string; replacement?: string; downtimeH?: number }
  /** CRM verification returns (§12: Resolved → CRM verify → Closed, or returned to Operations). */
  crmReturns?: { at: Date; by: string; byId: string; reason: string; resolution?: unknown }[]
  frSignOff: boolean
  hdValidation: boolean
  closedAt?: Date
  closedBy?: string
  slaMet?: boolean
  slaBreached: boolean
  escalationLevel: number
  escalations: { level: number; at: Date; note: string; to: string }[]
  reopens: { at: Date; by: string; reason: string }[]
  history: Hist[]
}
const ComplaintSchema = new Schema<ComplaintDoc>(
  {
    complaintId: { type: String, required: true, unique: true },
    receivedAt: { type: Date, required: true, index: true },
    reportingAuthority: String,
    channel: String,
    raisedVia: { type: String, enum: ['Staff', 'Franchise'] },
    raisedBy: String,
    raisedByName: String,
    atmId: { type: String, required: true, index: true },
    siteId: { type: String, required: true },
    frId: { type: String, required: true, index: true },
    franchiseName: String,
    state: String,
    component: String,
    category: { type: String, required: true, index: true },
    subcategory: String,
    priority: { type: String, enum: PRIORITIES, index: true },
    slaHours: Number,
    slaStartAt: Date,
    slaDueAt: { type: Date, index: true },
    responseDueAt: Date,
    respondedAt: Date,
    title: { type: String, required: true },
    details: String,
    attachments: [String],
    department: { type: String, enum: DEPARTMENTS },
    docket: String,
    ticketNo: String,
    ticketAt: Date,
    ticketAlertAt: Date,
    flm: { type: String, enum: ['Done', 'Not Done'] },
    frMobile: String,
    frEmail: String,
    project: String,
    machineType: String,
    contacts: new Schema(
      Object.fromEntries(['rh', 'ssm', 'rm', 'engineer'].map((k) => [k, new Schema({ name: String, mobile: String, email: String, type: { type: String } }, { _id: false })])),
      { _id: false },
    ),
    crmCheck: { type: String, enum: ['Pending', 'Submitted'], index: true },
    draft: Boolean,
    submittedAt: Date,
    submittedBy: String,
    submittedByName: String,
    evidenceGeo: [{ _id: false, fileId: String, kind: { type: String, enum: ['photo', 'video'] }, lat: Number, lng: Number, accuracyM: Number, at: Date }],
    owner: { type: String, index: true },
    ownerName: String,
    assignedAt: Date,
    status: { type: String, enum: ['Open', 'Resolved', 'Closed'], default: 'Open', index: true },
    subStatus: String,
    impact: { type: String, enum: IMPACTS, default: 'None' },
    updates: [{ _id: false, at: Date, by: String, byRole: String, kind: { type: String }, text: String, subStatus: String, fileIds: [String] }],
    proposedFix: { type: String, default: '' },
    resolution: new Schema({ outcome: String, note: String, at: Date, by: String, byId: String, replacement: String, downtimeH: Number }, { _id: false }),
    crmReturns: [{ _id: false, at: Date, by: String, byId: String, reason: String, resolution: Schema.Types.Mixed }],
    frSignOff: { type: Boolean, default: false },
    hdValidation: { type: Boolean, default: false },
    closedAt: Date,
    closedBy: String,
    slaMet: Boolean,
    slaBreached: { type: Boolean, default: false, index: true },
    escalationLevel: { type: Number, default: 1 },
    escalations: [{ _id: false, level: Number, at: Date, note: String, to: String }],
    reopens: [{ _id: false, at: Date, by: String, reason: String }],
    history: [HistSchema],
  },
  { versionKey: false, timestamps: true },
)
export const Complaint = mongoose.model<ComplaintDoc>('Complaint', ComplaintSchema, 'complaints')

/**
 * FLM (first level maintenance) log (UAT 04.12.2026): problems the franchisee fixed with the engineer on the phone,
 * so no complaint / ticket / site visit was needed. Kept per ATM to see how often each problem comes back.
 */
export type FlmLogDoc = { flmId: string; atmId: string; siteId: string; frId: string; franchiseName: string; category: string; subcategory: string; engineer?: string; engineerType?: string; remark: string; resolved: boolean; complaintId?: string; at: Date; by: string; byName: string }
const FlmLogSchema = new Schema<FlmLogDoc>(
  {
    flmId: { type: String, required: true, unique: true },
    atmId: { type: String, required: true, index: true },
    siteId: String,
    frId: { type: String, index: true },
    franchiseName: String,
    category: { type: String, index: true },
    subcategory: String,
    engineer: String,
    engineerType: String,
    remark: String,
    resolved: { type: Boolean, default: true },
    complaintId: String,
    at: { type: Date, required: true, index: true },
    by: String,
    byName: String,
  },
  { versionKey: false, timestamps: true },
)
export const FlmLog = mongoose.model<FlmLogDoc>('FlmLog', FlmLogSchema, 'complaint_flm_logs')

export type MaintenanceDoc = { maintenanceId: string; atmId: string; siteId: string; frId: string; title: string; owner: string; ownerName: string; due: string; source: string; complaintId?: string; status: 'Open' | 'Done'; doneAt?: Date; createdBy: string; history: Hist[] }
const MaintenanceSchema = new Schema<MaintenanceDoc>(
  {
    maintenanceId: { type: String, required: true, unique: true },
    atmId: { type: String, index: true },
    siteId: String,
    frId: { type: String, index: true },
    title: String,
    owner: String,
    ownerName: String,
    due: String,
    source: String,
    complaintId: String,
    status: { type: String, enum: ['Open', 'Done'], default: 'Open' },
    doneAt: Date,
    createdBy: String,
    history: [HistSchema],
  },
  { versionKey: false, timestamps: true },
)
export const MaintenanceTask = mongoose.model<MaintenanceDoc>('MaintenanceTask', MaintenanceSchema, 'complaint_maintenance')
