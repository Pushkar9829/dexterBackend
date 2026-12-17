// Writes to the access model: migration (insert-only), legacy → new sync, grant / role / user edits, versions + rollback.
// Every change is recorded as an access_versions entry (who / when / reason / diff + full snapshot after the change).
import { randomUUID } from 'node:crypto'
import { ROLES, type Role } from '../../config/constants.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { audit } from '../audit/service.js'
import { RBAC_TO_OPS, type OpsModule, type OpsRole } from '../rbac/defaults.js'
import { User } from '../users/model.js'
import { CATALOG, MANAGE_PERMISSIONS, catalogModule, type AccessAction } from './catalog.js'
import { chainsSnapshot, defaultStepsOf, ensureChains, invalidateChainCache, restoreChains, sameSteps, validateSteps, type StepInput } from './chains.js'
import { chainDef } from './chainCatalog.js'
import { invalidateAccessCache } from './engine.js'
import { deriveRoleGrants, deriveUserAccess, loadLegacyState, mapDataScope, opsRoleKey, projectRoleKey, systemRoleDocs, type LegacyState } from './legacy.js'
import {
  AccessChain, AccessGrant, AccessRole, AccessSettings, AccessUser, AccessVersion,
  type AccessDataScope, type AccessOverride, type AccessRoleDoc, type AccessVersionDoc, type EngineMode, type Snapshot, type VersionChange,
} from './model.js'

const actorRef = () => {
  const a = currentActor()
  return { userId: a.userId, name: a.name, role: String(a.role) }
}
const same = (a: string[] = [], b: string[] = []) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|')
const strip = <T extends Record<string, unknown>>(d: T) => {
  const { _id, createdAt, updatedAt, ...rest } = d as Record<string, unknown>
  void _id, void createdAt, void updatedAt
  return rest
}

// ── snapshots + versions ──
export async function takeSnapshot(): Promise<Snapshot> {
  const [roles, grants, users] = await Promise.all([AccessRole.find({}, null, sess()).sort({ key: 1 }).lean(), AccessGrant.find({}, null, sess()).lean(), AccessUser.find({}, null, sess()).sort({ userId: 1 }).lean()])
  const g: Snapshot['grants'] = {}
  for (const x of grants) if (x.actions?.length) (g[x.roleKey] ??= {})[x.key] = [...x.actions]
  return { roles: roles.map((r) => strip(r) as Snapshot['roles'][number]), grants: g, users: users.map((u) => strip(u) as Snapshot['users'][number]), chains: await chainsSnapshot() }
}

/** JSON with object keys sorted, so the same data read back in a different field order compares equal. */
function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) && !(x instanceof Date)
    ? Object.fromEntries(Object.keys(x as Record<string, unknown>).sort().map((k) => [k, (x as Record<string, unknown>)[k]]))
    : x))
}

export function diffSnapshots(a: Snapshot | null, b: Snapshot): VersionChange[] {
  const out: VersionChange[] = []
  const rk = new Set([...Object.keys(a?.grants ?? {}), ...Object.keys(b.grants)])
  for (const r of rk) {
    const keys = new Set([...Object.keys(a?.grants[r] ?? {}), ...Object.keys(b.grants[r] ?? {})])
    for (const k of keys) {
      const before = a?.grants[r]?.[k] ?? []
      const after = b.grants[r]?.[k] ?? []
      if (!same(before, after)) out.push({ type: 'grant', ref: `${r} · ${k}`, before, after })
    }
  }
  const roleMap = new Map((a?.roles ?? []).map((x) => [x.key, x]))
  for (const r of b.roles) {
    const prev = roleMap.get(r.key)
    if (!prev || stableJson(prev) !== stableJson(r)) out.push({ type: 'role', ref: r.key, before: prev, after: r })
    roleMap.delete(r.key)
  }
  for (const [k, prev] of roleMap) out.push({ type: 'role', ref: k, before: prev, after: undefined })
  const userMap = new Map((a?.users ?? []).map((x) => [x.userId, x]))
  for (const u of b.users) {
    const prev = userMap.get(u.userId)
    if (!prev || stableJson(prev) !== stableJson(u)) out.push({ type: 'user', ref: u.userId, before: prev, after: u })
    userMap.delete(u.userId)
  }
  for (const [k, prev] of userMap) out.push({ type: 'user', ref: k, before: prev, after: undefined })
  // approval chains (phase 5); a snapshot from before phase 5 has none — compared as "absent" only when the new one has them
  const ck = new Set([...Object.keys(a?.chains ?? {}), ...Object.keys(b.chains ?? {})])
  for (const k of ck) {
    const before = a?.chains?.[k]
    const after = b.chains?.[k]
    if (stableJson(before ?? null) !== stableJson(after ?? null)) out.push({ type: 'chain', ref: k, before, after })
  }
  return out
}

