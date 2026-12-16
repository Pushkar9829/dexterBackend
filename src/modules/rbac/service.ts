import { ACTIONS, APP_MODULES, ROLES, type Action, type AppModule, type DataScope, type MasterAccess, type Role } from '../../config/constants.js'
import { badRequest, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { afterCommit, withTransaction, sess } from '../../db/transaction.js'
import { logger } from '../../lib/logger.js'

/**
 * A legacy edit keeps the new access model (access_grants / access_users) in step: after the commit, the affected
 * role × key cells are re-derived (access/store syncFromLegacy, versioned). Lazy import avoids an import cycle.
 */
export function syncAccessLater(run: (store: typeof import('../access/store.js')) => Promise<unknown>) {
  return afterCommit(async () => {
    try {
      await run(await import('../access/store.js'))
    } catch (err) {
      logger.error({ err }, 'access model sync after a legacy edit failed')
    }
  })
}
import { currentActor } from '../../lib/context.js'
import { ModuleRight, OpsPermission, RoleDef } from './model.js'
import {
  DEFAULT_ACTIONS, DEFAULT_DATA_SCOPE, DEFAULT_OPS_USER_ROLES, MASTER_ACCESS, OPS_ACTIONS, OPS_MODULES, OPS_ROLES, OPS_TO_GLOBAL, RBAC_TO_OPS,
  defaultModuleRights, defaultOpsMatrix, type OpsAction, type OpsModule, type OpsRole,
} from './defaults.js'

type RoleInfo = { actions: Set<Action>; masterAccess: MasterAccess; dataScope: DataScope }
type Cache = { roles: Map<Role, RoleInfo>; modules: Map<string, Set<Action>>; at: number }
let cache: Cache | null = null
const TTL_MS = 30_000

export function invalidateRbacCache() {
  cache = null
}

async function load(): Promise<Cache> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache
  const [roles, rights] = await Promise.all([RoleDef.find().lean(), ModuleRight.find().lean()])
  const c: Cache = { roles: new Map(), modules: new Map(), at: Date.now() }
  for (const r of roles) c.roles.set(r.role, { actions: new Set(r.actions), masterAccess: r.masterAccess, dataScope: r.dataScope })
  for (const m of rights) c.modules.set(`${m.module}|${m.role}`, new Set(m.actions))
  cache = c
  return c
}

/** Global action right (the ceiling) — frontend `can`. */
export async function can(role: Role, action: Action) {
  if (role === 'Super Admin') return true
  return (await load()).roles.get(role)?.actions.has(action) ?? false
}

/** Module rule AND global right — frontend `canIn`. Super Admin always allowed. */
export async function canIn(module: AppModule, action: Action, role: Role) {
  if (role === 'Super Admin') return true
  const c = await load()
  const rule = c.modules.get(`${module}|${role}`)
  return !!rule?.has(action) && !!c.roles.get(role)?.actions.has(action)
}

export async function masterAccessOf(role: Role): Promise<MasterAccess> {
  return (await load()).roles.get(role)?.masterAccess ?? MASTER_ACCESS[role] ?? 'none'
}
export async function dataScopeOf(role: Role): Promise<DataScope> {
  return (await load()).roles.get(role)?.dataScope ?? DEFAULT_DATA_SCOPE[role] ?? 'Company'
}

/** Everything the frontend needs to gate its UI for this role. */
export async function effectiveRights(role: Role) {
  const c = await load()
  const modules = {} as Record<AppModule, Action[]>
  for (const m of APP_MODULES) {
    const out: Action[] = []
    for (const a of ACTIONS) if (await canIn(m, a, role)) out.push(a)
    modules[m] = out
  }
  const r = c.roles.get(role)
  return {
    role,
    actions: role === 'Super Admin' ? [...ACTIONS] : [...(r?.actions ?? [])],
    masterAccess: r?.masterAccess ?? 'none',
    dataScope: r?.dataScope ?? 'Company',
    modules,
    opsRole: RBAC_TO_OPS[role] ?? null,
  }
}

// ── Admin: read / edit (audited) ──
export async function listRoles() {
  return RoleDef.find().sort({ _id: 1 }).lean()
}

export async function getMatrix() {
  const rights = await ModuleRight.find().lean()
  const out = {} as Record<AppModule, Record<Role, Action[]>>
  for (const m of APP_MODULES) out[m] = {} as Record<Role, Action[]>
  for (const r of rights) out[r.module][r.role] = r.actions
  return out
}

