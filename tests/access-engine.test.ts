// RBAC phase 2 — catalogue coverage, insert-only migration, parity with the legacy checks, versions + rollback,
// custom roles + overrides + expiry, /access/me, ACCESS_ENGINE flag (legacy / shadow / new).
import mongoose from 'mongoose'
import { describe, expect, it } from 'vitest'
import { ACTIONS, APP_MODULES, ROLES } from '../src/config/constants.js'
import { CATALOG, INSTALL_KEY_FOR, LEGACY_MODULE_KEY, LEGACY_OPS_KEY, catalogModule, type AccessAction } from '../src/modules/access/catalog.js'
import { can, invalidateAccessCache } from '../src/modules/access/engine.js'
import { legacyCan } from '../src/modules/access/legacy.js'
import { AccessGrant, AccessShadowLog, AccessUser, AccessVersion } from '../src/modules/access/model.js'
import { ensureAccessModel } from '../src/modules/access/store.js'
import { installCan, INSTALL_ACTIONS } from '../src/modules/projects/roles.js'
import { OPS_ACTIONS, OPS_MODULES, PROJECT_FUNCTIONAL_ROLES } from '../src/modules/rbac/defaults.js'
import { canIn, invalidateRbacCache } from '../src/modules/rbac/service.js'
import { opsAllowed } from '../src/modules/opsperm/service.js'
import { User } from '../src/modules/users/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb({ withNetwork: false })

const LEGACY_COLLECTIONS = ['roles', 'module_rights', 'ops_permissions', 'project_settings']
async function legacyDump() {
  const db = mongoose.connection.db!
  const out: Record<string, unknown[]> = {}
  for (const c of LEGACY_COLLECTIONS) out[c] = await db.collection(c).find({}).sort({ _id: 1 }).toArray()
  return JSON.stringify(out)
}

/** Every seeded user × every catalogue key × action: new engine === legacy. Returns mismatches. */
async function parity() {
  invalidateAccessCache()
  invalidateRbacCache()
  const users = await User.find({}).lean()
  const bad: string[] = []
  let checks = 0
  for (const u of users) {
    const subj = { userId: u.userId, role: u.role, employeeId: u.employeeId }
    for (const m of CATALOG)
      for (const a of m.actions) {
        checks++
        const [n, l] = [await can(subj, m.key, a), await legacyCan(subj, m.key, a)]
        if (n !== l) bad.push(`${u.userId} ${u.role} ${m.key} ${a}: new=${n} legacy=${l}`)
      }
  }
  return { bad, checks }
}

// Every page of the v2 sidebar (v2/src/shell/nav.ts + module nav) must be covered by a catalogue module.
const V2_PAGES = [
  '/', '/my-work', '/notifications', '/email', '/work-management/broadcast', '/governance/push-notifications', '/setup/email-templates', '/tasks', '/tasks/command-center',
  '/work-management/workflow-tasks', '/mobile', '/reports', '/operations/mis', '/operations/ai-overview', '/master-data/sites', '/projects/installation', '/franchise/apna-app',
  '/governance/atm-audit-trail', '/projects/site-closure', '/franchise', '/onboarding/applications', '/kyc', '/operations/franchise-uploads', '/franchise/transfers', '/franchise/exits',
  '/cbr', '/operations/wla-indent', '/operations/eod', '/operations/eod/monthly', '/operations/eod/crm', '/operations/cash-loading', '/operations/bm-cash-forecast', '/operations/alf-forecast',
  '/operations/alf', '/operations/txn-data', '/operations/wla-statement', '/operations/tds', '/operations/rp-rolls', '/operations/hamp-report', '/operations/calling', '/operations/non-txn',
  '/operations/dms', '/operations/complaints', '/operations/reconciliation/failed-txns', '/operations/reconciliation/charge-back', '/operations/daak', '/finance/sd', '/finance/clf',
  '/finance/gst', '/finance/account-management', '/finance/payouts', '/finance/tds-compliance', '/finance/hr-payments', '/finance/overage-payments', '/finance/icici-sr', '/operations/site-expenses',
  '/legal', '/legal/fm-checks', '/legal/other-documents', '/legal/pvc', '/onboarding/users', '/hrms/attendance', '/hrms/leave', '/hrms/expenses', '/governance/users-access', '/governance/roles',
  '/governance/devices', '/governance/live-sessions', '/governance/login-history', '/governance/alerts', '/governance/security-audit', '/governance/privacy', '/governance/privacy/consent',
  '/governance/privacy/retention', '/governance/privacy/vendors', '/governance/privacy/my', '/governance/privacy/grievances', '/governance/privacy/breaches', '/governance/privacy/rights',
  '/master-data/overview', '/setup', '/operations/masters', '/governance/security-admin', '/governance/backup', '/finance/company-settings', '/operations/permissions',
]

