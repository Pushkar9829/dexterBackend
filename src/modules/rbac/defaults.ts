// Default RBAC values — copied exactly from the frontend:
//   frontend/src/lib/rbac.ts                         (MASTER_ACCESS, DEFAULT_ACTIONS)
//   frontend/src/lib/guard.tsx                       (seedRights → module rights)
//   frontend/src/pages/operations/intel/opsData.ts   (Operations permission matrix, RBAC_TO_OPS, OPS_TO_GLOBAL)
import { ACTIONS, ROLES, type Action, type AppModule, type MasterAccess, type Role } from '../../config/constants.js'

export const MASTER_ACCESS: Record<Role, MasterAccess> = {
  'Super Admin': 'full',
  Admin: 'full',
  'Sub-Admin': 'none',
  'Project Head': 'full',
  'Project Team': 'project',
  'Finance Team': 'finance',
  'Legal Team': 'legal',
  'Operations Team': 'none',
  'MIS Team': 'none',
  'Field Officer / Team Leader': 'none',
  Engineer: 'none',
  Franchisee: 'none',
}

const ALL: Action[] = [...ACTIONS]
// Global rights are the ceiling; per-module rights (below) decide where each right applies.
export const DEFAULT_ACTIONS: Record<Role, Action[]> = {
  'Super Admin': ALL,
  Admin: ALL.filter((a) => a !== 'Delete'),
  'Sub-Admin': ['View', 'Create', 'Edit', 'Approve', 'Reject', 'Assign', 'Close', 'Export'],
  'Project Head': ['View', 'Create', 'Edit', 'Approve', 'Reject', 'Assign', 'Export', 'Close', 'Download'],
  'Project Team': ['View', 'Create', 'Edit', 'Download'],
  'Finance Team': ['View', 'Create', 'Edit', 'Approve', 'Reject', 'Import', 'Export', 'Download', 'Print'],
  'Legal Team': ['View', 'Create', 'Edit', 'Approve', 'Reject', 'Export', 'Download', 'Print'],
  'Operations Team': ['View', 'Create', 'Edit', 'Assign', 'Close', 'Export', 'Download'],
  'MIS Team': ['View', 'Create', 'Export', 'Download', 'Print'],
  'Field Officer / Team Leader': ['View', 'Create', 'Edit', 'Assign', 'Close'],
  Engineer: ['View', 'Edit', 'Close'],
  Franchisee: ['View', 'Create', 'Download'],
}

export type ModuleRights = Record<AppModule, Record<Role, Action[]>>
const V: Action[] = ['View']
const VD: Action[] = ['View', 'Download']