export async function setRoleActions(role: Role, actions: Action[]) {
  if (role === 'Super Admin') throw badRequest('Super Admin rights are fixed (all actions)', undefined, 'IMMUTABLE_ROLE')
  return withTransaction(async () => {
    const before = await RoleDef.findOne({ role }, null, sess()).lean()
    if (!before) throw notFound('Role')
    const after = await RoleDef.findOneAndUpdate({ role }, { actions: [...new Set(actions)], updatedBy: currentActor().name }, { new: true, ...sess() }).lean()
    await audit({ entity: 'RoleRights', ref: role, action: 'Global action rights changed', before: { actions: before.actions }, after: { actions: after!.actions } })
    invalidateRbacCache()
    await syncAccessLater((s) => s.syncFromLegacy(s.filters.role(role), `Legacy edit: global action rights of ${role}`))
    return after
  })
}

export async function setRoleMeta(role: Role, patch: { masterAccess?: MasterAccess; dataScope?: DataScope }) {
  if (role === 'Super Admin') throw badRequest('Super Admin access is fixed', undefined, 'IMMUTABLE_ROLE')
  return withTransaction(async () => {
    const before = await RoleDef.findOne({ role }, null, sess()).lean()
    if (!before) throw notFound('Role')
    const after = await RoleDef.findOneAndUpdate({ role }, { ...patch, updatedBy: currentActor().name }, { new: true, ...sess() }).lean()
    await audit({ entity: 'RoleRights', ref: role, action: 'Role access changed', before: { masterAccess: before.masterAccess, dataScope: before.dataScope }, after: { masterAccess: after!.masterAccess, dataScope: after!.dataScope } })
    invalidateRbacCache()
    await syncAccessLater(async (s) => {
      await s.syncRoleMetaFromLegacy(role)
      await s.syncFromLegacy(s.filters.role(role), `Legacy edit: Master Data / data scope of ${role}`)
    })
    return after
  })
}

export async function setModuleRight(module: AppModule, role: Role, actions: Action[]) {
  if (role === 'Super Admin') throw badRequest('Super Admin rights are fixed (all actions)', undefined, 'IMMUTABLE_ROLE')
  return withTransaction(async () => {
    const before = await ModuleRight.findOne({ module, role }, null, sess()).lean()
    const after = await ModuleRight.findOneAndUpdate({ module, role }, { actions: [...new Set(actions)], updatedBy: currentActor().name }, { new: true, upsert: true, ...sess() }).lean()
    await audit({ entity: 'ModuleRights', ref: `${module}/${role}`, action: 'Module rights changed', before: { actions: before?.actions ?? [] }, after: { actions: after!.actions } })
    invalidateRbacCache()
    await syncAccessLater((s) => s.syncFromLegacy(s.filters.moduleRight(module, role), `Legacy edit: ${module} module rights of ${role}`))
    return after
  })
}

export async function resetRbacDefaults() {
  return withTransaction(async () => {
    await seedRbac(true)
    await audit({ entity: 'RoleRights', ref: 'ALL', action: 'Roles & module rights reset to defaults' })
    invalidateRbacCache()
    await syncAccessLater((s) => s.syncFromLegacy(s.filters.all(), 'Legacy edit: roles & module rights reset to defaults'))
  })
}

// ── Operations matrix ──
/**
 * Modules added after the matrix was stored (e.g. Calling, UAT 16.12.2026) have no row in the stored singleton: they
 * read the default row. Rows that are stored are returned untouched (never reset), and nothing is written here.
 */
