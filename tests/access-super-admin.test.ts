// RBAC phase 1 — single protected Super Admin: uniqueness, protection, permission-admin gate, OTP transfer.
import { describe, expect, it } from 'vitest'
import { invalidateAccessCache } from '../src/modules/access/engine.js'
import { enforceSingleSuperAdmin } from '../src/modules/access/superAdmin.js'
import { AuditLog } from '../src/modules/audit/model.js'
import { Device } from '../src/modules/security/model.js'
import { User } from '../src/modules/users/model.js'
import { hashPassword } from '../src/modules/users/password.js'
import { DEMO_DEVICE_ID, DEMO_PASSWORD, EMAIL, P, api, auth, login, startLogin, useSeededDb } from './helpers.js'

useSeededDb({ withNetwork: false })

describe('exactly one Super Admin', () => {
  it('the seeded Super Admin is the only one and is visible to everyone', async () => {
    expect(await User.countDocuments({ role: 'Super Admin' })).toBe(1)
    const mis = await login(EMAIL.mis)
    const r = await api().get(`${P}/access/super-admin`).set(auth(mis.token))
    expect(r.status).toBe(200)
    expect(r.body.superAdmin).toMatchObject({ userId: 'USR-001', email: 'admin@dexterindia.com' })
  })

  it('nobody can create a second Super Admin or promote someone to it', async () => {
    const sa = await login(EMAIL.superAdmin)
    const c = await api().post(`${P}/users`).set(auth(sa.token)).send({ name: 'Second Boss', email: 'boss2@dexterindia.in', mobile: '9811100071', role: 'Super Admin' })
    expect(c.status).toBe(403)
    expect(c.body.error.code).toBe('SUPER_ADMIN_UNIQUE')
    const p = await api().patch(`${P}/users/USR-002`).set(auth(sa.token)).send({ role: 'Super Admin' })
    expect(p.status).toBe(403)
    expect(p.body.error.code).toBe('SUPER_ADMIN_UNIQUE')
    expect(await User.countDocuments({ role: 'Super Admin' })).toBe(1)
  })

  it('the Super Admin cannot be demoted, disabled, blocked, exited, device-blocked or locked out', async () => {
    const sa = await login(EMAIL.superAdmin)
    const admin = await login(EMAIL.admin)
    expect((await api().patch(`${P}/users/USR-001`).set(auth(admin.token)).send({ role: 'Admin' })).status).toBe(403)
    expect((await api().patch(`${P}/users/USR-001`).set(auth(sa.token)).send({ role: 'Admin' })).body.error.code).toBe('SELF_ROLE_CHANGE')
    expect((await api().post(`${P}/users/USR-001/disable`).set(auth(admin.token)).send({ reason: 'x' })).status).toBe(403)
    expect((await api().post(`${P}/users/USR-001/block`).set(auth(admin.token)).send({ reason: 'policy test' })).status).toBe(403)
    // employee exit would disable the linked login
    const exit = await api().post(`${P}/employees/EMP-001/exit`).set(auth(sa.token)).send({ replacementId: 'EMP-002', reason: 'Leaving the company' })
    expect(exit.status).toBe(403)
    expect(exit.body.error.code).toBe('SUPER_ADMIN_PROTECTED')
    expect((await User.findOne({ userId: 'USR-001' }).lean())!.status).toBe('Active')
    // device block
    const dev = await Device.findOne({ userId: 'USR-001' }).lean()
    const d = await api().post(`${P}/security/devices/${dev!.deviceId}/deactivate`).set(auth(admin.token)).send({ note: 'test' })
    expect(d.status).toBe(403)
    expect(d.body.error.code).toBe('SUPER_ADMIN_PROTECTED')
    // failed-login lockout never locks the Super Admin (attempts still count → CAPTCHA)
    for (let i = 0; i < 6; i++) {
      const c = await api().get(`${P}/auth/captcha`)
      await startLogin(EMAIL.superAdmin, { password: 'Wrong@pass1234', extra: { captchaId: c.body.captchaId, captchaAnswer: c.body.devAnswer } })
    }
    const u = await User.findOne({ userId: 'USR-001' }).lean()
    expect(u!.status).toBe('Active')
    expect(u!.failedAttempts).toBeGreaterThanOrEqual(5)
    await User.updateOne({ userId: 'USR-001' }, { failedAttempts: 0 })
  })
})

