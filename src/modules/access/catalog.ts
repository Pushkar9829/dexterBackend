// Unified permission catalogue (RBAC phase 2). One list of every feature, grouped like the v2 sidebar:
//   section → module (a page or a feature inside a page) → actions.
// Every module names its LEGACY source — the check the server makes today — so the first-boot migration can build
// the new grants with exactly today's effective access (parity), and the parity test can compare both engines.
// See docs/access-control-design.md.
import { ACTIONS, ROLES, type Action, type AppModule, type MasterAccess, type Role } from '../../config/constants.js'
import { OPS_ACTIONS, type OpsAction, type OpsModule } from '../rbac/defaults.js'

/**
 * Catalogue actions. The client's list (View … Control) plus the legacy verbs that exist today and must keep their
 * exact meaning for parity: Copy (module rights) and the Operations matrix verbs Upload / Request / Raise / Respond /
 * Reconcile / Analyze. A module only offers the actions listed on it.
 */
export const ACCESS_ACTIONS = [
  'View', 'View Own', 'Create', 'Edit', 'Delete', 'Submit', 'Upload', 'Request', 'Raise', 'Respond', 'Verify', 'Process', 'Review',
  'Reconcile', 'Analyze', 'Approve', 'Reject', 'Assign', 'Close', 'Export', 'Import', 'Download', 'Print', 'Copy', 'Control',
] as const
export type AccessAction = (typeof ACCESS_ACTIONS)[number]

export const SECTIONS = [
  { key: 'communication', label: 'Communication Hub' },
  { key: 'franchise', label: 'Franchise Network' },
  { key: 'projects', label: 'Projects' },
  { key: 'operations', label: 'Operations' },
  { key: 'finance', label: 'Finance & Accounts' },
  { key: 'legal', label: 'Legal & Compliance' },
  { key: 'mis', label: 'MIS & Reports' },
  { key: 'hr', label: 'HR Management' },
  { key: 'identity', label: 'Identity & Access' },
  { key: 'system', label: 'System Configuration' },
  { key: 'privacy', label: 'Data Privacy' },
] as const
export type SectionKey = (typeof SECTIONS)[number]['key']

/** Installation step actions (projects/roles.ts INSTALL_ACTIONS). */
export type InstallAction = 'View' | 'Start' | 'Edit' | 'Upload' | 'Verify' | 'Submit' | 'Assign' | 'Approve' | 'Reopen' | 'CreateSite'
/** Same table as projects/roles.ts RULES (global right ceiling + who may act). Kept here to avoid an import cycle. */
export const INSTALL_RULES: Record<InstallAction, { right: Action; roles: string[] | 'any' | 'admin' }> = {
  View: { right: 'View', roles: 'any' },
  Start: { right: 'Create', roles: ['Project Executive'] },
  Edit: { right: 'Edit', roles: ['Project Executive', 'CRM Executive'] },
  Upload: { right: 'Edit', roles: ['Project Executive', 'CRM Executive'] },
  Verify: { right: 'Edit', roles: ['CRM Executive'] },
  Submit: { right: 'Edit', roles: ['CRM Executive'] },
  Assign: { right: 'Assign', roles: ['Project Executive'] },
  Approve: { right: 'Approve', roles: 'admin' },
  Reopen: { right: 'Approve', roles: 'admin' },
  CreateSite: { right: 'Create', roles: ['Onboarding Executive'] },
}

/** Who-may rule for hard-coded role checks: a role list, every staff role (not Franchisee), or everyone. */
export type RoleRule = Role[] | 'staff' | 'all'

/** Where today's answer comes from (used by the migration and the parity test). */
export type LegacySource =
  | { kind: 'module'; module: AppModule } // module right AND global right (rbac/service canIn)
  | { kind: 'ops'; module: OpsModule } // Operations matrix + employee mapping + overrides, global right ceiling (opsperm opsAllowed)
  | { kind: 'install'; map: Partial<Record<AccessAction, InstallAction>> } // projects/roles installCan
  | { kind: 'master'; parts: Exclude<MasterAccess, 'none' | 'full'>[] } // requireMasterAccess(...parts); 'full' always passes
  | { kind: 'roles'; byAction: Partial<Record<AccessAction, RoleRule>> } // requireRole / requireSecurityAdmin / routeBlock lists
  | { kind: 'global' } // global action rights (rbac/service can) — the legacy ceiling
  | { kind: 'none' } // new right with no legacy equivalent: only the Super Admin until granted