export function defaultModuleRights(): ModuleRights {
  const r = {} as ModuleRights
  const row = (over: Partial<Record<Role, Action[]>>, fallback: Action[] = V): Record<Role, Action[]> =>
    Object.fromEntries(ROLES.map((ro) => [ro, ro === 'Super Admin' || ro === 'Admin' ? ALL : (over[ro] ?? fallback)])) as Record<Role, Action[]>
  r.Legal = row({
    'Legal Team': ['View', 'Create', 'Edit', 'Approve', 'Reject', 'Export', 'Download', 'Print'],
    'Project Head': ['View', 'Approve', 'Reject', 'Export', 'Download'],
    'Sub-Admin': ['View', 'Create', 'Edit', 'Download'],
    'Project Team': VD,
    // field roles work on sites and complaints; legal documents are not part of their job (menu hides Legal too)
    'Field Officer / Team Leader': [],
    Engineer: [],
    Franchisee: [],
  })
  r.Finance = row({
    'Finance Team': ['View', 'Create', 'Edit', 'Approve', 'Reject', 'Export', 'Import', 'Download', 'Print'],
    'Sub-Admin': ['View', 'Create', 'Edit', 'Export', 'Download', 'Print'],
    'MIS Team': ['View', 'Create', 'Export', 'Download', 'Print'],
    'Project Head': VD,
    // field roles have no finance work (menu hides Finance & Accounts too)
    'Field Officer / Team Leader': [],
    Engineer: [],
    Franchisee: [],
  })
  r.Onboarding = row({
    'Sub-Admin': ['View', 'Create', 'Edit', 'Approve', 'Reject', 'Assign', 'Close', 'Export'],
    'Project Head': ['View', 'Create', 'Edit', 'Approve', 'Reject', 'Assign', 'Export'],
    'Project Team': ['View', 'Create', 'Edit'],
    'Legal Team': ['View', 'Approve', 'Reject'],
    'Finance Team': ['View', 'Approve', 'Reject'],
    Franchisee: [],
  })
  r.Franchise = row({
    'Sub-Admin': ['View', 'Create', 'Edit', 'Approve', 'Reject', 'Assign', 'Close', 'Export'],
    'Project Head': ['View', 'Create', 'Edit', 'Approve', 'Reject', 'Assign', 'Export', 'Close'],
    'Project Team': ['View', 'Create', 'Edit'],
    Franchisee: [],
  })
  r.Tasks = row(
    {
      'Sub-Admin': ['View', 'Create', 'Edit', 'Assign', 'Close', 'Export'],
      'Project Head': ['View', 'Create', 'Edit', 'Assign', 'Close', 'Approve', 'Export'],
      'Operations Team': ['View', 'Create', 'Edit', 'Assign', 'Close'],
      'Field Officer / Team Leader': ['View', 'Create', 'Edit', 'Assign', 'Close'],
      Franchisee: [],
    },
    ['View', 'Create', 'Edit', 'Close'],
  )
  r.Reports = row({
    'MIS Team': ['View', 'Create', 'Export', 'Download', 'Print'],
    'Sub-Admin': ['View', 'Export', 'Download'],
    'Project Head': ['View', 'Export', 'Download'],
    'Finance Team': ['View', 'Export', 'Download'],
    Franchisee: [],
  })
  r.HRMS = row(
    {
      'Sub-Admin': ['View', 'Create', 'Edit', 'Approve', 'Reject', 'Export'],
      'Project Head': ['View', 'Create', 'Approve', 'Reject'],
      'Finance Team': ['View', 'Create', 'Approve', 'Reject', 'Export'],
      Franchisee: [],
    },
    ['View', 'Create'],
  )
  r.Email = row({ Franchisee: [] }, ['View', 'Create', 'Edit', 'Delete'])
  r.Broadcast = row({
    'Sub-Admin': ['View', 'Create', 'Edit'],
    'Project Head': ['View', 'Create', 'Edit', 'Approve'],
    'Operations Team': ['View', 'Create', 'Edit'],
    Franchisee: [],
  })
  r.Users = row({ 'Sub-Admin': ['View', 'Create', 'Edit'] }, V)
  r.Complaints = row({
    'Sub-Admin': ['View', 'Create', 'Edit', 'Assign', 'Close', 'Export'],
    'Operations Team': ['View', 'Create', 'Edit', 'Assign', 'Close', 'Export'],
    'Field Officer / Team Leader': ['View', 'Create', 'Edit', 'Close'],
    Engineer: ['View', 'Edit', 'Close'],
    'Project Head': ['View', 'Assign', 'Export'],
    'MIS Team': ['View', 'Export'],
    Franchisee: [],
  })
  r.Setup = row({ 'Sub-Admin': ['View', 'Edit'], 'Project Head': ['View', 'Edit'] }, V)
  return r
}

// ── Operations permission matrix (Operations spec §17) ──
export const OPS_ROLES = ['Franchise', 'CRM Executive', 'Finance Executive', 'Operations Executive', 'Admin'] as const
export type OpsRole = (typeof OPS_ROLES)[number]
export const OPS_MODULES = ['CBR', 'Cash Loading', 'ALF', 'Routine EOD', 'Cash Audit EOD', 'Monthly EOD', 'WLA Statement', 'TDS Letter', 'Transaction Data', 'Postal / Courier', 'Field Transaction Dispute', 'Chargeback Dispute', 'Forecasting', 'Complaint', 'MIS & Reports', 'AI Overview', 'Calling', 'DMS', 'WLA Indent', 'Penalty'] as const
export type OpsModule = (typeof OPS_MODULES)[number]
export const OPS_ACTIONS = ['View Own', 'View', 'Create', 'Submit', 'Upload', 'Request', 'Raise', 'Respond', 'Verify', 'Assign', 'Process', 'Review', 'Reconcile', 'Analyze', 'Approve', 'Close', 'Export', 'Download', 'Control'] as const
export type OpsAction = (typeof OPS_ACTIONS)[number]
export type OpsMatrix = Record<OpsModule, Record<OpsRole, OpsAction[]>>

