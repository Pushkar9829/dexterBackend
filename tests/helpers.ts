import mongoose from 'mongoose'
import request from 'supertest'
import { afterAll, beforeAll } from 'vitest'
import { createApp } from '../src/app.js'
import { connectDb } from '../src/db/connection.js'
import { invalidateRbacCache } from '../src/modules/rbac/service.js'
import { invalidateSettingsCache } from '../src/modules/security/service.js'
import { DEMO_DEVICE_ID, DEMO_PASSWORD, seedAll } from '../src/seed/index.js'

export const app = createApp()
export const api = () => request(app)
export const P = '/api/v1'
export { DEMO_DEVICE_ID, DEMO_PASSWORD }

export const EMAIL = {
  superAdmin: 'admin@dexterindia.com',
  admin: 'meera.iyer@dexterindia.in',
  ops: 'ops.lead@dexterindia.in',
  finance: 'priya.nair@dexterindia.in',
  legal: 'kavita.rao@dexterindia.in',
  projectHead: 'rohit.verma@dexterindia.in',
  subAdmin: 'arjun.sethi@dexterindia.in',
  mis: 'deepak.joshi@dexterindia.in',
  franchisee: 'ranjeetpal@gmail.com',
  field: 'manoj.kumar@dexterindia.in',
  engineer: 'ajay.chauhan@dexterindia.in',
}

/** Connect to this file's private database and seed it (full network seed). */
export function useSeededDb(opts: { withNetwork?: boolean } = {}) {
  beforeAll(async () => {
    await connectDb()
    await seedAll({ reset: true, withNetwork: opts.withNetwork ?? true })
    invalidateRbacCache()
    invalidateSettingsCache()
  })
  afterAll(async () => {
    await mongoose.connection.dropDatabase().catch(() => undefined)
    await mongoose.disconnect()
  })
}

export async function startLogin(identity: string, opts: { password?: string; deviceId?: string; extra?: Record<string, unknown> } = {}) {
  return api().post(`${P}/auth/login`).send({ identity, password: opts.password ?? DEMO_PASSWORD, deviceId: opts.deviceId ?? DEMO_DEVICE_ID, deviceName: 'Test runner', ...opts.extra })
}

/** Full login (password → email OTP) on the pre-registered demo device; returns tokens. */
export async function login(identity: string, deviceId = DEMO_DEVICE_ID) {
  const r1 = await startLogin(identity, { deviceId })
  if (r1.status !== 200) throw new Error(`login failed ${r1.status} ${JSON.stringify(r1.body)}`)
  let body = r1.body
  if (body.step === 'mfa') {
    const r2 = await api().post(`${P}/auth/mfa/verify`).send({ challengeId: body.challengeId, code: body.otp.devOtp })
    if (r2.status !== 200) throw new Error(`mfa failed ${r2.status} ${JSON.stringify(r2.body)}`)
    body = r2.body
  }
  if (body.step !== 'done') throw new Error(`unexpected step ${body.step}`)
  return { token: body.accessToken as string, refreshToken: body.refreshToken as string, sessionId: body.sessionId as string, user: body.user }
}

export const auth = (token: string) => ({ Authorization: `Bearer ${token}` })
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
