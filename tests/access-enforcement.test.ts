// RBAC phase 4 — every server-side authorization goes through catalogue keys (modules/access/enforce.ts).
//  - parity of the data-scope rules (own franchise, Master Data level, engineer assigned-only queue) and of file
//    download access, legacy vs new engine, for every seeded user
//  - 'legacy' mode: a Super Admin grant / revoke changes nothing on the formerly hard-coded routes
//  - 'new' mode: the same grant / revoke changes access (DMS writes, security admin, penalty approval, payouts…)
import { describe, expect, it } from 'vitest'
import { ROLES } from '../src/config/constants.js'
import { CATALOG, catalogModule } from '../src/modules/access/catalog.js'
import { assignedComplaintsOnly as engineAssignedOnly, invalidateAccessCache, masterLevelOf, scopeOfRole } from '../src/modules/access/engine.js'
import { AccessSettings, AccessShadowLog } from '../src/modules/access/model.js'
import { fileAccess } from '../src/modules/files/access.js'
import { dataScopeOf, invalidateRbacCache, masterAccessOf } from '../src/modules/rbac/service.js'
import { User } from '../src/modules/users/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb({ withNetwork: false })

async function setEngine(engine: 'legacy' | 'shadow' | 'new') {
  await AccessSettings.updateOne({ _id: 'default' }, { $set: { engine } }, { upsert: true })
  invalidateAccessCache()
}
const grant = (sa: string, roleKey: string, key: string, actions: string[], reason = 'phase 4 test') =>
  api().put(`${P}/access/grants`).set(auth(sa)).send({ changes: [{ roleKey, key, actions }], reason })

// one sample stored file per file domain (entity tag), owned by somebody else, of another franchise
const FILE_ENTITIES = ['financerecord', 'payoutrecord', 'legaldocument', 'site', 'kyccase', 'franchise', 'hrmsclaim', 'worktask', 'complaint', 'category', 'broadcast', 'project',
  'chargeback', 'failedtxndispute', 'tdsdoc', 'wlastatement', 'dak', 'eodrecord', 'cbrrecord', 'cashloadingrecord', 'alfrecord', 'wlaindent', 'rproll', 'privacygrievance', 'franchiseupload', 'unknown-owner']

describe('catalogue (phase 4)', () => {
  it('has the phase-4 keys with role-list legacy rules', () => {
    for (const k of ['ops.dms-admin', 'ops.complaints-assigned', 'system.schedulers', 'system.master-columns', 'system.master-funding', 'system.all-documents', 'system.rp-roll-documents',
      'franchise.transfer-final-approval', 'franchise.network-final-approval', 'franchise.mapping-requests', 'franchise.entity-requests', 'franchise.staff-remap-requests', 'franchise.bank-account',
      'projects.crm-desk', 'projects.project-lifecycle', 'finance.payouts', 'finance.payout-rules', 'finance.payout-large-adjustment', 'finance.approval-chain', 'finance.period-lock',
      'finance.data-scopes', 'legal.pvc-policy', 'hr.expense-admin-stage', 'hr.expense-finance-stage', 'identity.admin-accounts', 'privacy.settings'])
      expect(catalogModule(k), k).toBeTruthy()
    expect(catalogModule('finance.payouts')!.actions).toEqual(['View', 'Create', 'Edit', 'Approve'])
    expect(catalogModule('comm.support-desk')!.actions).toEqual(expect.arrayContaining(['Assign', 'Export']))
    expect(new Set(CATALOG.map((m) => m.key)).size).toBe(CATALOG.length)
  })
})

