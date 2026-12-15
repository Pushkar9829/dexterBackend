// Seed values: the current app's sample rows (frontend pages/setup/SlaRules, EscalationHierarchy, OrgUnitList) and
// the reminder schedules of data/workflow.ts (per-day counts from env, as the reminder job used before).
import { env } from '../../config/env.js'
import { COMPLAINT_SLA_CATEGORY, type EscalationContactDoc, type NotificationScheduleDoc, type OrgUnitDoc, type SlaRuleDoc } from './model.js'

type Sla = Omit<SlaRuleDoc, 'updatedBy' | 'createdAt' | 'updatedAt'>
const sla = (ruleCode: string, ruleName: string, category: Sla['category'], severity: Sla['severity'], targetHours: number, warningHours: number, escalationTier: string, breachAction: string, status: Sla['status'], description: string): Sla => ({
  ruleCode, ruleName, category, severity, targetHours, warningHours, escalationTier, breachAction, status, description,
})
export const DEFAULT_SLA_RULES: Sla[] = [
  sla('SLA-CBR-001', 'Daily CBR Vault Replenishment', 'Operations & CBR', 'Critical', 4, 3, 'Level 1 → Level 2 (Zonal Ops)', 'Auto-Docket + Alert to CRA Lead', 'Active', 'Mandatory physical cash loading and counter verification once terminal reaches 15% threshold balance.'),
  sla('SLA-FLM-002', 'First Line Maintenance (Paper Jam/Sensor)', 'ATM Maintenance (FLM/SLM)', 'High', 2, 1.5, 'Level 1 → Field Custodian', 'SMS & App notification to Field Custodian', 'Active', 'Minor hardware incidents including receipt printer paper jam, card reader cleaner, and fascia camera alignment.'),
  sla('SLA-SLM-003', 'Second Line Maintenance (Dispenser/Cassette)', 'ATM Maintenance (FLM/SLM)', 'Critical', 4, 3, 'Level 2 → OEM / Vendor Engineer', 'OEM Engineer Dispatch + Penalty ₹500/hr', 'Active', 'Major terminal hardware malfunction including cash dispenser motor fault, note validator sensor failure or power supply breakdown.'),
  sla('SLA-DISP-004', 'Customer Failed Cash Dispense Dispute', 'Reconciliation & Disputes', 'High', 24, 18, 'Level 1 → Reconciliation Analyst', 'Provisional Credit Trigger + Bank Escalation', 'Active', 'Customer account debited without cash disbursement; switch EJ log check, CBR verification and nodal claim resolution.'),
  sla('SLA-CHRG-005', 'Chargeback & Dispute Arbitration', 'Reconciliation & Disputes', 'Medium', 48, 36, 'Level 2 → Nodal Dispute Officer', 'NPCI / Switch Portal Auto-Filing', 'Active', 'Interchange dispute arbitration with acquiring and issuing bank networks following RBI dispute settlement guidelines.'),
  sla('SLA-KYC-006', 'Franchisee KYC Verification', 'KYC & Onboarding', 'Medium', 24, 18, 'Level 1 → KYC Verification Team', 'Alert to Regional Franchise Manager', 'Active', 'Document scrutiny of PAN, Aadhaar, bank statements, GST certificate and municipal clearance for new franchise applicants.'),
  sla('SLA-SET-007', 'Nodal Settlement Payout Cycle', 'Settlement & Payout', 'High', 12, 9, 'Level 2 → Finance & Treasury Head', 'Automated Treasury Transfer Notification', 'Active', 'Daily gross and net interchange settlement credit to franchisee designated settlement bank accounts.'),
  sla('SLA-AUD-008', 'Quarterly Physical Vault Cash Audit', 'Operations & CBR', 'Low', 72, 48, 'Level 3 → Internal Audit Controller', 'Management Audit Flagging', 'Inactive', 'Comprehensive physical vault count verification vs central switch electronic journal logs.'),
]

