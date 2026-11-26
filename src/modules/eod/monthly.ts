// CRM Monthly EOD (Operations §5.5) — the source is auto-selected by the site's funding model:
//   Full Funding → CBR Master (daily denomination CBR + CBR master records)
//   Self Funding → Cash Loading Master records
// The two sources never mix (§19.1). The EOD side is the CRM EOD cash acknowledgements written to the history
// ledger (loaded amount per day) — a day mismatches when the acknowledged amount differs from the source. Only
// reviews / corrections / accepted differences / sign-offs are persisted (eod_monthly); rows are derived on the fly.
// NOTE: the exact matching formula is pending Finance / Operations sign-off (§5.5 dev req. 5).
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { CashLoadingRecord } from '../cashloading/model.js'
import { CbrDaily, CbrRecord, qtyPaise } from '../cbr/model.js'
import { franchiseNameOf, todayIst } from '../cbr/shared.js'
import { Site, type SiteDoc } from '../sites/model.js'
import { emitWorkflow, getConfig } from '../workflow/service.js'
import { EodHistory, MonthlyEod, type MonthlyMetaDoc, type MoneyKey } from './model.js'
import { eodFundingOf } from './service.js'

export const FORMULA_PENDING_NOTE = 'Exact matching formula, closing logic and exception handling are pending Finance / Operations finalisation (spec §5.5).'
export const BUSINESS_CLOSE_NOTE = 'Machines close at 10:30 PM; cash reconciliation is done the next day, so each EOD day runs 10:30 PM → 10:30 PM.'
type Money = Record<MoneyKey, number>
export type MonthlyStatus = 'Month open' | 'Matched' | 'Mismatch' | 'Under Review' | 'Corrected' | 'Reconciled' | 'Verified' | 'Approved'

const monthlyIdOf = (month: string, siteId: string) => `MEOD-${month}-${siteId}`
const currentMonth = () => todayIst().slice(0, 7)

