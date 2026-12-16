// The access engine: can(user, key, action) and effectivePermissions(user) over the new model
// (access_roles + access_grants + access_users). Legacy semantics kept for parity are explicit and documented:
//  - Operations-matrix modules (group 'ops'): Control satisfies every action, View Own satisfies View, and an explicit
//    per-user Operations mapping replaces the login role's Operations grants (user.replaceLoginRole ['ops']).
//  - Ceiling (settings.ceiling, default on): on 'ops' and 'project' modules the login role's baseline action rights
//    (catalogue key identity.baseline-actions) cap the result, like the legacy global action rights did.
// See docs/access-control-design.md.
import type { Action, MasterAccess, Role } from '../../config/constants.js'
import { logger } from '../../lib/logger.js'
import { OPS_TO_GLOBAL, type OpsAction } from '../rbac/defaults.js'
import { BASELINE_KEY, CATALOG, INSTALL_RULES, MANAGE_PERMISSIONS, catalogModule, type AccessAction } from './catalog.js'
import { deriveUserAccess, loadLegacyState, type DerivedUserAccess, type LegacyState } from './legacy.js'
import { AccessGrant, AccessRole, AccessSettings, AccessShadowLog, AccessUser, type AccessDataScope, type AccessRoleDoc, type EngineMode } from './model.js'

export type Subject = { userId?: string; role: Role; employeeId?: string; superAdminConflict?: boolean }

type State = {
  roles: Map<string, AccessRoleDoc>
  grants: Map<string, Map<string, Set<string>>>
  engine: EngineMode
  ceiling: boolean
  at: number
}
let state: State | null = null
let legacy: { s: LegacyState; at: number } | null = null
const users = new Map<string, { a: DerivedUserAccess & { stored: boolean }; at: number }>()
const TTL = 10_000

export function invalidateAccessCache() {
  state = null
  legacy = null
  users.clear()
}

export async function loadState(): Promise<State> {
  if (state && Date.now() - state.at < TTL) return state
  const [roles, grants, settings] = await Promise.all([AccessRole.find().lean(), AccessGrant.find().lean(), AccessSettings.findById('default').lean()])
  const s: State = { roles: new Map(roles.map((r) => [r.key, r])), grants: new Map(), engine: settings?.engine ?? 'legacy', ceiling: settings?.ceiling ?? true, at: Date.now() }
  for (const g of grants) {
    let row = s.grants.get(g.roleKey)
    if (!row) s.grants.set(g.roleKey, (row = new Map()))
    row.set(g.key, new Set(g.actions))
  }
  state = s
  return s
}

export async function engineMode(): Promise<EngineMode> {
  return (await loadState()).engine
}

async function legacyState() {
  if (legacy && Date.now() - legacy.at < TTL) return legacy.s
  legacy = { s: await loadLegacyState(), at: Date.now() }
  return legacy.s
}

/** Stored per-user access, or (no document yet) the access derived from the legacy employee mappings. */
export async function userAccessOf(subj: Subject): Promise<DerivedUserAccess & { stored: boolean }> {
  const id = subj.userId
  const hit = id ? users.get(id) : undefined
  if (hit && Date.now() - hit.at < TTL) return hit.a
  const doc = id ? await AccessUser.findOne({ userId: id }).lean() : null
  const a = doc
    ? { roles: doc.roles ?? [], replaceLoginRole: doc.replaceLoginRole ?? [], overrides: doc.overrides ?? [], stored: true }
    : { ...deriveUserAccess(await legacyState(), subj), stored: false }
  if (id) users.set(id, { a, at: Date.now() })
  return a
}

const live = (o: { expiresAt?: Date }, now: number) => !o.expiresAt || new Date(o.expiresAt).getTime() > now

/** Role keys that apply to the user (login role + active extra roles). */
export function activeRoleKeys(st: State, subj: Subject, ua: DerivedUserAccess) {
  return [subj.role, ...ua.roles].filter((k, i, a) => a.indexOf(k) === i && (st.roles.get(k)?.active ?? k === subj.role))
}

/** Raw actions the user holds on a key (roles ∪, then overrides in order). */
function heldActions(st: State, subj: Subject, ua: DerivedUserAccess, key: string, group: string) {
  const have = new Set<string>()
  for (const rk of activeRoleKeys(st, subj, ua)) {
    if (rk === subj.role && ua.replaceLoginRole.includes(group)) continue
    for (const a of st.grants.get(rk)?.get(key) ?? []) have.add(a)
  }
  const now = Date.now()
  for (const o of ua.overrides) {
    if (o.key !== key || !live(o, now)) continue
    if (o.effect === 'Grant') have.add(o.action)
    else have.delete(o.action)
  }
  return have
}

