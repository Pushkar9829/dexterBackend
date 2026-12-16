// Bridge to the legacy RBAC (read-only): derives the new model (role grants, per-user access) from today's
// RoleDef / ModuleRight / OpsPermission / project functional roles, and answers any catalogue check the legacy way.
import { ACTIONS, ROLES, type Action, type Role } from '../../config/constants.js'
import { MASTER_ACCESS, OPS_ROLES, OPS_TO_GLOBAL, PROJECT_FUNCTIONAL_ROLES, RBAC_TO_OPS, type OpsAction, type OpsRole } from '../rbac/defaults.js'
import { ModuleRight, RoleDef } from '../rbac/model.js'
import { can as legacyGlobalCan, canIn, getOpsPermissions, masterAccessOf } from '../rbac/service.js'
import { opsAllowed } from '../opsperm/service.js'
import { getProjectSettings } from '../projects/settings.js'
import { ACCESS_ACTIONS, CATALOG, INSTALL_RULES, catalogModule, type AccessAction, type CatalogModule } from './catalog.js'
import type { AccessDataScope, AccessOverride, AccessRoleDoc } from './model.js'

export const opsRoleKey = (r: string) => `ops:${r}`
export const projectRoleKey = (r: string) => `project:${r}`

export type LegacyState = {
  roleDefs: Map<string, { actions: Set<string>; masterAccess: string; dataScope: string }>
  moduleRights: Map<string, Set<string>>
  ops: Awaited<ReturnType<typeof getOpsPermissions>>
  functionalRoles: Record<string, string[]>
}

export async function loadLegacyState(): Promise<LegacyState> {
  const [defs, rights, ops, project] = await Promise.all([RoleDef.find().lean(), ModuleRight.find().lean(), getOpsPermissions(), getProjectSettings()])
  const roleDefs: LegacyState['roleDefs'] = new Map()
  for (const d of defs) roleDefs.set(d.role, { actions: new Set(d.actions), masterAccess: d.masterAccess, dataScope: d.dataScope })
  const moduleRights: LegacyState['moduleRights'] = new Map()
  for (const m of rights) moduleRights.set(`${m.module}|${m.role}`, new Set(m.actions))
  return { roleDefs, moduleRights, ops, functionalRoles: (project.functionalRoles ?? {}) as Record<string, string[]> }
}

const globalHas = (s: LegacyState, role: string, a: string) => role === 'Super Admin' || !!s.roleDefs.get(role)?.actions.has(a)
const masterOf = (s: LegacyState, role: string) => s.roleDefs.get(role)?.masterAccess ?? MASTER_ACCESS[role as Role] ?? 'none'

/** Actions a LOGIN role holds on a catalogue module today (pure function of the legacy state). */
export function loginRoleActions(s: LegacyState, role: Role, m: CatalogModule): AccessAction[] {
  if (role === 'Super Admin') return [...m.actions]
  const l = m.legacy
  switch (l.kind) {
    case 'module': {
      const rule = s.moduleRights.get(`${l.module}|${role}`)
      return m.actions.filter((a) => !!rule?.has(a) && globalHas(s, role, a))
    }
    case 'global':
      return m.actions.filter((a) => globalHas(s, role, a))
    case 'ops': {
      const opsRole = RBAC_TO_OPS[role]
      if (!opsRole) return []
      const row = (s.ops.matrix as Record<string, Record<string, string[]>>)[l.module]?.[opsRole] ?? []
      return m.actions.filter((a) => row.includes(a))
    }
    case 'install':
      return m.actions.filter((a) => {
        const ia = l.map[a]
        if (!ia) return false
        const rule = INSTALL_RULES[ia]
        if (!globalHas(s, role, rule.right)) return false
        if (rule.roles === 'admin') return role === 'Admin'
        if (rule.roles === 'any') return true
        return masterOf(s, role) === 'full'
      })
    case 'master': {
      const ma = masterOf(s, role)
      return ma === 'full' || (l.parts as string[]).includes(ma) ? [...m.actions] : []
    }
    case 'roles':
      return m.actions.filter((a) => {
        const rule = l.byAction[a]
        if (!rule) return false
        if (rule === 'all') return true
        if (rule === 'staff') return role !== 'Franchisee'
        return rule.includes(role)
      })
    case 'none':
      return []
  }
}