type Contact = Omit<EscalationContactDoc, 'updatedBy'>
const c = (n: number, level: number, category: string, role: string, contactName: string, email: string, phone: string, triggerTime: string, channels: string[], backupContact: string): Contact => ({
  contactId: `ESCC-${String(n).padStart(3, '0')}`, level, category, role, contactName, email, phone, triggerTime, channels, status: 'Active', backupContact, modules: [],
})
export const DEFAULT_ESCALATION_CONTACTS: Contact[] = [
  c(1, 1, 'Cash Exhaustion & CBR', 'CRA Field Custodian', 'Paras Dubey', 'paras.dubey@dexter.in', '+91 98250 11200', 'Immediate upon ticket raise', ['SMS', 'In-App', 'Email'], 'Rakesh Verma (+91 98250 11205)'),
  c(2, 1, 'Terminal Hardware (FLM/SLM)', 'Zonal Technical Engineer', 'Sunil Mehta', 'sunil.mehta@dexter.in', '+91 98220 44102', 'Immediate (Within 15 mins)', ['SMS', 'In-App'], 'Amit Sharma (+91 98220 44108)'),
  c(3, 1, 'Customer Dispute / Failed TXN', 'Helpdesk & Dispute Analyst', 'Meera Iyer', 'meera.iyer@dexter.in', '+91 98401 22390', 'Immediate upon docket generation', ['Email', 'In-App'], 'Kavita Joshi (+91 98401 22395)'),
  c(4, 2, 'Cash Exhaustion & CBR', 'Zonal Operations Manager', 'Ranjeet Pal', 'ranjeet.pal@dexter.in', '+91 98260 77114', 'Breached 2 Hours SLA', ['SMS', 'Email', 'WhatsApp'], 'Pramod Kumar (+91 98260 77120)'),
  c(5, 2, 'Terminal Hardware (FLM/SLM)', 'OEM Vendor Account Manager', 'Vikramaditya Rao', 'vikram.rao@oem-service.com', '+91 99100 88231', 'Breached 4 Hours SLM SLA', ['Email', 'Phone Alert'], 'Sandeep Roy (+91 99100 88240)'),
  c(6, 2, 'Franchisee Settlement & Payout', 'Treasury & Nodal Sweep Lead', 'Deepak Saxena', 'deepak.saxena@dexter.in', '+91 97110 55410', 'Breached 6 Hours settlement SLA', ['Email', 'SMS'], 'Sanjay Varma (+91 97110 55420)'),
  c(7, 3, 'Customer Dispute / Failed TXN', 'Chief Nodal Dispute Officer', 'Ananya Sen', 'ananya.sen@dexter.in', '+91 98190 33451', 'Breached 24 Hours Dispute SLA', ['Email', 'Formal Docket'], 'Harish Nair (+91 98190 33460)'),
  c(8, 3, 'Cash Exhaustion & CBR', 'Head of ATM Cash Balancing', 'Col. Arvind Rathore', 'arvind.rathore@dexter.in', '+91 98330 66201', 'Breached 6 Hours CBR SLA', ['Email', 'Phone Direct', 'SMS'], 'Manoj Pillai (+91 98330 66210)'),
  c(9, 4, 'Critical Network & Security Breach', 'Vice President — Operations', 'Dr. Rajiv Kapoor', 'rajiv.kapoor@dexter.in', '+91 98200 99881', 'Immediate on Critical/Security Breach', ['Direct Call', 'Priority Email', 'SMS'], 'COO Office (+91 98200 99890)'),
]

type Unit = Omit<OrgUnitDoc, 'updatedBy'>
const u = (code: string, name: string, type: Unit['type'], parentUnit: string, headOfUnit: string, location: string, staffCount: number, managedAtms: number, contactEmail: string, contactPhone: string): Unit => ({
  code, name, type, parentUnit, headOfUnit, location, staffCount, managedAtms, status: 'Active', contactEmail, contactPhone,
})
export const DEFAULT_ORG_UNITS: Unit[] = [
  u('ORG-HQ-001', 'Corporate Headquarters', 'Corporate Headquarters', 'Dexter India Ltd', 'Dr. Rajiv Kapoor (Managing Director)', 'Mumbai (BKC)', 52, 1250, 'hq@dexter.in', '+91 22 6120 4000'),
  u('ORG-WZ-002', 'West Zone Operations Hub', 'Zonal Office', 'Corporate Headquarters', 'Ranjeet Pal (Zonal VP)', 'Ahmedabad (SG Highway)', 38, 450, 'west.zone@dexter.in', '+91 79 4410 8800'),
  u('ORG-NZ-003', 'North Zone Operations Hub', 'Zonal Office', 'Corporate Headquarters', 'Col. Arvind Rathore (Zonal VP)', 'New Delhi (Connaught Place)', 34, 380, 'north.zone@dexter.in', '+91 11 2341 9900'),
  u('ORG-SZ-004', 'South Zone Operations Hub', 'Zonal Office', 'Corporate Headquarters', 'Ananya Sen (Zonal Director)', 'Bengaluru (MG Road)', 28, 290, 'south.zone@dexter.in', '+91 80 4112 5500'),
  u('ORG-CBR-005', 'CBR & Cash Logistics Division', 'Functional Department', 'West Zone Operations Hub', 'Paras Dubey (Lead Ops)', 'Pune (Shivaji Nagar)', 24, 320, 'cbr.desk@dexter.in', '+91 20 2553 1100'),
  u('ORG-FIN-006', 'Nodal Finance & Settlement Desk', 'Functional Department', 'Corporate Headquarters', 'Deepak Saxena (Treasury Head)', 'Mumbai (BKC)', 16, 1250, 'settlement@dexter.in', '+91 22 6120 4015'),
  u('ORG-DISP-007', 'Disputes & Customer Reconciliations', 'Functional Department', 'Corporate Headquarters', 'Meera Iyer (Dispute Nodal Officer)', 'Mumbai (Andheri East)', 14, 1250, 'disputes@dexter.in', '+91 22 6120 4030'),
  u('ORG-MHR-008', 'Maharashtra Regional Division', 'Regional Division', 'West Zone Operations Hub', 'Rameshwar Kulkarni (Area Head)', 'Nagpur (Civil Lines)', 18, 190, 'mh.ops@dexter.in', '+91 712 256 7800'),
  u('ORG-GJR-009', 'Gujarat Regional Division', 'Regional Division', 'West Zone Operations Hub', 'Bhavin Patel (Regional Manager)', 'Surat (Ring Road)', 15, 160, 'gj.ops@dexter.in', '+91 261 245 9900'),
  u('ORG-UPR-010', 'Uttar Pradesh Regional Division', 'Regional Division', 'North Zone Operations Hub', 'Sunil Mehta (Regional Head)', 'Lucknow (Hazratganj)', 19, 220, 'up.ops@dexter.in', '+91 522 405 1200'),
]