/** Evaluation group: decides the engine's legacy semantics (ops: Control implies all + View Own satisfies View + ceiling). */
export type AccessGroup = 'erp' | 'ops' | 'project' | 'master' | 'security' | 'open' | 'global' | 'access'

export type CatalogModule = {
  key: string
  section: SectionKey
  label: string
  description?: string
  actions: AccessAction[]
  legacy: LegacySource
  group: AccessGroup
  /** v2 routes this module covers (menu preview: a page is visible when the user can View one of its modules). */
  paths?: string[]
  panels?: Panel[]
}
export const PANELS = ['web', 'franchiseApp', 'fieldApp'] as const
export type Panel = (typeof PANELS)[number]

const MOD_ACTIONS = [...ACTIONS] as AccessAction[]
const OPS_ACTS = [...OPS_ACTIONS] as AccessAction[]
const SA_ADMIN: Role[] = ['Super Admin', 'Admin']
const PRIVACY_OFFICERS: Role[] = ['Super Admin', 'Admin', 'Legal Team']
// phase 4: role lists of the former hard-coded checks (requireRole / inline role comparisons), kept verbatim for parity
const SUPPORT_DESK: Role[] = ['Super Admin', 'Admin', 'Sub-Admin']
const PAYOUT_VIEWERS: Role[] = ['Super Admin', 'Admin', 'Sub-Admin', 'Finance Team', 'MIS Team']
const PAYOUT_MAKERS: Role[] = ['Super Admin', 'Admin', 'Sub-Admin', 'Finance Team']
const PAYOUT_CHECKERS: Role[] = ['Super Admin', 'Admin', 'Finance Team']
const PROJECT_CRM: Role[] = ['Super Admin', 'Admin', 'Project Head', 'Project Team', 'Operations Team']
const PROJECT_CLOSERS: Role[] = ['Super Admin', 'Admin', 'Project Head']
const FINANCE_APPROVERS: Role[] = ['Super Admin', 'Admin', 'Finance Team']
const ENTITY_REQUESTERS: Role[] = ROLES.filter((r) => !['Franchisee', 'Engineer', 'MIS Team'].includes(r))
const RP_ROLL_READERS: Role[] = ['Super Admin', 'Admin', 'Sub-Admin', 'MIS Team', 'Operations Team']

const mod = (key: string, section: SectionKey, label: string, module: AppModule, paths?: string[], description?: string): CatalogModule => ({
  key, section, label, actions: MOD_ACTIONS, legacy: { kind: 'module', module }, group: 'erp', paths, description,
})
const ops = (key: string, section: SectionKey, label: string, module: OpsModule, paths?: string[], description?: string, panels?: Panel[]): CatalogModule => ({
  key, section, label, actions: OPS_ACTS, legacy: { kind: 'ops', module }, group: 'ops', paths, description, panels,
})
const roles = (key: string, section: SectionKey, label: string, byAction: Partial<Record<AccessAction, RoleRule>>, paths?: string[], description?: string): CatalogModule => ({
  key, section, label, actions: Object.keys(byAction) as AccessAction[], legacy: { kind: 'roles', byAction }, group: 'security', paths, description,
})
const open = (key: string, section: SectionKey, label: string, rule: 'staff' | 'all', actions: AccessAction[], paths?: string[], description?: string): CatalogModule => ({
  key, section, label, actions, legacy: { kind: 'roles', byAction: Object.fromEntries(actions.map((a) => [a, rule])) }, group: 'open', paths, description,
})
const master = (key: string, section: SectionKey, label: string, parts: Exclude<MasterAccess, 'none' | 'full'>[], paths?: string[], description?: string): CatalogModule => ({
  key, section, label, actions: ['View'], legacy: { kind: 'master', parts }, group: 'master', paths, description,
})