export async function lastVersion() {
  return AccessVersion.findOne({}, null, sess()).sort({ version: -1 }).lean()
}

/** Record a version (snapshot after the change). Returns null when nothing changed. */
export async function recordVersion(kind: AccessVersionDoc['kind'], reason: string, extra: Partial<AccessVersionDoc> = {}) {
  const prev = await lastVersion()
  const snapshot = await takeSnapshot()
  const changes = diffSnapshots(prev?.snapshot ?? null, snapshot)
  if (prev && !changes.length && kind !== 'rollback') return null
  const [v] = await AccessVersion.create([{ version: (prev?.version ?? 0) + 1, at: new Date(), by: actorRef(), kind, reason, changes, snapshot, ...extra }], sess())
  await audit({ category: 'security', entity: 'AccessVersion', ref: `v${v!.version}`, action: `Access control ${kind}`, detail: `${reason} · ${changes.length} change(s)` })
  return v!.toObject()
}

// ── migration (first boot; insert-only, idempotent) ──
export type MigrationResult = { roles: number; grants: number; users: number; chains: number; version: number | null }

/**
 * Builds access_roles / access_grants / access_users from the legacy RBAC. Inserts only what is missing (a grant pair, a
 * role, a user document), never updates or deletes, and never writes a legacy collection. New catalogue keys added in a
 * later release get their derived grants on the next start the same way.
 */
export async function ensureAccessModel(): Promise<MigrationResult> {
  const s = await loadLegacyState()
  await AccessSettings.updateOne({ _id: 'default' }, { $setOnInsert: { engine: 'legacy', ceiling: true } }, { upsert: true })
  let roles = 0
  for (const r of systemRoleDocs(s)) {
    const x = await AccessRole.updateOne({ key: r.key }, { $setOnInsert: r }, { upsert: true })
    roles += x.upsertedCount
  }
  const derived = deriveRoleGrants(s)
  const existing = new Set((await AccessGrant.find({}, { roleKey: 1, key: 1 }).lean()).map((g) => `${g.roleKey}|${g.key}`))
  const missing: { roleKey: string; key: string; actions: string[]; updatedBy: string }[] = []
  for (const [roleKey, row] of Object.entries(derived)) for (const [key, actions] of Object.entries(row)) if (!existing.has(`${roleKey}|${key}`)) missing.push({ roleKey, key, actions, updatedBy: 'System migration' })
  let grants = 0
  if (missing.length) {
    const r = await AccessGrant.bulkWrite(missing.map((g) => ({ updateOne: { filter: { roleKey: g.roleKey, key: g.key }, update: { $setOnInsert: g }, upsert: true } })), { ordered: false })
    grants = r.upsertedCount
  }
  let users = 0
  const stored = new Set((await AccessUser.find({}, { userId: 1 }).lean()).map((u) => u.userId))
  for (const u of await User.find({ employeeId: { $exists: true, $ne: null } }, { userId: 1, role: 1, employeeId: 1 }).lean()) {
    if (stored.has(u.userId)) continue
    const d = deriveUserAccess(s, u)
    if (!d.roles.length && !d.overrides.length && !d.replaceLoginRole.length) continue
    const x = await AccessUser.updateOne({ userId: u.userId }, { $setOnInsert: { userId: u.userId, ...d, updatedBy: 'System migration' } }, { upsert: true })
    users += x.upsertedCount
  }
  // approval chains (phase 5): defaults = today's behaviour, insert-only
  const chains = await ensureChains()
  let version: number | null = null
  if (roles || grants || users || chains || !(await AccessVersion.exists({}))) {
    const first = !(await AccessVersion.exists({}))
    await AccessSettings.updateOne({ _id: 'default', migratedAt: { $exists: false } }, { $set: { migratedAt: new Date() } })
    const v = await recordVersion('migration', first ? 'Initial migration from the legacy roles, module rights, Operations matrix and functional roles' : chains && !(roles || grants || users) ? 'Approval chains added (defaults = current workflow rules)' : 'New catalogue keys / roles / approval chains added from the legacy rights')
    version = v?.version ?? null
  }
  invalidateAccessCache()
  return { roles, grants, users, chains, version }
}

