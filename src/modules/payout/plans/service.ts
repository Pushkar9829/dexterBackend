// Plans (§10): 4-step wizard data, slab validation, versioning by effectiveFrom, maker-checker activation, plan resolution
// for a site, and site-wise plan mappings (individual / bulk / rule-based) with overlap checks.
import { nextId, nextSeq } from '../../../db/counter.js'
import { sess, withTransaction } from '../../../db/transaction.js'
import { currentActor } from '../../../lib/context.js'
import { badRequest, conflict, notFound } from '../../../lib/errors.js'
import { audit } from '../../audit/service.js'
import { assertMaster } from '../../../lib/masters.js'
import { addDays, assertChecker, isBmSiteType, monthBounds, overlapsPeriod, parentsResolver, pctOf, sitesByAtm, today, trail, type SiteLite } from '../common.js'
import { BmSite, SiteCategory } from '../business/model.js'
import { PayoutPlan, PlanMapping, type PlanDoc, type PlanMappingDoc, type Vertical } from './model.js'

export type PlanInput = Omit<PlanDoc, 'code' | 'version' | 'status' | 'wasActive' | 'createdBy' | 'createdByName' | 'submittedBy' | 'approvedBy' | 'approvedByName' | 'approvedAt' | 'supersededBy' | 'history' | 'createdAt' | 'updatedAt'>
export type Issues = { step: 1 | 2 | 3 | 4; path: string; message: string }[]

// ── validation (frontend plans/model.ts) ─────────────────────────────────
type Range = { from: number; to: number | null }
/** No gaps, no overlaps, From < To, only the last row open-ended. */
export function validateRanges(rows: Range[], label: string, step: 2 | 3, path: string): Issues {
  const out: Issues = []
  if (!rows.length) out.push({ step, path, message: `Add at least one ${label} row.` })
  rows.forEach((r, i) => {
    const n = i + 1
    const p = `${path}.${i}`
    if (!Number.isInteger(r.from) || r.from < 0) out.push({ step, path: p, message: `Row ${n}: From must be a whole number ≥ 0.` })
    else if (r.to === null && i !== rows.length - 1) out.push({ step, path: p, message: `Row ${n}: only the last row can be open-ended ("Above").` })
    else if (r.to !== null && (!Number.isInteger(r.to) || r.to <= r.from)) out.push({ step, path: p, message: `Row ${n}: To must be greater than From.` })
    else if (i > 0) {
      const prev = rows[i - 1]!
      if (prev.to === null) out.push({ step, path: p, message: `Row ${n}: overlaps row ${i} (row ${i} is open-ended).` })
      else if (r.from > prev.to + 1) out.push({ step, path: p, message: `Row ${n}: gap — ${prev.to + 1} to ${r.from - 1} is not covered.` })
      else if (r.from <= prev.to) out.push({ step, path: p, message: `Row ${n}: overlaps row ${i} (From must be ${prev.to + 1}).` })
    }
  })
  return out
}
const MAX_RATE = 1_000_000 // ₹10,000 per txn in paise
const badRate = (n: number) => !Number.isInteger(n) || n < 0 || n > MAX_RATE

