import { describe, expect, it } from 'vitest'
import { ModuleRight, RoleDef } from '../src/modules/rbac/model.js'
import { defaultModuleRights, DEFAULT_ACTIONS, MASTER_ACCESS } from '../src/modules/rbac/defaults.js'
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()
const upSite = async () => (await Site.findOne({ frId: 'FR-UP-00305' }).sort({ siteId: 1 }).lean())!.siteId
const otherSite = async () => (await Site.findOne({ frId: { $ne: 'FR-UP-00305' } }).lean())!.siteId

const NEW_SITE = {
  siteId: 'SITE-UP-9001', atmId: 'DXUP99001', frId: 'FR-UP-00305', projectType: 'HPY', plan: 'Gold', siteType: 'FFM', machineType: 'NCR',
  location: 'Main Road, Lucknow', address: 'Shop 1, MG Road, Lucknow', state: 'Uttar Pradesh', district: 'Lucknow', pin: '226001',
}

describe('seeded matrix equals frontend defaults', () => {
  it('roles + module rights', async () => {
    const roles = await RoleDef.find().lean()
    expect(roles).toHaveLength(12)
    for (const r of roles) {
      expect(r.actions).toEqual(DEFAULT_ACTIONS[r.role])
      expect(r.masterAccess).toBe(MASTER_ACCESS[r.role])
    }
    const rights = defaultModuleRights()
    const legalTeam = await ModuleRight.findOne({ module: 'Legal', role: 'Legal Team' }).lean()
    expect(legalTeam!.actions).toEqual(rights.Legal['Legal Team'])
    expect(await ModuleRight.countDocuments()).toBe(12 * 12)
  })
})

describe('RBAC denies', () => {
  it('Engineer cannot create a site record (Master Data hidden)', async () => {
    const s = await login(EMAIL.engineer)
    const r = await api().post(`${P}/sites`).set(auth(s.token)).send(NEW_SITE)
    expect(r.status).toBe(403)
    expect(r.body.error.code).toBe('MASTER_DATA_HIDDEN')
  })
  it('Operations cannot read Master Data', async () => {
    const s = await login(EMAIL.ops)
    const r = await api().get(`${P}/sites`).set(auth(s.token))
    expect(r.status).toBe(403)
    expect(r.body.error.code).toBe('MASTER_DATA_HIDDEN')
  })
  it('Operations cannot open security admin or audit', async () => {
    const s = await login(EMAIL.ops)
    expect((await api().get(`${P}/security/settings`).set(auth(s.token))).status).toBe(403)
    expect((await api().get(`${P}/audit`).set(auth(s.token))).status).toBe(403)
    expect((await api().get(`${P}/rbac/roles`).set(auth(s.token))).status).toBe(403)
  })
  it('MIS can view franchises but cannot create one', async () => {
    const s = await login(EMAIL.mis)
    expect((await api().get(`${P}/franchises?limit=5`).set(auth(s.token))).status).toBe(200)
    const r = await api().post(`${P}/franchises`).set(auth(s.token)).send({ name: 'X Co', tier: 'Franchise', state: 'Delhi', city: 'New Delhi', parent: { kind: 'Company' } })
    expect(r.status).toBe(403)
  })
  it('unauthenticated requests are rejected', async () => {
    const r = await api().get(`${P}/franchises`)
    expect(r.status).toBe(401)
    expect(r.body.error.code).toBe('UNAUTHENTICATED')
  })
})

