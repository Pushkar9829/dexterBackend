import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { Session } from '../src/modules/auth/model.js'
import { invalidateSettingsCache, updateSettings } from '../src/modules/security/service.js'
import { User } from '../src/modules/users/model.js'
import { DEMO_DEVICE_ID, EMAIL, P, api, auth, login, startLogin, useSeededDb } from './helpers.js'

useSeededDb({ withNetwork: false })

let sa: string, admin: string, ops: string
beforeAll(async () => {
  ;[sa, admin, ops] = (await Promise.all([EMAIL.superAdmin, EMAIL.admin, EMAIL.ops].map(async (e) => (await login(e)).token))) as [string, string, string]
})

describe('users: block / unblock (distinct Blocked status)', () => {
  it('needs a reason and a security admin; ends sessions; login refused with ACCOUNT_BLOCKED; unblock restores', async () => {
    const legal = await login(EMAIL.legal)
    const u = await User.findOne({ email: EMAIL.legal }).lean()
    expect((await api().post(`${P}/users/${u!.userId}/block`).set(auth(admin)).send({})).body.error.code).toBe('VALIDATION_ERROR')
    expect((await api().post(`${P}/users/${u!.userId}/block`).set(auth(ops)).send({ reason: 'Suspicious activity' })).status).toBe(403)
    const b = await api().post(`${P}/users/${u!.userId}/block`).set(auth(admin)).send({ reason: 'Suspicious activity' })
    expect(b.status).toBe(200)
    expect(b.body).toMatchObject({ status: 'Blocked', blockReason: 'Suspicious activity' })
    expect((await Session.findOne({ sessionId: legal.sessionId }).lean())!.revokedReason).toBe('USER_BLOCKED')
    expect((await api().get(`${P}/auth/me`).set(auth(legal.token))).status).toBe(401)
    expect((await startLogin(EMAIL.legal)).body.error.code).toBe('ACCOUNT_BLOCKED')
    // a blocked account is not re-enabled through /enable
    expect((await api().post(`${P}/users/${u!.userId}/enable`).set(auth(admin)).send({})).body.error.code).toBe('USE_UNBLOCK')
    const ub = await api().post(`${P}/users/${u!.userId}/unblock`).set(auth(admin)).send({ reason: 'Cleared by security review' })
    expect(ub.body.status).toBe('Active')
    expect(ub.body.blockReason).toBeUndefined()
    expect((await startLogin(EMAIL.legal)).status).toBe(200)
    expect(await AuditLog.countDocuments({ entity: 'User', ref: u!.userId, action: { $in: ['User blocked', 'User unblocked'] } })).toBe(2)
  })
})

describe('users: MFA reset', () => {
  it('clears the enrolment, ends sessions, forces the OTP step even when policy skips MFA, re-enrols on success', async () => {
    const fin = await login(EMAIL.finance)
    const u = await User.findOne({ email: EMAIL.finance }).lean()
    expect((await api().post(`${P}/users/${u!.userId}/mfa/reset`).set(auth(ops)).send({ reason: 'Lost phone' })).status).toBe(403)
    const r = await api().post(`${P}/users/${u!.userId}/mfa/reset`).set(auth(admin)).send({ reason: 'Lost phone', mfaMethod: 'Email OTP' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ mfaEnrolled: false, mustReEnrol: true, sessionsEnded: 1 })
    expect((await Session.findOne({ sessionId: fin.sessionId }).lean())!.revokedReason).toBe('MFA_RESET')
    // policy that would normally skip MFA for Finance Team
    const s = await api().get(`${P}/security/settings`).set(auth(sa))
    await updateSettings({ mfaRequired: { ...s.body.mfaRequired, 'Finance Team': false } })
    invalidateSettingsCache()
    const step = await startLogin(EMAIL.finance)
    expect(step.body.step).toBe('mfa')
    const done = await api().post(`${P}/auth/mfa/verify`).send({ challengeId: step.body.challengeId, code: step.body.otp.devOtp })
    expect(done.body.step).toBe('done')
    expect((await User.findOne({ email: EMAIL.finance }).lean())!.mfaEnrolled).toBe(true)
    // enrolled again → policy applies (no MFA step)
    expect((await startLogin(EMAIL.finance)).body.step).toBe('done')
    await updateSettings({ mfaRequired: s.body.mfaRequired })
    invalidateSettingsCache()
    expect((await api().post(`${P}/users/${u!.userId}/mfa/reset`).set(auth(admin)).send({ reason: 'x' })).body.error.code).toBe('VALIDATION_ERROR')
  })
})