export async function ensureAccessModelOnStartup() {
  try {
    const r = await ensureAccessModel()
    if (r.roles || r.grants || r.users || r.chains) logger.info(r, 'access model: inserted missing roles / grants / user access')
  } catch (err) {
    logger.error({ err }, 'access model migration failed')
  }
}

// ── legacy → new sync (a legacy edit keeps the new model in step; targeted, never touches other cells) ──
export type SyncFilter = (roleKey: string, key: string) => boolean

export async function syncFromLegacy(filter: SyncFilter, reason: string) {
  const s = await loadLegacyState()
  const derived = deriveRoleGrants(s)
  return withTransaction(async () => {
    let n = 0
    for (const [roleKey, row] of Object.entries(derived))
      for (const [key, actions] of Object.entries(row)) {
        if (!filter(roleKey, key)) continue
        const cur = await AccessGrant.findOne({ roleKey, key }, null, sess()).lean()
        if (cur && same(cur.actions, actions)) continue
        await AccessGrant.updateOne({ roleKey, key }, { $set: { actions, updatedBy: `${currentActor().name} (legacy edit)` } }, { upsert: true, ...sess() })
        n++
      }
    if (n) await recordVersion('sync', reason)
    invalidateAccessCache()
    return n
  })
}

export const filters = {
  role: (role: string): SyncFilter => (rk) => rk === role,
  moduleRight: (module: string, role: string): SyncFilter => (rk, key) => rk === role && catalogModule(key)?.legacy.kind === 'module' && (catalogModule(key)!.legacy as { module: string }).module === module,
  opsCell: (module: OpsModule, opsRole: OpsRole): SyncFilter => (rk, key) => {
    const l = catalogModule(key)?.legacy
    if (l?.kind !== 'ops' || l.module !== module) return false
    return rk === opsRoleKey(opsRole) || RBAC_TO_OPS[rk as Role] === opsRole
  },
  all: (): SyncFilter => () => true,
}

/** Login role metadata (data scope / Master Data level) edited the legacy way → the role document. */
export async function syncRoleMetaFromLegacy(role: Role) {
  const s = await loadLegacyState()
  const d = s.roleDefs.get(role)
  if (!d) return
  await withTransaction(async () => {
    const r = await AccessRole.findOneAndUpdate({ key: role }, { $set: { legacyDataScope: d.dataScope, dataScope: mapDataScope(d.dataScope), masterAccess: d.masterAccess } }, { new: false, ...sess() }).lean()
    if (r && (r.legacyDataScope !== d.dataScope || r.masterAccess !== d.masterAccess)) await recordVersion('sync', `Role ${role}: data scope / Master Data synced from the legacy edit`)
  })
  invalidateAccessCache()
}

/**
 * An employee's legacy mapping changed (Operations roles, functional roles, overrides): refresh the legacy-derived
 * parts of that user's stored access (ops:* / project:* roles, replaceLoginRole, overrides with a legacyId).
 * Custom roles and overrides added in the new UI are kept. Users without a stored document need nothing (derived live).
 */
