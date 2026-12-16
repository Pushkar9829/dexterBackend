// Functional roles + record-level scope for Projects / Site Installation (Site spec §6.1, §11).
// Login roles stay as they are; Project / CRM / Onboarding Executive are functional roles mapped per employee in
// the project settings. Login roles with full Master Data access (Super Admin / Admin / Project Head) are the
// "authorized role" for every step; any other staff user needs the global right AND the functional role.
import { masterLevel } from '../access/enforce.js'
import type { NextFunction, Request, Response } from 'express'
import type { Action, Role } from '../../config/constants.js'
import { sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { forbidden, unauthorized } from '../../lib/errors.js'
import { Employee } from '../employees/model.js'
import type { ProjectFunctionalRole } from '../rbac/defaults.js'
import { can, masterAccessOf } from '../rbac/service.js'
import { getProjectSettings } from './settings.js'
import { flagged } from '../../middleware/rbac.js'
import { INSTALL_KEY_FOR } from '../access/catalog.js'

/** Installation actions (not global ACTIONS): each maps to an existing global right + the functional role(s) allowed. */
export const INSTALL_ACTIONS = ['View', 'Start', 'Edit', 'Upload', 'Verify', 'Submit', 'Assign', 'Approve', 'Reopen', 'CreateSite'] as const
export type InstallAction = (typeof INSTALL_ACTIONS)[number]
const RULES: Record<InstallAction, { right: Action; roles: ProjectFunctionalRole[] | 'any' | 'admin' }> = {
  View: { right: 'View', roles: 'any' },
  Start: { right: 'Create', roles: ['Project Executive'] }, // §6.1 installation initiation
  Edit: { right: 'Edit', roles: ['Project Executive', 'CRM Executive'] }, // §11 update site checklist
  Upload: { right: 'Edit', roles: ['Project Executive', 'CRM Executive'] }, // §11 upload photos
  Verify: { right: 'Edit', roles: ['CRM Executive'] }, // §6.1 first-level verification (review / reject / request correction)
  Submit: { right: 'Edit', roles: ['CRM Executive'] }, // §6.1 final submission to Admin
  Assign: { right: 'Assign', roles: ['Project Executive'] },
  Approve: { right: 'Approve', roles: 'admin' }, // §6.1 final approval: Admin only
  Reopen: { right: 'Approve', roles: 'admin' }, // §6.1 reopen: authorized Admin
  CreateSite: { right: 'Create', roles: ['Onboarding Executive'] }, // §6.1 master data creation
}
export const ADMIN_LOGIN_ROLES: Role[] = ['Super Admin', 'Admin']

type Who = { role: Role | 'System'; employeeId?: string; userId?: string }
export async function hasFullAccess(role: Role | 'System') {
  if (role === 'System') return true
  return (await masterAccessOf(role)) === 'full'
}
export async function functionalRolesOf(employeeId?: string): Promise<ProjectFunctionalRole[]> {
  if (!employeeId) return []
  return (await getProjectSettings()).functionalRoles[employeeId] ?? []
}

/** Can this user perform the installation action? (global right as ceiling, then full access or functional role) */
export async function installCan(who: Who, action: InstallAction): Promise<boolean> {
  if (who.role === 'System') return true
  const rule = RULES[action]
  if (!(await can(who.role, rule.right))) return false
  if (rule.roles === 'admin') return ADMIN_LOGIN_ROLES.includes(who.role)
  if (rule.roles === 'any') return true
  if (await hasFullAccess(who.role)) return true
  const mine = await functionalRolesOf(who.employeeId)
  return rule.roles.some((r) => mine.includes(r))
}

/**
 * Record-scope side of "full Projects access" (data scope, phase 4 flag-aware): legacy = Master Data level 'full';
 * new engine = the user's Master Data level from the catalogue (system.master-overview · View).
 */
export async function fullProjectsAccess(who: Who) {
  if (who.role === 'System') return true
  return (await masterLevel({ ...who, role: who.role })) === 'full'
}

export async function accessSummary(who: Who) {
  const a = { userId: who.userId ?? '', role: who.role as Role, employeeId: who.employeeId }
  const actions = Object.fromEntries(await Promise.all(INSTALL_ACTIONS.map(async (x) => [x, await flagged(a, INSTALL_KEY_FOR[x].key, INSTALL_KEY_FOR[x].action, await installCan(who, x), `accessSummary ${x}`)] as const))) as Record<InstallAction, boolean>
  return { full: await fullProjectsAccess(who), functionalRoles: await functionalRolesOf(who.employeeId), actions, scope: (await scopeOf(who)) ? 'Assigned' : 'All' }
}

export function requireInstall(action: InstallAction) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = req.auth
    if (!a) throw unauthorized()
    const k = INSTALL_KEY_FOR[action]
    if (!(await flagged(a, k.key, k.action, await installCan({ role: a.role, employeeId: a.employeeId }, action), `requireInstall ${action}`))) {
      const rule = RULES[action]
      const who = rule.roles === 'admin' ? 'Admin' : rule.roles === 'any' ? 'your role' : rule.roles.join(' / ')
      throw forbidden(`This step needs the ${who} role (or full Projects access).`, 'FUNCTIONAL_ROLE_REQUIRED', { action, roles: rule.roles })
    }
    next()
  }
}

