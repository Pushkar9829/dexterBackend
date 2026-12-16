import mongoose from 'mongoose'
import * as opsA from '../modules/phases/operations.js'
import * as opsB from '../modules/phases/operations2.js'
import * as business from '../modules/phases/business.js'
import * as finance from '../modules/phases/finance.js'
import { bumpCounter } from '../db/counter.js'
import { logger } from '../lib/logger.js'
import { Category } from '../modules/categories/model.js'
import { Employee } from '../modules/employees/model.js'
import { Franchise } from '../modules/franchises/model.js'
import { seedRbac } from '../modules/rbac/service.js'
import { DEFAULT_SECURITY_SETTINGS, Device, SecurityAlert, SecuritySettingsModel } from '../modules/security/model.js'
import { invalidateSettingsCache } from '../modules/security/service.js'
import { Site } from '../modules/sites/model.js'
import { Exit, Transfer } from '../modules/transfers/model.js'
import { User } from '../modules/users/model.js'
import { hashPassword } from '../modules/users/password.js'
import { seedWorkflow } from '../modules/workflow/service.js'
import { seedDemoFields } from './demoFields.js'
import { ensureDefaults } from './ensureDefaults.js'
import { ensureAccessModel } from '../modules/access/store.js'
import { enforceSingleSuperAdmin } from '../modules/access/superAdmin.js'
import { seedCategories, seedFranchises, seedNetwork, seedPortability, seedSites } from './frontendData.js'

export const DEMO_PASSWORD = 'Dexter@2026'
/** Device id pre-registered for every persona so demo logins only need the MFA step. */
export const DEMO_DEVICE_ID = 'demo-web-device'

// Organisation hierarchy (frontend data/workflow.ts seedHierarchy) + Manoj Kumar / Ajay Chauhan for the field personas.
const E = (employeeId: string, name: string, designation: string, department: string, reportsTo?: string, email?: string) => {
  const mail = email ?? `${name.toLowerCase().replace(/\s+/g, '.')}@dexterindia.in`
  return { employeeId, name, email: mail, designation, department, reportsTo, status: 'Active' as const, emailHistory: [{ email: mail, from: '2025-04-01' }], reportsToHistory: [] }
}
export const SEED_EMPLOYEES = [
  E('EMP-001', 'Paras Dubey', 'Super Admin / Management', 'Management', undefined, 'admin@dexterindia.com'),
  E('EMP-002', 'Meera Iyer', 'Admin', 'Administration', 'EMP-001'),
  E('EMP-003', 'Vikram Mehta', 'Department Head', 'Operations', 'EMP-002'),
  E('EMP-004', 'Deepak Joshi', 'Team Leader', 'Operations', 'EMP-003'),
  E('EMP-005', 'Kiran Rao', 'CRM Executive', 'Operations', 'EMP-004'),
  E('EMP-006', 'Sunil Yadav', 'Operations Executive', 'Operations', 'EMP-004'),
  E('EMP-007', 'Priya Nair', 'Department Head', 'Finance', 'EMP-002'),
  E('EMP-008', 'Sanjay Gupta', 'Finance Executive', 'Finance', 'EMP-007'),
  E('EMP-009', 'Rohit Verma', 'Department Head', 'Projects', 'EMP-002'),
  E('EMP-010', 'Arjun Sethi', 'Project Executive', 'Projects', 'EMP-009'),
  E('EMP-011', 'Kavita Rao', 'Department Head', 'Legal', 'EMP-002'),
  E('EMP-012', 'Neha Sharma', 'Postal / Courier Executive', 'Administration', 'EMP-002'),
  E('EMP-013', 'Manoj Kumar', 'Field Officer / Team Leader', 'Field Operations', 'EMP-003'),
  E('EMP-014', 'Ajay Chauhan', 'Engineer', 'Technical', 'EMP-013'),
]