export function defaultOpsMatrix(): OpsMatrix {
  const m = {} as OpsMatrix
  const row = (f: OpsAction[], crm: OpsAction[], fin: OpsAction[], ops: OpsAction[], adm: OpsAction[]) => ({ Franchise: f, 'CRM Executive': crm, 'Finance Executive': fin, 'Operations Executive': ops, Admin: adm })
  m.CBR = row(['Create', 'Submit', 'View Own'], ['Verify', 'Create', 'View'], ['View'], ['View'], ['Approve', 'Control'])
  m['Cash Loading'] = row(['Create', 'Submit', 'View Own'], ['Verify', 'Create', 'View'], ['View'], ['View'], ['Approve', 'Control'])
  m.ALF = row(['Request', 'View Own'], ['Verify', 'View'], ['Review', 'View'], ['Review', 'View'], ['Approve', 'View'])
  m['Routine EOD'] = row(['Submit', 'View Own'], ['Verify', 'View'], ['View'], ['Verify', 'View'], ['Approve', 'View'])
  m['Cash Audit EOD'] = row(['Submit', 'View Own'], ['Verify', 'View'], ['View'], ['Verify', 'View'], ['Approve', 'View'])
  m['Monthly EOD'] = row(['View Own'], ['Verify', 'View'], ['Reconcile', 'View'], ['Verify', 'View'], ['Approve', 'View'])
  m['WLA Statement'] = row(['Upload', 'View Own'], ['Verify', 'View'], ['View', 'Process'], [], ['Control'])
  m['TDS Letter'] = row(['View Own', 'Download'], ['Upload', 'View'], ['Upload', 'Review', 'View'], [], ['Control'])
  m['Transaction Data'] = row(['View Own'], ['Create', 'View'], ['View'], ['View'], ['Control'])
  // spec: "as authorized" for CRM / Finance / Operations — default authorisation: the CRM and Operations dak desks record
  // and update dak (Create / Process); Finance views; Admin controls (outward approval). Edit per employee as needed.
  m['Postal / Courier'] = row([], ['View', 'Create', 'Process'], ['View'], ['View', 'Create', 'Process'], ['Control'])
  m['Field Transaction Dispute'] = row(['Raise', 'View Own'], ['Verify', 'View'], ['View'], ['Process', 'View'], ['Approve', 'View'])
  m['Chargeback Dispute'] = row(['Respond', 'View Own'], ['Verify', 'Process', 'View'], ['Review', 'View'], ['Process', 'View'], ['Approve', 'View'])
  m.Forecasting = row(['View Own'], ['View'], ['View', 'Analyze'], ['View'], ['Control'])
  m.Complaint = row(['Raise', 'View Own'], ['Verify', 'Assign', 'View'], [], ['Process', 'View'], ['Control'])
  m['MIS & Reports'] = row([], ['View', 'Export'], ['View', 'Export'], ['View', 'Export'], ['Control'])
  m['AI Overview'] = row([], ['View'], ['View'], ['View'], ['Control'])
  // client UAT 16.12.2026 Calling Module: CRM / Operations desks log calls (Create) and edit them inline (Process);
  // Finance views; Franchise has no access. A stored matrix without this row reads these defaults (rbac/service withOpsDefaults).
  m.Calling = row([], ['View', 'Create', 'Process'], ['View'], ['View', 'Create', 'Process'], ['Control'])
  // client UAT 16.12.2026 DMS Database: Franchise views its own ATMs (app), CRM / Finance / Operations view + export,
  // Admin controls. Writes (add / edit / delete / upload / report e-mail) also need the Super Admin / Admin LOGIN role
  // (dms/routes ADMIN_ONLY), whatever this row says. A stored matrix without this row reads these defaults (withOpsDefaults).
  m.DMS = row(['View Own'], ['View', 'Export'], ['View', 'Export'], ['View', 'Export'], ['Control'])
  // client spec 14.11.2026 WLA Indent (cash indents to the WLA operator): CRM / Operations raise (Create), Operations issue /
  // withdraw (Process), Finance views and reviews, Admin approves; Franchise none. Stored matrices read this row (withOpsDefaults).
  m['WLA Indent'] = row([], ['View', 'Create'], ['View', 'Review'], ['View', 'Create', 'Process'], ['Approve', 'Control'])
  // client spec 14.11.2026 Non-Transaction Sites & Penalty: CRM views; Operations views and enters the penalty amount /
  // remarks (Process); Finance views and reviews; Admin approves (maker-checker) and controls the rate / rebuild / import;
  // Franchise none. Stored matrices read this row (withOpsDefaults).
  m.Penalty = row([], ['View'], ['View', 'Review'], ['View', 'Process'], ['Approve', 'Control'])
  return m
}