export async function validatePlan(p: PlanInput & { code: string; version: number }): Promise<Issues> {
  const out: Issues = []
  const s1 = (path: string, message: string) => out.push({ step: 1, path, message })
  // step 1 — details
  if (p.name.trim().length < 3) s1('name', 'Plan name needs at least 3 characters.')
  else if (await PayoutPlan.exists({ code: { $ne: p.code }, name: new RegExp(`^${p.name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).session(sess().session ?? null)) s1('name', 'Another plan already uses this name.')
  if (!/^PLN\d{6}$/.test(p.code)) s1('code', 'Plan code must be PLN followed by 6 digits.')
  const cat = await SiteCategory.findOne({ vertical: p.vertical, name: p.siteCategory, status: 'Active' }, { _id: 1 }, sess()).lean()
  if (!cat) s1('siteCategory', `"${p.siteCategory}" is not an active ${p.vertical} category.`)
  if (p.vertical === 'Business Model' && p.applicableFor !== 'MF') s1('applicableFor', 'Business Model plans can apply only to MF / Super MF (Franchisees cannot be mapped to BM sites).')
  if (!p.eligibility.trim()) s1('eligibility', 'Eligibility criteria is required.')
  const inv = p.investment
  if (inv.initial <= 0) s1('investment.initial', 'Enter the initial investment.')
  // step 2 — slabs
  out.push(...validateRanges(p.txnSlabs, 'transaction slab', 2, 'txnSlabs'))
  if (p.planCategory === 'Flat rate per TXN' && p.txnSlabs.length !== 1) out.push({ step: 2, path: 'txnSlabs', message: 'Flat rate per TXN uses a single rate row.' })
  p.txnSlabs.forEach((s, i) => {
    if ([s.fr.cash, s.fr.nonCash, s.mf.cash, s.mf.nonCash, s.tl.cash, s.tl.nonCash].some(badRate)) out.push({ step: 2, path: `txnSlabs.${i}`, message: `Row ${i + 1}: rates must be integer paise between 0 and ${MAX_RATE} (₹10,000) per TXN.` })
  })
  if (p.txnSlabs.length && p.txnSlabs.every((s) => !s.fr.cash && !s.fr.nonCash)) out.push({ step: 2, path: 'txnSlabs', message: 'Enter at least one non-zero Franchise rate (Cash or Non Cash) — all rates are ₹0.' })
  out.push(...validateRanges(p.depositSlabs, 'deposit commission', 2, 'depositSlabs'))
  p.depositSlabs.forEach((s, i) => {
    if ([s.fr, s.mf, s.tl].some(badRate)) out.push({ step: 2, path: `depositSlabs.${i}`, message: `Row ${i + 1}: rates must be integer paise between 0 and ${MAX_RATE}.` })
  })
  // step 3 — incentives + rental / MG
  p.incentives.forEach((x, i) => {
    const m =
      p.incentives.some((o, j) => j !== i && o.name.trim().toLowerCase() === x.name.trim().toLowerCase()) ? 'Incentive names must be unique.'
      : x.type === 'Threshold-Based' && (!x.threshold || x.threshold <= 0) ? 'Threshold-based incentives need a threshold > 0.'
      : x.amount <= 0 ? 'Incentive rate / amount must be greater than 0.'
      : x.type === 'One-Time' && x.frequency !== 'One-Time' ? 'One-time incentives must use the One-Time payment frequency.'
      : null
    if (m) out.push({ step: 3, path: `incentives.${i}`, message: `Incentive ${i + 1}: ${m}` })
  })
  if (!p.noFixedMonthlyGuarantee) {
    if (p.guaranteeType === 'None') out.push({ step: 3, path: 'guaranteeType', message: 'Guarantee type "None" requires the "No Fixed Monthly Guarantee (UF Model)" option.' })
    p.rentalMg.forEach((r, i) => {
      if (r.kind.includes('Waiver') && r.amount !== 0) out.push({ step: 3, path: `rentalMg.${i}`, message: `Row ${i + 1}: a waiver row must have ₹0 (NIL) amount.` })
      else if (!r.kind.includes('Waiver') && r.amount <= 0) out.push({ step: 3, path: `rentalMg.${i}`, message: `Row ${i + 1}: enter the monthly ${r.kind} amount.` })
    })
    for (const series of ['Rental', 'MG'] as const) {
      const rows = p.rentalMg.filter((r) => r.kind.startsWith(series)).sort((a, b) => a.from - b.from)
      const required = p.guaranteeType === 'Rental / MG Slab Based' || (series === 'Rental' && p.guaranteeType === 'Fixed Rental') || (series === 'MG' && p.guaranteeType === 'Fixed MG')
      if (required && !rows.length) out.push({ step: 3, path: 'rentalMg', message: `Add the ${series} slabs required by the "${p.guaranteeType}" guarantee type.` })
      if (rows.length) out.push(...validateRanges(rows, series, 3, `rentalMg[${series}]`))
    }
  }
  // step 4 — validity
  if (p.effectiveTo && p.effectiveTo < p.effectiveFrom) out.push({ step: 4, path: 'effectiveTo', message: 'Effective To must be on or after Effective From.' })
  const prevActive = await PayoutPlan.findOne({ code: p.code, version: { $lt: p.version }, status: 'Active' }, null, sess()).sort({ version: -1 }).lean()
  if (prevActive && p.effectiveFrom <= prevActive.effectiveFrom) out.push({ step: 4, path: 'effectiveFrom', message: `Version ${p.version} must start after version ${prevActive.version} (from ${prevActive.effectiveFrom}).` })
  if (p.tdsPct < 0 || p.tdsPct > 30) out.push({ step: 4, path: 'tdsPct', message: 'TDS must be between 0% and 30%.' })
  return out
}
async function assertValid(p: PlanInput & { code: string; version: number }) {
  const issues = await validatePlan(p)
  if (issues.length) throw badRequest('Plan validation failed', issues, 'PLAN_INVALID')
}

export const totalInvestment = (p: Pick<PlanDoc, 'investment'>) => {
  const gst = pctOf(p.investment.upfrontFee, p.investment.gstRate)
  return { gst, total: p.investment.initial + gst, consistent: p.investment.initial === p.investment.refundableDeposit + p.investment.upfrontFee }
}
export const planView = (p: PlanDoc) => ({ ...p, _id: undefined, totals: totalInvestment(p) })

// ── CRUD + versions ──────────────────────────────────────────────────────
async function loadVersion(code: string, version: number) {
  const p = await PayoutPlan.findOne({ code, version }, null, sess())
  if (!p) throw notFound('Plan version')
  return p
}

/**
 * Masters (admin-editable lists): plan type ('payoutPlanTypes') and incentive transaction type ('incentiveTxnTypes').
 * New values must be active; the values already on the version being edited / cloned stay valid when deactivated.
 */
async function assertPlanMasters(p: Partial<Pick<PlanInput, 'planType' | 'incentives'>>, stored?: Partial<Pick<PlanDoc, 'planType' | 'incentives'>>) {
  if (p.planType !== undefined) p.planType = (await assertMaster('payoutPlanTypes', p.planType, { allowStored: stored?.planType, field: 'planType' }))!
  if (p.incentives) {
    const was = (stored?.incentives ?? []).map((i) => i.txnType)
    for (const i of p.incentives) i.txnType = (await assertMaster('incentiveTxnTypes', i.txnType, { allowStored: was, field: 'incentives.txnType' }))!
  }
}

export async function createPlan(input: PlanInput & { code?: string }) {
  return withTransaction(async () => {
    let code = input.code
    if (code) {
      if (await PayoutPlan.exists({ code }).session(sess().session ?? null)) throw conflict(`Plan code ${code} already exists`, 'DUPLICATE')
    } else code = `PLN${String(await nextSeq('PLN', 900)).padStart(6, '0')}`
    const doc = { ...input, code, version: 1 }
    await assertPlanMasters(doc)
    await assertValid(doc)
    const a = currentActor()
    const [p] = await PayoutPlan.create([{ ...doc, status: 'Draft', wasActive: false, createdBy: a.userId, createdByName: a.name, history: [trail('Plan created', 'v1 draft')] }], sess())
    await audit({ entity: 'PayoutPlan', ref: `${code}#v1`, action: 'Plan created', after: p!.toObject() })
    return p!.toObject()
  })
}

/** Draft versions are edited in place; Active / Inactive / Pending are never edited (§10.3). */
export async function updateDraft(code: string, version: number, patch: Partial<PlanInput>) {
  return withTransaction(async () => {
    const p = await loadVersion(code, version)
    if (p.status !== 'Draft') throw conflict(`Only Draft versions can be edited (this one is ${p.status}). Create a new version instead.`, 'PLAN_LOCKED')
    const before = p.toObject()
    await assertPlanMasters(patch, before)
    p.set(patch)
    await assertValid({ ...(p.toObject() as PlanDoc) })
    p.history.push(trail('Draft updated'))
    await p.save(sess())
    await audit({ entity: 'PayoutPlan', ref: `${code}#v${version}`, action: 'Plan draft updated', before, after: p.toObject() })
    return p.toObject()
  })
}

/** Clone the latest version as the next Draft (default effectiveFrom = later of today / latest start + 1 day). */
export async function newVersion(code: string, patch: Partial<PlanInput>) {
  return withTransaction(async () => {
    const latest = await PayoutPlan.findOne({ code }, null, sess()).sort({ version: -1 }).lean()
    if (!latest) throw notFound('Plan')
    if (await PayoutPlan.exists({ code, status: { $in: ['Draft', 'Pending Approval'] } }).session(sess().session ?? null)) throw conflict('This plan already has an open Draft / Pending version', 'OPEN_VERSION')
    const version = latest.version + 1
    const t = today()
    const from = latest.effectiveFrom >= t ? addDays(latest.effectiveFrom, 1) : t
    const base: Record<string, unknown> = { ...(latest as any) }
    for (const k of ['_id', 'createdAt', 'updatedAt', 'approvedAt', 'approvedBy', 'approvedByName', 'submittedBy', 'supersededBy', 'history']) delete base[k]
    const a = currentActor()
    const doc: any = { ...base, effectiveFrom: from, effectiveTo: null, ...patch, code, version, status: 'Draft', wasActive: false, createdBy: a.userId, createdByName: a.name, history: [trail(`Version ${version} created from v${latest.version}`)] }
    await assertPlanMasters(doc, latest)
    await assertValid(doc)
    const [p] = await PayoutPlan.create([doc], sess())
    await audit({ entity: 'PayoutPlan', ref: `${code}#v${version}`, action: 'Plan version created', after: p!.toObject() })
    return p!.toObject()
  })
}

export async function deleteDraft(code: string, version: number) {
  return withTransaction(async () => {
    const p = await loadVersion(code, version)
    if (p.status !== 'Draft') throw conflict('Only Draft versions can be deleted', 'PLAN_LOCKED')
    await PayoutPlan.deleteOne({ _id: p._id }, sess())
    await audit({ entity: 'PayoutPlan', ref: `${code}#v${version}`, action: 'Draft plan version deleted', before: p.toObject() })
  })
}

export async function submitPlan(code: string, version: number) {
  return withTransaction(async () => {
    const p = await loadVersion(code, version)
    if (p.status !== 'Draft') throw conflict(`Plan is ${p.status}`, 'INVALID_STATE')
    await assertValid(p.toObject() as PlanDoc)
    p.status = 'Pending Approval'
    p.submittedBy = currentActor().userId
    p.history.push(trail('Submitted for approval'))
    await p.save(sess())
    await audit({ entity: 'PayoutPlan', ref: `${code}#v${version}`, action: 'Plan submitted for approval', after: { status: p.status } })
    return p.toObject()
  })
}

/** Checker activation: the older Active version stops the day before and becomes Inactive (kept for history). */
export async function approvePlan(code: string, version: number, note?: string) {
  return withTransaction(async () => {
    const p = await loadVersion(code, version)
    if (p.status !== 'Pending Approval') throw conflict(`Plan is ${p.status}, not Pending Approval`, 'INVALID_STATE')
    assertChecker(p.submittedBy ?? p.createdBy, 'a plan version')
    await assertValid(p.toObject() as PlanDoc)
    const dayBefore = addDays(p.effectiveFrom, -1)
    const olds = await PayoutPlan.find({ code, version: { $lt: version }, status: 'Active' }, null, sess())
    for (const o of olds) {
      o.status = 'Inactive'
      o.effectiveTo = o.effectiveTo && o.effectiveTo < dayBefore ? o.effectiveTo : dayBefore
      closePeriod(o, o.effectiveTo)
      o.supersededBy = version
      o.history.push(trail(`Superseded by version ${version}`))
      await o.save(sess())
    }
    const a = currentActor()
    p.status = 'Active'
    p.wasActive = true
    p.activePeriods = [{ from: p.effectiveFrom, to: p.effectiveTo ?? null }]
    p.approvedBy = a.userId
    p.approvedByName = a.name
    p.approvedAt = new Date()
    p.history.push(trail('Approved and activated', note))
    await p.save(sess())
    await audit({ entity: 'PayoutPlan', ref: `${code}#v${version}`, action: 'Plan approved and activated', detail: olds.length ? `Superseded v${olds.map((o) => o.version).join(', v')}` : undefined, after: { status: 'Active' } })
    return p.toObject()
  })
}

export async function rejectPlan(code: string, version: number, reason: string) {
  return withTransaction(async () => {
    const p = await loadVersion(code, version)
    if (p.status !== 'Pending Approval') throw conflict(`Plan is ${p.status}, not Pending Approval`, 'INVALID_STATE')
    assertChecker(p.submittedBy ?? p.createdBy, 'a plan version')
    p.status = 'Draft'
    p.submittedBy = undefined
    p.history.push(trail('Rejected — returned to Draft', reason))
    await p.save(sess())
    await audit({ entity: 'PayoutPlan', ref: `${code}#v${version}`, action: 'Plan rejected', detail: reason })
    return p.toObject()
  })
}

export async function deactivatePlan(code: string, version: number, reason: string, effectiveTo?: string) {
  return withTransaction(async () => {
    const p = await loadVersion(code, version)
    if (p.status !== 'Active') throw conflict('Only an Active plan can be deactivated', 'INVALID_STATE')
    p.status = 'Inactive'
    p.effectiveTo = effectiveTo ?? today()
    closePeriod(p, p.effectiveTo)
    p.history.push(trail('Deactivated', reason))
    await p.save(sess())
    await audit({ entity: 'PayoutPlan', ref: `${code}#v${version}`, action: 'Plan deactivated', detail: reason })
    return p.toObject()
  })
}

/**
 * Re-activate an Inactive (deactivated, not superseded) version — maker request, checker approval. Refused when the
 * code has a newer version or another Active version. On approval the version is Active again with no end date.
 */
export async function requestReactivation(code: string, version: number, reason: string) {
  return withTransaction(async () => {
    const p = await loadVersion(code, version)
    if (p.status !== 'Inactive') throw conflict(`Only an Inactive plan can be re-activated (this one is ${p.status})`, 'INVALID_STATE')
    if (p.supersededBy) throw conflict(`v${version} was superseded by v${p.supersededBy} — re-activate is only for deactivated versions`, 'SUPERSEDED')
    if (p.reactivation) throw conflict('A re-activation is already awaiting approval', 'PENDING_EXISTS')
    if (await PayoutPlan.exists({ code, $or: [{ version: { $gt: version } }, { status: 'Active' }] }).session(sess().session ?? null)) throw conflict('This plan has a newer or another Active version', 'NEWER_VERSION')
    const a = currentActor()
    p.reactivation = { reason, requestedBy: a.userId, requestedByName: a.name, requestedAt: new Date() }
    p.history.push(trail('Re-activation requested', reason))
    await p.save(sess())
    await audit({ entity: 'PayoutPlan', ref: `${code}#v${version}`, action: 'Plan re-activation requested', detail: reason })
    return p.toObject()
  })
}
export async function decideReactivation(code: string, version: number, approve: boolean, note?: string) {
  return withTransaction(async () => {
    const p = await loadVersion(code, version)
    if (p.status !== 'Inactive' || !p.reactivation) throw conflict('No re-activation is awaiting approval', 'INVALID_STATE')
    assertChecker(p.reactivation.requestedBy, 'a plan re-activation')
    const before = { status: p.status, effectiveTo: p.effectiveTo }
    if (approve) {
      if (await PayoutPlan.exists({ code, status: 'Active' }).session(sess().session ?? null)) throw conflict('Another version of this plan is Active', 'NEWER_VERSION')
      const a = currentActor()
      // a new active period starts today — the gap since the deactivation stays a gap (no retro-active payouts)
      const periods = periodsOf(p.toObject() as PlanDoc)
      p.activePeriods = [...periods, { from: today() > (periods.at(-1)?.to ?? '') ? today() : addDays(periods.at(-1)!.to!, 1), to: null }]
      p.status = 'Active'
      p.effectiveTo = null
      p.wasActive = true
      p.approvedBy = a.userId
      p.approvedByName = a.name
      p.approvedAt = new Date()
    }
    p.reactivation = null
    p.history.push(trail(approve ? 'Re-activated' : 'Re-activation rejected', note))
    await p.save(sess())
    await audit({ entity: 'PayoutPlan', ref: `${code}#v${version}`, action: approve ? 'Plan re-activated' : 'Plan re-activation rejected', detail: note, before, after: { status: p.status, effectiveTo: p.effectiveTo } })
    return p.toObject()
  })
}

// ── active periods (re-activation keeps the gap) ─────────────────────────
/** Periods the version was in force; legacy versions without history: effectiveFrom – effectiveTo. */
export function periodsOf(p: Pick<PlanDoc, 'effectiveFrom' | 'effectiveTo' | 'activePeriods'>) {
  return p.activePeriods?.length ? p.activePeriods.map((x) => ({ from: x.from, to: x.to ?? null })) : [{ from: p.effectiveFrom, to: p.effectiveTo ?? null }]
}
function closePeriod(p: { effectiveFrom: string; effectiveTo: string | null; activePeriods?: { from: string; to: string | null }[] }, to: string) {
  const periods = periodsOf(p)
  const last = periods.at(-1)!
  if (last.to === null || last.to > to) last.to = to < last.from ? last.from : to
  p.activePeriods = periods
}
const inForceDuring = (p: Pick<PlanDoc, 'effectiveFrom' | 'effectiveTo' | 'activePeriods'>, start: string, end: string) => periodsOf(p).some((x) => x.from <= end && (x.to === null || x.to >= start))

// ── plan resolution ──────────────────────────────────────────────────────
export type Resolved = { plan: PlanDoc | null; source: 'Plan Mapping' | 'Fallback' | 'None'; detail: string; mappingId?: string }
/** Versions that were in force (Active, or historically active and since superseded) at some point of the month. */
async function inForce(month: string) {
  const { start, end } = monthBounds(month)
  const rows = await PayoutPlan.find({ wasActive: true, effectiveFrom: { $lte: end }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: start } }] }, null, sess()).lean<PlanDoc[]>()
  return rows.filter((p) => inForceDuring(p, start, end))
}
/**
 * Plan for an ATM in a month: an Active Franchisee plan mapping overlapping the month (its exact version) first;
 * else the longest-standing Franchise Model plan in force that month — earliest effectiveFrom of the code's first
 * activated version, then plan code — using that code's latest version in force in the month.
 */