/** Passes when the user holds ANY of the actions (client 09.12.2026: uploaders may also delete / replace a stage photo). */
export function requireInstallAny(...actions: InstallAction[]) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = req.auth
    if (!a) throw unauthorized()
    for (const action of actions) {
      const k = INSTALL_KEY_FOR[action]
      if (await flagged(a, k.key, k.action, await installCan({ role: a.role, employeeId: a.employeeId }, action), `requireInstall ${action}`)) return next()
    }
    throw forbidden('This step needs the upload or verify right on installations (or full Projects access).', 'FUNCTIONAL_ROLE_REQUIRED', { actions })
  }
}

/** Employee ids this employee covers: own id + exited employees they replaced (follows chains). */
export async function coveredEmployees(employeeId?: string) {
  if (!employeeId) return { ids: [] as string[], names: [] as string[] }
  const ids = new Set([employeeId])
  let frontier = [employeeId]
  for (let guard = 0; frontier.length && guard < 10; guard++) {
    const prev = await Employee.find({ replacedBy: { $in: frontier }, status: 'Exited' }, { employeeId: 1 }, sess()).lean()
    frontier = prev.map((e) => e.employeeId).filter((id) => !ids.has(id))
    frontier.forEach((id) => ids.add(id))
  }
  const names = (await Employee.find({ employeeId: { $in: [...ids] } }, { name: 1 }, sess()).lean()).map((e) => e.name)
  return { ids: [...ids], names }
}

/** Record scope: null = all records; otherwise only records assigned to these employees (ids, or legacy name snapshots). */
export async function scopeOf(who: Who): Promise<{ ids: string[]; names: string[] } | null> {
  if (await fullProjectsAccess(who)) return null
  if (!(await getProjectSettings()).scopeAssignedOnly) return null
  return coveredEmployees(who.employeeId)
}
export const scopeOfActor = () => {
  const a = currentActor()
  return scopeOf({ role: a.role, employeeId: a.employeeId, userId: a.userId })
}

type Assignable = { executiveId?: string; executive?: string; crmExecutiveId?: string; crmExecutive?: string }
export function inScope(rec: Assignable, scope: { ids: string[]; names: string[] } | null) {
  if (!scope) return true
  return (
    (!!rec.executiveId && scope.ids.includes(rec.executiveId)) ||
    (!!rec.crmExecutiveId && scope.ids.includes(rec.crmExecutiveId)) ||
    (!rec.executiveId && !!rec.executive && scope.names.includes(rec.executive)) ||
    (!rec.crmExecutiveId && !!rec.crmExecutive && scope.names.includes(rec.crmExecutive))
  )
}
/** Mongo filter for installations in scope. */
export function scopeFilter(scope: { ids: string[]; names: string[] } | null): Record<string, unknown> {
  if (!scope) return {}
  return { $or: [{ executiveId: { $in: scope.ids } }, { crmExecutiveId: { $in: scope.ids } }, { executiveId: { $exists: false }, executive: { $in: scope.names } }, { crmExecutiveId: { $exists: false }, crmExecutive: { $in: scope.names } }] }
}
