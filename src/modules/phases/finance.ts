// Phase 4 — Payout Management + Finance: mounted on the authenticated /api/v1 router and seeded by seedAll.
//   /payout/*       Payout Management (Payout spec §18 roles; MIS view-only); /payout/self/* Franchisee self-service
//   /finance/*      Finance registers (module rights 'Finance'; Franchisee blocked)
import type { Router } from 'express'
import { blockFranchisee } from '../../middleware/rbac.js'
import { financeRouter } from '../finance/index.js'
import { myFinanceRouter } from '../finance/self.js'
import { gstFranchiseRouter, gstStaffRouter } from '../finance/gst/routes.js'
import { seedAcChangeRequests, seedFinance } from '../finance/seed.js'
import { seedFinanceSpec } from '../finance/seedSpec.js'
import { payoutRouter } from '../payout/index.js'
import { seedDemoFranchisePayout, seedPayout } from '../payout/seed.js'

export function mount(api: Router): void {
  api.use('/payout', payoutRouter())
  api.use('/finance/gst', blockFranchisee, gstStaffRouter()) // GST engine: monthly run, exceptions, payments, dispatch log, export
  api.use('/finance', blockFranchisee, financeRouter())
  // Franchisee self-service (the /my router already refused non-franchise users)
  api.use('/my/finance', myFinanceRouter)
  api.use('/my/gst', gstFranchiseRouter()) // franchise GST invoices: popup, signed-copy upload
}

/** Deterministic demo data from the seeded sites / franchises (no-op when already seeded). */
export async function seed(_opts: { reset?: boolean } = {}): Promise<Record<string, number>> {
  // additive demo blocks run every time (each is idempotent) so an existing database picks them up with --keep
  return { ...(await seedPayout()), ...(await seedFinance()), ...(await seedDemoFranchisePayout()), ...(await seedAcChangeRequests()), ...(await seedFinanceSpec()) }
}