export async function resolvePlan(atmId: string, month: string, cache?: { candidates?: PlanDoc[]; all?: PlanDoc[] }): Promise<Resolved> {
  const { start, end } = monthBounds(month)
  const m = await PlanMapping.findOne({ atmId: atmId.toUpperCase(), status: 'Active', beneficiaryType: 'Franchisee', effectiveFrom: { $lte: end }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: start } }] }, null, sess()).sort({ effectiveFrom: -1 }).lean()
  if (m) {
    const p = await PayoutPlan.findOne({ code: m.planCode, version: m.planVersion }, null, sess()).lean<PlanDoc>()
    if (p) return { plan: p, source: 'Plan Mapping', detail: `Plan Mapping ${m.mappingId} · ${p.code} v${p.version}`, mappingId: m.mappingId }
  }
  const candidates = (cache?.candidates ?? (await inForce(month))).filter((p) => p.vertical === 'Franchise Model')
  if (cache && !cache.candidates) cache.candidates = candidates
  if (!candidates.length) return { plan: null, source: 'None', detail: 'No active Franchise Model plan' }
  const all = cache?.all ?? (await PayoutPlan.find({ wasActive: true }, { code: 1, version: 1, effectiveFrom: 1 }, sess()).lean<PlanDoc[]>())
  if (cache && !cache.all) cache.all = all
  const since = new Map<string, string>()
  for (const p of all) if (!since.has(p.code) || p.effectiveFrom < since.get(p.code)!) since.set(p.code, p.effectiveFrom)
  const byCode = new Map<string, PlanDoc>()
  for (const p of candidates) {
    const cur = byCode.get(p.code)
    if (!cur || p.effectiveFrom > cur.effectiveFrom || (p.effectiveFrom === cur.effectiveFrom && p.version > cur.version)) byCode.set(p.code, p)
  }
  const pick = [...byCode.values()].sort((a, b) => (since.get(a.code) ?? a.effectiveFrom).localeCompare(since.get(b.code) ?? b.effectiveFrom) || a.code.localeCompare(b.code))[0]!
  return { plan: pick, source: 'Fallback', detail: `Active plan ${pick.code} v${pick.version} (no site-wise mapping)` }
}