export async function syncUserFromLegacy(employeeId: string, reason: string) {
  const u = await User.findOne({ employeeId }, { userId: 1, role: 1, employeeId: 1 }).lean()
  if (!u) return
  const s = await loadLegacyState()
  await withTransaction(async () => {
    const doc = await AccessUser.findOne({ userId: u.userId }, null, sess())
    if (!doc) return
    const d = deriveUserAccess(s, u)
    const keep = doc.roles.filter((r) => !r.startsWith('ops:') && !r.startsWith('project:'))
    doc.roles = [...new Set([...keep, ...d.roles])]
    doc.replaceLoginRole = d.replaceLoginRole
    doc.overrides = [...doc.overrides.filter((o) => !o.legacyId), ...d.overrides] as typeof doc.overrides
    doc.updatedBy = `${currentActor().name} (legacy edit)`
    await doc.save(sess())
    await recordVersion('sync', reason)
  })
  invalidateAccessCache()
}

// ── permission administration (Super Admin, or holders of Access Control › Manage permissions) ──
export type Manager = { userId: string; name: string; isSuperAdmin: boolean }

function assertGrantable(mgr: Manager, roleKey: string, key: string) {
  if (roleKey === 'Super Admin') throw badRequest('The Super Admin role always has every right; it cannot be edited.', undefined, 'IMMUTABLE_ROLE')
  if (key === MANAGE_PERMISSIONS.key && !mgr.isSuperAdmin) throw forbidden('Only the Super Admin can grant or remove "Manage permissions".', 'SUPER_ADMIN_ONLY')
}

export type GrantChange = { roleKey: string; key: string; actions: string[] }

export async function setGrants(mgr: Manager, changes: GrantChange[], reason: string) {
  if (!changes.length) throw badRequest('No changes', undefined, 'NO_CHANGES')
  return withTransaction(async () => {
    const roleKeys = new Set(changes.map((c) => c.roleKey))
    const roles = await AccessRole.find({ key: { $in: [...roleKeys] } }, null, sess()).lean()
    for (const rk of roleKeys) if (!roles.some((r) => r.key === rk)) throw notFound(`Role ${rk}`)
    for (const c of changes) {
      const m = catalogModule(c.key)
      if (!m) throw badRequest(`Unknown catalogue key ${c.key}`, undefined, 'UNKNOWN_KEY')
      assertGrantable(mgr, c.roleKey, c.key)
      const bad = c.actions.find((a) => !m.actions.includes(a as AccessAction))
      if (bad) throw badRequest(`${m.label} has no action ${bad}`, undefined, 'INVALID_ACTION')
      await AccessGrant.updateOne({ roleKey: c.roleKey, key: c.key }, { $set: { actions: [...new Set(c.actions)], updatedBy: mgr.name } }, { upsert: true, ...sess() })
    }
    const v = await recordVersion('grants', reason)
    invalidateAccessCache()
    return { version: v?.version ?? null, changes: v?.changes.length ?? 0 }
  })
}

export type RoleInput = { key?: string; name: string; description?: string; department?: string; parentRole?: string; level?: number; panels?: string[]; dataScope?: AccessDataScope }

const slug = (s: string) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