export const CATALOG: CatalogModule[] = [
  // ── Communication Hub ──
  open('comm.dashboard', 'communication', 'Dashboard', 'all', ['View'], ['/']),
  open('comm.my-work', 'communication', 'My work', 'staff', ['View'], ['/my-work']),
  open('comm.notifications', 'communication', 'Notifications', 'all', ['View'], ['/notifications']),
  mod('comm.email', 'communication', 'Email', 'Email', ['/email']),
  mod('comm.announcements', 'communication', 'Announcements (broadcast)', 'Broadcast', ['/work-management/broadcast']),
  roles('comm.push-notifications', 'communication', 'Push notifications', { View: SA_ADMIN, Create: SA_ADMIN }, ['/governance/push-notifications']),
  mod('comm.email-templates', 'communication', 'Email templates', 'Setup', ['/setup/email-templates']),
  mod('comm.tasks', 'communication', 'Tasks (team tasks, command centre)', 'Tasks', ['/tasks', '/tasks/command-center']),
  mod('comm.workflow-tasks', 'communication', 'Workflow tasks', 'Tasks', ['/work-management/workflow-tasks']),
  open('comm.mobile-demo', 'communication', 'Mobile app (demo)', 'staff', ['View'], ['/mobile']),
  roles('comm.support-desk', 'communication', 'Support desk (tickets of others)', { View: SUPPORT_DESK, Edit: SUPPORT_DESK, Close: SUPPORT_DESK, Assign: SUPPORT_DESK, Export: SUPPORT_DESK }, ['/support'], 'Desk staff see every ticket and internal notes; Edit = may be the assignee of a ticket.'),

  // ── Franchise Network ──
  mod('franchise.master', 'franchise', 'Franchise master data', 'Franchise', ['/franchise']),
  mod('franchise.registrations', 'franchise', 'Franchise registrations', 'Onboarding', ['/onboarding/applications', '/franchise/onboarding']),
  mod('franchise.kyc', 'franchise', 'KYC', 'Onboarding', ['/kyc']),
  roles('franchise.uploads', 'franchise', 'Franchise uploads (app photos / KYC review)', { View: ['Super Admin', 'Admin', 'Sub-Admin', 'Operations Team'], Verify: ['Super Admin', 'Admin', 'Sub-Admin', 'Operations Team'] }, ['/operations/franchise-uploads']),
  mod('franchise.transfers', 'franchise', 'Franchise mapping / transfers', 'Franchise', ['/franchise/transfers']),
  roles('franchise.transfer-final-approval', 'franchise', 'Final approval: transfers, exits, mapping changes', { Approve: ['Super Admin'], Control: ['Super Admin'] }, undefined, 'Approve = transfer / exit / mapping-change final approval; Control = transfer NOC override.'),
  roles('franchise.network-final-approval', 'franchise', 'Network registration decision (approve / return / reject)', { Approve: SA_ADMIN }),
  roles('franchise.mapping-requests', 'franchise', 'Franchise mapping change requests (raise)', { Raise: SA_ADMIN }, undefined, 'The decision is Final approval · Approve (franchise.transfer-final-approval).'),
  roles('franchise.entity-requests', 'franchise', 'Entity type change requests', { Raise: ENTITY_REQUESTERS, Approve: SA_ADMIN }, undefined, 'Raise also needs Franchise master data · Edit.'),
  roles('franchise.staff-remap-requests', 'franchise', 'Staff / team mapping change requests (decision)', { Approve: SA_ADMIN }, undefined, 'Raise needs Master data overview · View (full Master Data access).'),
  roles('franchise.bank-account', 'franchise', 'Franchise bank account number (unmasked)', { View: ['Super Admin', 'Admin', 'Finance Team'] }),
  mod('franchise.exits', 'franchise', 'Franchise exits', 'Franchise', ['/franchise/exits']),
  mod('franchise.network-registrations', 'franchise', 'Network registrations', 'Franchise'),

  // ── Projects ──
  master('projects.site-master', 'projects', 'Site master', ['project', 'finance', 'legal'], ['/master-data/sites']),
  {
    key: 'projects.installation', section: 'projects', label: 'Site installation', group: 'project', paths: ['/projects/installation'],
    actions: ['View', 'Create', 'Edit', 'Upload', 'Verify', 'Submit', 'Assign', 'Approve', 'Control'],
    legacy: { kind: 'install', map: { View: 'View', Create: 'Start', Edit: 'Edit', Upload: 'Upload', Verify: 'Verify', Submit: 'Submit', Assign: 'Assign', Approve: 'Approve', Control: 'Reopen' } },
    description: 'Create = start installation; Control = reopen approved data.',
  },
  { key: 'projects.site-creation', section: 'projects', label: 'Site master creation (onboarding step)', group: 'project', actions: ['Create'], legacy: { kind: 'install', map: { Create: 'CreateSite' } } },
  mod('projects.apna-app', 'projects', 'Apna App registration', 'Franchise', ['/franchise/apna-app']),
  roles('projects.site-closure', 'projects', 'Site Closure & FNF', { View: SA_ADMIN, Create: SA_ADMIN, Edit: SA_ADMIN, Approve: SA_ADMIN, Close: SA_ADMIN }, ['/projects/site-closure'], 'Approve = final closure approval. Lists / FNF edits follow Franchise / Finance module rights.'),
  roles('projects.crm-desk', 'projects', 'Project CRM desk (project edits, ownership changes)', { Edit: PROJECT_CRM, Assign: PROJECT_CRM }),
  roles('projects.project-lifecycle', 'projects', 'Close / archive / restore projects', { Close: PROJECT_CLOSERS, Control: PROJECT_CLOSERS }, undefined, 'Close = close or archive; Control = restore.'),
  roles('projects.atm-audit-trail', 'projects', 'ATM audit trail', { View: SA_ADMIN, Download: SA_ADMIN }, ['/governance/atm-audit-trail']),

  // ── Operations (Operations permission matrix, §17) ──
  ops('ops.cbr', 'operations', 'CBR (overview + replenishment)', 'CBR', ['/cbr', '/operations/cbr'], undefined, ['web', 'franchiseApp']),
  ops('ops.cash-loading', 'operations', 'Cash loading', 'Cash Loading', ['/operations/cash-loading'], undefined, ['web', 'franchiseApp']),
  ops('ops.alf', 'operations', 'ALF register', 'ALF', ['/operations/alf'], undefined, ['web', 'franchiseApp']),
  ops('ops.forecasting', 'operations', 'ALF Forecast / BM cash forecast', 'Forecasting', ['/operations/alf-forecast', '/operations/bm-cash-forecast', '/operations/sf-cash-forecast'], undefined, ['web', 'franchiseApp']),
  ops('ops.routine-eod', 'operations', 'Routine EOD (overview, CRM EOD)', 'Routine EOD', ['/operations/eod', '/operations/eod/overview', '/operations/eod/crm'], undefined, ['web', 'franchiseApp']),
  ops('ops.cash-audit-eod', 'operations', 'Cash audit EOD', 'Cash Audit EOD', undefined, undefined, ['web', 'franchiseApp']),
  ops('ops.monthly-eod', 'operations', 'Monthly EOD', 'Monthly EOD', ['/operations/eod/monthly'], undefined, ['web', 'franchiseApp']),
  ops('ops.wla-indent', 'operations', 'Axis Indent', 'WLA Indent', ['/operations/wla-indent']), // label renamed 17.12.2026 (was WLA Indent); key + legacy matrix module unchanged
  ops('ops.txn-data', 'operations', 'Transaction data', 'Transaction Data', ['/operations/txn-data'], undefined, ['web', 'franchiseApp']),
  ops('ops.wla-statement', 'operations', 'WLA statements', 'WLA Statement', ['/operations/wla-statement'], undefined, ['web', 'franchiseApp']),
  ops('ops.tds-letter', 'operations', 'TDS letters', 'TDS Letter', ['/operations/tds'], undefined, ['web', 'franchiseApp']),
  ops('ops.rp-rolls', 'operations', 'RP rolls', 'MIS & Reports', ['/operations/rp-rolls'], 'Read follows MIS & Reports; writes follow Postal / Courier (legacy).', ['web', 'franchiseApp']),
  ops('ops.hamp', 'operations', 'HAMP report', 'MIS & Reports', ['/operations/hamp-report']),
  ops('ops.calling', 'operations', 'Calling Module', 'Calling', ['/operations/calling']),
  ops('ops.penalty', 'operations', 'Non-TXN Sites & Penalty', 'Penalty', ['/operations/non-txn']),
  ops('ops.dms', 'operations', 'DMS Database', 'DMS', ['/operations/dms'], undefined, ['web', 'franchiseApp']),
  roles('ops.complaints-assigned', 'operations', 'Complaints assigned to me (engineer queue)', { View: ['Engineer'], Process: ['Engineer'] }, undefined, 'Without Complaints · View the user only sees and works the complaints assigned to them.'),
  roles('ops.dms-admin', 'operations', 'DMS Database edits (add / edit / delete / upload / report mail)', { Create: SA_ADMIN, Edit: SA_ADMIN, Delete: SA_ADMIN, Import: SA_ADMIN }),
  ops('ops.complaints', 'operations', 'Complaints', 'Complaint', ['/operations/complaints'], undefined, ['web', 'franchiseApp', 'fieldApp']),
  mod('ops.complaints-dashboard', 'operations', 'Complaints operations dashboard', 'Complaints', ['/operations/complaints/operations']),
  ops('ops.field-dispute', 'operations', 'Failed txns dispute', 'Field Transaction Dispute', ['/operations/reconciliation/failed-txns'], undefined, ['web', 'franchiseApp']),
  ops('ops.chargeback', 'operations', 'Charge back dispute', 'Chargeback Dispute', ['/operations/reconciliation/charge-back'], undefined, ['web', 'franchiseApp']),
  ops('ops.postal', 'operations', 'Postal & courier', 'Postal / Courier', ['/operations/daak']),

  // ── Finance & Accounts (Finance module rights) ──
  mod('finance.sd', 'finance', 'Security Deposit', 'Finance', ['/finance/sd']),
  mod('finance.clf', 'finance', 'Cash Loading Funds (CLF)', 'Finance', ['/finance/clf']),
  mod('finance.gst', 'finance', 'GST', 'Finance', ['/finance/gst']),
  mod('finance.account-management', 'finance', 'Account Management (settlement bank, payout account)', 'Finance', ['/finance/account-management', '/finance/settlement-bank', '/finance/settlement-account', '/finance/payout-account']),
  roles('finance.payouts', 'finance', 'Payouts', { View: PAYOUT_VIEWERS, Create: PAYOUT_MAKERS, Edit: PAYOUT_MAKERS, Approve: PAYOUT_CHECKERS }, ['/finance/payouts'], 'Also needs the baseline action right (legacy ceiling).'),
  roles('finance.payout-rules', 'finance', 'Payout rule sign-off', { Approve: PAYOUT_CHECKERS }),
  roles('finance.payout-large-adjustment', 'finance', 'Approve payout adjustments above the threshold', { Approve: SA_ADMIN }),
  roles('finance.approval-chain', 'finance', 'Finance approval chain (who verifies / approves)', { Edit: SA_ADMIN }),
  roles('finance.period-lock', 'finance', 'Finance period close / reopen', { Close: SA_ADMIN, Control: ['Super Admin'] }, undefined, 'Close = close a period (also needs Finance · Approve); Control = reopen.'),
  roles('finance.data-scopes', 'finance', 'Finance data scopes (per user)', { View: SA_ADMIN, Edit: SA_ADMIN }),
  mod('finance.tds-compliance', 'finance', 'TDS compliance', 'Finance', ['/finance/tds-compliance']),
  mod('finance.hr-payments', 'finance', 'HR Payments', 'Finance', ['/finance/hr-payments']),
  mod('finance.overage', 'finance', 'Overage / Shortage Payment', 'Finance', ['/finance/overage-payments']),
  mod('finance.icici-sr', 'finance', 'ICICI SR', 'Finance', ['/finance/icici-sr']),
  mod('finance.site-expenses', 'finance', 'Site expenses', 'Finance', ['/operations/site-expenses']),

  // ── Legal & Compliance ──
  mod('legal.documents', 'legal', 'Legal documents', 'Legal', ['/legal']),
  mod('legal.fm-checks', 'legal', 'FM checks (cheques)', 'Legal', ['/legal/fm-checks']),
  mod('legal.other-documents', 'legal', 'Other legal documents', 'Legal', ['/legal/other-documents']),
  mod('legal.pvc', 'legal', 'Police Verification Report (PVC)', 'Legal', ['/legal/pvc']),
  roles('legal.pvc-policy', 'legal', 'PVC compliance policy (edit)', { Edit: SA_ADMIN }),
  open('legal.my-pvc', 'legal', 'My PVC (own record)', 'all', ['View', 'Upload']),

  // ── MIS & Reports ──
  mod('mis.reports', 'mis', 'Reports', 'Reports', ['/reports']),
  ops('mis.ops-mis', 'mis', 'Operations MIS', 'MIS & Reports', ['/operations/mis']),
  ops('mis.ai-overview', 'mis', 'AI overview', 'AI Overview', ['/operations/ai-overview']),

  // ── HR Management ──
  mod('hr.employees', 'hr', 'Employees', 'Users', ['/onboarding/users']),
  mod('hr.attendance', 'hr', 'Attendance', 'HRMS', ['/hrms/attendance']),
  mod('hr.leave', 'hr', 'Leave', 'HRMS', ['/hrms/leave']),
  mod('hr.expenses', 'hr', 'Expenses', 'HRMS', ['/hrms/expenses']),
  roles('hr.expense-admin-stage', 'hr', 'Expense claims: Admin stage sign-off', { Approve: SA_ADMIN }),
  roles('hr.expense-finance-stage', 'hr', 'Expense claims: Finance stage sign-off', { Approve: FINANCE_APPROVERS }),

  // ── Identity & Access ──
  mod('identity.user-accounts', 'identity', 'User accounts (list / create / edit)', 'Users', ['/governance/users-access']),
  roles('identity.user-security', 'identity', 'Account security (block, unlock, disable, MFA / password reset)', { View: SA_ADMIN, Edit: SA_ADMIN, Control: SA_ADMIN }, undefined, 'Control = disable / enable / block / unblock / unlock; Edit = MFA / password reset, privileged fields and sign-in contact changes.'),
  roles('identity.admin-accounts', 'identity', 'Administrative accounts (give the Admin role, edit Admin accounts)', { Edit: SA_ADMIN }, undefined, 'The Super Admin account itself stays protected (transfer only).'),
  roles('identity.roles', 'identity', 'Roles & permissions (view)', { View: SA_ADMIN, Export: SA_ADMIN }, ['/governance/roles', '/governance/access']),
  {
    key: 'identity.manage-permissions', section: 'identity', label: 'Access Control › Manage permissions', group: 'access', actions: ['Control'], legacy: { kind: 'none' },
    description: 'Edit roles, permissions, user roles and overrides. Only the Super Admin has it until granted.',
  },
  {
    key: 'identity.baseline-actions', section: 'identity', label: 'Baseline action rights (legacy ceiling)', group: 'global', actions: MOD_ACTIONS, legacy: { kind: 'global' },
    description: 'The old global action rights. Still the ceiling for Operations matrix and Installation modules (parity).',
  },
  open('identity.ops-permissions', 'identity', 'Operations permissions (own view)', 'all', ['View'], ['/operations/permissions']),
  roles('identity.devices', 'identity', 'Devices', { View: SA_ADMIN, Approve: SA_ADMIN, Reject: SA_ADMIN, Control: SA_ADMIN }, ['/governance/devices']),
  roles('identity.sessions', 'identity', 'Sessions', { View: SA_ADMIN, Control: SA_ADMIN }, ['/governance/live-sessions']),
  roles('identity.login-history', 'identity', 'Login history', { View: SA_ADMIN, Export: SA_ADMIN }, ['/governance/login-history']),
  roles('identity.alerts', 'identity', 'Security alerts', { View: SA_ADMIN, Close: SA_ADMIN }, ['/governance/alerts']),
  roles('identity.audit', 'identity', 'Audit log', { View: SA_ADMIN, Export: SA_ADMIN }, ['/governance/security-audit']),

  // ── System Configuration ──
  master('system.master-overview', 'system', 'Master data overview & database', [], ['/master-data/overview', '/master-data']),
  master('system.master-project', 'system', 'Master data: project part', ['project']),
  master('system.master-accounts', 'system', 'Master data: account mapping', ['finance'], ['/master-data/accounts']),
  master('system.master-legal', 'system', 'Master data: legal tracking', ['legal'], ['/master-data/legal-tracking']),
  // Masters (dynamic dropdowns): View = admin screen (incl. inactive values), Create = add / import values, Edit = rename, reorder, activate / deactivate
  { ...master('system.categories', 'system', 'Masters (dropdown lists)', [], ['/setup/masters', '/master-data/categories'], 'Every dropdown list of the application: add values, rename labels, reorder, activate / deactivate. Reserved values and fixed lists stay protected.'), actions: ['View', 'Create', 'Edit'] },
  master('system.master-funding', 'system', 'Master data: funding type change', ['project', 'finance']),
  roles('system.master-columns', 'system', 'Master data columns (custom / hidden)', { Edit: SA_ADMIN }),
  mod('system.setup', 'system', 'Setup', 'Setup', ['/setup']),
  roles('system.setup-config', 'system', 'Configuration edits (SLA rules, escalation, org units, workflow config, run escalations)', { Edit: SA_ADMIN }),
  roles('system.schedulers', 'system', 'Run schedulers now (broadcast, mail)', { Control: SA_ADMIN }),
  roles('system.all-documents', 'system', 'Every stored document (security administration)', { Download: SA_ADMIN }, undefined, 'Other users open a document through the right of the module that owns it.'),
  roles('system.rp-roll-documents', 'system', 'RP roll documents (extra readers)', { Download: RP_ROLL_READERS }),
  mod('system.ops-masters', 'system', 'Operations master data', 'Setup', ['/operations/masters', '/operations/complaint-master']),
  roles('system.company-settings', 'system', 'Company settings', { View: 'staff', Edit: SA_ADMIN }, ['/finance/company-settings']),
  roles('system.security-policy', 'system', 'Security policy', { View: SA_ADMIN, Edit: SA_ADMIN }, ['/governance/security-admin']),
  roles('system.backup', 'system', 'Backup & recovery', { View: SA_ADMIN, Create: SA_ADMIN }, ['/governance/backup']),

  // ── Data Privacy (DPDP) ──
  roles('privacy.compliance', 'privacy', 'DPDP compliance', { View: PRIVACY_OFFICERS }, ['/governance/privacy', '/governance/compliance']),
  roles('privacy.settings', 'privacy', 'Privacy settings (DPO, SLAs, breach recipients)', { Edit: SA_ADMIN }),
  roles('privacy.consent', 'privacy', 'Consent & notices', { View: PRIVACY_OFFICERS, Edit: PRIVACY_OFFICERS }, ['/governance/privacy/consent']),
  roles('privacy.retention', 'privacy', 'Data retention & deletion', { View: PRIVACY_OFFICERS, Edit: PRIVACY_OFFICERS, Approve: PRIVACY_OFFICERS }, ['/governance/privacy/retention']),
  roles('privacy.vendors', 'privacy', 'Vendors & processors', { View: PRIVACY_OFFICERS, Create: PRIVACY_OFFICERS, Edit: PRIVACY_OFFICERS }, ['/governance/privacy/vendors']),
  roles('privacy.grievances', 'privacy', 'Privacy grievances', { View: PRIVACY_OFFICERS, Edit: PRIVACY_OFFICERS, Close: PRIVACY_OFFICERS }, ['/governance/privacy/grievances']),
  roles('privacy.breaches', 'privacy', 'Data breaches', { View: PRIVACY_OFFICERS, Create: PRIVACY_OFFICERS, Edit: PRIVACY_OFFICERS }, ['/governance/privacy/breaches']),
  roles('privacy.rights', 'privacy', 'Rights requests', { View: PRIVACY_OFFICERS, Edit: PRIVACY_OFFICERS, Close: PRIVACY_OFFICERS }, ['/governance/privacy/rights']),
  open('privacy.my', 'privacy', 'My privacy (own consents / requests)', 'all', ['View', 'Create'], ['/governance/privacy/my']),
]