describe('only the Super Admin (or a granted user) manages permissions', () => {
  it('Admin can read but not edit; a granted Admin can edit but not escalate', async () => {
    const sa = await login(EMAIL.superAdmin)
    let admin = await login(EMAIL.admin)
    expect((await api().get(`${P}/access/roles`).set(auth(admin.token))).status).toBe(200)
    const denied = await api().put(`${P}/access/grants`).set(auth(admin.token)).send({ changes: [{ roleKey: 'MIS Team', key: 'mis.reports', actions: ['View'] }], reason: 'try' })
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe('PERMISSION_ADMIN_REQUIRED')
    expect((await api().put(`${P}/ops-permissions/matrix/CBR/Franchise`).set(auth(admin.token)).send({ actions: ['View Own'] })).status).toBe(403)
    expect((await api().put(`${P}/users/USR-003`).set(auth(admin.token)).send({})).status).toBe(404) // (no PUT route; sanity)
    // role change of another user is permission management now
    const rc = await api().patch(`${P}/users/USR-008`).set(auth(admin.token)).send({ role: 'Operations Team' })
    expect(rc.status).toBe(403)
    expect(rc.body.error.code).toBe('PERMISSION_ADMIN_REQUIRED')
    // Super Admin grants "Manage permissions" to Meera (Admin)
    const g = await api().post(`${P}/access/users/USR-002/overrides`).set(auth(sa.token)).send({ key: 'identity.manage-permissions', action: 'Control', effect: 'Grant', reason: 'Delegated access admin' })
    expect(g.status).toBe(201)
    invalidateAccessCache()
    admin = await login(EMAIL.admin)
    const me = await api().get(`${P}/access/me`).set(auth(admin.token))
    expect(me.body.canManagePermissions).toBe(true)
    expect(me.body.isSuperAdmin).toBe(false)
    expect((await api().put(`${P}/access/grants`).set(auth(admin.token)).send({ changes: [{ roleKey: 'MIS Team', key: 'mis.reports', actions: ['View', 'Export'] }], reason: 'MIS exports only' })).status).toBe(200)
    expect((await api().put(`${P}/rbac/module-rights/Reports/MIS%20Team`).set(auth(admin.token)).send({ actions: ['View', 'Create', 'Export', 'Download', 'Print'] })).status).toBe(200)
    // …but cannot hand the right on, edit their own access, touch the Super Admin role, roll back or flip the engine
    const esc = await api().put(`${P}/access/grants`).set(auth(admin.token)).send({ changes: [{ roleKey: 'Sub-Admin', key: 'identity.manage-permissions', actions: ['Control'] }], reason: 'escalate' })
    expect(esc.body.error.code).toBe('SUPER_ADMIN_ONLY')
    expect((await api().post(`${P}/access/users/USR-002/overrides`).set(auth(admin.token)).send({ key: 'finance.sd', action: 'Delete', effect: 'Grant', reason: 'self grant' })).body.error.code).toBe('SELF_ACCESS_CHANGE')
    expect((await api().put(`${P}/access/grants`).set(auth(admin.token)).send({ changes: [{ roleKey: 'Super Admin', key: 'finance.sd', actions: [] }], reason: 'strip SA' })).body.error.code).toBe('IMMUTABLE_ROLE')
    expect((await api().post(`${P}/access/versions/1/rollback`).set(auth(admin.token)).send({ reason: 'undo all' })).status).toBe(403)
    expect((await api().put(`${P}/access/settings`).set(auth(admin.token)).send({ engine: 'new', reason: 'switch' })).status).toBe(403)
    // the Super Admin's own rights cannot be removed via overrides either
    expect((await api().post(`${P}/access/users/USR-001/overrides`).set(auth(sa.token)).send({ key: 'finance.sd', action: 'View', effect: 'Revoke', reason: 'strip' })).body.error.code).toBe('IMMUTABLE_ROLE')
  })
})