export async function createRole(mgr: Manager, input: RoleInput & { copyFrom?: string }, reason: string) {
  return withTransaction(async () => {
    const key = `custom:${slug(input.key || input.name)}`
    if (key === 'custom:') throw badRequest('Role name is required', undefined, 'NAME_REQUIRED')
    if (await AccessRole.exists({ key }).session(sess().session ?? null)) throw conflict(`A role with key ${key} already exists`, 'ROLE_EXISTS')
    if (input.parentRole && !(await AccessRole.exists({ key: input.parentRole }).session(sess().session ?? null))) throw badRequest(`Parent role ${input.parentRole} not found`, undefined, 'PARENT_NOT_FOUND')
    await AccessRole.create([{ key, name: input.name, description: input.description, department: input.department, parentRole: input.parentRole, level: input.level ?? 5, panels: input.panels?.length ? input.panels : ['web'], dataScope: input.dataScope ?? 'Company', kind: 'custom', system: false, active: true, createdBy: mgr.name, updatedBy: mgr.name }], sess())
    if (input.copyFrom) {
      if (input.copyFrom === 'Super Admin') throw badRequest('Copy from the Super Admin role is not allowed (it is all rights by definition).', undefined, 'IMMUTABLE_ROLE')
      const src = await AccessGrant.find({ roleKey: input.copyFrom }, null, sess()).lean()
      if (!src.length && !(await AccessRole.exists({ key: input.copyFrom }).session(sess().session ?? null))) throw notFound(`Role ${input.copyFrom}`)
      for (const g of src) {
        if (g.key === MANAGE_PERMISSIONS.key && !mgr.isSuperAdmin) continue
        if (g.actions.length) await AccessGrant.create([{ roleKey: key, key: g.key, actions: g.actions, updatedBy: mgr.name }], sess())
      }
    }
    const v = await recordVersion('role', reason)
    invalidateAccessCache()
    return { role: (await AccessRole.findOne({ key }, null, sess()).lean())!, version: v?.version ?? null }
  })
}

export async function updateRole(mgr: Manager, key: string, patch: Partial<RoleInput>, reason: string) {
  if (key === 'Super Admin' && !mgr.isSuperAdmin) throw forbidden('Only the Super Admin can edit the Super Admin role.', 'SUPER_ADMIN_ONLY')
  return withTransaction(async () => {
    const r = await AccessRole.findOne({ key }, null, sess())
    if (!r) throw notFound('Role')
    if (patch.parentRole !== undefined && patch.parentRole) {
      if (patch.parentRole === key) throw badRequest('A role cannot report to itself', undefined, 'PARENT_CYCLE')
      const all = await AccessRole.find({}, { key: 1, parentRole: 1 }, sess()).lean()
      const parent = new Map(all.map((x) => [x.key, x.parentRole]))
      if (!parent.has(patch.parentRole)) throw badRequest(`Parent role ${patch.parentRole} not found`, undefined, 'PARENT_NOT_FOUND')
      for (let p: string | undefined = patch.parentRole, i = 0; p && i < 50; p = parent.get(p), i++) if (p === key) throw badRequest('That parent would create a cycle in the hierarchy', undefined, 'PARENT_CYCLE')
    }
    const { key: _k, ...rest } = patch
    void _k
    Object.assign(r, rest, { updatedBy: mgr.name })
    await r.save(sess())
    const v = await recordVersion('role', reason)
    invalidateAccessCache()
    return { role: r.toObject(), version: v?.version ?? null }
  })
}

export async function setRoleActive(mgr: Manager, key: string, active: boolean, reason: string) {
  return withTransaction(async () => {
    const r = await AccessRole.findOne({ key }, null, sess())
    if (!r) throw notFound('Role')
    if (r.system && !active) throw badRequest('System roles cannot be deactivated (users and legacy checks depend on them). Remove their grants instead.', undefined, 'SYSTEM_ROLE')
    if (!active && (await AccessUser.exists({ roles: key }).session(sess().session ?? null))) {
      // allowed: users keep the assignment, the engine ignores inactive roles; reported back
    }
    r.active = active
    r.updatedBy = mgr.name
    await r.save(sess())
    const v = await recordVersion('role', reason)
    invalidateAccessCache()
    return { role: r.toObject(), version: v?.version ?? null, usersWithRole: await AccessUser.countDocuments({ roles: key }).session(sess().session ?? null) }
  })
}

async function userDocFor(userId: string) {
  const u = await User.findOne({ userId }, null, sess()).lean()
  if (!u) throw notFound('User')
  let doc = await AccessUser.findOne({ userId }, null, sess())
  if (!doc) {
    const d = deriveUserAccess(await loadLegacyState(), u)
    const [created] = await AccessUser.create([{ userId, ...d }], sess())
    doc = created!
  }
  return { user: u, doc: doc! }
}