export const CATALOG_BY_KEY = new Map(CATALOG.map((m) => [m.key, m]))
export const catalogModule = (key: string) => CATALOG_BY_KEY.get(key)

/** The single right that lets someone other than the Super Admin edit permissions. */
export const MANAGE_PERMISSIONS = { key: 'identity.manage-permissions', action: 'Control' as AccessAction }
/** Grants on this key are the legacy global action rights (the ceiling for ops / installation keys). */
export const BASELINE_KEY = 'identity.baseline-actions'

/** Canonical catalogue key per legacy source (used by the legacy middleware in shadow / new engine mode). */
export const LEGACY_MODULE_KEY: Record<AppModule, string> = {
  Legal: 'legal.documents', Finance: 'finance.sd', Onboarding: 'franchise.registrations', Franchise: 'franchise.master', Tasks: 'comm.tasks',
  Reports: 'mis.reports', HRMS: 'hr.attendance', Email: 'comm.email', Broadcast: 'comm.announcements', Users: 'hr.employees',
  Complaints: 'ops.complaints-dashboard', Setup: 'system.setup',
}
export const LEGACY_OPS_KEY: Record<OpsModule, string> = {
  CBR: 'ops.cbr', 'Cash Loading': 'ops.cash-loading', ALF: 'ops.alf', 'Routine EOD': 'ops.routine-eod', 'Cash Audit EOD': 'ops.cash-audit-eod',
  'Monthly EOD': 'ops.monthly-eod', 'WLA Statement': 'ops.wla-statement', 'TDS Letter': 'ops.tds-letter', 'Transaction Data': 'ops.txn-data',
  'Postal / Courier': 'ops.postal', 'Field Transaction Dispute': 'ops.field-dispute', 'Chargeback Dispute': 'ops.chargeback', Forecasting: 'ops.forecasting',
  Complaint: 'ops.complaints', 'MIS & Reports': 'mis.ops-mis', 'AI Overview': 'mis.ai-overview', Calling: 'ops.calling', DMS: 'ops.dms',
  'WLA Indent': 'ops.wla-indent', Penalty: 'ops.penalty',
}
export const INSTALL_KEY_FOR: Record<InstallAction, { key: string; action: AccessAction }> = {
  View: { key: 'projects.installation', action: 'View' }, Start: { key: 'projects.installation', action: 'Create' }, Edit: { key: 'projects.installation', action: 'Edit' },
  Upload: { key: 'projects.installation', action: 'Upload' }, Verify: { key: 'projects.installation', action: 'Verify' }, Submit: { key: 'projects.installation', action: 'Submit' },
  Assign: { key: 'projects.installation', action: 'Assign' }, Approve: { key: 'projects.installation', action: 'Approve' }, Reopen: { key: 'projects.installation', action: 'Control' },
  CreateSite: { key: 'projects.site-creation', action: 'Create' },
}

