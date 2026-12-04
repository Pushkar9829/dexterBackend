// Operations A modules: mounted on the authenticated /api/v1 router and seeded by seedAll. Owned by the Operations A build.
// Cash operations: §17 permission enforcement, CBR (Full Funding) / Cash Loading (Self Funding) masters, ALF, EOD
// (Routine / Cash Audit / Monthly) and Forecasting. Franchise self-service lives under /my/* (Franchisee only).
import type { Router } from 'express'
import { alfRouter, alfSelfRouter } from '../alf/routes.js'
import { seedAlf } from '../alf/seed.js'
import { cashLoadingRouter, cashLoadingSelfRouter } from '../cashloading/routes.js'
import { cbrRouter, cbrSelfRouter } from '../cbr/routes.js'
import { cashSubmissionRouter, cashSubmissionSelfRouter } from '../cbr/indentSubmissions.js'
import { seedCashMasters } from '../cbr/seed.js'
import { eodRouter, eodSelfRouter } from '../eod/routes.js'
import { seedEod, seedMonthlyEodOct } from '../eod/seed.js'
import { forecastRouter, forecastSelfRouter } from '../forecast/routes.js'
import { seedForecasts } from '../forecast/seed.js'
import { opsPermRouter } from '../opsperm/routes.js'

export function mount(api: Router): void {
  api.use('/ops-permissions', opsPermRouter)
  api.use('/cbr', cbrRouter)
  api.use('/cash-loading', cashLoadingRouter)
  api.use('/alf', alfRouter)
  api.use('/eod', eodRouter)
  api.use('/forecast', forecastRouter)
  api.use('/cash-submissions', cashSubmissionRouter) // franchise app indent / withdrawal submissions (CBR / Cash Loading View)
  // franchise self-service (the phase-1 /my router already limits /my/* to Franchisee users)
  api.use('/my/cbr', cbrSelfRouter)
  api.use('/my/cash-loading', cashLoadingSelfRouter)
  api.use('/my/alf', alfSelfRouter)
  api.use('/my/eod', eodSelfRouter)
  api.use('/my/forecast', forecastSelfRouter)
  api.use('/my/cash-submissions', cashSubmissionSelfRouter) // §2.1 daily indent + cash withdrawal from the franchise app
}

export async function seed(_opts: { reset?: boolean } = {}): Promise<Record<string, number>> {
  // the Operations permission matrix itself is seeded by phase 1 (seedRbac → ops_permissions)
  const cash = await seedCashMasters()
  const alf = await seedAlf()
  const eod = await seedEod()
  const fc = await seedForecasts()
  const monthly = await seedMonthlyEodOct()
  return { ...cash, ...alf, ...eod, ...fc, ...monthly }
}
