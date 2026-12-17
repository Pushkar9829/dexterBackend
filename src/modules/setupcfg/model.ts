// Setup configuration stored on the server (Setup â€º SLA rules, Escalation matrix â€º Hierarchy, Business settings â€º
// Organization units, Notifications â€º Schedules). Address master and installation checklists are NOT here: they
// already have endpoints (/courier/addresses, /installations/checklists).
import mongoose, { Schema } from 'mongoose'
import { WF_MODULES, type WfModule } from '../workflow/model.js'

export const SLA_CATEGORIES = ['Operations & CBR', 'ATM Maintenance (FLM/SLM)', 'Reconciliation & Disputes', 'KYC & Onboarding', 'Settlement & Payout', 'Complaint Resolution'] as const
/** Category whose active rules set the complaint resolution SLA: one rule per severity (= complaint priority). */
export const COMPLAINT_SLA_CATEGORY = 'Complaint Resolution' as const
export const SLA_SEVERITIES = ['Critical', 'High', 'Medium', 'Low'] as const
export const CFG_STATUSES = ['Active', 'Inactive'] as const
export const CONTACT_STATUSES = ['Active', 'Under Review'] as const
export const ESC_CATEGORIES = ['Cash Exhaustion & CBR', 'Terminal Hardware (FLM/SLM)', 'Customer Dispute / Failed TXN', 'Franchisee Settlement & Payout', 'Critical Network & Security Breach'] as const
export const ESC_CHANNELS = ['Email', 'SMS', 'In-App', 'WhatsApp', 'Phone Alert', 'Direct Call', 'Priority Email', 'Formal Docket', 'Phone Direct'] as const
export const ESC_LEVEL_TITLES: Record<number, string> = {
  1: 'First Response / Field Ops',
  2: 'Zonal / Area Management',
  3: 'Regional & Nodal Leadership',
  4: 'Executive / Regulatory Escalation',
  5: 'Management / Board',
}
export const ORG_TYPES = ['Corporate Headquarters', 'Zonal Office', 'Regional Division', 'Functional Department'] as const
/** Top of the organisation tree: a parent that is not itself a unit. */
export const ORG_ROOT = 'Dexter India Ltd'