describe('catalogue', () => {
  it('covers every legacy module, Operations module, installation step and v2 sidebar page', async () => {
    for (const m of APP_MODULES) expect(CATALOG.some((c) => c.legacy.kind === 'module' && c.legacy.module === m), m).toBe(true)
    for (const m of OPS_MODULES) expect(CATALOG.some((c) => c.legacy.kind === 'ops' && c.legacy.module === m), m).toBe(true)
    for (const a of INSTALL_ACTIONS) expect(catalogModule(INSTALL_KEY_FOR[a].key)?.actions).toContain(INSTALL_KEY_FOR[a].action)
    for (const k of [...Object.values(LEGACY_MODULE_KEY), ...Object.values(LEGACY_OPS_KEY)]) expect(catalogModule(k), k).toBeTruthy()
    const paths = new Set(CATALOG.flatMap((m) => m.paths ?? []))
    for (const p of V2_PAGES) expect(paths.has(p), p).toBe(true)
    expect(new Set(CATALOG.map((m) => m.key)).size).toBe(CATALOG.length)
    const sa = await login(EMAIL.superAdmin)
    const r = await api().get(`${P}/access/catalog`).set(auth(sa.token))
    expect(r.status).toBe(200)
    expect(r.body.sections.map((s: { label: string }) => s.label)).toEqual(['Communication Hub', 'Franchise Network', 'Projects', 'Operations', 'Finance & Accounts', 'Legal & Compliance', 'MIS & Reports', 'HR Management', 'Identity & Access', 'System Configuration', 'Data Privacy'])
    expect(r.body.size.modules).toBe(CATALOG.length)
  })
})

describe('migration', () => {
  it('built on seed, insert-only, idempotent; legacy collections untouched; edited grants never overwritten', async () => {
    expect(await AccessVersion.countDocuments({ kind: 'migration' })).toBe(1)
    const before = await legacyDump()
    const grantCount = await AccessGrant.countDocuments()
    expect(grantCount).toBeGreaterThan(CATALOG.length * ROLES.length - 1)
    // the 12 login roles + 5 Operations roles + 3 functional roles
    const roles = await api().get(`${P}/access/roles`).set(auth((await login(EMAIL.superAdmin)).token))
    expect(roles.body.items.filter((r: { system: boolean }) => r.system)).toHaveLength(ROLES.length + 5 + PROJECT_FUNCTIONAL_ROLES.length)
    // explicit Operations mappings + functional roles migrated per user
    const deepak = await AccessUser.findOne({ userId: 'USR-008' }).lean() // MIS Team, EMP-004 → Operations Executive
    expect(deepak).toMatchObject({ roles: ['ops:Operations Executive'], replaceLoginRole: ['ops'] })
    const arjun = await AccessUser.findOne({ userId: 'USR-007' }).lean() // EMP-010 → Project Executive + Onboarding Executive
    expect(arjun!.roles).toEqual(expect.arrayContaining(['project:Project Executive', 'project:Onboarding Executive']))
    // a grant edited later is not overwritten by another run
    const orig = (await AccessGrant.findOne({ roleKey: 'MIS Team', key: 'comm.email' }).lean())!.actions
    await AccessGrant.updateOne({ roleKey: 'MIS Team', key: 'comm.email' }, { $set: { actions: ['View'] } })
    const r = await ensureAccessModel()
    expect(r).toMatchObject({ roles: 0, grants: 0, users: 0 })
    expect((await AccessGrant.findOne({ roleKey: 'MIS Team', key: 'comm.email' }).lean())!.actions).toEqual(['View'])
    // a missing pair (e.g. a catalogue key added in a release) is inserted on the next run
    await AccessGrant.deleteOne({ roleKey: 'Engineer', key: 'ops.calling' })
    expect((await ensureAccessModel()).grants).toBe(1)
    expect(await AccessGrant.countDocuments()).toBe(grantCount)
    expect(await legacyDump()).toBe(before)
    // restore the edited cell for the parity test below
    await AccessGrant.updateOne({ roleKey: 'MIS Team', key: 'comm.email' }, { $set: { actions: orig } })
  })
})