function decideWith(st: State, subj: Subject, ua: DerivedUserAccess, key: string, action: AccessAction): boolean {
  if (subj.role === 'Super Admin') return !(subj.superAdminConflict && key === MANAGE_PERMISSIONS.key)
  const m = catalogModule(key)
  if (!m || !m.actions.includes(action)) return false
  const have = heldActions(st, subj, ua, key, m.group)
  const ok = m.group === 'ops' ? have.has('Control') || have.has(action) || (action === 'View' && have.has('View Own')) : have.has(action)
  if (!ok || !st.ceiling) return ok
  const baseline = st.grants.get(subj.role)?.get(BASELINE_KEY) ?? new Set<string>()
  if (m.group === 'ops') return action === 'Control' || baseline.has(OPS_TO_GLOBAL[action as OpsAction] as Action)
  if (m.group === 'project' && m.legacy.kind === 'install') {
    const ia = m.legacy.map[action]
    return !!ia && baseline.has(INSTALL_RULES[ia].right)
  }
  return ok
}

/** New-engine decision (independent of the ACCESS_ENGINE flag). */
export async function can(subj: Subject, key: string, action: AccessAction): Promise<boolean> {
  if (subj.role === 'Super Admin') return !(subj.superAdminConflict && key === MANAGE_PERMISSIONS.key)
  const st = await loadState()
  return decideWith(st, subj, await userAccessOf(subj), key, action)
}

/**
 * Data scope in the new model: the login role's access_roles.dataScope (extra roles add rights, never widen the scope).
 * The Super Admin is company-wide.
 */
export async function scopeOfRole(subj: Subject): Promise<AccessDataScope> {
  if (subj.role === 'Super Admin') return 'Company'
  const st = await loadState()
  return (st.roles.get(subj.role)?.dataScope as AccessDataScope | undefined) ?? 'Company'
}

/** Master Data level in the new model, from the Master Data keys the user holds (highest first). */
export const MASTER_LEVEL_KEYS: [string, Exclude<MasterAccess, 'none'>][] = [
  ['system.master-overview', 'full'], ['system.master-project', 'project'], ['system.master-accounts', 'finance'], ['system.master-legal', 'legal'],
]
export async function masterLevelOf(subj: Subject): Promise<MasterAccess> {
  if (subj.role === 'Super Admin') return 'full'
  for (const [k, lvl] of MASTER_LEVEL_KEYS) if (await can(subj, k, 'View')) return lvl
  return 'none'
}

/** Assigned-only complaint worker (engineer queue): holds the assigned-complaints key but not Complaints · View. */
export async function assignedComplaintsOnly(subj: Subject): Promise<boolean> {
  if (subj.role === 'Super Admin') return false
  return (await can(subj, 'ops.complaints-assigned', 'View')) && !(await can(subj, 'ops.complaints', 'View'))
}

/** Every catalogue key with the actions the user may perform, the roles that apply and the v2 pages they would see. */
export async function effectivePermissions(subj: Subject) {
  const st = await loadState()
  const ua = subj.role === 'Super Admin' ? { roles: [], replaceLoginRole: [], overrides: [], stored: false } : await userAccessOf(subj)
  const keys: Record<string, string[]> = {}
  for (const m of CATALOG) {
    const acts = m.actions.filter((a) => decideWith(st, subj, ua, m.key, a))
    if (acts.length) keys[m.key] = acts
  }
  const pages = [...new Set(CATALOG.filter((m) => (keys[m.key] ?? []).some((a) => a === 'View' || a === 'View Own')).flatMap((m) => m.paths ?? []))]
  const now = Date.now()
  return {
    userId: subj.userId ?? null,
    role: subj.role,
    roles: activeRoleKeys(st, subj, ua),
    extraRoles: ua.roles,
    replaceLoginRole: ua.replaceLoginRole,
    overrides: ua.overrides.map((o) => ({ ...o, expired: !live(o, now) })),
    superAdmin: subj.role === 'Super Admin',
    superAdminConflict: !!subj.superAdminConflict,
    engine: st.engine,
    keys,
    pages,
  }
}

/**
 * Flag-aware decision for a check the legacy code already answered: 'legacy' → the legacy answer; 'shadow' → the
 * legacy answer, and a mismatch with the new engine is logged (access_shadow_log + logger); 'new' → the new engine.
 */
export async function decide(subj: Subject, key: string, action: AccessAction, legacyAnswer: boolean, source: string): Promise<boolean> {
  let st: State
  try {
    st = await loadState()
  } catch {
    return legacyAnswer
  }
  if (st.engine === 'legacy') return legacyAnswer
  const engine = subj.role === 'Super Admin' ? true : decideWith(st, subj, await userAccessOf(subj), key, action)
  if (st.engine === 'new') return engine
  if (engine !== legacyAnswer) {
    logger.warn({ userId: subj.userId, role: subj.role, key, action, legacy: legacyAnswer, engine, source }, 'access engine shadow mismatch')
    await AccessShadowLog.create({ userId: subj.userId, role: subj.role, key, action, legacy: legacyAnswer, engine, source }).catch(() => undefined)
  }
  return legacyAnswer
}