function assertUserEditable(mgr: Manager, target: { userId: string; role: string }) {
  if (target.role === 'Super Admin') throw badRequest('The Super Admin always has every right; per-user roles and overrides do not apply.', undefined, 'IMMUTABLE_ROLE')
  if (target.userId === mgr.userId) throw forbidden('You cannot change your own access.', 'SELF_ACCESS_CHANGE')
}

export async function setUserRoles(mgr: Manager, userId: string, roles: string[], reason: string) {
  return withTransaction(async () => {
    const { user, doc } = await userDocFor(userId)
    assertUserEditable(mgr, user)
    const uniq = [...new Set(roles)].filter((r) => r !== user.role)
    const found = await AccessRole.find({ key: { $in: uniq } }, null, sess()).lean()
    for (const r of uniq) {
      const d = found.find((x) => x.key === r)
      if (!d) throw badRequest(`Role ${r} not found`, undefined, 'ROLE_NOT_FOUND')
      if (d.kind === 'login') throw badRequest(`${r} is a login role; change the user's login role in Users & access instead.`, undefined, 'LOGIN_ROLE')
      if (!mgr.isSuperAdmin && (await AccessGrant.exists({ roleKey: r, key: MANAGE_PERMISSIONS.key, actions: MANAGE_PERMISSIONS.action }).session(sess().session ?? null)))
        throw forbidden('Only the Super Admin can assign a role that carries "Manage permissions".', 'SUPER_ADMIN_ONLY')
    }
    doc.roles = uniq
    // an explicit Operations mapping replaces the login role's Operations grants (legacy rule); none → login role applies
    doc.replaceLoginRole = uniq.some((r) => r.startsWith('ops:')) ? [...new Set([...doc.replaceLoginRole, 'ops'])] : doc.replaceLoginRole.filter((g) => g !== 'ops')
    doc.updatedBy = mgr.name
    await doc.save(sess())
    const v = await recordVersion('user', reason)
    invalidateAccessCache()
    return { access: doc.toObject(), version: v?.version ?? null }
  })
}

export async function addUserOverride(mgr: Manager, userId: string, o: { key: string; action: string; effect: 'Grant' | 'Revoke'; reason: string; expiresAt?: Date }) {
  const m = catalogModule(o.key)
  if (!m) throw badRequest(`Unknown catalogue key ${o.key}`, undefined, 'UNKNOWN_KEY')
  if (!m.actions.includes(o.action as AccessAction)) throw badRequest(`${m.label} has no action ${o.action}`, undefined, 'INVALID_ACTION')
  if (o.key === MANAGE_PERMISSIONS.key && !mgr.isSuperAdmin) throw forbidden('Only the Super Admin can grant or remove "Manage permissions".', 'SUPER_ADMIN_ONLY')
  if (o.expiresAt && new Date(o.expiresAt).getTime() <= Date.now()) throw badRequest('Expiry must be in the future', undefined, 'EXPIRY_PAST')
  return withTransaction(async () => {
    const { user, doc } = await userDocFor(userId)
    assertUserEditable(mgr, user)
    const entry: AccessOverride = { id: `AOV-${randomUUID().slice(0, 8).toUpperCase()}`, key: o.key, action: o.action, effect: o.effect, reason: o.reason, by: mgr.name, at: new Date(), ...(o.expiresAt ? { expiresAt: new Date(o.expiresAt) } : {}) }
    doc.overrides.push(entry)
    doc.updatedBy = mgr.name
    await doc.save(sess())
    const v = await recordVersion('user', `${o.effect} ${m.label} · ${o.action} for ${userId}: ${o.reason}`)
    invalidateAccessCache()
    return { override: entry, version: v?.version ?? null }
  })
}

