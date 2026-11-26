import { describe, expect, it } from 'vitest'
import { Session } from '../src/modules/auth/model.js'
import { updateSettings } from '../src/modules/security/service.js'
import { Device } from '../src/modules/security/model.js'
import { User } from '../src/modules/users/model.js'
import { EMAIL, P, api, auth, login, startLogin, useSeededDb } from './helpers.js'

useSeededDb({ withNetwork: false })

describe('health', () => {
  it('reports ok with db connected', async () => {
    const r = await api().get(`${P}/health`)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ status: 'ok', db: 'connected' })
    expect(r.headers['x-request-id']).toBeTruthy()
  })
})

describe('login + MFA', () => {
  it('password → email OTP → tokens; /auth/me works', async () => {
    const r1 = await startLogin(EMAIL.admin)
    expect(r1.status).toBe(200)
    expect(r1.body.step).toBe('mfa')
    expect(r1.body.otp.sentTo).toMatch(/^me••••@/)
    const bad = await api().post(`${P}/auth/mfa/verify`).send({ challengeId: r1.body.challengeId, code: r1.body.otp.devOtp === '000000' ? '111111' : '000000' })
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('OTP_INVALID')
    const r2 = await api().post(`${P}/auth/mfa/verify`).send({ challengeId: r1.body.challengeId, code: r1.body.otp.devOtp })
    expect(r2.status).toBe(200)
    expect(r2.body.step).toBe('done')
    expect(r2.body.rights.masterAccess).toBe('full')
    const me = await api().get(`${P}/auth/me`).set(auth(r2.body.accessToken))
    expect(me.status).toBe(200)
    expect(me.body.user.email).toBe(EMAIL.admin)
    expect(me.body.user.passwordHash).toBeUndefined()
  })

  it('wrong password → INVALID_CREDENTIALS, unknown user gets the same answer', async () => {
    const a = await startLogin(EMAIL.legal, { password: 'Wrong@12345' })
    const b = await startLogin('nobody@dexterindia.in', { password: 'Wrong@12345' })
    expect(a.status).toBe(401)
    expect(b.status).toBe(401)
    expect(a.body.error.code).toBe('INVALID_CREDENTIALS')
    expect(b.body.error.code).toBe('INVALID_CREDENTIALS')
    expect(a.body.error.details.attemptsLeft).toBe(4)
  })

  it('login works with the mobile number too', async () => {
    const r = await startLogin('9844455566')
    expect(r.status).toBe(200)
    expect(r.body.step).toBe('mfa')
  })
})

describe('lockout + CAPTCHA', () => {
  it('requires CAPTCHA after 3 failures and locks after 5; admin unlocks', async () => {
    const id = EMAIL.mis
    for (let i = 0; i < 3; i++) expect((await startLogin(id, { password: 'Bad@pass1234' })).status).toBe(401)
    const noCaptcha = await startLogin(id, { password: 'Bad@pass1234' })
    expect(noCaptcha.status).toBe(400)
    expect(noCaptcha.body.error.code).toBe('CAPTCHA_REQUIRED')
    for (let i = 0; i < 2; i++) {
      const c = await api().get(`${P}/auth/captcha`)
      const r = await startLogin(id, { password: 'Bad@pass1234', extra: { captchaId: c.body.captchaId, captchaAnswer: c.body.devAnswer } })
      expect(r.status).toBe(401) // the locking attempt answers like any wrong password (no lock probing)
    }
    const locked = await startLogin(id)
    expect(locked.status).toBe(423)
    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED')
    expect((await User.findOne({ email: id }).lean())!.status).toBe('Locked')

    const admin = await login(EMAIL.admin)
    const u = await api().post(`${P}/security/users/USR-008/unlock`).set(auth(admin.token)).send({ reason: 'verified by phone' })
    expect(u.status).toBe(200)
    expect(u.body.status).toBe('Active')
    expect((await startLogin(id)).status).toBe(200)
  })

  it('non-admins cannot unlock', async () => {
    const ops = await login(EMAIL.ops)
    const r = await api().post(`${P}/security/users/USR-008/unlock`).set(auth(ops.token)).send({})
    expect(r.status).toBe(403)
  })
})