describe('parity of the data-scope rules and file access (legacy vs new engine)', () => {
  it('own-franchise scope, Master Data level, assigned-only complaints: every seeded user', async () => {
    invalidateAccessCache()
    invalidateRbacCache()
    const users = await User.find({}).lean()
    const bad: string[] = []
    for (const u of users) {
      const s = { userId: u.userId, role: u.role, employeeId: u.employeeId }
      const ownNew = (await scopeOfRole(s)) === 'Own Franchise'
      if (ownNew !== (u.role === 'Franchisee')) bad.push(`${u.userId} own-franchise new=${ownNew}`)
      if (ownNew !== ((await dataScopeOf(u.role)) === 'Franchise')) bad.push(`${u.userId} scopeFilter new=${ownNew}`)
      const ma = u.role === 'Super Admin' ? 'full' : await masterAccessOf(u.role)
      if ((await masterLevelOf(s)) !== ma) bad.push(`${u.userId} master new=${await masterLevelOf(s)} legacy=${ma}`)
      if ((await engineAssignedOnly(s)) !== (u.role === 'Engineer')) bad.push(`${u.userId} assigned-only`)
    }
    expect(users.length).toBeGreaterThan(10)
    expect(bad).toEqual([])
  })

  it('file download decisions are identical in legacy and new mode', async () => {
    const users = await User.find({}).lean()
    const decisions = async () => {
      const out: string[] = []
      for (const u of users)
        for (const e of FILE_ENTITIES) {
          const v = await fileAccess({ entity: e, uploadedBy: 'USR-NOBODY', frId: 'FR-OTHER' }, { role: u.role, userId: u.userId, employeeId: u.employeeId, franchiseId: u.franchiseId })
          out.push(`${u.userId} ${e} ${v.ok}`)
        }
      return out
    }
    await setEngine('legacy')
    const legacy = await decisions()
    await setEngine('new')
    const engine = await decisions()
    await setEngine('legacy')
    expect(engine).toEqual(legacy)
    expect(legacy.filter((x) => x.endsWith('true')).length).toBeGreaterThan(50)
  })
})

