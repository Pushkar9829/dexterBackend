import { Router } from 'express'
import { z } from 'zod'
import { zMaster } from '../../../lib/masters.js'
import { notFound } from '../../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../../lib/pagination.js'
import { validate } from '../../../lib/validate.js'
import { canApprove, canCreate, canEdit, canView, requireSite, zDate, zMonth, zPaise, zPct } from '../common.js'
import { ZERO_DED, ZERO_TXN, calcFranchise } from './calc.js'
import {
  APPLICABLE_FOR, FREQUENCIES, GUARANTEE_TYPES, INCENTIVE_TO, INCENTIVE_TYPES, MAPPING_BENEFICIARIES, MODEL_TYPES, PLAN_CATEGORIES, PLAN_STATUSES, PayoutPlan, PlanMapping, RENTAL_KINDS, VERTICALS, type PlanDoc,
} from './model.js'
import * as svc from './service.js'

const rate = z.number().int().min(0)
const pair = z.object({ cash: rate, nonCash: rate })
const count = z.number().int().min(0)
const txnSlab = z.object({ from: count, to: count.nullable(), fr: pair, mf: pair, tl: pair })
const depositSlab = z.object({ from: count, to: count.nullable(), fr: rate, mf: rate, tl: rate })
const incentive = z.object({ name: z.string().trim().min(1).max(80), type: z.enum(INCENTIVE_TYPES), applicableTo: z.enum(INCENTIVE_TO), basis: z.string().trim().min(1).max(60), txnType: zMaster('incentiveTxnTypes'), threshold: count.nullable(), amount: zPaise, frequency: z.enum(FREQUENCIES) })
const rental = z.object({ kind: z.enum(RENTAL_KINDS), from: count, to: count.nullable(), amount: zPaise, applicableTo: z.enum(['Franchisee', 'MF']) })
/** Whole wizard payload (steps 1-4). Rates are integer paise per transaction; money is integer paise. */
export const planBody = z.object({
  code: z.string().regex(/^PLN\d{6}$/).optional(),
  name: z.string().trim().min(1).max(120),
  vertical: z.enum(VERTICALS),
  siteCategory: z.string().trim().min(1).max(80),
  /** Masters: 'payoutPlanTypes' (admin-editable). */
  planType: zMaster('payoutPlanTypes'),
  modelType: z.enum(MODEL_TYPES),
  applicableFor: z.enum(APPLICABLE_FOR),
  eligibility: z.string().trim().max(500),
  investment: z.object({ initial: zPaise, refundableDeposit: zPaise, upfrontFee: zPaise, gstRate: z.union([z.literal(0), z.literal(5), z.literal(12), z.literal(18), z.literal(28)]) }),
  planCategory: z.enum(PLAN_CATEGORIES),
  txnSlabs: z.array(txnSlab).max(50),
  depositSlabs: z.array(depositSlab).max(50),
  incentives: z.array(incentive).max(30).default([]),
  incentiveEligibility: z.string().max(500).optional(),
  incentiveRemarks: z.string().max(500).optional(),
  gstApplicable: z.boolean().default(true),
  rentalMg: z.array(rental).max(50).default([]),
  guaranteeType: z.enum(GUARANTEE_TYPES),
  noFixedMonthlyGuarantee: z.boolean().default(false),
  fixedFee: zPaise.default(0),
  tdsPct: zPct(30),
  effectiveFrom: zDate,
  effectiveTo: zDate.nullable().default(null),
})
const patchBody = planBody.omit({ code: true }).partial()
const ver = z.object({ code: z.string(), version: z.coerce.number().int().min(1) })
const reason = z.object({ reason: z.string().trim().min(3).max(500) })
const txnBody = z.object({ cash: count, nonCash: count, postCash: count, postNonCash: count, deposit: count })
const dedBody = z.object({ fixedFee: zPaise, negativeFixedFee: zPaise, iciciSr: zPaise, ntPenalty: zPaise, alf: zPaise, recovery: zPaise, waiver: zPaise, additionalRecovery: zPaise, credit: zPaise }).partial()

export const plansRouter = Router()
/**
 * Each listed row carries `pendingReactivation`: the re-activation request waiting on ANY version of that plan code
 * ({ version, reason, requestedBy, requestedByName, requestedAt }) or null, so the list can badge it and refuse a second request.
 */
