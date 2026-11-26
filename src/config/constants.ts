// Role / action / module constants — copied verbatim from frontend/src/lib/rbac.ts and guard.tsx.
export const ROLES = [
  'Super Admin', 'Admin', 'Sub-Admin', 'Project Head', 'Project Team', 'Finance Team', 'Legal Team',
  'Operations Team', 'MIS Team', 'Field Officer / Team Leader', 'Engineer', 'Franchisee',
] as const
export type Role = (typeof ROLES)[number]

export const ACTIONS = ['View', 'Create', 'Edit', 'Delete', 'Approve', 'Reject', 'Assign', 'Export', 'Import', 'Close', 'Print', 'Copy', 'Download'] as const
export type Action = (typeof ACTIONS)[number]

export const DATA_SCOPES = ['Company', 'Project', 'Region', 'Team', 'Employee', 'Franchise'] as const
export type DataScope = (typeof DATA_SCOPES)[number]

export const MASTER_ACCESS_LEVELS = ['full', 'project', 'finance', 'legal', 'none'] as const
export type MasterAccess = (typeof MASTER_ACCESS_LEVELS)[number]

export const APP_MODULES = ['Legal', 'Finance', 'Onboarding', 'Franchise', 'Tasks', 'Reports', 'HRMS', 'Email', 'Broadcast', 'Users', 'Complaints', 'Setup'] as const
export type AppModule = (typeof APP_MODULES)[number]

/** Roles that work on a bound mobile device: a new device stays blocked until an Admin approves it (Security §8). */
export const FIELD_ROLES: Role[] = ['Franchisee', 'Field Officer / Team Leader', 'Engineer']
export const SECURITY_ADMIN_ROLES: Role[] = ['Super Admin', 'Admin']