describe('formerly hard-coded routes follow the Super Admin settings (new mode only)', () => {
  it('DMS writes: Sub-Admin (CRM) gets ops.dms-admin', async () => {
    const sa = (await login(EMAIL.superAdmin)).token
    const crm = (await login(EMAIL.subAdmin)).token
    expect((await api().get(`${P}/dms/template`).set(auth(crm))).body.error.code).toBe('DMS_ADMIN_ONLY')
    expect((await grant(sa, 'Sub-Admin', 'ops.dms-admin', ['Create', 'Edit', 'Delete', 'Import'])).status).toBe(200)
    // legacy: unchanged
    expect((await api().get(`${P}/dms/template`).set(auth(crm))).status).toBe(403)
    // shadow: unchanged, mismatch logged
    await setEngine('shadow')
    expect((await api().get(`${P}/dms/template`).set(auth(crm))).status).toBe(403)
    expect(await AccessShadowLog.countDocuments({ key: 'ops.dms-admin', legacy: false, engine: true })).toBeGreaterThan(0)
    // new: allowed
    await setEngine('new')
    expect((await api().get(`${P}/dms/template`).set(auth(crm))).status).toBe(200)
    const opts = await api().get(`${P}/dms/options`).set(auth(crm))
    if (opts.status === 200) expect(opts.body.canEdit).toBe(true)
    await setEngine('legacy')
  })

  it('security admin: revoking Admin identity.audit / identity.devices closes those routes', async () => {
    const sa = (await login(EMAIL.superAdmin)).token
    const admin = (await login(EMAIL.admin)).token
    expect((await api().get(`${P}/audit`).set(auth(admin))).status).toBe(200)
    expect((await grant(sa, 'Admin', 'identity.audit', [])).status).toBe(200)
    expect((await grant(sa, 'Admin', 'identity.devices', ['View'])).status).toBe(200)
    expect((await api().get(`${P}/audit`).set(auth(admin))).status).toBe(200) // legacy mode
    await setEngine('new')
    const r = await api().get(`${P}/audit`).set(auth(admin))
    expect(r.status).toBe(403)
    expect(r.body.error.details).toMatchObject({ key: 'identity.audit', action: 'View' })
    expect((await api().get(`${P}/security/devices`).set(auth(admin))).status).toBe(200)
    expect((await api().post(`${P}/security/devices/DEV-NOPE/approve`).set(auth(admin)).send({})).status).toBe(403)
    // the Super Admin always passes
    expect((await api().get(`${P}/audit`).set(auth(sa))).status).toBe(200)
    await setEngine('legacy')
    expect((await api().get(`${P}/audit`).set(auth(admin))).status).toBe(200)
  })

  it('a custom role with Penalty · Approve can decide penalties', async () => {
    const sa = (await login(EMAIL.superAdmin)).token
    const legal = (await login(EMAIL.legal)).token
    const body = { ids: ['PEN-NOPE'], decision: 'Approved' }
    expect((await api().post(`${P}/non-txn/penalties/decision`).set(auth(legal)).send(body)).status).toBe(403)
    const c = await api().post(`${P}/access/roles`).set(auth(sa)).send({ name: 'Penalty Approver', reason: 'Legal signs penalties' })
    expect(c.status).toBe(201)
    expect((await grant(sa, 'custom:penalty-approver', 'ops.penalty', ['View', 'Approve'])).status).toBe(200)
    expect((await api().put(`${P}/access/users/USR-005/roles`).set(auth(sa)).send({ roles: ['custom:penalty-approver'], reason: 'Assign penalty approver' })).status).toBe(200)
    expect((await api().post(`${P}/non-txn/penalties/decision`).set(auth(legal)).send(body)).status).toBe(403) // legacy
    await setEngine('new')
    expect((await api().post(`${P}/non-txn/penalties/decision`).set(auth(legal)).send(body)).status).not.toBe(403)
    await setEngine('legacy')
  })

  it('schedulers, payouts, Master Data columns and own-franchise scope follow grants in new mode', async () => {
    const sa = (await login(EMAIL.superAdmin)).token
    const fin = (await login(EMAIL.finance)).token
    const ops = (await login(EMAIL.ops)).token
    // Finance Team: payouts view yes; take it away
    expect((await api().get(`${P}/payout/batches`).set(auth(fin))).status).not.toBe(403)
    expect((await grant(sa, 'Finance Team', 'finance.payouts', ['Create', 'Edit', 'Approve'])).status).toBe(200)
    // Operations Team: give the mail scheduler
    expect((await api().post(`${P}/mail/run-scheduler`).set(auth(ops))).status).toBe(403)
    expect((await grant(sa, 'Operations Team', 'system.schedulers', ['Control'])).status).toBe(200)
    expect((await api().post(`${P}/mail/run-scheduler`).set(auth(ops))).status).toBe(403) // legacy
    await setEngine('new')
    expect((await api().get(`${P}/payout/batches`).set(auth(fin))).status).toBe(403)
    expect((await api().post(`${P}/mail/run-scheduler`).set(auth(ops))).status).not.toBe(403)
    // data scope from the role: Operations Team set to Own Franchise → staff-only routes closed (blockFranchisee)
    expect((await api().patch(`${P}/access/roles/Operations%20Team`).set(auth(sa)).send({ dataScope: 'Own Franchise', reason: 'scope test' })).status).toBe(200)
    expect((await api().get(`${P}/audit`).set(auth((await login(EMAIL.ops)).token))).body.error.code).toBe('FRANCHISEE_SELF_SERVICE_ONLY')
    expect((await api().patch(`${P}/access/roles/Operations%20Team`).set(auth(sa)).send({ dataScope: 'Company', reason: 'scope back' })).status).toBe(200)
    await setEngine('legacy')
    expect((await api().get(`${P}/payout/batches`).set(auth(fin))).status).not.toBe(403)
  })
})

describe('legacy mode = the old rules', () => {
  it('role-list routes answer exactly as before for every login role', async () => {
    await setEngine('legacy')
    // Super Admin only / Super Admin + Admin routes, one representative user per role
    const seen = new Set<string>()
    for (const email of Object.values(EMAIL)) {
      const u = (await User.findOne({ email }).lean())!
      if (seen.has(u.role)) continue
      const t = await login(email).then((x) => x.token, () => null) // some demo users must change the password first
      if (!t) continue
      seen.add(u.role)
      const isAdmin = u.role === 'Super Admin' || u.role === 'Admin'
      const mail = await api().post(`${P}/mail/run-scheduler`).set(auth(t))
      expect(mail.status === 403, `${u.role} mail scheduler`).toBe(!isAdmin)
      const priv = await api().patch(`${P}/privacy/settings`).set(auth(t)).send({})
      expect(priv.status === 403, `${u.role} privacy settings`).toBe(!isAdmin)
    }
    expect(seen.size).toBeGreaterThan(6)
    expect(ROLES.length).toBe(12)
  })
})
