// RBAC phase 4 — the single way the server makes an authorization decision.
//
// Every check names a catalogue key + action. The legacy answer is computed from the catalogue's legacy source
// (legacy.ts legacyCan: module rights, Operations matrix, installation rules, Master Data level, or the role list the
// old hard-coded check used — verbatim), then the ACCESS_ENGINE flag decides:
//   legacy → the legacy answer (exactly the old rule) · shadow → the legacy answer, disagreements with the new engine
//   logged · new → the new engine (access_roles / access_grants / per-user roles + overrides).
// Data-scope rules (franchise users see their own franchise only, Master Data level, the engineer's assigned-only
// complaint queue) go through the same flag via decideRule().
// Not routed (safety rails / business rules, see docs/access-enforcement-inventory.md): the Super Admin protections,
// maker-checker (approver ≠ maker), workflow stage lists stored as data (finance approval chain, PVC policy roles).
import type { NextFunction, Request, Response } from 'express'
import type { Action, AppModule, MasterAccess, Role } from '../../config/constants.js'
import { forbidden, unauthorized } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { LEGACY_MODULE_KEY, catalogModule, type AccessAction } from './catalog.js'

export type Who = { userId?: string; role: Role | string; employeeId?: string; franchiseId?: string }
export type Deny = { message?: string; code?: string; details?: Record<string, unknown> }

// engine / legacy are loaded lazily: this module is imported by route files and services that the engine's legacy
// bridge itself depends on (import cycles).
const engine = () => import('./engine.js')
const legacy = () => import('./legacy.js')
const subj = (w: Who) => ({ userId: w.userId, role: w.role as Role, employeeId: w.employeeId })

/** Programming guard: the key / action must exist in the catalogue (fails at startup, not at request time). */
export function assertKey(key: string, action: AccessAction) {
  const m = catalogModule(key)
  if (!m) throw new Error(`access: unknown catalogue key ${key}`)
  if (!m.actions.includes(action)) throw new Error(`access: ${key} has no action ${action}`)
}

/** Flag-aware decision for one catalogue key + action. */
export async function allowed(w: Who, key: string, action: AccessAction, source = `${key}/${action}`): Promise<boolean> {
  assertKey(key, action)
  const s = subj(w)
  const { legacyCan } = await legacy()
  const { decide } = await engine()
  return decide(s, key, action, await legacyCan(s, key, action), source)
}

/** True when ANY of the pairs is allowed. */
export async function anyAllowed(w: Who, pairs: [string, AccessAction][], source?: string) {
  for (const [k, a] of pairs) if (await allowed(w, k, a, source)) return true
  return false
}

async function denial(w: Who, key: string, action: AccessAction, d?: Deny) {
  const m = catalogModule(key)!
  let mode = 'legacy'
  try {
    mode = await (await engine()).engineMode()
  } catch {
    /* keep legacy wording */
  }
  // the legacy wording (role lists etc.) is only accurate while the legacy rule decides
  const msg = mode !== 'new' && d?.message ? d.message : `Your access does not include ${m.label} · ${action}.`
  return forbidden(msg, d?.code ?? 'FORBIDDEN', { ...(mode !== 'new' ? d?.details : {}), key, action })
}

/** Throws 403 unless allowed. */
export async function assertAccess(w: Who | undefined, key: string, action: AccessAction, d?: Deny) {
  if (!w) throw unauthorized()
  if (await allowed(w, key, action)) return
  throw await denial(w, key, action, d)
}

/** Route guard: requireAccess('identity.audit', 'View'). */
export function requireAccess(key: string, action: AccessAction, d?: Deny) {
  assertKey(key, action)
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = req.auth
    if (!a) throw unauthorized()
    if (await allowed(a, key, action, `${req.method} ${req.baseUrl}${req.route?.path ?? ''}`)) return next()
    throw await denial(a, key, action, d)
  }
}

/** Route guard: passes when ANY pair is allowed. */
export function requireAnyAccess(pairs: [string, AccessAction][], d?: Deny) {
  for (const [k, a] of pairs) assertKey(k, a)
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = req.auth
    if (!a) throw unauthorized()
    if (await anyAllowed(a, pairs, `${req.method} ${req.baseUrl}${req.route?.path ?? ''}`)) return next()
    throw await denial(a, pairs[0]![0], pairs[0]![1], d)
  }
}