// ── site-wise plan mappings ──────────────────────────────────────────────
export type MapInput = { vertical: Vertical; siteCategory: string; planCode: string; beneficiaryType: PlanMappingDoc['beneficiaryType']; effectiveFrom: string; effectiveTo?: string | null; atmIds: string[]; source?: PlanMappingDoc['source']; rule?: string; remarks?: string }
const BM_FRANCHISEE_MSG = 'Franchisees cannot add, own or map Business Model Sites. Only eligible Master Franchisees and Super Master Franchisees can be assigned BM Sites (§2.3).'

async function siteCategoryOf(site: SiteLite) {
  if (isBmSiteType(site)) {
    const bm = await BmSite.findOne({ atmId: site.atmId, status: 'Active', approval: 'Approved' }, null, sess()).lean()
    if (!bm) return { vertical: 'Business Model' as Vertical, category: null, bm }
    const c = await SiteCategory.findOne({ code: bm.category }, null, sess()).lean()
    return { vertical: 'Business Model' as Vertical, category: c?.name ?? null, bm }
  }
  return { vertical: 'Franchise Model' as Vertical, category: site.machineType === 'CRM' ? 'WLA CRM' : 'WLA ATM', bm: null }
}

/** Creates one Pending Approval mapping per valid site; invalid sites are skipped with the reason (bulk runs keep going). */
export async function createMappings(input: MapInput) {
  return withTransaction(async () => {
    const plan = await PayoutPlan.findOne({ code: input.planCode, status: 'Active' }, null, sess()).sort({ version: -1 }).lean()
    if (!plan) throw badRequest(`Plan ${input.planCode} has no approved (Active) version`, undefined, 'PLAN_NOT_ACTIVE')
    if (plan.vertical !== input.vertical) throw badRequest(`Plan ${plan.code} is a ${plan.vertical} plan`, undefined, 'VERTICAL_MISMATCH')
    if (input.vertical === 'Business Model' && input.beneficiaryType === 'Franchisee') throw badRequest(BM_FRANCHISEE_MSG, undefined, 'BM_FRANCHISEE')
    if (plan.applicableFor === 'Franchisee' && input.beneficiaryType !== 'Franchisee') throw badRequest(`Plan ${plan.code} applies to Franchisees only`, undefined, 'BENEFICIARY_MISMATCH')
    if (plan.applicableFor === 'MF' && input.beneficiaryType === 'Franchisee') throw badRequest(`Plan ${plan.code} applies to MF / Super MF only`, undefined, 'BENEFICIARY_MISMATCH')
    if (input.effectiveFrom < plan.effectiveFrom) throw badRequest(`Plan v${plan.version} is valid from ${plan.effectiveFrom}`, undefined, 'BEFORE_PLAN')
    if (input.effectiveTo && input.effectiveTo < input.effectiveFrom) throw badRequest('Effective To must be on or after Effective From')
    if (plan.effectiveTo && (!input.effectiveTo || input.effectiveTo > plan.effectiveTo)) throw badRequest(`Plan v${plan.version} ends on ${plan.effectiveTo} — set Effective To on or before it`, undefined, 'AFTER_PLAN')
    const sites = await sitesByAtm(input.atmIds)
    const parents = parentsResolver()
    const a = currentActor()
    const created: PlanMappingDoc[] = []
    const skipped: { atmId: string; reason: string }[] = []
    const seen = new Set<string>()
    for (const raw of input.atmIds) {
      const atmId = raw.trim().toUpperCase()
      const skip = (reason: string) => skipped.push({ atmId, reason })
      if (seen.has(atmId)) {
        skip('Duplicate ATM ID in this run')
        continue
      }
      seen.add(atmId)
      const site = sites.get(atmId)
      if (!site) {
        skip('ATM ID is not in the Site Master')
        continue
      }
      const en = await siteCategoryOf(site)
      if (en.vertical !== input.vertical) {
        skip(`${atmId} is a ${en.vertical} site (${site.siteType}); the two verticals never share sites`)
        continue
      }
      if (input.vertical === 'Business Model' && !en.category) {
        skip(`${atmId} is not an approved site in the Business Model site master`)
        continue
      }
      if (en.category !== input.siteCategory) {
        skip(`${atmId} belongs to site category "${en.category}", not "${input.siteCategory}"`)
        continue
      }
      let benId: string | undefined
      let benName: string | undefined
      if (en.bm) {
        benId = input.beneficiaryType === 'MF' ? en.bm.mfId : en.bm.superMfId
        benName = input.beneficiaryType === 'MF' ? en.bm.mfName : en.bm.superMfName
      } else {
        const pr = await parents(site.frId)
        if (input.beneficiaryType === 'Franchisee') [benId, benName] = [site.frId, pr.frName]
        else if (input.beneficiaryType === 'MF') [benId, benName] = [pr.mfId, pr.mfName]
        else [benId, benName] = [pr.smfId, pr.smfName]
      }
      if (!benId) {
        skip(`${atmId} has no ${input.beneficiaryType} in its hierarchy`)
        continue
      }
      const clashes = (await PlanMapping.find({ atmId, beneficiaryType: input.beneficiaryType, status: { $ne: 'Rejected' } }, null, sess()).lean()).filter((x) => overlapsPeriod(x.effectiveFrom, x.effectiveTo, input.effectiveFrom, input.effectiveTo ?? null))
      if (clashes.length) {
        const x = clashes[0]!
        skip(`${atmId} already has plan ${x.planCode} v${x.planVersion} for ${x.beneficiaryType} ${x.effectiveFrom} – ${x.effectiveTo ?? 'open'} (${x.status}). Only one plan per site, beneficiary and period is allowed (§10.3)`)
        continue
      }
      const [m] = await PlanMapping.create(
        [{ mappingId: await nextId('PMAP', 5), vertical: input.vertical, siteCategory: input.siteCategory, planCode: plan.code, planVersion: plan.version, atmId, siteId: site.siteId, beneficiaryType: input.beneficiaryType, beneficiaryId: benId, beneficiaryName: benName, effectiveFrom: input.effectiveFrom, effectiveTo: input.effectiveTo ?? null, status: 'Pending Approval', source: input.source ?? (input.atmIds.length > 1 ? 'Bulk' : 'Individual'), rule: input.rule, remarks: input.remarks, maker: a.userId, makerName: a.name }],
        sess(),
      )
      created.push(m!.toObject())
    }
    await audit({ entity: 'PayoutPlanMapping', ref: plan.code, action: `Plan mapping: ${created.length} created, ${skipped.length} skipped`, detail: input.rule, after: { created: created.map((c) => c.mappingId), skipped } })
    return { created, skipped }
  })
}