/** Public catalogue (GET /access/catalog). */
export function publicCatalog() {
  return {
    actions: ACCESS_ACTIONS,
    panels: PANELS,
    sections: SECTIONS.map((s) => ({
      ...s,
      modules: CATALOG.filter((m) => m.section === s.key).map((m) => ({ key: m.key, label: m.label, description: m.description, actions: m.actions, group: m.group, paths: m.paths ?? [], panels: m.panels ?? ['web'], legacy: legacyLabel(m.legacy) })),
    })),
    size: { sections: SECTIONS.length, modules: CATALOG.length, actions: CATALOG.reduce((n, m) => n + m.actions.length, 0) },
  }
}

export function legacyLabel(l: LegacySource): string {
  switch (l.kind) {
    case 'module': return `Module rights · ${l.module}`
    case 'ops': return `Operations matrix · ${l.module}`
    case 'install': return 'Installation functional roles'
    case 'master': return `Master Data access · full${l.parts.length ? ` / ${l.parts.join(' / ')}` : ''}`
    case 'roles': return 'Fixed role list'
    case 'global': return 'Global action rights'
    case 'none': return 'New (Super Admin only)'
  }
}

// guard: every ops action and module action used in a legacy map exists in ACCESS_ACTIONS
for (const a of [...ACTIONS, ...OPS_ACTIONS] as (Action | OpsAction)[]) if (!(ACCESS_ACTIONS as readonly string[]).includes(a)) throw new Error(`catalogue: action ${a} missing`)
