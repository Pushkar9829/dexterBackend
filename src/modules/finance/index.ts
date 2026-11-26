// Finance router: /finance/<module> for every finance register (module rights 'Finance'; Franchisee blocked).
import { Router } from 'express'
import { requireRight } from '../../middleware/rbac.js'
import { acChangeRequests, accountOpenings, payoutAccounts } from './accounts/index.js'
import { clf } from './clf/index.js'
import { FIN_STATUSES } from './engine.js'
import { gstInvoices, gstMappings } from './gst/index.js'
import { salaries } from './salary/index.js'
import { sd } from './sd/index.js'
import { settlementBanks, settlementMappings } from './settlement/index.js'
import { staffExpenses } from './staffexpense/index.js'
import { tdsCompliance } from './tdscompliance/index.js'

export const FINANCE_MODULES = [gstMappings, gstInvoices, clf, sd, settlementBanks, settlementMappings, accountOpenings, acChangeRequests, payoutAccounts, salaries, staffExpenses, tdsCompliance]

export function financeRouter() {
  const r = Router()
  /** Finance hub: per-register status counts (approvals waiting etc.). */
  r.get('/summary', requireRight('Finance', 'View'), async (_req, res) => {
    const out: Record<string, Record<string, number>> = {}
    for (const m of FINANCE_MODULES) out[m.key] = Object.fromEntries(await Promise.all(FIN_STATUSES.map(async (s) => [s, await m.model.countDocuments({ status: s })] as const)))
    res.json({ modules: out, pendingApprovals: Object.values(out).reduce((a, c) => a + (c.Submitted ?? 0), 0) })
  })
  for (const m of FINANCE_MODULES) r.use(`/${m.key}`, m.router)
  return r
}
