// Masters registry — Projects section (sites, installation, TIS, progress). Inventory §4 (docs/dropdown-inventory.md).
// Editable lists used by these screens live on other keys: projectTypes, plans, siteTypes, settlementTypes, machineTypes
// (installation ATM make), engineerTypes, tisCreatedBy, states, districts (existing Category keys) and rbiCategories
// (franchise section; projects SITE_CATEGORIES merges into it). Everything defined here is class C (codesLocked).
import type { MasterDef } from '../types.js'

const LOCKED_NOTE = 'Codes are fixed (the system branches on them); labels can be renamed.'

export const PROJECTS_DEFS: MasterDef[] = [
  {
    key: 'siteSettlementStatuses',
    title: 'Settlement statuses',
    section: 'projects',
    module: 'Sites',
    description: `Settlement status of a site's mapped account (maker-checker change request). ${LOCKED_NOTE}`,
    codesLocked: true,
    seed: ['Active', 'Pending', 'Stopped'],
    usage: [
      { collection: 'sites', field: 'account.settlement', label: 'Site account settlement' },
      { collection: 'sites', field: 'settlementRequest.to', label: 'Pending settlement change' },
    ],
    fields: [
      'sites/TabAccount.tsx:339 Settlement status change › New status',
      'sites/TabAccount.tsx:164 Settlement cell › Status',
      'sites/hub/AccountMapping.tsx:141 filter › Settlement',
    ],
  },
  {
    key: 'staffMappingParentKinds',
    title: 'Staff mapping types',
    section: 'projects',
    module: 'Sites',
    description: `Kind of parent a franchise unit is mapped under (PARENT_KINDS). ${LOCKED_NOTE}`,
    codesLocked: true,
    seed: ['SMF', 'MF', 'Company', 'Team Leader'].map((value) => (value === 'Company' ? { value, label: 'Direct Company' } : value)),
    usage: [{ collection: 'franchises', field: 'parent.kind', label: 'Franchise parent' }],
    fields: [
      'sites/hub/StaffMapping.tsx:282 Change mapping › New mapping type',
      'sites/hub/StaffMapping.tsx:174 filter › Mapping type',
      'sites/hub/StaffMapping.tsx:468 filter › New mapping type',
    ],
  },
  {
    key: 'siteStepStatuses',
    title: 'Project step statuses',
    section: 'projects',
    module: 'Progress',
    description: `Status of each site completion step (installation, legal, account …). ${LOCKED_NOTE}`,
    codesLocked: true,
    seed: ['Not Started', 'Pending', 'In Progress', 'Email Submitted', 'Completed', 'On Hold'],
    usage: [{ collection: 'sites', field: 'installation', label: 'Site installation step' }],
    fields: [
      'sites/TabProgress.tsx:115 Step › Status',
      'sites/hub/MasterOverview.tsx:244 filter › Status',
      'sites/hub/EngineerMapping.tsx:261 filter › Step status',
    ],
  },
  {
    key: 'projectOwnershipFields',
    title: 'Project ownership fields',
    section: 'projects',
    module: 'Projects',
    description: `Which owner a project ownership change applies to. ${LOCKED_NOTE}`,
    codesLocked: true,
    seed: ['Project Executive', 'Site Owner'],
    usage: [{ collection: 'projects', field: 'ownership.field', label: 'Ownership history' }],
    fields: ['sites/TabProject.tsx:311 Change ownership › Field'],
  },
  {
    key: 'tisSiteModels',
    title: 'TIS site models',
    section: 'projects',
    module: 'TIS',
    description: `TIS site model; decides which TIS works apply (tisWorksFor). ${LOCKED_NOTE}`,
    codesLocked: true,
    seed: ['Back Room', 'Cabinet'],
    usage: [{ collection: 'sites', field: 'tis.model', label: 'Site TIS model' }],
    fields: ['sites/TabTis.tsx:135 TIS › Site model'],
  },
  {
    key: 'tisWorkStatuses',
    title: 'TIS work statuses',
    section: 'projects',
    module: 'TIS',
    description: `Status of each TIS work row (Completed / N/A close the work). ${LOCKED_NOTE}`,
    codesLocked: true,
    seed: ['Pending', 'In Progress', 'Completed', 'N/A'],
    fields: ['sites/TabTis.tsx:153 TIS works › Work status'],
  },
  {
    key: 'siteHandoverChecks',
    title: 'Operations takeover checks',
    section: 'projects',
    module: 'Sites',
    description: `Checklist ticked at the Operations takeover (all must be ticked; stored as checklist keys). ${LOCKED_NOTE}`,
    codesLocked: true,
    seed: [
      { value: 'siteDetails', label: 'Site details verified' },
      { value: 'projectCompletion', label: 'Project completion confirmed' },
      { value: 'firstTxn', label: 'First transaction verified' },
      { value: 'clfLimit', label: 'CLF / dynamic limit checked' },
      { value: 'cashRegister', label: 'Cash loading register mapped' },
      { value: 'documentsAccounts', label: 'Documents and accounts reviewed' },
    ],
    fields: ['sites/Lifecycle.tsx:146 Ops takeover › Checklist'],
  },
  {
    key: 'installationLiveStatuses',
    title: 'Installation go-live statuses',
    section: 'projects',
    module: 'Installation',
    description: `Tech Live / Cash Live state at installation stage 5. ${LOCKED_NOTE}`,
    codesLocked: true,
    seed: ['Pending', 'Live'],
    usage: [
      { collection: 'site_installations', field: 'activation.techLive', label: 'Tech live' },
      { collection: 'site_installations', field: 'activation.cashLive', label: 'Cash live' },
    ],
    fields: ['sites/installation/InstallationRecord.tsx:691 Stage 5 › Tech live', 'sites/installation/InstallationRecord.tsx:700 Stage 5 › Cash live'],
  },
  {
    key: 'installationReassignRoles',
    title: 'Installation reassign roles',
    section: 'projects',
    module: 'Installation',
    description: `Which installation assignee is being replaced. ${LOCKED_NOTE}`,
    codesLocked: true,
    seed: [
      { value: 'executive', label: 'Project Executive' },
      { value: 'crmExecutive', label: 'CRM Executive' },
    ],
    fields: ['sites/installation/InstallationRecord.tsx:1042 Reassign › Role'],
  },
]