/** Explicit Operations role mapping per employee (never derived from designation). */
export const DEFAULT_OPS_USER_ROLES: Record<string, OpsRole[]> = {
  'EMP-001': ['Admin'], 'EMP-002': ['Admin'], 'EMP-003': ['Operations Executive'], 'EMP-004': ['Operations Executive'], 'EMP-005': ['CRM Executive'],
  'EMP-006': ['Operations Executive'], 'EMP-007': ['Finance Executive'], 'EMP-008': ['Finance Executive'], 'EMP-012': ['CRM Executive'],
}

/**
 * Default Operations role for an ERP role, used ONLY when the employee has no explicit mapping in
 * Operations › Permissions (DEFAULT_OPS_USER_ROLES / ops_permissions.userRoles). This is the intended, documented
 * default (§17 note: permissions configurable per role); roles not listed (Project Head, Project Team, Legal Team,
 * Engineer) have no Operations access unless an employee mapping or a Grant override is added.
 */
export const RBAC_TO_OPS: Partial<Record<Role, OpsRole>> = {
  'Super Admin': 'Admin',
  Admin: 'Admin',
  'Sub-Admin': 'CRM Executive',
  'Operations Team': 'Operations Executive',
  'MIS Team': 'Operations Executive',
  'Field Officer / Team Leader': 'Operations Executive',
  'Finance Team': 'Finance Executive',
  Franchisee: 'Franchise',
}

export const OPS_TO_GLOBAL: Record<OpsAction, Action> = {
  'View Own': 'View', View: 'View', Create: 'Create', Submit: 'Create', Upload: 'Create', Request: 'Create', Raise: 'Create', Respond: 'Create',
  Verify: 'Edit', Process: 'Edit', Review: 'Edit', Reconcile: 'Edit', Analyze: 'View', Assign: 'Assign', Approve: 'Approve', Close: 'Close',
  Export: 'Export', Download: 'Download', Control: 'Approve',
}

/** Default data scope per role (Franchisee = own franchise only; everyone else company-wide in Phase 1). */
export const DEFAULT_DATA_SCOPE: Record<Role, 'Company' | 'Franchise'> = Object.fromEntries(
  ROLES.map((r) => [r, r === 'Franchisee' ? 'Franchise' : 'Company']),
) as Record<Role, 'Company' | 'Franchise'>

// ── Projects / Site Installation functional roles (Site spec §6.1, §11) ──
// Assigned per employee like DEFAULT_OPS_USER_ROLES; NOT login roles. Login roles with full Master Data access
// (Super Admin / Admin / Project Head) act as "authorized role" for every step; other staff need the functional role.
export const PROJECT_FUNCTIONAL_ROLES = ['Project Executive', 'CRM Executive', 'Onboarding Executive'] as const
export type ProjectFunctionalRole = (typeof PROJECT_FUNCTIONAL_ROLES)[number]
export const DEFAULT_PROJECT_USER_ROLES: Record<string, ProjectFunctionalRole[]> = {
  'EMP-009': ['Project Executive', 'CRM Executive', 'Onboarding Executive'],
  'EMP-010': ['Project Executive', 'Onboarding Executive'],
  'EMP-005': ['CRM Executive'],
  'EMP-006': ['CRM Executive'],
}