describe('duplicate Super Admins on an existing database', () => {
  it('extras are flagged (role unchanged), blocked from permission editing, then resolved by the Super Admin', async () => {
    await User.create({ userId: 'USR-901', name: 'Old Boss', email: 'oldboss@dexterindia.in', mobile: '9811100901', role: 'Super Admin', status: 'Active', passwordHash: await hashPassword(DEMO_PASSWORD), passwordChangedAt: new Date(), mfaMethod: 'Email OTP', createdBy: 'test' })
    await Device.create({ deviceId: 'DEV-901', userId: 'USR-901', platform: 'Windows', model: 'Demo browser', deviceIdentifier: DEMO_DEVICE_ID, attestation: 'Not supported', rooted: false, status: 'Registered', registeredAt: new Date(), lastSeenAt: new Date() })
    const r = await enforceSingleSuperAdmin()
    expect(r.superAdmin).toBe('USR-001')
    expect(r.conflicts).toContain('USR-901')
    const dup = await User.findOne({ userId: 'USR-901' }).lean()
    expect(dup!.role).toBe('Super Admin')
    expect(dup!.superAdminConflict).toBe(true)
    expect(await AuditLog.countDocuments({ action: 'Super Admin conflict flagged' })).toBe(1)
    // idempotent
    await enforceSingleSuperAdmin()
    expect(await AuditLog.countDocuments({ action: 'Super Admin conflict flagged' })).toBe(1)
    const old = await login('oldboss@dexterindia.in')
    const e = await api().put(`${P}/access/grants`).set(auth(old.token)).send({ changes: [{ roleKey: 'MIS Team', key: 'mis.reports', actions: ['View'] }], reason: 'try' })
    expect(e.status).toBe(403)
    expect(e.body.error.code).toBe('SUPER_ADMIN_CONFLICT')
    const sa = await login(EMAIL.superAdmin)
    const details = await api().get(`${P}/access/super-admin/details`).set(auth(sa.token))
    expect(details.body.conflicts.map((c: { userId: string }) => c.userId)).toEqual(['USR-901'])
    const res = await api().post(`${P}/access/super-admin/conflicts/USR-901/resolve`).set(auth(sa.token)).send({ role: 'Admin', reason: 'Former owner keeps admin access' })
    expect(res.status).toBe(200)
    const after = await User.findOne({ userId: 'USR-901' }).lean()
    expect(after!.role).toBe('Admin')
    expect(after!.superAdminConflict).toBeFalsy()
  })
})

describe('Super Admin transfer (OTP)', () => {
  it('needs the OTP; afterwards the old Super Admin is Admin and the new one is the only Super Admin', async () => {
    const sa = await login(EMAIL.superAdmin)
    const admin = await login(EMAIL.admin)
    expect((await api().post(`${P}/access/super-admin/transfer`).set(auth(admin.token)).send({ toUserId: 'USR-002' })).status).toBe(403)
    expect((await api().post(`${P}/access/super-admin/transfer`).set(auth(sa.token)).send({ toUserId: 'USR-009' })).body.error.code).toBe('TARGET_FRANCHISEE')
    const t = await api().post(`${P}/access/super-admin/transfer`).set(auth(sa.token)).send({ toUserId: 'USR-002', reason: 'Handover' })
    expect(t.status).toBe(201)
    expect(t.body.otp.channel).toBe('Email')
    const wrong = await api().post(`${P}/access/super-admin/transfer/confirm`).set(auth(sa.token)).send({ transferId: t.body.transferId, code: t.body.otp.devOtp === '000000' ? '111111' : '000000' })
    expect(wrong.status).toBe(400)
    expect(await User.countDocuments({ role: 'Super Admin', superAdminConflict: { $ne: true } })).toBe(1)
    const ok = await api().post(`${P}/access/super-admin/transfer/confirm`).set(auth(sa.token)).send({ transferId: t.body.transferId, code: t.body.otp.devOtp })
    expect(ok.status).toBe(200)
    expect((await User.findOne({ userId: 'USR-001' }).lean())!.role).toBe('Admin')
    expect((await User.findOne({ userId: 'USR-002' }).lean())!.role).toBe('Super Admin')
    expect(await User.countDocuments({ role: 'Super Admin' })).toBe(1)
    expect(await AuditLog.countDocuments({ entity: 'SuperAdmin', action: 'Super Admin transferred' })).toBe(1)
    // both sessions ended (roles changed)
    expect((await api().get(`${P}/access/me`).set(auth(sa.token))).status).toBe(401)
    const newSa = await login(EMAIL.admin)
    const me = await api().get(`${P}/access/me`).set(auth(newSa.token))
    expect(me.body.isSuperAdmin).toBe(true)
    // the new Super Admin is now the protected one
    const oldSa = await login(EMAIL.superAdmin)
    expect((await api().post(`${P}/users/USR-002/block`).set(auth(oldSa.token)).send({ reason: 'takeover attempt' })).status).toBe(403)
    // hand it back (keeps the demo state)
    const back = await api().post(`${P}/access/super-admin/transfer`).set(auth(newSa.token)).send({ toUserId: 'USR-001' })
    expect((await api().post(`${P}/access/super-admin/transfer/confirm`).set(auth(newSa.token)).send({ transferId: back.body.transferId, code: back.body.otp.devOtp })).status).toBe(200)
    expect((await User.findOne({ userId: 'USR-001' }).lean())!.role).toBe('Super Admin')
  })
})