async function sourceDays(site: Pick<SiteDoc, 'atmId'>, funding: 'Full Funding' | 'Self Funding', month: string) {
  const days = new Map<string, Money>()
  const live = { atmId: site.atmId, date: { $regex: `^${month}-` }, status: { $nin: ['Draft', 'Rejected'] } }
  let origin: string
  if (funding === 'Full Funding') {
    const daily = await CbrDaily.find({ atmId: site.atmId, date: { $regex: `^${month}-` } }).sort('date').lean()
    for (const d of daily) days.set(d.date, { opening: qtyPaise(d.groups.opening), loaded: qtyPaise(d.groups.replenishment), dispensed: qtyPaise(d.groups.dispensed), closing: qtyPaise(d.groups.closing) })
    const recs = await CbrRecord.find(live).lean()
    for (const x of recs) days.set(x.date, { ...(days.get(x.date) ?? { opening: 0, closing: 0 }), loaded: x.amountPaise, dispensed: x.cashWithdrawalPaise } as Money)
    origin = `CBR Master (${recs.length} record(s)) · daily CBR (${daily.length} day(s))`
  } else {
    const recs = await CashLoadingRecord.find(live).sort('date').lean()
    for (const x of recs) days.set(x.date, { opening: x.openingBalancePaise, loaded: x.amountPaise, dispensed: x.cashWithdrawalPaise, closing: 0 })
    origin = `Cash Loading Master (${recs.length} record(s))`
  }
  const sorted = [...days.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  let open = sorted[0]?.[1].opening ?? 0
  for (const [, v] of sorted) {
    v.opening = open
    v.closing = open + v.loaded - v.dispensed
    open = v.closing
  }
  return { origin, days: sorted.map(([date, v]) => ({ date, v })) }
}

const sum = (xs: Money[]): Money => ({ opening: xs[0]?.opening ?? 0, loaded: xs.reduce((s, x) => s + x.loaded, 0), dispensed: xs.reduce((s, x) => s + x.dispensed, 0), closing: xs[xs.length - 1]?.closing ?? 0 })

export async function buildMonthly(site: Pick<SiteDoc, 'siteId' | 'atmId' | 'frId' | 'siteType' | 'machineType'>, month: string, metaIn?: MonthlyMetaDoc | null) {
  const funding = eodFundingOf(site.siteType)
  if (!funding || site.machineType !== 'CRM') return null
  const monthlyId = monthlyIdOf(month, site.siteId)
  const meta = metaIn !== undefined ? metaIn : await MonthlyEod.findOne({ monthlyId }).lean()
  const m = meta ?? { corrections: [], accepted: [], reviews: [] }
  const src = await sourceDays(site, funding, month)
  const acks = await EodHistory.find({ atmId: site.atmId, date: { $regex: `^${month}-` }, source: { $ne: 'NCR / Perto EOD mark' } }).lean()
  const ackBy = new Map<string, number>()
  for (const h of acks) ackBy.set(h.date, (ackBy.get(h.date) ?? 0) + (h.amountPaise ?? 0))
  const dates = new Set([...src.days.map((d) => d.date), ...ackBy.keys()])
  const srcBy = new Map(src.days.map((d) => [d.date, d.v]))
  const days = [...dates].sort().map((date) => {
    const s = srcBy.get(date) ?? { opening: 0, loaded: 0, dispensed: 0, closing: 0 }
    const eod: Money = { ...s }
    if (ackBy.has(date)) {
      eod.loaded = ackBy.get(date)!
      eod.closing = s.opening + eod.loaded - s.dispensed
    }
    for (const c of m.corrections) if (c.date === date) eod[c.field] = c.valuePaise
    const corrected = [...m.corrections].reverse().find((c) => c.date === date)
    const accepted = m.accepted.find((a) => a.date === date)
    const differs = eod.closing !== s.closing || eod.loaded !== s.loaded || eod.dispensed !== s.dispensed
    return { date, source: s, eod, eodAcknowledged: ackBy.has(date), corrected, accepted, mismatch: differs && !accepted }
  })
  const mismatchDays = days.filter((d) => d.mismatch).length
  const status: MonthlyStatus = meta?.approvedBy ? 'Approved' : meta?.verifiedBy ? 'Verified' : month >= currentMonth() ? 'Month open'
    : mismatchDays ? (m.reviews.length ? 'Under Review' : 'Mismatch') : meta?.reconciledBy ? 'Reconciled' : m.corrections.length || m.accepted.length ? 'Corrected' : 'Matched'
  return {
    monthlyId, month, siteId: site.siteId, atmId: site.atmId, frId: site.frId, franchiseName: await franchiseNameOf(site.frId), funding,
    source: funding === 'Full Funding' ? 'CBR Master' : 'Cash Loading Master', sourceOrigin: src.origin, days,
    totals: { source: sum(days.map((d) => d.source)), eod: sum(days.map((d) => d.eod)) }, mismatchDays, status, meta: m,
    notes: { formula: FORMULA_PENDING_NOTE, businessClose: BUSINESS_CLOSE_NOTE },
  }
}
export type MonthlyRow = NonNullable<Awaited<ReturnType<typeof buildMonthly>>>

export async function listMonthly(q: { month: string; frId?: string; atmId?: string; page: number; limit: number }) {
  const f: Record<string, unknown> = { machineType: 'CRM', siteType: { $in: ['FFM', 'SF'] } }
  if (q.frId) f.frId = q.frId
  if (q.atmId) f.atmId = q.atmId.toUpperCase()
  const [sites, total] = await Promise.all([Site.find(f, { siteId: 1, atmId: 1, frId: 1, siteType: 1, machineType: 1 }).sort('atmId').skip((q.page - 1) * q.limit).limit(q.limit).lean(), Site.countDocuments(f)])
  const metas = await MonthlyEod.find({ monthlyId: { $in: sites.map((s) => monthlyIdOf(q.month, s.siteId)) } }).lean()
  const byId = new Map(metas.map((x) => [x.monthlyId, x]))
  const items = []
  for (const s of sites) {
    const row = await buildMonthly(s, q.month, byId.get(monthlyIdOf(q.month, s.siteId)) ?? null)
    if (row) items.push({ ...row, days: undefined, dayCount: row.days.length })
  }
  return { month: q.month, items, page: q.page, limit: q.limit, total, pages: Math.max(1, Math.ceil(total / q.limit)) }
}

export async function getMonthly(siteRef: string, month: string, franchiseId?: string) {
  const site = await Site.findOne({ $or: [{ siteId: siteRef }, { atmId: siteRef.toUpperCase() }], ...(franchiseId ? { frId: franchiseId } : {}) }).lean()
  if (!site) throw notFound('Site')
  const row = await buildMonthly(site, month)
  if (!row) throw badRequest('Monthly EOD applies to CRM machines on Full Funding / Self Funding sites only', undefined, 'MONTHLY_NOT_APPLICABLE')
  return row
}

async function mutate(siteRef: string, month: string, fn: (meta: MonthlyMetaDoc, row: MonthlyRow) => Promise<string | void> | string | void, what: string) {
  await withTransaction(async () => {
    const row = await getMonthly(siteRef, month)
    const doc = (await MonthlyEod.findOne({ monthlyId: row.monthlyId }, null, sess())) ?? new MonthlyEod({ monthlyId: row.monthlyId, month, siteId: row.siteId, atmId: row.atmId, frId: row.frId, corrections: [], accepted: [], reviews: [] })
    const before = doc.toObject()
    const detail = await fn(doc as unknown as MonthlyMetaDoc, row)
    await doc.save(sess())
    await audit({ entity: 'Monthly EOD', ref: row.monthlyId, action: what, detail: detail || undefined, before, after: doc.toObject() })
  })
  return getMonthly(siteRef, month)
}

const lockedGuard = (m: MonthlyMetaDoc) => {
  if (m.verifiedBy) throw conflict('Verified months are locked', 'MONTH_LOCKED')
}

export function reviewMonthly(siteRef: string, month: string, text: string, kind: 'Review' | 'Reconcile') {
  return mutate(siteRef, month, async (m, row) => {
    const a = currentActor()
    m.reviews.push({ at: new Date(), by: a.userId, byName: a.name, text, kind })
    if (kind === 'Reconcile' && !row.mismatchDays && !m.verifiedBy) Object.assign(m, { reconciledBy: a.userId, reconciledByName: a.name, reconciledAt: new Date() })
    if (row.mismatchDays)
      await emitWorkflow({ module: 'EOD', event: 'Pending', refId: row.monthlyId, frId: row.frId, vars: { Record_ID: row.monthlyId, Site_ID: row.siteId, ATM_ID: row.atmId, Franchise_Name: row.franchiseName, Current_Status: 'Under Review' }, nextAction: { title: `Resolve Monthly EOD mismatch – ${row.atmId} ${month}`, dueHours: 48 } })
    return text
  }, kind === 'Reconcile' ? 'Monthly EOD reconciliation note' : 'Monthly EOD review')
}

export function correctDay(siteRef: string, month: string, date: string, field: MoneyKey, valuePaise: number, reason: string) {
  return mutate(siteRef, month, (m, row) => {
    lockedGuard(m)
    const day = row.days.find((d) => d.date === date)
    if (!day) throw notFound('Day')
    const a = currentActor()
    m.corrections.push({ date, field, oldPaise: day.eod[field], valuePaise, reason, by: a.userId, byName: a.name, at: new Date() })
    return `${date} ${field}: ${day.eod[field]} → ${valuePaise} · ${reason}`
  }, 'Monthly EOD day corrected')
}

export function acceptDifference(siteRef: string, month: string, date: string, reason: string) {
  return mutate(siteRef, month, (m, row) => {
    lockedGuard(m)
    if (!row.days.some((d) => d.date === date)) throw notFound('Day')
    const a = currentActor()
    m.accepted = [...m.accepted.filter((x) => x.date !== date), { date, reason, by: a.userId, byName: a.name, at: new Date() }]
    return `${date}: ${reason}`
  }, 'Monthly EOD difference accepted')
}

export function verifyMonthly(siteRef: string, month: string) {
  return mutate(siteRef, month, async (m, row) => {
    const a = currentActor()
    if (row.status === 'Month open') throw conflict('The month is still running', 'MONTH_OPEN')
    if (row.mismatchDays) throw conflict(`${row.mismatchDays} mismatch day(s) still open — correct or accept them first`, 'MISMATCH_OPEN')
    if (m.verifiedBy) throw conflict('Already verified', 'ALREADY_VERIFIED')
    if ([...m.corrections, ...m.accepted].some((c) => c.by === a.userId)) throw forbidden('Maker-checker: you corrected this month, another user must verify', 'MAKER_CHECKER')
    Object.assign(m, { verifiedBy: a.userId, verifiedByName: a.name, verifiedAt: new Date() })
    const cfg = await getConfig()
    await emitWorkflow({ module: 'EOD', event: 'Pending', refId: row.monthlyId, frId: row.frId, vars: { Record_ID: row.monthlyId, Site_ID: row.siteId, ATM_ID: row.atmId, Franchise_Name: row.franchiseName, Current_Status: 'Verified' }, nextAction: { title: `Approve Monthly EOD – ${row.atmId} ${month}`, ownerId: cfg.approverEmployeeId, dueHours: 48 } })
  }, 'Monthly EOD verified')
}

export function approveMonthly(siteRef: string, month: string) {
  return mutate(siteRef, month, async (m, row) => {
    const a = currentActor()
    if (!m.verifiedBy) throw conflict('Verify first', 'NOT_VERIFIED')
    if (m.approvedBy) throw conflict('Already approved', 'ALREADY_APPROVED')
    if (m.verifiedBy === a.userId) throw forbidden('Maker-checker: the verifier cannot approve', 'MAKER_CHECKER')
    Object.assign(m, { approvedBy: a.userId, approvedByName: a.name, approvedAt: new Date() })
    await emitWorkflow({ module: 'EOD', event: 'Approve', refId: row.monthlyId, frId: row.frId, vars: { Record_ID: row.monthlyId, Site_ID: row.siteId, ATM_ID: row.atmId, Current_Status: 'Approved' } })
  }, 'Monthly EOD approved')
}
