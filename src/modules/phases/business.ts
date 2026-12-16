// Business modules: mounted on the authenticated /api/v1 router and seeded by seedAll. Owned by the Business build.
import type { Router } from 'express'
import { blockFranchisee } from '../../middleware/rbac.js'
import { legalRouter, myLegalRouter } from '../legal/routes.js'
import { installationsRouter, myInstallationsRouter, projectsRouter } from '../projects/routes.js'
import { onboardingRouter } from '../onboarding/routes.js'
import { hrmsRouter } from '../hrms/routes.js'
import { tasksRouter } from '../tasks/routes.js'
import { broadcastRouter, myBroadcastRouter } from '../broadcast/routes.js'
import { mailRouter } from '../mail/routes.js'
import { dashboardRouter, reportsRouter } from '../reports/routes.js'
import { myPrivacyRouter, privacyRouter } from '../privacy/routes.js'
import { seedBusiness } from '../projects/businessSeed.js'
import { seedPvcCompliance } from '../legal/pvcSeed.js'
import { closureRouter } from '../closure/routes.js'

export function mount(api: Router): void {
  // staff
  api.use('/legal', blockFranchisee, legalRouter)
  api.use('/projects', blockFranchisee, projectsRouter)
  api.use('/installations', blockFranchisee, installationsRouter)
  api.use('/onboarding', blockFranchisee, onboardingRouter)
  api.use('/hrms', blockFranchisee, hrmsRouter)
  api.use('/tasks', blockFranchisee, tasksRouter)
  api.use('/broadcasts', blockFranchisee, broadcastRouter)
  api.use('/mail', blockFranchisee, mailRouter)
  api.use('/reports', blockFranchisee, reportsRouter)
  api.use('/site-closures', blockFranchisee, closureRouter) // Site Closure & FNF Settlement (client spec 14.11.2026)
  // "My Privacy" is open to every signed-in user; mounted before the officer router so it is matched first
  api.use('/privacy/my', myPrivacyRouter)
  api.use('/privacy', blockFranchisee, privacyRouter)
  // dashboard summary + notices: staff get the company view, franchisees their own franchise
  api.use('/dashboard', dashboardRouter)
  // franchisee self-service (the phase-1 /my router lets franchisee requests fall through to these)
  api.use('/my/legal', myLegalRouter)
  api.use('/my/installations', myInstallationsRouter)
  api.use('/my/broadcasts', myBroadcastRouter)
  api.use('/my/privacy', myPrivacyRouter)
}

/** Deterministic demo data from the seeded sites / franchises / employees (each block only fills an empty collection). */
export async function seed(_opts: { reset?: boolean } = {}): Promise<Record<string, number>> {
  return { ...(await seedBusiness()), ...(await seedPvcCompliance()) }
}