// â”€â”€ SLA rules â”€â”€
export type SlaRuleDoc = {
  ruleCode: string
  ruleName: string
  /** Masters: 'slaCategories' (admin-editable; SLA_CATEGORIES is its seed, COMPLAINT_SLA_CATEGORY reserved). */
  category: string
  severity: (typeof SLA_SEVERITIES)[number]
  targetHours: number
  warningHours?: number
  escalationTier: string
  breachAction: string
  description: string
  /** Workflow module this rule drives: new workflow tasks of that module are due after targetHours (when the caller gives no due time). */
  module?: WfModule
  status: (typeof CFG_STATUSES)[number]
  updatedBy?: string
  createdAt?: Date
  updatedAt?: Date
}
const SlaRuleSchema = new Schema<SlaRuleDoc>(
  {
    ruleCode: { type: String, required: true, unique: true, uppercase: true, trim: true },
    ruleName: { type: String, required: true },
    category: { type: String, required: true },
    severity: { type: String, enum: SLA_SEVERITIES, required: true },
    targetHours: { type: Number, required: true, min: 0.25 },
    warningHours: Number,
    escalationTier: { type: String, default: '' },
    breachAction: { type: String, default: '' },
    description: { type: String, default: '' },
    module: { type: String, enum: WF_MODULES, index: true },
    status: { type: String, enum: CFG_STATUSES, default: 'Active', index: true },
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const SlaRule = mongoose.model<SlaRuleDoc>('SlaRule', SlaRuleSchema, 'setup_sla_rules')

// â”€â”€ Escalation contacts (Escalation matrix â€º Hierarchy) â”€â”€
export type EscalationContactDoc = {
  contactId: string
  level: number
  category: string
  role: string
  contactName: string
  email: string
  phone: string
  triggerTime: string
  channels: string[]
  status: (typeof CONTACT_STATUSES)[number]
  backupContact: string
  /** Workflow modules whose overdue-task escalation at this level also notifies this contact (escalation job). */
  modules: WfModule[]
  updatedBy?: string
}
const EscalationContactSchema = new Schema<EscalationContactDoc>(
  {
    contactId: { type: String, required: true, unique: true },
    level: { type: Number, required: true, min: 1, max: 5, index: true },
    category: { type: String, required: true },
    role: { type: String, required: true },
    contactName: { type: String, required: true },
    email: { type: String, default: '' },
    phone: { type: String, default: '' },
    triggerTime: { type: String, default: '' },
    channels: { type: [String], default: [] },
    status: { type: String, enum: CONTACT_STATUSES, default: 'Active', index: true },
    backupContact: { type: String, default: '' },
    modules: { type: [String], enum: WF_MODULES, default: [] },
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const EscalationContact = mongoose.model<EscalationContactDoc>('EscalationContact', EscalationContactSchema, 'setup_escalation_contacts')

// â”€â”€ Organisation units â”€â”€
export type OrgUnitDoc = {
  code: string
  name: string
  /** Masters: 'orgUnitTypes' (admin-editable; ORG_TYPES is its seed). */
  type: string
  parentUnit: string
  headOfUnit: string
  location: string
  staffCount: number
  managedAtms: number
  status: (typeof CFG_STATUSES)[number]
  contactEmail: string
  contactPhone: string
  updatedBy?: string
}
const OrgUnitSchema = new Schema<OrgUnitDoc>(
  {
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    type: { type: String, required: true },
    parentUnit: { type: String, required: true },
    headOfUnit: { type: String, required: true },
    location: { type: String, required: true },
    staffCount: { type: Number, default: 0, min: 0 },
    managedAtms: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: CFG_STATUSES, default: 'Active', index: true },
    contactEmail: { type: String, default: '' },
    contactPhone: { type: String, default: '' },
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
OrgUnitSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } })
export const OrgUnit = mongoose.model<OrgUnitDoc>('OrgUnit', OrgUnitSchema, 'setup_org_units')

// â”€â”€ Notification schedules (reminder plans read by the background jobs) â”€â”€
export type NotificationScheduleDoc = { key: string; label: string; perDay: number; times: string[]; updatedBy?: string }
const NotificationScheduleSchema = new Schema<NotificationScheduleDoc>(
  {
    key: { type: String, required: true, unique: true },
    label: { type: String, required: true },
    perDay: { type: Number, required: true, min: 0, max: 12 },
    times: { type: [String], default: [] },
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const NotificationSchedule = mongoose.model<NotificationScheduleDoc>('NotificationSchedule', NotificationScheduleSchema, 'setup_notification_schedules')

// ── Notification recipients (designated e-mail IDs of system-generated mails, edited by Admin) ──
/** cbr_daily_recipients → the daily approved-CBR digest (cbr/dailyDigest.ts) also goes to these addresses. */
export const RECIPIENT_KEYS = ['cbr_daily_recipients'] as const
export type RecipientKey = (typeof RECIPIENT_KEYS)[number]
export type NotificationRecipientsDoc = { key: RecipientKey; label: string; emails: string[]; updatedBy?: string; updatedAt?: Date }
const NotificationRecipientsSchema = new Schema<NotificationRecipientsDoc>(
  {
    key: { type: String, enum: RECIPIENT_KEYS, required: true, unique: true },
    label: { type: String, required: true },
    emails: { type: [String], default: [] },
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const NotificationRecipients = mongoose.model<NotificationRecipientsDoc>('NotificationRecipients', NotificationRecipientsSchema, 'setup_notification_recipients')

/** One marker per collection: defaults are inserted once (first read), never again after deletes. */
const SeedMarkSchema = new Schema<{ _id: string; at: Date }>({ _id: String, at: Date }, { versionKey: false })
export const SetupSeedMark = mongoose.model('SetupSeedMark', SeedMarkSchema, 'setup_seed_marks')
