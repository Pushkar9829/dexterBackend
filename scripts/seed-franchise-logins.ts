/**
 * Franchise app logins for the lifecycle test-case franchises (scripts/demo/lifecycle.ts creates the franchises through
 * the CRM, which never makes a login for them). One Franchisee user per franchise that owns a SIT-xxx-30nn site, with the
 * demo password and the pre-registered demo browser, so every test-case stage can be opened in /franchise-app.
 *
 *   npx tsx scripts/seed-franchise-logins.ts            # local DB only
 *
 * Idempotent: a franchise that already has a Franchisee login is left alone. Refuses any non-local URI.
 */
import mongoose from 'mongoose'
import { nextId } from '../src/db/counter.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { OnboardingApplication } from '../src/modules/onboarding/model.js'
import { Device } from '../src/modules/security/model.js'
import { Site } from '../src/modules/sites/model.js'
import { User } from '../src/modules/users/model.js'
import { hashPassword } from '../src/modules/users/password.js'
import { DEMO_DEVICE_ID, DEMO_PASSWORD } from '../src/seed/index.js'

const URI = process.env.LOGIN_SEED_URI ?? 'mongodb://127.0.0.1:27081/dexter_erp?replicaSet=rs0&directConnection=true'
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(URI)) throw new Error('Local DB only: refusing a non-local URI')

await mongoose.connect(URI)
const sites = await Site.find({ siteId: /^SIT-[A-Z]{3}-30\d\d$/ }, { siteId: 1, frId: 1 }).sort({ siteId: 1 }).lean()
const rows: { siteId: string; frId: string; email: string; status: string }[] = []
const hash = await hashPassword(DEMO_PASSWORD)
for (const s of sites) {
  const existing = await User.findOne({ role: 'Franchisee', franchiseId: s.frId }, { email: 1 }).lean()
  if (existing) {
    rows.push({ siteId: s.siteId, frId: s.frId, email: existing.email, status: 'already had a login' })
    continue
  }
  const fr = await Franchise.findOne({ frId: s.frId }, { name: 1 }).lean()
  const app = await OnboardingApplication.findOne({ 'network.frId': s.frId }, { applicantName: 1, applicantEmail: 1, form: 1 }).lean()
  const form = (app?.form ?? {}) as Record<string, string>
  const email = (app?.applicantEmail || form.email || `${s.frId.toLowerCase()}.demo@example.com`).toLowerCase()
  const mobile = String(form.contactNumber || form.mobile || '').replace(/\D/g, '').slice(-10) || undefined
  if (await User.exists({ email })) {
    rows.push({ siteId: s.siteId, frId: s.frId, email, status: 'email already used by another login, skipped' })
    continue
  }
  const userId = await nextId('USR', 3)
  await User.create({ userId, name: app?.applicantName || fr?.name || s.frId, email, mobile, role: 'Franchisee', franchiseId: s.frId, status: 'Active', passwordHash: hash, passwordChangedAt: new Date(), mfaMethod: 'Email OTP', createdBy: 'SYSTEM (franchise login seed)' })
  await Device.updateOne(
    { userId, deviceIdentifier: DEMO_DEVICE_ID },
    { $setOnInsert: { deviceId: `DEV-${userId}`, userId, platform: 'Windows', model: 'Demo browser (web portal)', deviceIdentifier: DEMO_DEVICE_ID, attestation: 'Not supported', rooted: false, status: 'Registered', registeredAt: new Date(), approvedBy: 'System (demo seed)', lastSeenAt: new Date() } },
    { upsert: true },
  )
  rows.push({ siteId: s.siteId, frId: s.frId, email, status: `created ${userId}` })
}
console.table(rows)
await mongoose.disconnect()