async function withPendingReactivation(items: PlanDoc[]) {
  const codes = [...new Set(items.map((p) => p.code))]
  const pending = codes.length ? await PayoutPlan.find({ code: { $in: codes }, reactivation: { $ne: null } }, { code: 1, version: 1, reactivation: 1 }).lean<PlanDoc[]>() : []
  const byCode = new Map(pending.map((p) => [p.code, { version: p.version, ...p.reactivation! }]))
  return items.map((p) => ({ ...svc.planView(p), pendingReactivation: byCode.get(p.code) ?? null }))
}
plansRouter.get('/', canView, validate({ query: paginationQuery.extend({ status: z.enum(PLAN_STATUSES).optional(), vertical: z.enum(VERTICALS).optional(), allVersions: z.enum(['true', 'false']).optional(), reactivationPending: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
  const q = req.valid.query
  const filter: Record<string, unknown> = { ...pickFilters(q, ['status', 'vertical']), ...textFilter(q.q, ['code', 'name', 'siteCategory']) }
  // only versions with a re-activation awaiting approval (always version rows, not latest-per-code)
  if (q.reactivationPending === 'true') filter.reactivation = { $ne: null }
  if (q.allVersions === 'true' || q.reactivationPending === 'true') {
    const page = await paginate(PayoutPlan, filter, q, { defaultSort: '-code' })
    return res.json({ ...page, items: await withPendingReactivation(page.items as PlanDoc[]) })
  }
  // latest version per code
  const all = await PayoutPlan.find(filter).sort({ code: -1, version: -1 }).lean<PlanDoc[]>()
  const latest = new Map<string, PlanDoc>()
  for (const p of all) if (!latest.has(p.code)) latest.set(p.code, p) // sorted version desc → first is latest
  const items = [...latest.values()]
  const start = (q.page - 1) * q.limit
  res.json({ items: await withPendingReactivation(items.slice(start, start + q.limit)), page: q.page, limit: q.limit, total: items.length, pages: Math.max(1, Math.ceil(items.length / q.limit)) })
})
/** Plan resolution for a site (mapping → fallback). */
plansRouter.get('/resolve', canView, validate({ query: z.object({ atmId: z.string().min(3), month: zMonth }) }), async (req, res) => {
  const site = await requireSite(req.valid.query.atmId)
  const r = await svc.resolvePlan(site.atmId, req.valid.query.month)
  res.json({ atmId: site.atmId, month: req.valid.query.month, source: r.source, detail: r.detail, mappingId: r.mappingId, plan: r.plan ? { code: r.plan.code, version: r.plan.version, name: r.plan.name, tdsPct: r.plan.tdsPct } : null })
})
/** Validate a wizard payload without saving (step-by-step issues). */
plansRouter.post('/validate', canCreate, validate({ body: planBody }), async (req, res) => {
  const b = req.valid.body
  const issues = await svc.validatePlan({ ...b, code: b.code ?? 'PLN000000', version: 1 })
  res.json({ ok: !issues.length, issues, totals: svc.totalInvestment(b) })
})
plansRouter.post('/', canCreate, validate({ body: planBody }), async (req, res) => {
  res.status(201).json(svc.planView(await svc.createPlan(req.valid.body)))
})
plansRouter.get('/:code', canView, async (req, res) => {
  const versions = await PayoutPlan.find({ code: String(req.params.code) }).sort({ version: -1 }).lean<PlanDoc[]>()
  if (!versions.length) throw notFound('Plan')
  res.json({ code: req.params.code, active: versions.find((v) => v.status === 'Active')?.version ?? null, versions: versions.map(svc.planView) })
})
plansRouter.post('/:code/versions', canCreate, validate({ body: patchBody }), async (req, res) => {
  res.status(201).json(svc.planView(await svc.newVersion(String(req.params.code), req.valid.body)))
})
plansRouter.get('/:code/v/:version', canView, validate({ params: ver }), async (req, res) => {
  const p = await PayoutPlan.findOne(req.valid.params).lean<PlanDoc>()
  if (!p) throw notFound('Plan version')
  res.json(svc.planView(p))
})
plansRouter.patch('/:code/v/:version', canEdit, validate({ params: ver, body: patchBody }), async (req, res) => {
  res.json(svc.planView(await svc.updateDraft(req.valid.params.code, req.valid.params.version, req.valid.body)))
})
plansRouter.delete('/:code/v/:version', canEdit, validate({ params: ver }), async (req, res) => {
  await svc.deleteDraft(req.valid.params.code, req.valid.params.version)
  res.status(204).end()
})
plansRouter.post('/:code/v/:version/submit', canEdit, validate({ params: ver }), async (req, res) => {
  res.json(svc.planView(await svc.submitPlan(req.valid.params.code, req.valid.params.version)))
})
plansRouter.post('/:code/v/:version/approve', canApprove, validate({ params: ver, body: z.object({ note: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(svc.planView(await svc.approvePlan(req.valid.params.code, req.valid.params.version, req.valid.body.note)))
})
plansRouter.post('/:code/v/:version/reject', canApprove, validate({ params: ver, body: reason }), async (req, res) => {
  res.json(svc.planView(await svc.rejectPlan(req.valid.params.code, req.valid.params.version, req.valid.body.reason)))
})
plansRouter.post('/:code/v/:version/reactivate', canEdit, validate({ params: ver, body: reason }), async (req, res) => {
  res.json(svc.planView(await svc.requestReactivation(req.valid.params.code, req.valid.params.version, req.valid.body.reason)))
})
plansRouter.post('/:code/v/:version/reactivate/approve', canApprove, validate({ params: ver, body: z.object({ note: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(svc.planView(await svc.decideReactivation(req.valid.params.code, req.valid.params.version, true, req.valid.body.note)))
})
plansRouter.post('/:code/v/:version/reactivate/reject', canApprove, validate({ params: ver, body: reason }), async (req, res) => {
  res.json(svc.planView(await svc.decideReactivation(req.valid.params.code, req.valid.params.version, false, req.valid.body.reason)))
})
plansRouter.post('/:code/v/:version/deactivate', canApprove, validate({ params: ver, body: reason.extend({ effectiveTo: zDate.optional() }) }), async (req, res) => {
  res.json(svc.planView(await svc.deactivatePlan(req.valid.params.code, req.valid.params.version, req.valid.body.reason, req.valid.body.effectiveTo)))
})
/** Calculation preview with this plan version (no persistence). */
plansRouter.post('/:code/v/:version/preview', canView, validate({ params: ver, body: z.object({ txn: txnBody.partial().default({}), ded: dedBody.default({}), taxPct: zPct(30).optional() }) }), async (req, res) => {
  const p = await PayoutPlan.findOne(req.valid.params).lean<PlanDoc>()
  if (!p) throw notFound('Plan version')
  const b = req.valid.body
  res.json(calcFranchise(p, { ...ZERO_TXN, ...b.txn }, { ...ZERO_DED, ...b.ded }, b.taxPct ?? p.tdsPct))
})

// ── plan mappings ──
export const mappingsRouter = Router()
mappingsRouter.get('/', canView, validate({ query: paginationQuery.extend({ status: z.enum(['Pending Approval', 'Active', 'Rejected']).optional(), planCode: z.string().optional(), atmId: z.string().optional(), beneficiaryType: z.enum(MAPPING_BENEFICIARIES).optional() }) }), async (req, res) => {
  const q = req.valid.query
  const filter = { ...pickFilters(q, ['status', 'planCode', 'beneficiaryType']), ...(q.atmId ? { atmId: q.atmId.toUpperCase() } : {}), ...textFilter(q.q, ['atmId', 'siteId', 'beneficiaryName', 'planCode']) }
  res.json(await paginate(PlanMapping, filter, q))
})
mappingsRouter.post(
  '/',
  canCreate,
  validate({ body: z.object({ vertical: z.enum(VERTICALS), siteCategory: z.string().min(1), planCode: z.string().regex(/^PLN\d{6}$/), beneficiaryType: z.enum(MAPPING_BENEFICIARIES), effectiveFrom: zDate, effectiveTo: zDate.nullable().optional(), atmIds: z.array(z.string().trim().min(3).max(20)).min(1).max(1000), source: z.enum(['Individual', 'Bulk', 'Rule-based']).optional(), rule: z.string().max(300).optional(), remarks: z.string().max(300).optional() }) }),
  async (req, res) => {
    res.status(201).json(await svc.createMappings(req.valid.body))
  },
)
mappingsRouter.post('/:mappingId/approve', canApprove, validate({ body: z.object({ remarks: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(await svc.decideMapping(String(req.params.mappingId), true, req.valid.body.remarks))
})
mappingsRouter.post('/:mappingId/reject', canApprove, validate({ body: reason }), async (req, res) => {
  res.json(await svc.decideMapping(String(req.params.mappingId), false, req.valid.body.reason))
})