/**
 * Franchise-app write whose server rule today is NOT the key's catalogue legacy source (e.g. any franchise user may
 * request RP rolls; the forecast / TXN entry accept Create or View Own) while the app shows the button on one
 * catalogue `key · action`. The server checks that same key · action through the flag:
 *   legacy → `legacyRule` (today's route rule, verbatim) · shadow → legacyRule, a disagreement with the engine is
 *   logged · new → the engine's answer for key · action (the Super Admin's grants), exactly what the app asks.
 */
export function requireAppAccess(key: string, action: AccessAction, legacyRule: (req: Request) => boolean | Promise<boolean>, d?: Deny | ((req: Request) => Deny)) {
  assertKey(key, action)
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = req.auth
    if (!a) throw unauthorized()
    const { decide } = await engine()
    if (await decide(subj(a), key, action, await legacyRule(req), `${req.method} ${req.baseUrl}${req.route?.path ?? ''}`)) return next()
    throw await denial(a, key, action, typeof d === 'function' ? d(req) : d)
  }
}

/** Legacy role-list wording for the deny message (kept while the legacy rule decides). */
export const limitedTo = (roles: string[], code = 'ROLE_REQUIRED'): Deny => ({ message: `This action is limited to ${roles.join(' / ')}.`, code, details: { roles } })

/** Module right (legacy canIn) through the flag — for checks made inside handlers / services. */
export function moduleRight(w: Who, module: AppModule, action: Action) {
  return allowed(w, LEGACY_MODULE_KEY[module], action, `moduleRight ${module}/${action}`)
}
/** Baseline (global) action right (legacy rbac `can`) through the flag. */
export function globalRight(w: Who, action: Action) {
  return allowed(w, 'identity.baseline-actions', action, `globalRight ${action}`)
}

// ── data-scope rules (same flag) ──

/** legacy → old answer; shadow → old answer + mismatch logged; new → engine answer. */
export async function decideRule<T extends string | boolean>(w: Who, rule: string, legacyAnswer: T, engineAnswer: () => Promise<T>): Promise<T> {
  let mode
  try {
    mode = await (await engine()).engineMode()
  } catch {
    return legacyAnswer
  }
  if (mode === 'legacy') return legacyAnswer
  const e = await engineAnswer()
  if (mode === 'new') return e
  if (e !== legacyAnswer) {
    logger.warn({ userId: w.userId, role: w.role, rule, legacy: legacyAnswer, engine: e }, 'access engine shadow mismatch (rule)')
    const { AccessShadowLog } = await import('./model.js')
    await AccessShadowLog.create({ userId: w.userId, role: w.role, key: `rule:${rule}`, action: `${legacyAnswer} → ${e}`, legacy: legacyAnswer === true, engine: e === true, source: rule }).catch(() => undefined)
  }
  return legacyAnswer
}

/**
 * Own-franchise data scope (franchise users only see / act on their own franchise and use the self-service
 * endpoints; staff routes are closed to them). Legacy: login role Franchisee. New: the login role's data scope is
 * 'Own Franchise' (Identity & Access › Access control › Roles).
 */
export async function ownFranchiseOnly(w: Who): Promise<boolean> {
  if (w.role === 'System') return false
  return decideRule(w, 'data-scope own-franchise', w.role === 'Franchisee', async () => (await (await engine()).scopeOfRole(subj(w))) === 'Own Franchise')
}

/** Master Data level (full / project / finance / legal / none) — picks the record parts a user sees. */
export async function masterLevel(w: Who): Promise<MasterAccess> {
  if (w.role === 'System') return 'full'
  const { masterAccessOf } = await import('../rbac/service.js')
  const old = w.role === 'Super Admin' ? 'full' : await masterAccessOf(w.role as Role)
  return decideRule<MasterAccess>(w, 'master-data level', old, async () => (await engine()).masterLevelOf(subj(w)))
}

/** Engineer queue: only complaints assigned to the user (legacy: login role Engineer). */
export async function assignedComplaintsOnly(w: Who | undefined): Promise<boolean> {
  if (!w || w.role === 'System') return false
  return decideRule(w, 'complaints assigned-only', w.role === 'Engineer', async () => (await engine()).assignedComplaintsOnly(subj(w)))
}