// Demo personas (frontend data/security.ts accounts + login page personas). All use DEMO_PASSWORD.
export const SEED_USERS = [
  { userId: 'USR-001', name: 'Paras Dubey', role: 'Super Admin', mobile: '9876543210', email: 'admin@dexterindia.com', employeeId: 'EMP-001' },
  { userId: 'USR-002', name: 'Meera Iyer', role: 'Admin', mobile: '9822012345', email: 'meera.iyer@dexterindia.in', employeeId: 'EMP-002' },
  { userId: 'USR-003', name: 'Vikram Mehta', role: 'Operations Team', mobile: '9719020867', email: 'ops.lead@dexterindia.in', employeeId: 'EMP-003' },
  { userId: 'USR-004', name: 'Priya Nair', role: 'Finance Team', mobile: '9811122233', email: 'priya.nair@dexterindia.in', employeeId: 'EMP-007' },
  { userId: 'USR-005', name: 'Kavita Rao', role: 'Legal Team', mobile: '9833344455', email: 'kavita.rao@dexterindia.in', employeeId: 'EMP-011' },
  { userId: 'USR-006', name: 'Rohit Verma', role: 'Project Head', mobile: '9844455566', email: 'rohit.verma@dexterindia.in', employeeId: 'EMP-009' },
  { userId: 'USR-007', name: 'Arjun Sethi', role: 'Sub-Admin', mobile: '9855566677', email: 'arjun.sethi@dexterindia.in', employeeId: 'EMP-010' },
  { userId: 'USR-008', name: 'Deepak Joshi', role: 'MIS Team', mobile: '9866677788', email: 'deepak.joshi@dexterindia.in', employeeId: 'EMP-004', mfaEnrolled: false },
  { userId: 'USR-009', name: 'Ranjeet Pal', role: 'Franchisee', mobile: '8126817131', email: 'ranjeetpal@gmail.com', franchiseId: 'FR-UP-00305' },
  { userId: 'USR-010', name: 'Manoj Kumar', role: 'Field Officer / Team Leader', mobile: '9877788899', email: 'manoj.kumar@dexterindia.in', employeeId: 'EMP-013', mustChangePassword: true },
  { userId: 'USR-011', name: 'Ajay Chauhan', role: 'Engineer', mobile: '9888899900', email: 'ajay.chauhan@dexterindia.in', employeeId: 'EMP-014' },
] as const

export type SeedOptions = { reset?: boolean; withNetwork?: boolean }

