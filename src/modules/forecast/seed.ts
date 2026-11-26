import { bumpCounter } from '../../db/counter.js'
import { SEED_ACTORS, rng, sitesOfType } from '../cbr/seed.js'
import { AlfForecast, CashForecast, type AlfForecastDoc, type CashForecastDoc } from './model.js'

const REASONS = ['Please raise an indent in ₹500 denomination only.', 'Demand is higher than expected.', 'Weekend cash requirement.', 'Cash level below threshold.']

/** BM / FFM cash forecasts and ALF forecasts (port of the frontend payout/business seed). */
export async function seedForecasts() {
  if (await CashForecast.exists({})) return { cashForecasts: 0, alfForecasts: 0 }
  const r = rng(3131)
  const { finance } = SEED_ACTORS
  const fc: Partial<CashForecastDoc>[] = []
  let n = 0
  for (const kind of ['BM', 'FFM'] as const) {
    const sites = await sitesOfType({ siteType: kind }, kind === 'BM' ? 8 : 4)
    for (const [i, s] of sites.entries()) {
      fc.push({
        forecastId: `FC-${String(++n).padStart(6, '0')}`, kind, date: '2026-11-24', atmId: s.atmId, siteId: s.siteId, frId: s.frId, state: s.state, city: s.district, bank: s.account?.bank ?? '—', nodalBranch: s.district, craFeasibility: 'CMS',
        morningBalancePaise: (480000 + Math.floor(r() * 350000)) * 100, dispensedPaise: (470000 + Math.floor(r() * 330000)) * 100, todaysIndentPaise: i % 3 === 0 ? 0 : 500000 * (1 + (i % 3)) * 100,
        requiredIndentPaise: (1250000 + (i % 4) * 500000) * 100, reason: REASONS[i % 4]!, status: i % 4 === 3 ? 'Submitted' : 'Draft', maker: finance.userId, makerName: finance.name, log: [{ at: new Date('2026-11-24T09:00:00+05:30'), by: finance.name, text: 'Created' }],
      })
    }
  }
  const sf = await sitesOfType({ siteType: { $in: ['SF', 'BM'] } }, 6)
  const alf: Partial<AlfForecastDoc>[] = sf.map((s, i) => ({
    alfFcId: `ALFFC-${String(i + 1).padStart(6, '0')}`, atmId: s.atmId, siteId: s.siteId, frId: s.frId, type: i % 2 ? 'Weekly' : 'Monthly', start: `2026-11-${String(20 + (i % 6)).padStart(2, '0')}`,
    reversal: `2026-11-${String(26 + (i % 3)).padStart(2, '0')}`, amountPaise: (150000 + (i % 4) * 100000) * 100, purpose: i % 2 ? 'Weekly ALF – Cash demand' : 'Monthly ALF as per request',
    status: i === 0 ? 'Submitted' : 'Draft', maker: finance.userId, makerName: finance.name, log: [{ at: new Date('2026-11-19T09:00:00+05:30'), by: finance.name, text: 'Created' }],
  }))
  // keep seeded ALF periods non-overlapping per ATM (a site may repeat when few exist)
  const seen = new Set<string>()
  const alfDocs = alf.filter((a) => (seen.has(a.atmId!) ? false : (seen.add(a.atmId!), true)))
  if (fc.length) await CashForecast.insertMany(fc)
  if (alfDocs.length) await AlfForecast.insertMany(alfDocs)
  await bumpCounter('FC', n)
  await bumpCounter('ALFFC', alf.length)
  return { cashForecasts: fc.length, alfForecasts: alfDocs.length }
}
