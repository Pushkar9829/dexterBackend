// Additive demo data for Monthly EOD FFM / SF (client 14.12.2026: "two types of monthly EOD – FFM || SF").
// For up to 8 CRM sites of each funding model (FFM, SF): the month's balance positions (Sumit's "Add Monthly EOD
// Record") for Sep / Oct / Nov 2026 — only where that site + month has no Monthly EOD document yet.
// Never updates or deletes. Run: node --env-file=.env dist/scripts/seed-monthly-eod-1412.js [--force on production]
import mongoose from 'mongoose'
import { isProd } from '../src/config/env.js'
import { connectDb, disconnectDb } from '../src/db/connection.js'
import { MonthlyEod } from '../src/modules/eod/model.js'
import { Site } from '../src/modules/sites/model.js'

if (isProd && !process.argv.includes('--force')) {
  console.error('Production environment: pass --force to add demo Monthly EOD records (insert-only).')
  process.exit(1)
}
await connectDb()
console.log(`Monthly EOD seed on ${mongoose.connection.name} (additive)`)

const MONTHS = ['2026-09', '2026-10', '2026-11']
const paise = (rupees: number) => Math.round(rupees) * 100
const added: Record<string, number> = {}

for (const siteType of ['FFM', 'SF'] as const) {
  const sites = await Site.find({ siteType, machineType: 'CRM', atmId: { $exists: true, $ne: '' } }, { siteId: 1, atmId: 1, frId: 1, state: 1 }).sort('siteId').limit(8).lean()
  for (const [mi, month] of MONTHS.entries()) {
    for (const [i, s] of sites.entries()) {
      const monthlyId = `MEOD-${month}-${s.siteId}`
      if (await MonthlyEod.exists({ monthlyId })) continue
      const openDms = 400_000 + ((i * 3 + mi) % 7) * 50_000
      const openOverage = i % 4 === 2 ? 2_000 : 0
      const openPhys = openDms + openOverage // physical differs from DMS on a few sites (variance)
      const hpyFund = 120_000 + ((i + mi) % 5) * 15_000
      const frLoading = 150_000 + ((i * 2 + mi) % 6) * 25_000
      const apnaDispense = 140_000 + ((i + mi * 2) % 5) * 20_000
      const actualMachine = openDms + hpyFund + frLoading - apnaDispense
      const closeOverage = i % 5 === 3 ? -1_500 : 0
      const closeDms = actualMachine
      const closePhys = actualMachine + closeOverage
      await MonthlyEod.create({
        monthlyId, month, siteId: s.siteId, atmId: s.atmId, frId: s.frId ?? '', corrections: [], accepted: [], reviews: [],
        balances: {
          openDms: paise(openDms), openPhys: paise(openPhys), openOverage: paise(openOverage), hpyFund: paise(hpyFund), frLoading: paise(frLoading), apnaDispense: paise(apnaDispense),
          actualMachine: paise(actualMachine), closeDms: paise(closeDms), closePhys: paise(closePhys), closeOverage: paise(closeOverage),
          state: s.state ?? '', at: new Date(), by: 'USR-007', byName: 'Arjun Sethi',
        },
      })
      added[siteType] = (added[siteType] ?? 0) + 1
    }
  }
  console.log(`${siteType}: ${sites.length} CRM sites`)
}
console.log(`monthly EOD records added: ${JSON.stringify(added)} for ${MONTHS.join(', ')}`)
await disconnectDb()
