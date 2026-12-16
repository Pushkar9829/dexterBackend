import type { NextFunction, Request, Response } from 'express'
import type { Action, AppModule, MasterAccess, Role } from '../config/constants.js'
import { forbidden, unauthorized } from '../lib/errors.js'
import { can, canIn, dataScopeOf, masterAccessOf } from '../modules/rbac/service.js'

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

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const a = need(req)
    if (!roles.includes(a.role)) throw forbidden(`This action is limited to ${roles.join(' / ')}.`, 'ROLE_REQUIRED', { roles })
    next()
  }
}

/** routeBlock: security administration only for Super Admin / Admin. */
export const requireSecurityAdmin = requireRole('Super Admin', 'Admin')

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

/**
 * routeBlock for Master Data. `parts` lists which access levels may use the route; 'full' is always allowed.
 * Master Data is hidden from Operations / MIS / Field / Engineer / Franchisee (access 'none').
 */
export function requireMasterAccess(...parts: Exclude<MasterAccess, 'none' | 'full'>[]) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = need(req)
    const ma = await masterAccessOf(a.role)
    if (ma === 'none') throw forbidden('Master Data is a confidential administrative database and is not available to your role.', 'MASTER_DATA_HIDDEN')
    if (ma !== 'full' && !parts.includes(ma)) {
      const msg = ma === 'finance' ? 'Finance users can only work on Account Mapping.' : ma === 'legal' ? 'Legal users can only work on legal tracking.' : 'This part of Master Data is limited to Admin and Project Head.'
      throw forbidden(msg, 'MASTER_DATA_PART', { access: ma })
    }
    ;(req as any).masterAccess = ma
    next()
  }
}

/** Franchisee users are limited to self-service (/me, /my/*) — the frontend routeBlock rule. */
export function blockFranchisee(req: Request, _res: Response, next: NextFunction) {
  const a = need(req)
  if (a.role === 'Franchisee') throw forbidden('Franchise users use the mobile application. Only your profile, dashboard and own records are available.', 'FRANCHISEE_SELF_SERVICE_ONLY')
  next()
}

/**
 * Data-scope filter for a query. Franchisee (data scope "Franchise") only sees its own franchise's
 * records; staff roles are company-wide in Phase 1 (Region/Team scopes come with HRMS in Phase 3).
 */
export async function scopeFilter(req: Request, field = 'frId'): Promise<Record<string, unknown>> {
  const a = need(req)
  const scope = await dataScopeOf(a.role)
  if (scope === 'Franchise') return { [field]: a.franchiseId ?? '__no_franchise__' }
  return {}
}