export async function seedAll(opts: SeedOptions = {}) {
  const withNetwork = opts.withNetwork ?? true
  if (opts.reset) {
    await mongoose.connection.dropDatabase()
    await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  }
  invalidateSettingsCache()
  const t0 = Date.now()

  await SecuritySettingsModel.updateOne({ _id: 'default' }, { $setOnInsert: { ...DEFAULT_SECURITY_SETTINGS, updatedAt: new Date('2026-11-19T10:00:00.000Z') } }, { upsert: true })
  await seedRbac(false)
  await seedWorkflow()
  await ensureDefaults() // TASK_ESCALATION_MANUAL template + Complaint Resolution SLA rules (same step the API runs at startup)

  // categories
  const cats = seedCategories()
  for (const [key, items] of Object.entries(cats)) for (const it of items) await Category.updateOne({ key, code: it.code.toUpperCase() }, { $setOnInsert: { key, ...it, code: it.code.toUpperCase(), createdBy: 'System' } }, { upsert: true })

  // employees + users
  for (const e of SEED_EMPLOYEES) {
    const userId = SEED_USERS.find((u) => 'employeeId' in u && u.employeeId === e.employeeId)?.userId
    await Employee.updateOne({ employeeId: e.employeeId }, { $setOnInsert: { ...e, userId } }, { upsert: true })
  }
  for (const u of SEED_USERS) {
    if (await User.exists({ userId: u.userId })) continue
    await User.create({ ...u, status: 'Active', passwordHash: await hashPassword(DEMO_PASSWORD), passwordChangedAt: new Date(), mfaMethod: 'Email OTP', createdBy: 'SYSTEM' })
  }

  // devices (frontend seed) + a registered demo browser for every persona
  const devices = [
    { deviceId: 'DEV-01', userId: 'USR-009', platform: 'Android', model: 'Samsung Galaxy M34', imei: '35•••••••••4421', deviceIdentifier: 'a1f4-9c2e-77b0', attestation: 'Passed', rooted: false, status: 'Registered', registeredAt: new Date('2026-09-12T10:00:00.000Z'), approvedBy: 'Meera Iyer', lastSeenAt: new Date('2026-11-21T08:00:00.000Z') },
    { deviceId: 'DEV-02', userId: 'USR-010', platform: 'Android', model: 'Redmi Note 12', imei: '86•••••••••9912', deviceIdentifier: 'b7d2-11ac-4e9f', attestation: 'Passed', rooted: false, status: 'Registered', registeredAt: new Date('2026-08-02T10:00:00.000Z'), approvedBy: 'Paras Dubey', lastSeenAt: new Date('2026-11-22T14:00:00.000Z') },
    { deviceId: 'DEV-03', userId: 'USR-010', platform: 'Android', model: 'Vivo Y56', imei: '35•••••••••1180', deviceIdentifier: 'c9e1-52bb-08aa', attestation: 'Passed', rooted: false, status: 'Pending Approval', registeredAt: new Date('2026-11-22T15:30:00.000Z'), lastSeenAt: new Date('2026-11-22T15:30:00.000Z') },
    { deviceId: 'DEV-04', userId: 'USR-009', platform: 'Android', model: 'Unknown (rooted)', imei: '99•••••••••0001', deviceIdentifier: 'f0f0-dead-beef', attestation: 'Failed', rooted: true, status: 'Rejected', registeredAt: new Date('2026-11-10T21:05:00.000Z'), lastSeenAt: new Date('2026-11-10T21:05:00.000Z') },
    { deviceId: 'DEV-05', userId: 'USR-003', platform: 'iOS', model: 'iPhone 14', deviceIdentifier: 'e3a9-77cd-2b10', attestation: 'Passed', rooted: false, status: 'Registered', registeredAt: new Date('2026-07-19T10:00:00.000Z'), approvedBy: 'Paras Dubey', lastSeenAt: new Date('2026-11-23T03:20:00.000Z') },
    ...SEED_USERS.map((u, i) => ({ deviceId: `DEV-${String(10 + i).padStart(2, '0')}`, userId: u.userId, platform: 'Windows', model: 'Demo browser (web portal)', deviceIdentifier: DEMO_DEVICE_ID, attestation: 'Not supported', rooted: false, status: 'Registered', registeredAt: new Date('2026-11-01T09:00:00.000Z'), approvedBy: 'System (demo seed)', lastSeenAt: new Date('2026-11-01T09:00:00.000Z') })),
  ]
  for (const d of devices) await Device.updateOne({ deviceId: d.deviceId }, { $setOnInsert: d }, { upsert: true })
  const alerts = [
    { alertId: 'ALT-0301', at: new Date('2026-11-22T17:42:00.000Z'), kind: 'Repeated failed logins', userId: 'USR-007', name: 'Arjun Sethi', detail: '5 wrong passwords in 2 minutes from 182.68.4.90 — account locked', severity: 'High', status: 'Open', notified: ['security@dexterindia.com', 'Arjun Sethi'] },
    { alertId: 'ALT-0298', at: new Date('2026-11-10T21:05:00.000Z'), kind: 'Unusual location', userId: 'USR-009', name: 'Ranjeet Pal', detail: 'Login attempt from Frankfurt via VPN on an unregistered rooted device', severity: 'High', status: 'Resolved', notified: ['security@dexterindia.com', 'Ranjeet Pal'] },
    { alertId: 'ALT-0305', at: new Date('2026-11-22T15:30:00.000Z'), kind: 'Unauthorized device change', userId: 'USR-010', name: 'Manoj Kumar', detail: 'New phone (Vivo Y56) tried to sign in; waiting for Admin approval', severity: 'Medium', status: 'Open', notified: ['security@dexterindia.com'] },
  ]
  for (const a of alerts) await SecurityAlert.updateOne({ alertId: a.alertId }, { $setOnInsert: a }, { upsert: true })

  let counts = { franchises: 0, sites: 0, transfers: 0, exits: 0 }
  if (withNetwork && !(await Franchise.exists({}))) {
    const frs = seedFranchises()
    const nodes = seedNetwork(frs)
    const franchiseDocs = frs.map((f) => {
      const n = nodes[f.id]!
      return {
        frId: f.id, name: f.name, tier: f.tier, code: n.code, partnerCode: n.partnerCode, state: f.state, city: f.city, atms: f.atms, kyc: f.kyc, status: n.status, owner: f.owner,
        entity: n.entity, parent: n.parent, agreementNo: n.agreementNo, agreementDate: n.agreementDate, agreementValidTill: n.agreementValidTill, nocPending: n.nocPending,
        reportingManager: n.reportingManager, assignedTeam: n.assignedTeam, mappingHistory: n.history.map((h) => ({ ...h, at: new Date(h.at) })), entityHistory: [], statusHistory: [],
        createdBy: 'SYSTEM', createdAt: new Date(f.updatedAt), updatedAt: new Date(f.updatedAt),
      }
    })
    await Franchise.insertMany(franchiseDocs, { ordered: false, timestamps: false } as any)
    const sites = seedSites(frs).map((s) => ({
      ...s,
      steps: Object.fromEntries(Object.entries(s.steps as Record<string, any>).map(([k, v]) => [k, { ...v, since: new Date(v.since) }])),
      payoutHistory: [], franchiseHistory: [], createdBy: 'SYSTEM', createdAt: new Date(s.updatedAt), updatedAt: new Date(s.updatedAt),
    }))
    await Site.insertMany(sites, { ordered: false, timestamps: false } as any)
    // Demo franchisee (Ranjeet Pal, FR-UP-00305) gets one CRM machine so the franchise EOD / OTC path can be demoed
    // (its other sites are Perto / NCR, which only take an "EOD done" mark).
    const demoCrm = await Site.findOne({ frId: 'FR-UP-00305', siteType: { $in: ['FFM', 'SF'] } }).sort({ siteId: 1 }).lean()
    if (demoCrm) await Site.updateOne({ siteId: demoCrm.siteId }, { $set: { machineType: 'CRM' } })
    const port = seedPortability(frs)
    await Transfer.insertMany(port.transfers.map((t) => ({ ...t, requestedOn: new Date(t.requestedOn), adminApproval: t.adminApproval && { ...t.adminApproval, at: new Date(t.adminApproval.at) }, log: t.log.map((l) => ({ ...l, at: new Date(l.at) })) })))
    await Exit.insertMany(port.exits.map((e) => ({ ...e, requestedOn: new Date(e.requestedOn), log: e.log.map((l) => ({ ...l, at: new Date(l.at) })) })))
    counts = { franchises: franchiseDocs.length, sites: sites.length, transfers: port.transfers.length, exits: port.exits.length }
  }

  // id sequences continue after the seeded ids
  await bumpCounter('USR', SEED_USERS.length)
  await bumpCounter('EMP', SEED_EMPLOYEES.length)
  await bumpCounter('TRF', 1046)
  await bumpCounter('EXT', 202)
  await bumpCounter('DEV', 100)
  await bumpCounter('ALT', 305)
  // Phase 2-4 seeds (need the network + sites above)
  if (withNetwork) {
    for (const ph of [opsA, opsB, business, finance]) Object.assign(counts, await ph.seed({ reset: opts.reset }))
    // plain demo fields (contacts, mobiles, PVC / beneficiary documents, end-state consistency) — fills only what is missing
    Object.assign(counts, await seedDemoFields())
  }
  // RBAC phases 1-2: one Super Admin + the access model built from the legacy rights (same steps as API startup)
  await enforceSingleSuperAdmin()
  await ensureAccessModel()
  invalidateSettingsCache()
  logger.info({ ms: Date.now() - t0, ...counts }, 'seed complete')
  return counts
}