/** Actions an Operations role (ops matrix column) or a project functional role holds on a module. */
export function functionalRoleActions(s: LegacyState, roleKey: string, m: CatalogModule): AccessAction[] {
  if (roleKey.startsWith('ops:') && m.legacy.kind === 'ops') {
    const row = (s.ops.matrix as Record<string, Record<string, string[]>>)[m.legacy.module]?.[roleKey.slice(4)] ?? []
    return m.actions.filter((a) => row.includes(a))
  }
  if (roleKey.startsWith('project:') && m.legacy.kind === 'install') {
    const fr = roleKey.slice(8)
    const map = m.legacy.map
    return m.actions.filter((a) => {
      const ia = map[a]
      const rule = ia ? INSTALL_RULES[ia] : undefined
      return !!rule && Array.isArray(rule.roles) && rule.roles.includes(fr)
    })
  }
  return []
}

export const SYSTEM_ROLE_KEYS = [...ROLES, ...OPS_ROLES.map(opsRoleKey), ...PROJECT_FUNCTIONAL_ROLES.map(projectRoleKey)]

/** Grants of every system role, derived from the legacy state. */
export function deriveRoleGrants(s: LegacyState): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {}
  for (const rk of SYSTEM_ROLE_KEYS) {
    const row: Record<string, string[]> = {}
    for (const m of CATALOG) row[m.key] = (ROLES as readonly string[]).includes(rk) ? loginRoleActions(s, rk as Role, m) : functionalRoleActions(s, rk, m)
    out[rk] = row
  }
  return out
}

const SCOPE_MAP: Record<string, AccessDataScope> = { Company: 'Company', Project: 'Department', Region: 'Region', Team: 'Team', Employee: 'Team', Franchise: 'Own Franchise' }
export const mapDataScope = (legacy?: string): AccessDataScope => SCOPE_MAP[legacy ?? 'Company'] ?? 'Company'

const LOGIN_META: Record<Role, { department: string; parentRole?: string; level: number; panels: string[] }> = {
  'Super Admin': { department: 'Management', level: 1, panels: ['web'] },
  Admin: { department: 'Administration', parentRole: 'Super Admin', level: 2, panels: ['web'] },
  'Sub-Admin': { department: 'Administration', parentRole: 'Admin', level: 3, panels: ['web'] },
  'Project Head': { department: 'Projects', parentRole: 'Admin', level: 3, panels: ['web'] },
  'Project Team': { department: 'Projects', parentRole: 'Project Head', level: 4, panels: ['web'] },
  'Finance Team': { department: 'Finance', parentRole: 'Admin', level: 4, panels: ['web'] },
  'Legal Team': { department: 'Legal', parentRole: 'Admin', level: 4, panels: ['web'] },
  'Operations Team': { department: 'Operations', parentRole: 'Admin', level: 4, panels: ['web'] },
  'MIS Team': { department: 'Operations', parentRole: 'Admin', level: 4, panels: ['web'] },
  'Field Officer / Team Leader': { department: 'Field Operations', parentRole: 'Operations Team', level: 5, panels: ['web', 'fieldApp'] },
  Engineer: { department: 'Technical', parentRole: 'Field Officer / Team Leader', level: 6, panels: ['fieldApp', 'web'] },
  Franchisee: { department: 'Franchise', parentRole: 'Operations Team', level: 7, panels: ['franchiseApp', 'web'] },
}
const OPS_META: Record<OpsRole, { department: string; parentRole?: string; level: number; panels: string[]; dataScope: AccessDataScope }> = {
  Admin: { department: 'Operations', parentRole: 'Admin', level: 2, panels: ['web'], dataScope: 'Company' },
  'Operations Executive': { department: 'Operations', parentRole: opsRoleKey('Admin'), level: 4, panels: ['web'], dataScope: 'Company' },
  'CRM Executive': { department: 'Operations', parentRole: opsRoleKey('Admin'), level: 4, panels: ['web'], dataScope: 'Company' },
  'Finance Executive': { department: 'Finance', parentRole: opsRoleKey('Admin'), level: 4, panels: ['web'], dataScope: 'Company' },
  Franchise: { department: 'Franchise', parentRole: opsRoleKey('CRM Executive'), level: 7, panels: ['franchiseApp'], dataScope: 'Own Franchise' },
}