describe('parity with the legacy checks', () => {
  it('every seeded user × every catalogue key × action matches', async () => {
    const { bad, checks } = await parity()
    expect(checks).toBeGreaterThan(10_000)
    expect(bad).toEqual([])
  })

  it('direct legacy functions agree too (module rights, Operations matrix, installation roles)', async () => {
    const users = await User.find({}).lean()
    for (const u of users) {
      const subj = { userId: u.userId, role: u.role, employeeId: u.employeeId }
      for (const m of APP_MODULES) for (const a of ACTIONS) expect(await can(subj, LEGACY_MODULE_KEY[m], a), `${u.userId} ${m} ${a}`).toBe(await canIn(m, a, u.role))
      for (const m of OPS_MODULES) for (const a of OPS_ACTIONS) expect(await can(subj, LEGACY_OPS_KEY[m], a as AccessAction), `${u.userId} ${m} ${a}`).toBe(await opsAllowed(subj, m, a))
      for (const a of INSTALL_ACTIONS) expect(await can(subj, INSTALL_KEY_FOR[a].key, INSTALL_KEY_FOR[a].action), `${u.userId} install ${a}`).toBe(await installCan(subj, a))
    }
  })

  it('stays in parity after legacy edits (synced into the new model) incl. overrides, mappings and the ceiling', async () => {
    const sa = (await login(EMAIL.superAdmin)).token
    expect((await api().put(`${P}/rbac/module-rights/Finance/MIS%20Team`).set(auth(sa)).send({ actions: ['View'] })).status).toBe(200)
    expect((await api().put(`${P}/rbac/roles/Sub-Admin/actions`).set(auth(sa)).send({ actions: ['View', 'Create', 'Assign', 'Export'] })).status).toBe(200)
    expect((await api().put(`${P}/ops-permissions/matrix/Calling/Finance%20Executive`).set(auth(sa)).send({ actions: ['View', 'Create'] })).status).toBe(200)
    expect((await api().post(`${P}/ops-permissions/overrides`).set(auth(sa)).send({ employeeId: 'EMP-003', module: 'Forecasting', action: 'Analyze', effect: 'Grant', reason: 'Covering Finance' })).status).toBe(201)
    expect((await api().post(`${P}/ops-permissions/overrides`).set(auth(sa)).send({ employeeId: 'EMP-004', module: 'CBR', action: 'View', effect: 'Revoke', reason: 'Not on CBR' })).status).toBe(201)
    expect((await api().put(`${P}/ops-permissions/user-roles/EMP-013`).set(auth(sa)).send({ roles: ['CRM Executive'] })).status).toBe(200)
    expect((await api().put(`${P}/installations/rules/roles/EMP-003`).set(auth(sa)).send({ roles: ['CRM Executive'] })).status).toBe(200)
    expect((await api().patch(`${P}/rbac/roles/Legal%20Team`).set(auth(sa)).send({ masterAccess: 'none' })).status).toBe(200)
    expect(await AccessVersion.countDocuments({ kind: 'sync' })).toBeGreaterThanOrEqual(5)
    const { bad } = await parity()
    expect(bad).toEqual([])
  })
})