/** Reminder clock times: the current app's values when the count matches, else spread across 09:00-18:00. */
export function defaultTimes(n: number, preset: string[]): string[] {
  if (n === preset.length) return preset
  if (n <= 0) return []
  if (n === 1) return ['10:00']
  return Array.from({ length: n }, (_, i) => {
    const m = 9 * 60 + Math.round((i * 9 * 60) / (n - 1))
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
  })
}

/** Keys the reminder job reads: chargeback_franchise → franchise reminders, chargeback_crm → CRM reminders. */
export const SCHEDULE_KEYS = ['chargeback_franchise', 'chargeback_crm'] as const
export type ScheduleKey = (typeof SCHEDULE_KEYS)[number]
/** Franchise reference times for the default 7/day (one every 3 h, like the +3 h … +21 h slots of the 24 h window). */
export const FRANCHISE_EVERY_3H_TIMES = ['03:00', '06:00', '09:00', '12:00', '15:00', '18:00', '21:00']
/** The franchise schedule seeded before the every-3-hours default (ensureDefaults upgrades it if never edited). */
export const LEGACY_FRANCHISE_SCHEDULE = { perDay: 3, times: ['10:00', '14:00', '18:00'] } as const
export function defaultSchedules(): Omit<NotificationScheduleDoc, 'updatedBy'>[] {
  const fr = env.CHARGEBACK_REMINDERS_FRANCHISE
  const crm = env.CHARGEBACK_REMINDERS_CRM
  const frPreset = fr === LEGACY_FRANCHISE_SCHEDULE.perDay ? [...LEGACY_FRANCHISE_SCHEDULE.times] : FRANCHISE_EVERY_3H_TIMES
  return [
    { key: 'chargeback_franchise', label: 'Chargeback – Franchise response reminders (within 24 h)', perDay: fr, times: defaultTimes(fr, frPreset) },
    { key: 'chargeback_crm', label: 'Chargeback – CRM Operations verification reminders', perDay: crm, times: defaultTimes(crm, ['11:00', '17:00']) },
  ]
}

/** = complaints/model SLA_HOURS (kept literal to avoid an import cycle; a test checks they match). */
export const COMPLAINT_DEFAULT_HOURS = { Critical: 24, High: 48, Medium: 72, Low: 120 } as const
const SLA_HOURS = COMPLAINT_DEFAULT_HOURS
/**
 * Complaint resolution SLA (category "Complaint Resolution"): one rule per complaint priority (severity = priority),
 * with the built-in hours of complaints/model SLA_HOURS. Not part of the first-read samples above: they are inserted
 * by the seed and by the startup "ensure defaults" step (seed/ensureDefaults.ts), only when the severity has no rule yet.
 */
export const DEFAULT_COMPLAINT_SLA_RULES: Sla[] = (['Critical', 'High', 'Medium', 'Low'] as const).map((p) =>
  sla(
    `SLA-CR-${p.toUpperCase()}`, `Complaint resolution (${p})`, COMPLAINT_SLA_CATEGORY, p, SLA_HOURS[p], SLA_HOURS[p] * 0.75,
    'Complaint escalation ladder (L1 → L3)', 'Complaint marked SLA-breached and escalated one level', 'Active',
    `Resolution time for ${p} priority complaints. Edit the hours here to change the complaint SLA; deactivate to fall back to the built-in ${SLA_HOURS[p]} h.`,
  ),
)