export function withOpsDefaults(matrix: Record<string, Record<string, string[]>> | undefined) {
  const def = defaultOpsMatrix() as Record<string, Record<string, string[]>>
  const out: Record<string, Record<string, string[]>> = { ...(matrix ?? {}) }
  for (const m of OPS_MODULES) if (!out[m]) out[m] = def[m]!
  return out
}
export async function getOpsPermissions() {
  const doc = await OpsPermission.findById('default').lean()
  return doc ? { ...doc, matrix: withOpsDefaults(doc.matrix) } : { _id: 'default', matrix: defaultOpsMatrix(), userRoles: DEFAULT_OPS_USER_ROLES, overrides: [] }
}
export async function setOpsCell(module: OpsModule, opsRole: OpsRole, actions: OpsAction[]) {
  return withTransaction(async () => {
    const doc = await OpsPermission.findById('default', null, sess())
    if (!doc) throw notFound('Operations permission matrix')
    // a module the stored matrix does not have yet starts from its default row (other roles keep their defaults)
    const row = doc.matrix[module] ?? withOpsDefaults(doc.matrix)[module]!
    const before = row[opsRole] ?? []
    doc.matrix = { ...doc.matrix, [module]: { ...row, [opsRole]: [...new Set(actions)] } }
    doc.updatedBy = currentActor().name
    doc.markModified('matrix')
    await doc.save(sess())
    await audit({ entity: 'OpsPermission', ref: `${module}/${opsRole}`, action: 'Operations permission changed', before: { actions: before }, after: { actions } })
    await syncAccessLater((s) => s.syncFromLegacy(s.filters.opsCell(module, opsRole), `Legacy edit: Operations matrix ${module} / ${opsRole}`))
    return doc.toObject()
  })
}
export async function setOpsUserRoles(employeeId: string, roles: OpsRole[]) {
  return withTransaction(async () => {
    const doc = await OpsPermission.findById('default', null, sess())
    if (!doc) throw notFound('Operations permission matrix')
    const before = doc.userRoles[employeeId] ?? []
    doc.userRoles = { ...doc.userRoles, [employeeId]: [...new Set(roles)] }
    doc.markModified('userRoles')
    await doc.save(sess())
    await audit({ entity: 'OpsPermission', ref: employeeId, action: 'Operations roles mapped', before: { roles: before }, after: { roles } })
    await syncAccessLater((s) => s.syncUserFromLegacy(employeeId, `Legacy edit: Operations roles of ${employeeId}`))
    return doc.toObject()
  })
}
export async function addOpsOverride(o: { employeeId: string; module: OpsModule; action: OpsAction; effect: 'Grant' | 'Revoke'; reason: string }) {
  return withTransaction(async () => {
    const doc = await OpsPermission.findById('default', null, sess())
    if (!doc) throw notFound('Operations permission matrix')
    const entry = { id: `OVR-${Date.now().toString(36).toUpperCase()}`, ...o, by: currentActor().name, at: new Date() }
    doc.overrides.push(entry)
    await doc.save(sess())
    await audit({ entity: 'OpsPermission', ref: o.employeeId, action: `Override ${o.effect}`, after: entry })
    await syncAccessLater((s) => s.syncUserFromLegacy(o.employeeId, `Legacy edit: Operations override for ${o.employeeId}`))
    return entry
  })
}

/** Operations check (Phase 2 modules): ops role via RBAC_TO_OPS + overrides, global right as ceiling. */
export async function opsCan(role: Role, employeeId: string | undefined, module: OpsModule, action: OpsAction) {
  const s = await getOpsPermissions()
  const opsRole = RBAC_TO_OPS[role]
  const base = new Set<string>(opsRole ? (s.matrix[module]?.[opsRole] ?? []) : [])
  for (const o of s.overrides) {
    if (o.employeeId !== employeeId || o.module !== module) continue
    if (o.effect === 'Grant') base.add(o.action)
    else base.delete(o.action)
  }
  const ok = base.has('Control') || base.has(action) || (action === 'View' && base.has('View Own'))
  if (!ok) return false
  return role === 'Super Admin' || action === 'Control' || can(role, OPS_TO_GLOBAL[action])
}

export const OPS_META = { roles: OPS_ROLES, modules: OPS_MODULES, actions: OPS_ACTIONS }

/** Seed roles, module rights and the ops matrix from the frontend defaults. */
export async function seedRbac(overwrite = false) {
  const rights = defaultModuleRights()
  for (const role of ROLES) {
    const doc = { role, actions: DEFAULT_ACTIONS[role], masterAccess: MASTER_ACCESS[role], dataScope: DEFAULT_DATA_SCOPE[role], system: true, updatedBy: 'System default' }
    if (overwrite) await RoleDef.updateOne({ role }, doc, { upsert: true, ...sess() })
    else await RoleDef.updateOne({ role }, { $setOnInsert: doc }, { upsert: true, ...sess() })
  }
  for (const module of APP_MODULES)
    for (const role of ROLES) {
      const doc = { module, role, actions: rights[module][role], updatedBy: 'System default' }
      if (overwrite) await ModuleRight.updateOne({ module, role }, doc, { upsert: true, ...sess() })
      else await ModuleRight.updateOne({ module, role }, { $setOnInsert: doc }, { upsert: true, ...sess() })
    }
  const ops = { matrix: defaultOpsMatrix(), userRoles: DEFAULT_OPS_USER_ROLES, overrides: [], updatedBy: 'System default' }
  if (overwrite) await OpsPermission.updateOne({ _id: 'default' }, ops, { upsert: true, ...sess() })
  else await OpsPermission.updateOne({ _id: 'default' }, { $setOnInsert: ops }, { upsert: true, ...sess() })
  invalidateRbacCache()
}