describe('versions + rollback', () => {
  it('a grid save creates a version with a diff; rollback restores it', async () => {
    const sa = (await login(EMAIL.superAdmin)).token
    const before = (await AccessGrant.findOne({ roleKey: 'Legal Team', key: 'legal.pvc' }).lean())!.actions
    const v0 = (await AccessVersion.findOne().sort({ version: -1 }).lean())!.version
    expect((await api().put(`${P}/access/grants`).set(auth(sa)).send({ changes: [{ roleKey: 'Legal Team', key: 'legal.pvc', actions: ['View'] }] })).status).toBe(400) // reason required
    const r = await api().put(`${P}/access/grants`).set(auth(sa)).send({ changes: [{ roleKey: 'Legal Team', key: 'legal.pvc', actions: ['View'] }], reason: 'PVC read-only for Legal' })
    expect(r.status).toBe(200)
    expect(r.body.version).toBe(v0 + 1)
    const list = await api().get(`${P}/access/versions`).set(auth(sa))
    expect(list.body.items[0]).toMatchObject({ version: v0 + 1, kind: 'grants', reason: 'PVC read-only for Legal', by: { userId: 'USR-001' } })
    expect(list.body.items[0].changes).toEqual([{ type: 'grant', ref: 'Legal Team · legal.pvc', before, after: ['View'] }])
    const rb = await api().post(`${P}/access/versions/${v0}/rollback`).set(auth(sa)).send({ reason: 'Undo the PVC change' })
    expect(rb.status).toBe(200)
    expect(rb.body.restored).toBe(v0)
    expect((await AccessGrant.findOne({ roleKey: 'Legal Team', key: 'legal.pvc' }).lean())!.actions).toEqual(before)
    expect((await AccessVersion.findOne({ version: rb.body.version }).lean())).toMatchObject({ kind: 'rollback', rolledBackTo: v0 })
  })
})

describe('custom role + override + expiry + engine flag', () => {
  it('a custom role works only in "new" mode; shadow logs the mismatch; overrides expire', async () => {
    const sa = (await login(EMAIL.superAdmin)).token
    const legal = await login(EMAIL.legal) // USR-005 Legal Team: no Operations access today
    expect((await api().get(`${P}/calling`).set(auth(legal.token))).status).toBe(403)
    const c = await api().post(`${P}/access/roles`).set(auth(sa)).send({ name: 'Calling Desk', department: 'Operations', parentRole: 'ops:Admin', level: 4, dataScope: 'Company', copyFrom: 'ops:CRM Executive', reason: 'Legal helps on calls' })
    expect(c.status).toBe(201)
    expect(c.body.role.key).toBe('custom:calling-desk')
    expect((await AccessGrant.findOne({ roleKey: 'custom:calling-desk', key: 'ops.calling' }).lean())!.actions).toEqual(expect.arrayContaining(['View', 'Create']))
    expect((await api().put(`${P}/access/users/USR-005/roles`).set(auth(sa)).send({ roles: ['custom:calling-desk'], reason: 'Assigned to the calling desk' })).status).toBe(200)
    // legacy mode (default): unchanged
    expect((await api().get(`${P}/calling`).set(auth(legal.token))).status).toBe(403)
    // shadow: still legacy, mismatch logged
    expect((await api().put(`${P}/access/settings`).set(auth(sa)).send({ engine: 'shadow', reason: 'Dry run' })).status).toBe(200)
    expect((await api().get(`${P}/calling`).set(auth(legal.token))).status).toBe(403)
    expect(await AccessShadowLog.countDocuments({ userId: 'USR-005', key: 'ops.calling', legacy: false, engine: true })).toBeGreaterThan(0)
    // new: the engine decides
    expect((await api().put(`${P}/access/settings`).set(auth(sa)).send({ engine: 'new', reason: 'Go live' })).status).toBe(200)
    expect((await api().get(`${P}/calling`).set(auth(legal.token))).status).toBe(200)
    // a Revoke override with an expiry wins until it expires
    const o = await api().post(`${P}/access/users/USR-005/overrides`).set(auth(sa)).send({ key: 'ops.calling', action: 'View', effect: 'Revoke', reason: 'Pause for a day', expiresAt: new Date(Date.now() + 86_400_000).toISOString() })
    expect(o.status).toBe(201)
    expect((await api().get(`${P}/calling`).set(auth(legal.token))).status).toBe(403)
    await AccessUser.updateOne({ userId: 'USR-005', 'overrides.id': o.body.override.id }, { $set: { 'overrides.$.expiresAt': new Date(Date.now() - 1000) } })
    invalidateAccessCache()
    expect((await api().get(`${P}/calling`).set(auth(legal.token))).status).toBe(200)
    // deactivating the custom role removes its effect
    expect((await api().post(`${P}/access/roles/custom:calling-desk/deactivate`).set(auth(sa)).send({ reason: 'Desk closed' })).status).toBe(200)
    expect((await api().get(`${P}/calling`).set(auth(legal.token))).status).toBe(403)
    expect((await api().post(`${P}/access/roles/Admin/deactivate`).set(auth(sa)).send({ reason: 'not allowed' })).body.error.code).toBe('SYSTEM_ROLE')
    // back to legacy for the rest of the file
    expect((await api().put(`${P}/access/settings`).set(auth(sa)).send({ engine: 'legacy', reason: 'Back' })).status).toBe(200)
  })

  it('hierarchy: parent must exist and cycles are refused', async () => {
    const sa = (await login(EMAIL.superAdmin)).token
    await api().post(`${P}/access/roles`).set(auth(sa)).send({ name: 'Zone Lead', reason: 'New zone lead role' })
    await api().post(`${P}/access/roles`).set(auth(sa)).send({ name: 'Zone Member', parentRole: 'custom:zone-lead', reason: 'Zone member' })
    expect((await api().patch(`${P}/access/roles/custom:zone-lead`).set(auth(sa)).send({ parentRole: 'custom:zone-member', reason: 'loop' })).body.error.code).toBe('PARENT_CYCLE')
    expect((await api().patch(`${P}/access/roles/custom:zone-lead`).set(auth(sa)).send({ parentRole: 'nope', reason: 'bad' })).body.error.code).toBe('PARENT_NOT_FOUND')
    const cp = await api().post(`${P}/access/roles/Finance%20Team/copy`).set(auth(sa)).send({ name: 'Finance Viewer', reason: 'Copy' })
    expect(cp.status).toBe(201)
    expect((await AccessGrant.findOne({ roleKey: 'custom:finance-viewer', key: 'finance.sd' }).lean())!.actions).toEqual((await AccessGrant.findOne({ roleKey: 'Finance Team', key: 'finance.sd' }).lean())!.actions)
  })
})