describe('refresh + single session + idle + logout', () => {
  it('rotates refresh tokens and detects reuse', async () => {
    const s = await login(EMAIL.projectHead)
    const r1 = await api().post(`${P}/auth/refresh`).send({ refreshToken: s.refreshToken })
    expect(r1.status).toBe(200)
    expect(r1.body.refreshToken).not.toBe(s.refreshToken)
    const reuse = await api().post(`${P}/auth/refresh`).send({ refreshToken: s.refreshToken })
    expect(reuse.status).toBe(401)
    expect(reuse.body.error.details.reason).toBe('REFRESH_REUSE')
    const after = await api().get(`${P}/auth/me`).set(auth(r1.body.accessToken))
    expect(after.status).toBe(401)
  })

  it('a new login revokes the old session (logged in elsewhere)', async () => {
    const first = await login(EMAIL.finance)
    await Device.create({ deviceId: 'DEV-T1', userId: 'USR-004', deviceIdentifier: 'second-laptop', status: 'Registered', platform: 'Windows', model: 'x' })
    const second = await login(EMAIL.finance, 'second-laptop')
    const old = await api().get(`${P}/auth/me`).set(auth(first.token))
    expect(old.status).toBe(401)
    expect(old.body.error.code).toBe('LOGGED_IN_ELSEWHERE')
    expect((await api().get(`${P}/auth/me`).set(auth(second.token))).status).toBe(200)
  })

  it('Block policy refuses a second-system login', async () => {
    await login(EMAIL.legal)
    await updateSettings({ secondSystem: 'Block' })
    await Device.create({ deviceId: 'DEV-T2', userId: 'USR-005', deviceIdentifier: 'legal-2', status: 'Registered', platform: 'Windows', model: 'x' })
    const r1 = await startLogin(EMAIL.legal, { deviceId: 'legal-2' })
    const r2 = await api().post(`${P}/auth/mfa/verify`).send({ challengeId: r1.body.challengeId, code: r1.body.otp.devOtp })
    expect(r2.status).toBe(409)
    expect(r2.body.error.code).toBe('SESSION_CONFLICT')
    await updateSettings({ secondSystem: 'Replace Previous' })
  })

  it('idle sessions are rejected after the idle window', async () => {
    const s = await login(EMAIL.subAdmin)
    await Session.updateOne({ sessionId: s.sessionId }, { lastSeenAt: new Date(Date.now() - 16 * 60_000) })
    const r = await api().get(`${P}/auth/me`).set(auth(s.token))
    expect(r.status).toBe(401)
    expect(r.body.error.code).toBe('SESSION_IDLE')
  })

  it('logout revokes the session', async () => {
    const s = await login(EMAIL.projectHead)
    expect((await api().post(`${P}/auth/logout`).set(auth(s.token))).status).toBe(204)
    expect((await api().get(`${P}/auth/me`).set(auth(s.token))).status).toBe(401)
  })
})

describe('devices', () => {
  it('office role on a new device: device OTP, then continues with device pending approval', async () => {
    const r1 = await startLogin(EMAIL.projectHead, { deviceId: 'new-office-pc' })
    const r2 = await api().post(`${P}/auth/mfa/verify`).send({ challengeId: r1.body.challengeId, code: r1.body.otp.devOtp })
    expect(r2.body.step).toBe('device_verification')
    const r3 = await api().post(`${P}/auth/device/verify`).send({ challengeId: r1.body.challengeId, code: r2.body.otp.devOtp })
    expect(r3.body.step).toBe('done')
    expect((await Device.findOne({ userId: 'USR-006', deviceIdentifier: 'new-office-pc' }).lean())!.status).toBe('Pending Approval')
  })

  it('field role on a new device waits for admin approval; admin approves', async () => {
    const r1 = await startLogin(EMAIL.engineer, { deviceId: 'new-phone' })
    const r2 = await api().post(`${P}/auth/mfa/verify`).send({ challengeId: r1.body.challengeId, code: r1.body.otp.devOtp })
    const r3 = await api().post(`${P}/auth/device/verify`).send({ challengeId: r1.body.challengeId, code: r2.body.otp.devOtp })
    expect(r3.status).toBe(403)
    expect(r3.body.error.code).toBe('DEVICE_APPROVAL_PENDING')
    const dev = await Device.findOne({ userId: 'USR-011', deviceIdentifier: 'new-phone' }).lean()
    const admin = await login(EMAIL.admin)
    const ok = await api().post(`${P}/security/devices/${dev!.deviceId}/approve`).set(auth(admin.token)).send({})
    expect(ok.status).toBe(200)
    expect(ok.body.status).toBe('Registered')
    await login(EMAIL.engineer, 'new-phone')
  })
})

describe('passwords', () => {
  it('forced change on first login (Manoj) enforces policy, then signs in', async () => {
    const r1 = await startLogin(EMAIL.field)
    const r2 = await api().post(`${P}/auth/mfa/verify`).send({ challengeId: r1.body.challengeId, code: r1.body.otp.devOtp })
    expect(r2.body.step).toBe('password_change')
    const weak = await api().post(`${P}/auth/password/change-on-login`).send({ challengeId: r1.body.challengeId, newPassword: 'short' })
    expect(weak.body.error.code).toBe('PASSWORD_POLICY')
    const reuse = await api().post(`${P}/auth/password/change-on-login`).send({ challengeId: r1.body.challengeId, newPassword: 'Dexter@2026' })
    expect(reuse.status).toBe(400)
    const ok = await api().post(`${P}/auth/password/change-on-login`).send({ challengeId: r1.body.challengeId, newPassword: 'Field#Officer2026' })
    expect(ok.body.step).toBe('done')
  })

  it('forgot → OTP → reset; old password stops working', async () => {
    const f = await api().post(`${P}/auth/password/forgot`).send({ identity: EMAIL.ops })
    expect(f.body.sent).toBe(true)
    const r = await api().post(`${P}/auth/password/reset`).send({ identity: EMAIL.ops, code: f.body.devOtp, newPassword: 'Ops#Reset2026x' })
    expect(r.status).toBe(200)
    expect((await startLogin(EMAIL.ops)).status).toBe(401)
    expect((await startLogin(EMAIL.ops, { password: 'Ops#Reset2026x' })).status).toBe(200)
    const unknown = await api().post(`${P}/auth/password/forgot`).send({ identity: 'ghost@x.in' })
    expect(unknown.body).toEqual({ sent: true, message: expect.any(String) }) // same shape as for a real account (minus the dev OTP)
  })
})
