// Additive demo data for the cash forecast page (client 14.12.2026, 4:33 pm: BM + SF cash forecast).
// For BM, SF and FFM sites: one forecast per site for the last 3 days, only where that kind / date / ATM has none.
// Never updates or deletes. Run: node --env-file=.env dist/scripts/seed-forecast-1412.js [--force on production]
import mongoose from 'mongoose'
import { isProd } from '../src/config/env.js'
import { connectDb, disconnectDb } from '../src/db/connection.js'
import { nextId } from '../src/db/counter.js'
import { CashForecast, FORECAST_KINDS } from '../src/modules/forecast/model.js'
import { Site } from '../src/modules/sites/model.js'

if (isProd && !process.argv.includes('--force')) {
  console.error('Production environment: pass --force to add demo forecasts (insert-only).')
  process.exit(1)
}
await connectDb()
console.log(`Forecast seed on ${mongoose.connection.name} (additive)`)

const D = 86_400_000
const ist = (msAgo: number) => new Date(Date.now() + 5.5 * 3600_000 - msAgo).toISOString().slice(0, 10)
const DATES = [ist(0), ist(D), ist(2 * D)]
const CRA = ['CMS', 'SIS', 'Writer', 'Brinks']
const lakh = (n: number) => Math.round(n * 100_000) * 100 // rupees in lakh → paise
const added: Record<string, number> = {}

for (const kind of FORECAST_KINDS) {
  const sites = await Site.find({ siteType: kind, atmId: { $exists: true, $ne: '' } }, { siteId: 1, atmId: 1, frId: 1, state: 1, district: 1, account: 1 }).sort('siteId').limit(8).lean()
  for (const [di, date] of DATES.entries()) {
    for (const [i, s] of sites.entries()) {
      if (await CashForecast.exists({ kind, date, atmId: s.atmId })) continue
      const morning = 3 + ((i * 7 + di * 3) % 9) * 0.5
      const dispensed = 1.5 + ((i * 5 + di) % 7) * 0.4
      const todays = Math.max(0, 8 - morning + dispensed)
      const revised = i % 3 === 1
      const required = revised ? todays + 1 : todays
      // today: drafts and submitted; earlier days: approved (one rejected)
      const status = di === 0 ? (i % 2 ? 'Submitted' : 'Draft') : i === 3 && di === 1 ? 'Rejected' : 'Approved'
      const at = new Date()
      await CashForecast.create({
        forecastId: await nextId('FC', 6), kind, date, atmId: s.atmId, siteId: s.siteId, frId: s.frId ?? '', state: s.state ?? '—', city: s.district ?? '—',
        bank: (s as { account?: { bank?: string } }).account?.bank ?? 'Axis Bank', nodalBranch: `${s.district ?? 'Main'} branch`, craFeasibility: CRA[i % CRA.length]!,
        morningBalancePaise: lakh(morning), dispensedPaise: lakh(dispensed), todaysIndentPaise: lakh(todays), requiredIndentPaise: lakh(required),
        reason: revised ? 'Festival week: higher withdrawals expected' : '', status,
        maker: 'USR-007', makerName: 'Arjun Sethi', ...(status === 'Approved' || status === 'Rejected' ? { checker: 'USR-005', checkerName: 'Kavita Rao', checkedAt: at } : {}),
        log: [{ at, by: 'Arjun Sethi', text: 'Created (demo)' }, ...(status !== 'Draft' ? [{ at, by: 'Arjun Sethi', text: 'Submitted' }] : []), ...(status === 'Approved' || status === 'Rejected' ? [{ at, by: 'Kavita Rao', text: status }] : [])],
      })
      added[kind] = (added[kind] ?? 0) + 1
    }
  }
  console.log(`${kind}: ${sites.length} sites`)
}
console.log(`forecasts added: ${JSON.stringify(added)} for ${DATES.join(', ')}`)
await disconnectDb()