/** System role documents (login roles, Operations roles, project functional roles). */
export function systemRoleDocs(s: LegacyState): AccessRoleDoc[] {
  const login = ROLES.map((r): AccessRoleDoc => {
    const d = s.roleDefs.get(r)
    return {
      key: r, name: r, kind: 'login', system: true, active: true, ...LOGIN_META[r],
      description: 'Login role (users.role). Grants migrated from Roles & permissions.',
      dataScope: mapDataScope(d?.dataScope), legacyDataScope: d?.dataScope ?? 'Company', masterAccess: d?.masterAccess ?? MASTER_ACCESS[r],
      createdBy: 'System migration',
    }
  })
  const opsRoles = OPS_ROLES.map((r): AccessRoleDoc => ({
    key: opsRoleKey(r), name: `Operations: ${r}`, kind: 'ops', system: true, active: true, ...OPS_META[r],
    description: 'Operations permission matrix column (§17). Assigned to employees as an additional role.', createdBy: 'System migration',
  }))
  const projectRoles = PROJECT_FUNCTIONAL_ROLES.map((r): AccessRoleDoc => ({
    key: projectRoleKey(r), name: `Projects: ${r}`, kind: 'project', system: true, active: true, department: 'Projects', parentRole: 'Project Head', level: 4, panels: ['web'], dataScope: 'Department',
    description: 'Site installation functional role (§6.1, §11). Assigned to employees as an additional role.', createdBy: 'System migration',
  }))
  return [...login, ...opsRoles, ...projectRoles]
}

export type DerivedUserAccess = { roles: string[]; replaceLoginRole: string[]; overrides: AccessOverride[] }

/** Per-user access derived from the legacy employee mappings (Operations roles, functional roles, overrides). */
export function deriveUserAccess(s: LegacyState, u: { role: string; employeeId?: string }): DerivedUserAccess {
  const out: DerivedUserAccess = { roles: [], replaceLoginRole: [], overrides: [] }
  const e = u.employeeId
  if (!e) return out
  if (u.role !== 'Franchisee') {
    const mapped = (s.ops.userRoles as Record<string, string[]>)[e]
    if (mapped?.length) {
      out.roles.push(...mapped.filter((r) => (OPS_ROLES as readonly string[]).includes(r)).map(opsRoleKey))
      out.replaceLoginRole.push('ops')
    }
  }
  for (const fr of s.functionalRoles[e] ?? []) out.roles.push(projectRoleKey(fr))
  for (const o of s.ops.overrides) {
    if (o.employeeId !== e) continue
    for (const m of CATALOG) {
      if (m.legacy.kind !== 'ops' || m.legacy.module !== o.module) continue
      out.overrides.push({ id: `${o.id}:${m.key}`, key: m.key, action: o.action, effect: o.effect, reason: o.reason, by: o.by, at: o.at, legacyId: o.id })
    }
  }
  out.roles = [...new Set(out.roles)]
  return out
}

/** Today's answer for a catalogue check, using the legacy functions themselves (parity test + shadow mode). */
export async function legacyCan(user: { role: Role; employeeId?: string }, key: string, action: AccessAction): Promise<boolean> {
  const m = catalogModule(key)
  if (!m || !m.actions.includes(action)) return false
  if (user.role === 'Super Admin') return true
  const l = m.legacy
  switch (l.kind) {
    case 'module':
      return (ACTIONS as readonly string[]).includes(action) && canIn(l.module, action as Action, user.role)
    case 'global':
      return legacyGlobalCan(user.role, action as Action)
    case 'ops':
      return opsAllowed({ role: user.role, employeeId: user.employeeId }, l.module, action as OpsAction)
    case 'install': {
      const { installCan } = await import('../projects/roles.js')
      const ia = l.map[action]
      return !!ia && installCan({ role: user.role, employeeId: user.employeeId }, ia)
    }
    case 'master': {
      const ma = await masterAccessOf(user.role)
      return ma === 'full' || (l.parts as string[]).includes(ma)
    }
    case 'roles': {
      const rule = l.byAction[action]
      if (!rule) return false
      if (rule === 'all') return true
      if (rule === 'staff') return user.role !== 'Franchisee'
      return rule.includes(user.role)
    }
    case 'none':
      return false
  }
}

export { ACCESS_ACTIONS, OPS_TO_GLOBAL }
