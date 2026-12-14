// Operations demo data on a database that already has data (client 13.12.2026: "seed the data into each field in operations").
// Additive only, never wipes:
//   1. demo franchises + sites (seed network) are inserted when their ids are missing (existing records untouched)
//   2. Operations A + B phase seeds (CBR, cash loading, ALF, EOD, forecasts, monthly EOD, txn data, WLA, TDS, disputes, …)
//      run — they skip themselves when their collections already hold data
//   3. plain demo fields (contacts, mobiles, …) fill only what is missing
//   4. step 5 (fillOps) fills Operations fields that are still empty, including the 13.12.2026 fields
//
//   npx tsx --env-file-if-exists=.env scripts/seed-ops-fields.ts
import mongoose from 'mongoose'
import { isProd } from '../src/config/env.js'
import { env } from '../src/config/env.js'
import { connectDb, disconnectDb } from '../src/db/connection.js'
import { Franchise } from '../src/modules/franchises/model.js'
import * as opsA from '../src/modules/phases/operations.js'
import * as opsB from '../src/modules/phases/operations2.js'
import { Site } from '../src/modules/sites/model.js'
import { seedDemoFields } from '../src/seed/demoFields.js'
import { seedFranchises, seedNetwork, seedSites } from '../src/seed/frontendData.js'
import { fillOps } from './seed-ops-fill.js'

if (isProd && !process.argv.includes('--force')) {
  console.error('Refusing to run with NODE_ENV=production (pass --force if you really mean it).')
  process.exit(1)
}
await connectDb(env.MONGO_URI)
console.log(`Operations seed on ${mongoose.connection.host}:${mongoose.connection.port}/${mongoose.connection.name} (additive)`)

// 1. demo network, additive
const frs = seedFranchises()
const nodes = seedNetwork(frs)
const haveFr = new Set((await Franchise.find({}, { frId: 1 }).lean()).map((f) => f.frId))
const frDocs = frs.filter((f) => !haveFr.has(f.id)).map((f) => {
  const n = nodes[f.id]!
  return {
    frId: f.id, name: f.name, tier: f.tier, code: n.code, partnerCode: n.partnerCode, state: f.state, city: f.city, atms: f.atms, kyc: f.kyc, status: n.status, owner: f.owner,
    entity: n.entity, parent: n.parent, agreementNo: n.agreementNo, agreementDate: n.agreementDate, agreementValidTill: n.agreementValidTill, nocPending: n.nocPending,
    reportingManager: n.reportingManager, assignedTeam: n.assignedTeam, mappingHistory: n.history.map((h) => ({ ...h, at: new Date(h.at) })), entityHistory: [], statusHistory: [],
    createdBy: 'SYSTEM', createdAt: new Date(f.updatedAt), updatedAt: new Date(f.updatedAt),
  }
})
if (frDocs.length) await Franchise.insertMany(frDocs, { ordered: false, timestamps: false } as any)
const haveSite = new Set((await Site.find({}, { siteId: 1 }).lean()).map((s) => s.siteId))
const siteDocs = seedSites(frs).filter((s) => !haveSite.has(s.siteId)).map((s) => ({
  ...s,
  steps: Object.fromEntries(Object.entries(s.steps as Record<string, any>).map(([k, v]) => [k, { ...v, since: new Date(v.since) }])),
  payoutHistory: [], franchiseHistory: [], createdBy: 'SYSTEM', createdAt: new Date(s.updatedAt), updatedAt: new Date(s.updatedAt),
}))
if (siteDocs.length) await Site.insertMany(siteDocs, { ordered: false, timestamps: false } as any)
if (siteDocs.length) {
  const demoCrm = await Site.findOne({ frId: 'FR-UP-00305', siteType: { $in: ['FFM', 'SF'] } }).sort({ siteId: 1 }).lean()
  if (demoCrm) await Site.updateOne({ siteId: demoCrm.siteId }, { $set: { machineType: 'CRM' } })
}
console.log('network added:', { franchises: frDocs.length, sites: siteDocs.length })

// 2-3. phase seeds + plain demo fields
const counts: Record<string, number> = {}
for (const ph of [opsA, opsB]) Object.assign(counts, await ph.seed({ reset: false }))
Object.assign(counts, await seedDemoFields())
console.log('phase seeds:', counts)

// 4. empty Operations fields
console.log('fields filled:', await fillOps())
await disconnectDb()
