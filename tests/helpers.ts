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

/**
 * UAT 07.12.2026 §10: SD / CLF submit needs the site's WLA and payout accounts mapped. Gives every seeded site an
 * approved WLA settlement mapping and a Mapped payout account (in-memory test DB only).
 */
export async function mapSiteAccounts() {
  const { Site } = await import('../src/modules/sites/model.js')
  const { financeModel } = await import('../src/modules/finance/engine.js')
  const sites = await Site.find({}, { siteId: 1, atmId: 1, frId: 1, payout: 1 }).lean()
  const wla = financeModel<any>('settlement-mappings')
  let n = 0
  for (const s of sites) {
    if (!s.payout?.accountNo || s.payout.status !== 'Mapped')
      await Site.updateOne({ siteId: s.siteId }, { $set: { payout: { bank: 'Axis Bank', accountNo: '917020011112222', ifsc: 'UTIB0000123', status: 'Mapped' } } })
    if (!(await wla.exists({ siteId: s.siteId, status: 'Approved', 'data.mappingType': 'WLA' })))
      await wla.collection.insertOne({ recordId: `SAM-T-${String(++n).padStart(4, '0')}`, siteId: s.siteId, atmId: s.atmId, frId: s.frId, status: 'Approved', version: 1, data: { mappingType: 'WLA', bankName: 'HDFC Bank', accountNumber: '50100012345678', ifscCode: 'HDFC0001234', nameAsPerBank: 'Test WLA', effectiveDate: '2026-01-01' }, trail: [], createdAt: new Date(), updatedAt: new Date() })
  }
}