describe('Master Data parts (field projection)', () => {
  it('finance sees the account part, not legal; legal sees legal, not account', async () => {
    const fin = await login(EMAIL.finance)
    const a = await api().get(`${P}/sites/${await upSite()}`).set(auth(fin.token))
    expect(a.status).toBe(200)
    expect(a.body.access).toBe('finance')
    expect(a.body.site.legal).toBeUndefined()
    expect('payout' in a.body.site).toBe(true)
    const leg = await login(EMAIL.legal)
    const b = await api().get(`${P}/sites/${await upSite()}`).set(auth(leg.token))
    expect(b.body.site.legal).toBeDefined()
    expect(b.body.site.account).toBeUndefined()
    expect(b.body.site.payout).toBeUndefined()
  })
  it('finance cannot edit legal tracking; legal cannot edit accounts; overview is full-only', async () => {
    const fin = await login(EMAIL.finance)
    expect((await api().patch(`${P}/sites/${await upSite()}/legal/LOI`).set(auth(fin.token)).send({ upload: 'Uploaded' })).status).toBe(403)
    expect((await api().get(`${P}/sites/overview`).set(auth(fin.token))).status).toBe(403)
    const leg = await login(EMAIL.legal)
    expect((await api().put(`${P}/sites/${await upSite()}/account`).set(auth(leg.token)).send({ type: 'WLA', bank: 'HDFC Bank', holder: 'X', accountNo: '123456789012', ifsc: 'HDFC0001234', branch: 'Main' })).status).toBe(403)
  })
  it('Project Head creates a site; ATM ID must be unique', async () => {
    const ph = await login(EMAIL.projectHead)
    const r = await api().post(`${P}/sites`).set(auth(ph.token)).send(NEW_SITE)
    expect(r.status).toBe(201)
    const dup = await api().post(`${P}/sites`).set(auth(ph.token)).send({ ...NEW_SITE, siteId: 'SITE-UP-9002' })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('ATM_ID_TAKEN')
  })
})

describe('Franchisee data scope', () => {
  it('sees only its own franchise and sites; staff routes are blocked', async () => {
    const fr = await login(EMAIL.franchisee)
    const mine = await api().get(`${P}/my/franchise`).set(auth(fr.token))
    expect(mine.body.frId).toBe('FR-UP-00305')
    const sites = await api().get(`${P}/my/sites?limit=100`).set(auth(fr.token))
    expect(sites.status).toBe(200)
    expect(sites.body.total).toBeGreaterThan(0)
    expect(sites.body.items.every((s: any) => s.frId === 'FR-UP-00305')).toBe(true)
    expect(sites.body.items[0].account).toBeUndefined()
    const other = await api().get(`${P}/my/sites/${await otherSite()}`).set(auth(fr.token))
    expect(other.status).toBe(404)
    expect((await api().get(`${P}/franchises`).set(auth(fr.token))).status).toBe(403)
    expect((await api().get(`${P}/sites`).set(auth(fr.token))).status).toBe(403)
  })
})

describe('matrix admin', () => {
  // RBAC phase 1 (intentional change): only the Super Admin (or a user granted Access Control › Manage permissions)
  // edits permissions; Admin keeps read access. Was: "Admin edits a module right".
  it('Super Admin edits a module right (audited) and it takes effect; Admin is refused', async () => {
    const sa = await login(EMAIL.superAdmin)
    const admin = await login(EMAIL.admin)
    const mis = await login(EMAIL.mis)
    expect((await api().put(`${P}/rbac/module-rights/Franchise/MIS Team`).set(auth(admin.token)).send({ actions: [] })).status).toBe(403)
    expect((await api().get(`${P}/rbac/module-rights`).set(auth(admin.token))).status).toBe(200)
    const r = await api().put(`${P}/rbac/module-rights/Franchise/MIS Team`).set(auth(sa.token)).send({ actions: [] })
    expect(r.status).toBe(200)
    expect((await api().get(`${P}/franchises`).set(auth(mis.token))).status).toBe(403)
    const audit = await api().get(`${P}/audit?entity=ModuleRights`).set(auth(admin.token))
    expect(audit.body.items[0].diff[0]).toMatchObject({ path: 'actions' })
    expect((await api().put(`${P}/rbac/roles/Super Admin/actions`).set(auth(sa.token)).send({ actions: ['View'] })).status).toBe(400)
  })
})