export async function decideMapping(mappingId: string, approve: boolean, remarks?: string) {
  return withTransaction(async () => {
    const m = await PlanMapping.findOne({ mappingId }, null, sess())
    if (!m) throw notFound('Plan mapping')
    if (m.status !== 'Pending Approval') throw conflict(`Mapping is already ${m.status}`, 'INVALID_STATE')
    assertChecker(m.maker, 'a plan mapping')
    if (approve) {
      const plan = await PayoutPlan.findOne({ code: m.planCode, version: m.planVersion }, null, sess()).lean()
      if (!plan || plan.status !== 'Active') throw conflict(`${m.planCode} v${m.planVersion} is no longer Active — reject and re-map to the current version`, 'PLAN_NOT_ACTIVE')
      const active = await PlanMapping.find({ atmId: m.atmId, beneficiaryType: m.beneficiaryType, status: 'Active', mappingId: { $ne: mappingId } }, null, sess()).lean()
      if (active.some((x) => overlapsPeriod(x.effectiveFrom, x.effectiveTo, m.effectiveFrom, m.effectiveTo))) throw conflict('An overlapping Active mapping exists for this site and beneficiary', 'MAPPING_OVERLAP')
    }
    const a = currentActor()
    m.status = approve ? 'Active' : 'Rejected'
    m.checker = a.userId
    m.checkerName = a.name
    m.remarks = remarks
    m.decidedAt = new Date()
    await m.save(sess())
    await audit({ entity: 'PayoutPlanMapping', ref: mappingId, action: approve ? 'Plan mapping approved' : 'Plan mapping rejected', detail: remarks, after: { status: m.status } })
    return m.toObject()
  })
}