describe('/access/me', () => {
  it('returns effective permissions and pages per user', async () => {
    const fr = await api().get(`${P}/access/me`).set(auth((await login(EMAIL.franchisee)).token))
    expect(fr.status).toBe(200)
    expect(fr.body.keys['ops.cbr']).toEqual(expect.arrayContaining(['Create', 'Submit', 'View Own', 'View']))
    expect(fr.body.keys['finance.sd']).toBeUndefined()
    expect(fr.body.canManagePermissions).toBe(false)
    const sa = await api().get(`${P}/access/me`).set(auth((await login(EMAIL.superAdmin)).token))
    expect(sa.body.isSuperAdmin).toBe(true)
    expect(Object.keys(sa.body.keys)).toHaveLength(CATALOG.length)
    expect(sa.body.keys['identity.manage-permissions']).toEqual(['Control'])
    const adm = await api().get(`${P}/access/me`).set(auth((await login(EMAIL.admin)).token))
    expect(adm.body.keys['identity.manage-permissions']).toBeUndefined()
    expect(adm.body.pages).toContain('/governance/roles')
    const mis = await api().get(`${P}/access/me`).set(auth((await login(EMAIL.mis)).token))
    expect(mis.body.roles).toEqual(['MIS Team', 'ops:Operations Executive'])
    expect(mis.body.pages).not.toContain('/governance/roles')
    // preview ("view as") is for readers only
    expect((await api().get(`${P}/access/preview/USR-008`).set(auth((await login(EMAIL.admin)).token))).body.pages).toEqual(mis.body.pages)
    expect((await api().get(`${P}/access/preview/USR-005`).set(auth((await login(EMAIL.mis)).token))).status).toBe(403)
  })
})
