// Seed list of email templates — same codes / subjects / recipients as frontend data/workflow.ts seedTemplates().
import { WF_EVENTS, type EmailTemplateDoc, type WfEvent, type WfModule } from './model.js'

const BODY = `Dear {Assigned_To},\n\n{Module_Name} record {Record_ID} (Site {Site_ID} / ATM {ATM_ID}, {Franchise_Name}) is now "{Current_Status}".\nPending action: {Pending_Action}. Due: {Due_Date}.\n\nOpen: {Portal_Link}\n\nDexter India ERP`
const SEED_AT = new Date('2026-11-01T10:00:00.000Z')

/** TASK_ESCALATION_MANUAL wording: placeholders = the vars escalate.ts passes to fillTemplate. */
export const ESC_SUBJECT = 'Escalation L{Escalation_Level}: {Task_ID} {Task_Title} ({Record_ID})'
export const ESC_BODY = 'Task {Task_ID} ({Module_Name} {Record_ID}) was escalated to L{Escalation_Level} — {Escalation_Designation} by {Escalated_By}.\nReason: {Escalation_Reason}'

type T = Omit<EmailTemplateDoc, 'updatedBy'>
const t = (code: string, module: WfModule, event: WfEvent, subject: string, to: T['to'], timing: T['timing'] = 'Immediate', level = 1): T => ({
  code, name: `${module} – ${event}`, module, event, subject, body: BODY, to, cc: [], bcc: [], escalationLevel: level, timing,
  reminderEveryHours: timing === 'After overdue' ? 12 : 24, version: 1, status: 'Active',
  history: [{ version: 1, at: SEED_AT, by: 'System', subject, body: BODY, to, cc: [], bcc: [] }],
})

/**
 * UAT 15.12.2026: a complaint submitted by the CRM Executive (raised on the CRM, or checked after an app raise) goes
 * automatically to escalation level 1 — no Admin approval. Subject = the complaint's e-mail subject
 * (Site ID || ATM ID || Issue Category || dd.mm.yyyy). Also inserted on use (complaints/service.ts) for older databases.
 */
export const COMPLAINT_SUBMIT_BODY = `Dear {Assigned_To},\n\nComplaint {Record_ID} has been registered and submitted by {Employee_Name}.\nSite {Site_ID} / ATM {ATM_ID} ({Franchise_Name}) · {Current_Status}.\nPending action: {Pending_Action}. Due: {Due_Date}.\n\nOpen: {Portal_Link}\n\nDexter India ERP`
export function complaintSubmitTemplate(): T {
  return { ...t('COMPLAINT_SUBMIT', 'Complaint', 'Submit', '{Email_Subject}', 'Hierarchy L1'), name: 'Complaint – Submit (level 1)', body: COMPLAINT_SUBMIT_BODY, history: [{ version: 1, at: SEED_AT, by: 'System', subject: '{Email_Subject}', body: COMPLAINT_SUBMIT_BODY, to: 'Hierarchy L1', cc: [], bcc: [] }] }
}

/**
 * RBAC phase 6: an approval-chain sign-off is due (access/chains.ts notifyStep — sent when a signer leaves the record
 * waiting for the next step of a chain the Super Admin configured). Not in the seed list: inserted insert-only by
 * ensureChains (boot) and on first use, so it never overwrites an edited copy. Never picked by emitWorkflow
 * (pickTemplate skips ACCESS_CHAIN_*). Placeholders = the vars notifyStep passes to fillTemplate.
 */