export async function removeUserOverride(mgr: Manager, userId: string, id: string, reason: string) {
  return withTransaction(async () => {
    const { user, doc } = await userDocFor(userId)
    assertUserEditable(mgr, user)
    const hit = doc.overrides.find((x) => x.id === id)
    if (!hit) throw notFound('Override')
    if (hit.key === MANAGE_PERMISSIONS.key && !mgr.isSuperAdmin) throw forbidden('Only the Super Admin can grant or remove "Manage permissions".', 'SUPER_ADMIN_ONLY')
    doc.overrides = doc.overrides.filter((x) => x.id !== id) as typeof doc.overrides
    doc.updatedBy = mgr.name
    await doc.save(sess())
    const v = await recordVersion('user', `Override ${id} removed for ${userId}: ${reason}`)
    invalidateAccessCache()
    return { access: doc.toObject(), version: v?.version ?? null }
  })
}

// ── approval chains (phase 5; Super Admin only — routes) ──
export async function setChain(mgr: Manager, key: string, steps: StepInput[], reason: string) {
  if (!chainDef(key)) throw notFound(`Approval chain ${key}`)
  const clean = await validateSteps(key, steps)
  const def = chainDef(key)!
  // a legacyRoles chain (Finance approval chain, PVC policy) saved unchanged from its default = follow the store again
  const follow = !!def.legacyRoles && sameSteps(clean, await defaultStepsOf(def))
  return withTransaction(async () => {
    if (follow) await AccessChain.deleteOne({ key }, sess())
    else await AccessChain.updateOne({ key }, { $set: { steps: clean, updatedBy: mgr.name } }, { upsert: true, ...sess() })
    invalidateChainCache()
    const v = await recordVersion('chains', `${chainDef(key)!.label}: ${reason}`)
    invalidateChainCache()
    return { key, steps: clean, version: v?.version ?? null, changes: v?.changes.length ?? 0 }
  })
}

// ── rollback (Super Admin only) ──
export async function rollbackTo(version: number, reason: string) {
  return withTransaction(async () => {
    const target = await AccessVersion.findOne({ version }, null, sess()).lean()
    if (!target) throw notFound(`Version ${version}`)
    const snap = target.snapshot
    const keep = new Set(snap.roles.map((r) => r.key))
    for (const r of snap.roles) await AccessRole.replaceOne({ key: r.key }, r, { upsert: true, ...sess() })
    // roles created after that version are deactivated (users may reference them), never deleted
    await AccessRole.updateMany({ key: { $nin: [...keep] } }, { $set: { active: false, updatedBy: `Rollback to v${version}` } }, sess())
    await AccessGrant.deleteMany({}, sess())
    const docs = Object.entries(snap.grants).flatMap(([roleKey, row]) => Object.entries(row).map(([key, actions]) => ({ roleKey, key, actions, updatedBy: `Rollback to v${version}` })))
    if (docs.length) await AccessGrant.insertMany(docs, sess())
    await AccessUser.deleteMany({}, sess())
    if (snap.users.length) await AccessUser.insertMany(snap.users, sess())
    await restoreChains(snap.chains, `Rollback to v${version}`)
    const v = await recordVersion('rollback', `Rollback to v${version}: ${reason}`, { rolledBackTo: version })
    invalidateAccessCache()
    return { version: v?.version ?? null, restored: version, changes: v?.changes.length ?? 0 }
  })
}

// ── engine settings (feature flag) ──
export async function getAccessSettings() {
  const s = await AccessSettings.findById('default').lean()
  return { engine: (s?.engine ?? 'legacy') as EngineMode, ceiling: s?.ceiling ?? true, migratedAt: s?.migratedAt, updatedBy: s?.updatedBy, updatedAt: s?.updatedAt }
}
export async function setAccessSettings(patch: { engine?: EngineMode; ceiling?: boolean }, reason: string) {
  return withTransaction(async () => {
    const before = await getAccessSettings()
    await AccessSettings.updateOne({ _id: 'default' }, { $set: { ...patch, updatedBy: currentActor().name } }, { upsert: true, ...sess() })
    await audit({ category: 'security', entity: 'AccessSettings', ref: 'default', action: 'Access engine settings changed', detail: reason, before, after: { ...before, ...patch } })
    invalidateAccessCache()
    return { ...before, ...patch }
  })
}

export { CATALOG, ROLES, catalogModule }
export type { AccessRoleDoc, LegacyState }
