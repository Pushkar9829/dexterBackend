// Payout Management router: /payout/* (staff — Payout spec §18 roles) and /payout/self/* (Franchisee self-service).
import { Router } from 'express'
import { z } from 'zod'
import { paginate, paginationQuery } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { AuditLog } from '../audit/model.js'
import { beneficiariesRouter, tlRouter } from './accounts/routes.js'
import { BeneficiaryAccount, TlRule, TlShare } from './accounts/model.js'
import { alertReviewsRouter } from './alerts/routes.js'
import { businessRouter } from './business/routes.js'
import { BmExpense, BmSite } from './business/model.js'
import { canView, sumP, zMonth } from './common.js'
import { historyRouter, monthlyRouter, selfRouter } from './monthly/routes.js'
import { PayoutBatch, PayoutLine, effNet } from './monthly/model.js'
import { PayoutPlan, PlanMapping } from './plans/model.js'
import { mappingsRouter, plansRouter } from './plans/routes.js'
import { getRules, pendingRules, rulesRouter } from './rules/index.js'

/**
 * Overview + deterministic "AI" insights (rule-based anomaly flags; no model involved — Phase 5 adds ML with
 * model/version logging): month totals, approvals waiting, pending §21 decisions, and line-level anomalies.
 */
async function overview(month?: string) {
  const batches = await PayoutBatch.find(month ? { month } : {}, { trail: 0, releases: 0 }).lean()
  const byStatus = Object.fromEntries([...new Set(batches.map((b) => b.status))].map((s) => [s, batches.filter((b) => b.status === s).length]))
  const live = batches.filter((b) => b.status !== 'Rejected')
  const paidBatches = live.filter((b) => ['Released', 'Completed'].includes(b.status)).map((b) => b.batchId)
  const paid = await PayoutLine.find({ batchId: { $in: paidBatches }, utrStatus: 'Reconciled' }, { net: 1, adjTotal: 1 }).lean()
  const rules = await getRules()
  const pending = {
    planApprovals: await PayoutPlan.countDocuments({ status: 'Pending Approval' }),
    mappingApprovals: await PlanMapping.countDocuments({ status: 'Pending Approval' }),
    batchApprovals: batches.filter((b) => b.status === 'Pending Approval').length,
    beneficiaryApprovals: await BeneficiaryAccount.countDocuments({ status: 'Pending' }),
    tlRuleApprovals: await TlRule.countDocuments({ status: 'Pending' }),
    tlShareApprovals: await TlShare.countDocuments({ approval: 'Pending' }),
    bmSiteApprovals: await BmSite.countDocuments({ approval: 'Pending' }),
    expenseApprovals: await BmExpense.countDocuments({ status: 'Recorded' }),
    financeRuleDecisions: pendingRules(rules).length,
  }
  // insights on the approved / released lines of the month (or all)
  const lineFilter: Record<string, unknown> = { batchId: { $in: live.filter((b) => ['Approved', 'Released', 'Completed'].includes(b.status)).map((b) => b.batchId) } }
  const lines = await PayoutLine.find(lineFilter, { atmId: 1, month: 1, net: 1, adjTotal: 1, planCode: 1, pay: 1, holdReason: 1, txn: 1 }).lean()
  const insights: { kind: string; severity: 'High' | 'Medium' | 'Low'; atmId?: string; detail: string }[] = []
  for (const l of lines) {
    if (!l.planCode && l.txn.cash + l.txn.nonCash > 0) insights.push({ kind: 'No plan', severity: 'High', atmId: l.atmId, detail: `${l.month}: transactions but no plan resolved — paid ₹0` })
    if (effNet(l) < 0) insights.push({ kind: 'Negative net', severity: 'Medium', atmId: l.atmId, detail: `${l.month}: net ${effNet(l)} paise (§21-12 ${rules.negativeProfitTreatment ?? 'pending'})` })
    if (l.pay === 'On Hold') insights.push({ kind: 'Payment held', severity: 'Medium', atmId: l.atmId, detail: l.holdReason ?? 'On hold' })
  }
  // month-on-month swing > 50 % for the same ATM
  const byAtm = new Map<string, { month: string; net: number }[]>()
  for (const l of lines) byAtm.set(l.atmId, [...(byAtm.get(l.atmId) ?? []), { month: l.month, net: effNet(l) }])
  for (const [atm, xs] of byAtm) {
    const s = xs.sort((a, b) => a.month.localeCompare(b.month))
    for (let i = 1; i < s.length; i++) {
      const prev = s[i - 1]!.net
      const cur = s[i]!.net
      if (prev > 0 && Math.abs(cur - prev) * 2 > prev) insights.push({ kind: 'Unusual swing', severity: 'Low', atmId: atm, detail: `${s[i]!.month}: net ${cur} vs ${prev} paise last month` })
    }
  }
  return {
    month: month ?? 'all',
    batches: { total: batches.length, byStatus },
    amounts: { gross: sumP(live.map((b) => b.gross)), tds: sumP(live.map((b) => b.tds)), net: sumP(live.map((b) => b.net + (b.adjustments ?? 0))), paid: sumP(paid.map((l) => effNet(l))) },
    pending,
    insights: insights.slice(0, 200),
    insightEngine: 'rules-v1 (deterministic heuristics)',
  }
}

export function payoutRouter() {
  const r = Router()
  r.use('/self', selfRouter) // Franchisee self-service (before the staff-only guards)
  r.get('/overview', canView, validate({ query: z.object({ month: zMonth.optional() }) }), async (req, res) => {
    res.json(await overview(req.valid.query.month))
  })
  r.get('/audit', canView, validate({ query: paginationQuery.extend({ ref: z.string().optional() }) }), async (req, res) => {
    const q = req.valid.query
    res.json(await paginate(AuditLog, { entity: /^Payout/, ...(q.ref ? { ref: q.ref } : {}) }, { ...q, sort: q.sort ?? '-at' }))
  })
  r.use('/rules', rulesRouter)
  r.use('/plans', plansRouter)
  r.use('/plan-mappings', mappingsRouter)
  r.use('/beneficiaries', beneficiariesRouter)
  r.use('/tl', tlRouter)
  r.use('/batches', monthlyRouter)
  r.use('/history', historyRouter)
  r.use('/bm', businessRouter)
  r.use('/alert-reviews', alertReviewsRouter) // Finance View to read; Finance Approve or Edit to review
  return r
}
