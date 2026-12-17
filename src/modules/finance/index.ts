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
import { approvalChainRouter, getChain, stageAllowed } from './approvalChain.js'
import { clfLimitRouter, dynamicLimits } from './clfLimit.js'
import { groupsRouter } from './groups.js'
import { periodLockRouter } from './periodLock.js'
import { financeScopeFilter, financeScopeRouter } from './scope.js'
import { sdLedger } from './sd/index.js'
import { accountMapRouter } from './accountMap.js'
import { overageExtras, overagePayments } from './overage/index.js'
import { iciciSr, iciciSrExtras } from './iciciSr/index.js'

export const FINANCE_MODULES = [gstMappings, gstInvoices, clf, sd, settlementBanks, settlementMappings, accountOpenings, acChangeRequests, payoutAccounts, salaries, staffExpenses, tdsCompliance, overagePayments, iciciSr]

export function financeRouter() {
  const r = Router()
  /** Finance hub: per-register status counts (approvals waiting etc.), scoped to the user's finance data scope. */
  r.get('/summary', requireRight('Finance', 'View'), async (req, res) => {
    const scope = await financeScopeFilter(req.auth?.userId)
    const out: Record<string, Record<string, number>> = {}
    for (const m of FINANCE_MODULES) out[m.key] = Object.fromEntries(await Promise.all(FIN_STATUSES.map(async (s) => [s, await m.model.countDocuments({ ...scope, status: s })] as const)))
    res.json({ modules: out, pendingApprovals: Object.values(out).reduce((a, c) => a + (c.Submitted ?? 0) + (c.Verified ?? 0), 0) })
  })
  /** Finance dashboard (spec §8.1): the 11 money KPIs, amounts in paise. */
  r.get('/dashboard', requireRight('Finance', 'View'), async (req, res) => {
    const scope = await financeScopeFilter(req.auth?.userId)
    const sdRows = await sd.model.find(scope, { status: 1, data: 1 }).lean()
    const ledger = await sdLedger()
    const limits = await dynamicLimits()
    const gst = await gstInvoices.model.find(scope, { status: 1, data: 1, ext: 1 }).lean()
    const sum = (rows: any[], f: (r: any) => number) => rows.reduce((a, r) => a + (Number(f(r)) || 0), 0)
    const gstA = gst.filter((g) => g.status === 'Approved')
    // GST payments live in ext.payments (partial payments; reversed ones excluded); data.paidAmount mirrors them for old records.
    const paidOf = (g: any) => {
      const ps = (Array.isArray(g.ext?.payments) ? g.ext.payments : []).filter((p: any) => !p.voided)
      return ps.length ? sum(ps, (p: any) => p.amount) : Number(g.data.paidAmount) || 0
    }
    const netOf = (g: any) => Number(g.data.netAmount ?? g.data.invoiceAmount) || 0
    const totalPaid = sum(gstA, paidOf)
    res.json({
      kpis: {
        totalSd: sum(sdRows.filter((r) => r.status !== 'Rejected'), (r) => r.data.amount),
        approvedSd: sum(sdRows.filter((r) => r.status === 'Approved'), (r) => r.data.amount),
        pendingSd: ledger.kpis.pending,
        totalClf: sum(limits, (l) => l.limit),
        utilizedClf: sum(limits, (l) => l.utilized),
        availableClf: sum(limits, (l) => l.available),
        gstInvoices: gst.filter((g) => g.status !== 'Rejected').length,
        pendingGstInvoices: gst.filter((g) => ['Draft', 'Submitted', 'Verified'].includes(g.status)).length,
        paymentPending: sum(gstA, (g) => Math.max(0, netOf(g) - paidOf(g))),
        totalPaid,
        reconciledInvoices: gstA.filter((g) => netOf(g) > 0 && paidOf(g) >= netOf(g)).length,
      },
      overLimitFranchises: limits.filter((l) => l.overLimit).length,
    })
  })
  /** Approval management (spec §7): what waits at Finance and at Admin across the two-stage registers. */
  r.get('/approvals', requireRight('Finance', 'View'), async (req, res) => {
    const scope = await financeScopeFilter(req.auth?.userId)
    const role = req.auth?.role
    const items = []
    for (const m of FINANCE_MODULES.filter((x) => x.twoStage)) {
      const chain = await getChain(m.key)
      const rows = await (m.model as any).find({ ...scope, status: { $in: ['Submitted', 'Verified'] } }, { recordId: 1, status: 1, siteId: 1, atmId: 1, frId: 1, data: 1, createdByName: 1, verifiedByName: 1, updatedAt: 1, createdBy: 1, submittedBy: 1, verifiedBy: 1 }).sort({ updatedAt: 1 }).lean()
      for (const r0 of rows as any[]) {
        const stage = r0.status === 'Submitted' ? 'verify' : 'approve'
        const mine = [r0.createdBy, r0.submittedBy, r0.verifiedBy].includes(req.auth?.userId)
        items.push({ register: m.key, label: m.label, recordId: r0.recordId, stage, siteId: r0.siteId, atmId: r0.atmId, frId: r0.frId, amount: r0.data.amount ?? r0.data.clfAmount ?? r0.data.netAmount ?? r0.data.invoiceAmount, createdByName: r0.createdByName, verifiedByName: r0.verifiedByName, waitingSince: r0.updatedAt, canAct: !mine && !!role && (await stageAllowed(req.auth!, m.key, stage, chain)) })
      }
    }
    res.json({ items, atFinance: items.filter((i) => i.stage === 'verify').length, atAdmin: items.filter((i) => i.stage === 'approve').length })
  })
  r.use('/approval-chain', approvalChainRouter())
  r.use('/periods', periodLockRouter())
  r.use('/groups', groupsRouter())
  r.use('/clf-limits', clfLimitRouter())
  r.use('/scopes', financeScopeRouter())
  r.use('/accounts', accountMapRouter()) // UAT 07.12 §8-§10: site accounts + site-wise master record
  // client spec 14.11.2026: options / look-up / export / Excel upload, before the register routes (GET /:id)
  r.use('/overage-payments', overageExtras())
  r.use('/icici-sr', iciciSrExtras())
  for (const m of FINANCE_MODULES) r.use(`/${m.key}`, m.router)
  return r
}
