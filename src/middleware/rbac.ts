import type { NextFunction, Request, Response } from 'express'
import type { Action, AppModule, MasterAccess, Role } from '../config/constants.js'
import { forbidden, unauthorized } from '../lib/errors.js'
import { can, canIn, dataScopeOf } from '../modules/rbac/service.js'

const need = (req: Request) => {
  if (!req.auth) throw unauthorized()
  return req.auth
}

/**
 * ACCESS_ENGINE flag (access_settings.engine): 'legacy' keeps the legacy answer, 'shadow' also logs where the new engine
 * disagrees, 'new' answers from the new engine. The legacy answer is always computed first (cheap, cached).
 */
export async function flagged(a: { userId: string; role: Role; employeeId?: string }, key: string, action: string, legacy: boolean, source: string) {
  const { decide } = await import('../modules/access/engine.js')
  return decide({ userId: a.userId, role: a.role, employeeId: a.employeeId }, key, action as never, legacy, source)
}

/** Module rule AND global action right (frontend guard.tsx `canIn`). */
export function requireRight(module: AppModule, action: Action) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = need(req)
    const { LEGACY_MODULE_KEY } = await import('../modules/access/catalog.js')
    if (!(await flagged(a, LEGACY_MODULE_KEY[module], action, await canIn(module, action, a.role), `requireRight ${module}/${action}`))) throw forbidden(`Your role (${a.role}) cannot ${action.toLowerCase()} in ${module}.`, 'FORBIDDEN', { module, action })
    next()
  }
}

/** Global action right only (frontend rbac.ts `can`). */
export function requireAction(action: Action) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = need(req)
    if (!(await flagged(a, 'identity.baseline-actions', action, await can(a.role, action), `requireAction ${action}`))) throw forbidden(`Your role (${a.role}) cannot ${action.toLowerCase()}.`, 'FORBIDDEN', { action })
    next()
  }
}

// Phase 4: requireRole(...) / requireSecurityAdmin are gone — every route guard names a catalogue key
// (modules/access/enforce.ts requireAccess). See docs/access-enforcement-inventory.md.

/**
 * Reading the permission configuration (roles, matrices): Super Admin / Admin as before, plus any user granted
 * Access Control › Manage permissions (they must see what they edit). Writes use access/superAdmin requirePermissionAdmin.
 */
export async function requireAccessReader(req: Request, _res: Response, next: NextFunction) {
  const a = need(req)
  if (a.role === 'Super Admin' || a.role === 'Admin') return next()
  const { managerOf } = await import('../modules/access/superAdmin.js')
  if (await managerOf(a)) return next()
  throw forbidden('This action is limited to Super Admin / Admin.', 'ROLE_REQUIRED', { roles: ['Super Admin', 'Admin'] })
}

/** requireMasterAccess(parts) → the Master Data catalogue key with the same legacy rule ('full' always passes). */
const MASTER_KEYS: Record<string, string> = {
  '': 'system.master-overview', project: 'system.master-project', finance: 'system.master-accounts', legal: 'system.master-legal',
  'finance,legal,project': 'projects.site-master', 'finance,project': 'system.master-funding',
}
export function masterKeyFor(parts: string[]) {
  const key = MASTER_KEYS[[...new Set(parts)].sort().join(',')]
  if (!key) throw new Error(`requireMasterAccess(${parts.join(', ')}): no catalogue key`)
  return key
}

/**
 * routeBlock for Master Data. `parts` lists which access levels may use the route; 'full' is always allowed.
 * Master Data is hidden from Operations / MIS / Field / Engineer / Franchisee (access 'none').
 * Phase 4: decided through the catalogue key of `parts` (flag-aware); req.masterAccess = the user's Master Data level
 * (legacy: roles.masterAccess; new engine: the highest Master Data key held).
 */
export function requireMasterAccess(...parts: Exclude<MasterAccess, 'none' | 'full'>[]) {
  const key = masterKeyFor(parts)
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = need(req)
    const { allowed, masterLevel } = await import('../modules/access/enforce.js')
    const ma = await masterLevel(a)
    if (!(await allowed(a, key, 'View', `requireMasterAccess ${parts.join('/') || 'full'}`))) {
      if (ma === 'none') throw forbidden('Master Data is a confidential administrative database and is not available to your role.', 'MASTER_DATA_HIDDEN')
      const msg = ma === 'finance' ? 'Finance users can only work on Account Mapping.' : ma === 'legal' ? 'Legal users can only work on legal tracking.' : 'This part of Master Data is limited to Admin and Project Head.'
      throw forbidden(msg, 'MASTER_DATA_PART', { access: ma })
    }
    // new engine: a user granted this key without a Master Data level sees the most restrictive allowed part
    ;(req as any).masterAccess = ma !== 'none' ? ma : ((['legal', 'finance', 'project'] as const).find((x) => parts.includes(x)) ?? 'full')
    next()
  }
}

/**
 * Franchise users (own-franchise data scope) are limited to self-service (/me, /my/*) — the frontend routeBlock rule.
 * Phase 4: decided by the data scope (legacy: role Franchisee; new engine: the login role's scope is Own Franchise).
 */
export async function blockFranchisee(req: Request, _res: Response, next: NextFunction) {
  const a = need(req)
  if (await isOwnFranchiseScoped(req)) throw forbidden('Franchise users use the mobile application. Only your profile, dashboard and own records are available.', 'FRANCHISEE_SELF_SERVICE_ONLY')
  next()
  void a
}

/** Own-franchise data scope of the caller (computed once per request by authenticate). */
export async function isOwnFranchiseScoped(req: Request) {
  const a = need(req)
  if (a.ownFranchiseOnly !== undefined) return a.ownFranchiseOnly
  const { ownFranchiseOnly } = await import('../modules/access/enforce.js')
  return (a.ownFranchiseOnly = await ownFranchiseOnly(a))
}

/**
 * Data-scope filter for a query. Franchisee (data scope "Franchise") only sees its own franchise's
 * records; staff roles are company-wide in Phase 1 (Region/Team scopes come with HRMS in Phase 3).
 */
export async function scopeFilter(req: Request, field = 'frId'): Promise<Record<string, unknown>> {
  const a = need(req)
  const { decideRule } = await import('../modules/access/enforce.js')
  const { scopeOfRole } = await import('../modules/access/engine.js')
  const own = await decideRule(a, 'data-scope own-franchise', (await dataScopeOf(a.role)) === 'Franchise', async () => (await scopeOfRole(a)) === 'Own Franchise')
  if (own) return { [field]: a.franchiseId ?? '__no_franchise__' }
  return {}
}