describe('auth: OTP-only sign-in', () => {
  const start = (identity: string, deviceId = DEMO_DEVICE_ID) => api().post(`${P}/auth/otp-login/start`).send({ identity, deviceId, deviceName: 'Test phone' })

  it('Franchisee (allowed by default): code → same session flow; staff refused; unknown identity gets a decoy', async () => {
    const s1 = await start(EMAIL.franchisee)
    expect(s1.status).toBe(200)
    expect(s1.body.step).toBe('otp_login')
    expect(s1.body.otp.devOtp).toMatch(/^\d{6}$/)
    const v = await api().post(`${P}/auth/otp-login/verify`).send({ challengeId: s1.body.challengeId, code: s1.body.otp.devOtp })
    expect(v.status).toBe(200)
    expect(v.body.step).toBe('done')
    expect(v.body.user.role).toBe('Franchisee')
    expect((await api().get(`${P}/auth/me`).set(auth(v.body.accessToken))).status).toBe(200)
    // staff role is not allowed by the default policy
    // (the policy is not revealed: a decoy challenge that can never be completed)
    const staff = await start(EMAIL.ops)
    expect(staff.status).toBe(200)
    expect(staff.body.step).toBe('otp_login')
    expect(staff.body.otp.devOtp).toBeUndefined()
    expect((await api().post(`${P}/auth/otp-login/verify`).send({ challengeId: staff.body.challengeId, code: '123456' })).body.error).toMatchObject({ code: 'OTP_INVALID', details: { accountAttemptsLeft: expect.any(Number) } })
    // unknown → indistinguishable start, verify fails
    const d = await start('nobody@example.com')
    expect(d.body.step).toBe('otp_login')
    expect((await api().post(`${P}/auth/otp-login/verify`).send({ challengeId: d.body.challengeId, code: '123456' })).body.error.code).toBe('OTP_INVALID')
    // a normal password-login challenge cannot be completed through the OTP-login endpoint
    const pw = await startLogin(EMAIL.admin)
    expect((await api().post(`${P}/auth/otp-login/verify`).send({ challengeId: pw.body.challengeId, code: pw.body.otp.devOtp })).body.error.code).toBe('OTP_INVALID')
  })

  it('new device still goes through device verification / approval (field role waits for Admin)', async () => {
    const s = await start(EMAIL.franchisee, 'brand-new-phone-01')
    const v = await api().post(`${P}/auth/otp-login/verify`).send({ challengeId: s.body.challengeId, code: s.body.otp.devOtp })
    expect(v.body.step).toBe('device_verification')
  })

  it('wrong codes count towards the account lockout', async () => {
    await updateSettings({ maxFailedAttempts: 3, otpVerifyAttempts: 10 })
    invalidateSettingsCache()
    const s = await start(EMAIL.franchisee)
    const wrong = s.body.otp.devOtp === '000000' ? '111111' : '000000'
    const a1 = await api().post(`${P}/auth/otp-login/verify`).send({ challengeId: s.body.challengeId, code: wrong })
    expect(a1.body.error).toMatchObject({ code: 'OTP_INVALID', details: { accountAttemptsLeft: 2 } })
    await api().post(`${P}/auth/otp-login/verify`).send({ challengeId: s.body.challengeId, code: wrong })
    const a3 = await api().post(`${P}/auth/otp-login/verify`).send({ challengeId: s.body.challengeId, code: wrong })
    expect(a3.status).toBe(423)
    expect((await User.findOne({ email: EMAIL.franchisee }).lean())!.status).toBe('Locked')
    // a locked account gets the same decoy as an unknown one (no lock probing)
    const locked = await start(EMAIL.franchisee)
    expect(locked.status).toBe(200)
    expect(locked.body.otp.devOtp).toBeUndefined()
    await updateSettings({ maxFailedAttempts: 5, otpVerifyAttempts: 5 })
    invalidateSettingsCache()
  })

  it('policy switch: allowOtpOnlyLogin can enable a staff role and is validated', async () => {
    expect((await api().patch(`${P}/security/settings`).set(auth(admin)).send({ allowOtpOnlyLogin: { 'Not a role': true } })).status).toBe(400)
    const p = await api().patch(`${P}/security/settings`).set(auth(admin)).send({ allowOtpOnlyLogin: { Franchisee: true, 'Operations Team': true } })
    expect(p.status).toBe(200)
    invalidateSettingsCache()
    const s = await start(EMAIL.ops)
    expect(s.body.step).toBe('otp_login')
  })
})