export const CHAIN_STEP_DUE_CODE = 'ACCESS_CHAIN_STEP_DUE'
export const CHAIN_STEP_DUE_SUBJECT = 'Approval needed: {Module_Name} {Record_ID} – "{Pending_Action}"'
export const CHAIN_STEP_DUE_BODY = `Dear colleague,\n\n{Module_Name} {Record_ID} is waiting for your sign-off: "{Pending_Action}".\n{Employee_Name} signed "{Signed_Step}" on {Submission_Date}.\nSigned so far: {Signed_List}.\nWho may sign next: {Waiting_For}.\n\nOpen: {Portal_Link}\n\nDexter India ERP`
export function chainStepDueTemplate(): T {
  return {
    ...t(CHAIN_STEP_DUE_CODE, 'Work Management', 'Pending', CHAIN_STEP_DUE_SUBJECT, 'Approver'),
    name: 'Approval chain – sign-off due',
    body: CHAIN_STEP_DUE_BODY,
    history: [{ version: 1, at: SEED_AT, by: 'System', subject: CHAIN_STEP_DUE_SUBJECT, body: CHAIN_STEP_DUE_BODY, to: 'Approver', cc: [], bcc: [] }],
  }
}

export function seedTemplateList(): T[] {
  return [
    t('CBR_SUBMIT', 'CBR', 'Submit', 'CBR {Record_ID} submitted for verification – {ATM_ID}', 'Assigned Employee'),
    t('CBR_VERIFY', 'CBR', 'Verify', 'CBR {Record_ID} verified – Admin approval pending', 'Approver'),
    t('CBR_APPROVE', 'CBR', 'Approve', 'CBR {Record_ID} approved & locked – {ATM_ID}', 'Hierarchy L1'),
    t('CL_SUBMIT', 'Cash Loading', 'Submit', 'Cash Loading {Record_ID} submitted – {ATM_ID}', 'Assigned Employee'),
    t('CL_APPROVE', 'Cash Loading', 'Approve', 'Cash Loading {Record_ID} approved – {ATM_ID}', 'Hierarchy L1'),
    t('ALF_VERIFY', 'ALF', 'Verify', 'ALF request {Record_ID} verified – disbursement email', 'Approver'),
    t('EOD_DOCKET', 'EOD', 'Verify', 'EOD docket {Record_ID} generated – {ATM_ID}', 'Hierarchy L1'),
    t('EOD_SUBMIT', 'EOD', 'Submit', 'EOD request {Record_ID} raised – {ATM_ID}', 'Assigned Employee'),
    t('WLA_SUBMIT', 'WLA Statement', 'Submit', 'WLA statement uploaded – {Franchise_Name}', 'Assigned Employee'),
    t('DISPUTE_APPROVE', 'Reconciliation', 'Approve', 'Dispute {Record_ID} approved – sent to bank', 'Hierarchy L1'),
    t('CHARGEBACK_PENDING', 'Reconciliation', 'Pending', 'Chargeback {Record_ID}: franchise response due within 24 hours', 'Franchise', 'Scheduled'),
    t('COMPLAINT_ASSIGN', 'Complaint', 'Assign', 'Complaint {Record_ID} assigned to you – {Site_ID}', 'Assigned Employee'),
    complaintSubmitTemplate(),
    t('INSTALL_SUBMIT', 'Site Installation', 'Submit', 'Site {Site_LOI_Number} submitted for Admin approval', 'Approver'),
    t('INSTALL_REJECT', 'Site Installation', 'Reject', 'Site {Site_LOI_Number} returned for correction', 'Assigned Employee'),
    t('INSTALL_APPROVE', 'Site Installation', 'Approve', 'Site {Site_LOI_Number} installation approved', 'Hierarchy L1'),
    t('TASK_OVERDUE', 'Work Management', 'Overdue', 'Overdue: {Task_ID} pending {Pending_Days} day(s) – escalation L{Escalation_Level}', 'Hierarchy L1', 'After overdue', 2),
    {
      // Manual "Escalate via hierarchy" (workflow/escalate.ts): same wording and placeholders that escalate.ts fills.
      ...t('TASK_ESCALATION_MANUAL', 'Work Management', 'Overdue', ESC_SUBJECT, 'Hierarchy L2', 'Immediate', 2),
      name: 'Work Management – Manual escalation',
      body: ESC_BODY,
      history: [{ version: 1, at: SEED_AT, by: 'System', subject: ESC_SUBJECT, body: ESC_BODY, to: 'Hierarchy L2', cc: [], bcc: [] }],
    },
    t('TASK_ASSIGN', 'Work Management', 'Assign', 'Task {Record_ID} assigned to you – due {Due_Date}', 'Assigned Employee'),
    t('LEGAL_SUBMIT', 'Legal', 'Submit', 'Legal document {Record_ID} uploaded – verification pending ({Site_ID})', 'Assigned Employee'),
    t('LEGAL_APPROVE', 'Legal', 'Approve', 'Legal document {Record_ID} verified – {Site_ID}', 'Hierarchy L1'),
    t('LEGAL_REJECT', 'Legal', 'Reject', 'Legal document {Record_ID} rejected – re-upload required ({Site_ID})', 'Assigned Employee'),
    t('FIN_SUBMIT', 'Finance', 'Submit', 'Finance record {Record_ID} submitted for approval', 'Approver'),
    t('FIN_APPROVE', 'Finance', 'Approve', 'Finance record {Record_ID} approved', 'Hierarchy L1'),
    t('FIN_REJECT', 'Finance', 'Reject', 'Finance record {Record_ID} rejected – correction required', 'Assigned Employee'),
    t('HRMS_SUBMIT', 'HRMS', 'Submit', 'HR request {Record_ID} submitted for approval', 'Approver'),
    t('HRMS_APPROVE', 'HRMS', 'Approve', 'HR request {Record_ID} approved', 'Assigned Employee'),
    t('HRMS_REJECT', 'HRMS', 'Reject', 'HR request {Record_ID} rejected', 'Assigned Employee'),
    t('ONB_SUBMIT', 'Onboarding', 'Submit', 'Onboarding {Record_ID} submitted – review pending', 'Approver'),
    t('ONB_APPROVE', 'Onboarding', 'Approve', 'Onboarding {Record_ID} approved', 'Hierarchy L1'),
    // Generic fallbacks: used when a module has no template of its own for an event.
    ...WF_EVENTS.map((ev) => ({
      ...t(
        `GENERIC_${ev.toUpperCase()}`, 'Operations', ev, `{Module_Name} {Record_ID}: ${ev.toLowerCase()} – {Current_Status}`,
        ev === 'Approve' || ev === 'Close' ? 'Hierarchy L1' : ev === 'Submit' || ev === 'Verify' ? 'Approver' : 'Assigned Employee',
        ev === 'Overdue' ? 'After overdue' : ev === 'Due' ? 'On due date' : 'Immediate',
      ),
      name: `Generic – ${ev}`,
    })),
  ]
}

/** Escalation ladder (frontend seedHierarchy): L1 executive … L5 management, hours after due. */
export const ESCALATION_LEVELS: [number, string, number][] = [
  [1, 'Assigned Executive', 0], [2, 'Team Leader / Manager', 24], [3, 'Department Head', 48], [4, 'Admin / Authorized Approver', 72], [5, 'Super Admin / Management', 120],
]
export const DEFAULT_MODULE_OWNERS: Record<string, string> = {
  CBR: 'EMP-005', 'Cash Loading': 'EMP-005', ALF: 'EMP-006', EOD: 'EMP-006', 'WLA Statement': 'EMP-005', 'TDS Letter': 'EMP-008', 'Transaction Data': 'EMP-005',
  'Postal & Courier': 'EMP-012', Reconciliation: 'EMP-005', Complaint: 'EMP-006', Projects: 'EMP-010', 'Site Installation': 'EMP-010', Onboarding: 'EMP-005',
  Legal: 'EMP-011', Finance: 'EMP-008', Operations: 'EMP-006', Franchise: 'EMP-009', 'Master Data': 'EMP-009',
}
