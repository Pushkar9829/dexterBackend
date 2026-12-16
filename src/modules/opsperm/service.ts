// Operations permission enforcement (Operations spec §17).
// The matrix, the explicit per-employee role mapping and the per-user overrides live in the phase-1
// `ops_permissions` singleton (rbac/model OpsPermission, seeded from rbac/defaults). This module adds the
// enforcement (requireOps), effective-rights queries and the remaining admin edits (remove override, reset).
import type { Role } from '../../config/constants.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import {
  DEFAULT_OPS_USER_ROLES, OPS_ACTIONS, OPS_MODULES, OPS_ROLES, OPS_TO_GLOBAL, RBAC_TO_OPS, defaultOpsMatrix,
  type OpsAction, type OpsModule, type OpsRole,
} from '../rbac/defaults.js'
import { OpsPermission } from '../rbac/model.js'
import { can, getOpsPermissions, syncAccessLater } from '../rbac/service.js'

export type OpsSubject = { role: Role; employeeId?: string }
type PermState = Awaited<ReturnType<typeof getOpsPermissions>>

/**
 * Operations roles of a user. An explicit mapping for the employee wins (spec: "never derived from designation");
 * without one the ERP role is mapped (RBAC_TO_OPS, same table as the frontend). Franchisee is always "Franchise".
 */
export function opsRolesOf(s: PermState, subj: OpsSubject): OpsRole[] {
  if (subj.role === 'Franchisee') return ['Franchise']
  const mapped = subj.employeeId ? (s.userRoles as Record<string, string[]>)[subj.employeeId] : undefined
  if (mapped?.length) return mapped.filter((r): r is OpsRole => (OPS_ROLES as readonly string[]).includes(r))
  const r = RBAC_TO_OPS[subj.role]
  return r ? [r] : []
}

/** Matrix actions of the roles plus this employee's Grant / Revoke overrides (frontend effectiveActions). */
export function effectiveActions(s: PermState, roles: OpsRole[], module: OpsModule, employeeId?: string): OpsAction[] {
  const base = new Set<string>(roles.flatMap((r) => (s.matrix as Record<string, Record<string, string[]>>)[module]?.[r] ?? []))
  for (const o of s.overrides) {
    if (!employeeId || o.employeeId !== employeeId || o.module !== module) continue
    if (o.effect === 'Grant') base.add(o.action)
    else base.delete(o.action)
  }
  return [...base] as OpsAction[]
}

const satisfies = (have: OpsAction[], want: OpsAction) => have.includes('Control') || have.includes(want) || (want === 'View' && have.includes('View Own'))

/** Matrix (+overrides) AND the global action right as ceiling (OPS_TO_GLOBAL). Super Admin always passes. */
export async function opsAllowed(subj: OpsSubject, module: OpsModule, action: OpsAction, state?: PermState): Promise<boolean> {
  if (subj.role === 'Super Admin') return true
  const s = state ?? (await getOpsPermissions())
  const have = effectiveActions(s, opsRolesOf(s, subj), module, subj.employeeId)
  if (!satisfies(have, action)) return false
  return action === 'Control' || can(subj.role, OPS_TO_GLOBAL[action])
}

/** Effective Operations rights per module for a user (drives UI gating). */
export async function effectiveOpsRights(subj: OpsSubject) {
  const s = await getOpsPermissions()
  const roles = opsRolesOf(s, subj)
  const modules = {} as Record<OpsModule, OpsAction[]>
  for (const m of OPS_MODULES) {
    const out: OpsAction[] = []
    for (const a of OPS_ACTIONS) if (await opsAllowed(subj, m, a, s)) out.push(a)
    modules[m] = out
  }
  return { role: subj.role, employeeId: subj.employeeId ?? null, opsRoles: roles, modules }
}

export async function removeOpsOverride(overrideId: string, reason: string) {
  return withTransaction(async () => {
    const doc = await OpsPermission.findById('default', null, sess())
    if (!doc) throw notFound('Operations permission matrix')
    const hit = doc.overrides.find((o) => o.id === overrideId)
    if (!hit) throw notFound('Override')
    doc.overrides = doc.overrides.filter((o) => o.id !== overrideId)
    doc.updatedBy = currentActor().name
    await doc.save(sess())
    await audit({ entity: 'OpsPermission', ref: hit.employeeId, action: 'Override removed', detail: reason, before: hit })
    await syncAccessLater((s) => s.syncUserFromLegacy(hit.employeeId, `Legacy edit: Operations override removed for ${hit.employeeId}`))
    return doc.toObject()
  })
}

/** Restore the §17 defaults (matrix + role mapping; overrides cleared). */
export async function resetOpsDefaults(reason: string) {
  return withTransaction(async () => {
    const before = await OpsPermission.findById('default', null, sess()).lean()
    const next = { matrix: defaultOpsMatrix(), userRoles: DEFAULT_OPS_USER_ROLES, overrides: [], updatedBy: currentActor().name }
    await OpsPermission.updateOne({ _id: 'default' }, next, { upsert: true, ...sess() })
    await audit({ entity: 'OpsPermission', ref: 'ALL', action: 'Operations permissions reset to defaults', detail: reason, before: before ?? undefined, after: next })
    await syncAccessLater(async (s) => {
      await s.syncFromLegacy((_rk, key) => s.catalogModule(key)?.legacy.kind === 'ops', 'Legacy edit: Operations permissions reset to defaults')
      const { User } = await import('../users/model.js')
      for (const u of await User.find({ employeeId: { $exists: true, $ne: null } }, { employeeId: 1 }).lean()) await s.syncUserFromLegacy(u.employeeId!, 'Legacy edit: Operations permissions reset to defaults')
    })
    return (await OpsPermission.findById('default', null, sess()).lean())!
  })
}

export { OPS_ACTIONS, OPS_MODULES, OPS_ROLES }
