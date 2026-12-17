// CRM Monthly EOD (Operations §5.5) — the source is auto-selected by the site's funding model:
//   Full Funding → CBR Master (daily denomination CBR + CBR master records)
//   Self Funding → Cash Loading Master records
// The two sources never mix (§19.1). The EOD side is the CRM EOD cash acknowledgements written to the history
// ledger (loaded amount per day) — a day mismatches when the acknowledged amount differs from the source.
// Source rows: APPROVED (locked) CBR / Cash Loading records only. Business day: machines close at 10:30 PM, so a record
// or acknowledgement entered on its own date at or after 22:30 IST counts for the NEXT day and is flagged (afterCutoff).
// Storage: reviews / corrections / sign-offs in eod_monthly (meta); the computed rows are stored as the Monthly EOD
// master in eod_monthly_rows — refreshed on demand (every read / action) and by the daily job (refreshMonthlyMaster).
// NOTE: the exact matching formula is pending Finance / Operations sign-off (§5.5 dev req. 5).
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { CashLoadingRecord } from '../cashloading/model.js'
import { CbrDaily, CbrRecord, qtyPaise } from '../cbr/model.js'
import { docRefs, franchiseNameOf, isoAdd, todayIst } from '../cbr/shared.js'
import { dmsMonthTotals } from '../dms/service.js'
import { Site, type SiteDoc } from '../sites/model.js'
import { emitWorkflow, getConfig } from '../workflow/service.js'
import { EodHistory, MonthlyEod, MonthlyEodRow, type MonthlyBalances, type MonthlyMachineType, type MonthlyMetaDoc, type MoneyKey } from './model.js'
import { eodFundingOf } from './service.js'

export const FORMULA_PENDING_NOTE = 'Exact matching formula, closing logic and exception handling are pending Finance / Operations finalisation (spec §5.5).'
export const BUSINESS_CLOSE_NOTE = 'Machines close at 10:30 PM; cash reconciliation is done the next day, so each EOD day runs 10:30 PM → 10:30 PM.'
type Money = Record<MoneyKey, number>
export type MonthlyStatus = 'Month open' | 'Matched' | 'Mismatch' | 'Under Review' | 'Corrected' | 'Reconciled' | 'Verified' | 'Approved'

const monthlyIdOf = (month: string, siteId: string) => `MEOD-${month}-${siteId}`
const currentMonth = () => todayIst().slice(0, 7)

/** 10:30 PM cut-off (§5.5): business close time in IST. */
export const CUTOFF_HHMM = '22:30'
/** Business date of an entry dated `date` and recorded at `at`: on its own date at / after 22:30 IST → next day. */
export function businessDateOf(date: string, at?: Date | string | null): { date: string; afterCutoff: boolean } {
  if (!at) return { date, afterCutoff: false }
  const ist = new Date(new Date(at).getTime() + 330 * 60_000).toISOString()
  if (ist.slice(0, 10) === date && ist.slice(11, 16) >= CUTOFF_HHMM) return { date: isoAdd(date, 1), afterCutoff: true }
  return { date, afterCutoff: false }
}
/** Stored dates that can fall into `month` after the cut-off shift: the month plus the last day of the month before. */
const monthWindow = (month: string) => ({ $gte: isoAdd(`${month}-01`, -1), $lte: `${month}-31` })

async function sourceDays(site: Pick<SiteDoc, 'atmId'>, funding: 'Full Funding' | 'Self Funding', month: string) {
  const days = new Map<string, Money>()
  const late = new Map<string, string[]>()
  const flag = (date: string, ref: string) => late.set(date, [...(late.get(date) ?? []), ref])
  // only approved (locked) master records feed the reconciliation (§5.5 / §16)
  const live = { atmId: site.atmId, date: monthWindow(month), status: 'Approved' }
  let origin: string
  if (funding === 'Full Funding') {
    const daily = await CbrDaily.find({ atmId: site.atmId, date: { $regex: `^${month}-` } }).sort('date').lean()
    for (const d of daily) days.set(d.date, { opening: qtyPaise(d.groups.opening), loaded: qtyPaise(d.groups.replenishment), dispensed: qtyPaise(d.groups.dispensed), closing: qtyPaise(d.groups.closing) })
    const recs = await CbrRecord.find(live).lean()
    const byDate = new Map<string, { loaded: number; dispensed: number }>()
    let used = 0
    for (const x of recs) {
      const b = businessDateOf(x.date, x.trail?.submittedAt)
      if (!b.date.startsWith(`${month}-`)) continue
      used++
      if (b.afterCutoff) flag(b.date, x.recordId)
      const t = byDate.get(b.date) ?? { loaded: 0, dispensed: 0 }
      byDate.set(b.date, { loaded: t.loaded + x.amountPaise, dispensed: t.dispensed + x.cashWithdrawalPaise })
    }
    // the approved CBR master record of a day replaces the daily-sheet loaded / dispensed figures of that day
    for (const [date, t] of byDate) days.set(date, { ...(days.get(date) ?? { opening: 0, closing: 0 }), ...t } as Money)
    origin = `CBR Master (${used} approved record(s)) · daily CBR (${daily.length} day(s))`
  } else {
    const recs = await CashLoadingRecord.find(live).sort('date').lean()
    let used = 0
    for (const x of recs) {
      const b = businessDateOf(x.date, x.trail?.submittedAt)
      if (!b.date.startsWith(`${month}-`)) continue
      used++
      if (b.afterCutoff) flag(b.date, x.recordId)
      const cur = days.get(b.date)
      days.set(b.date, cur ? { ...cur, loaded: cur.loaded + x.amountPaise, dispensed: cur.dispensed + x.cashWithdrawalPaise } : { opening: x.openingBalancePaise, loaded: x.amountPaise, dispensed: x.cashWithdrawalPaise, closing: 0 })
    }
    origin = `Cash Loading Master (${used} approved record(s))`
  }
  const sorted = [...days.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  let open = sorted[0]?.[1].opening ?? 0
  for (const [, v] of sorted) {
    v.opening = open
    v.closing = open + v.loaded - v.dispensed
    open = v.closing
  }
  return { origin, days: sorted.map(([date, v]) => ({ date, v })), late }
}

const sum = (xs: Money[]): Money => ({ opening: xs[0]?.opening ?? 0, loaded: xs.reduce((s, x) => s + x.loaded, 0), dispensed: xs.reduce((s, x) => s + x.dispensed, 0), closing: xs[xs.length - 1]?.closing ?? 0 })

/** Site Master machine type → Monthly EOD machine type (client UAT 16.12.2026: CRM, every other machine = ATM). */
export const machineTypeOf = (machineType?: string | null): MonthlyMachineType => (machineType === 'CRM' ? 'CRM' : 'ATM')

export async function buildMonthly(site: Pick<SiteDoc, 'siteId' | 'atmId' | 'frId' | 'siteType' | 'machineType'>, month: string, metaIn?: MonthlyMetaDoc | null) {
  // client UAT 16.12.2026: Funding Type "FFM - CRM / FFM - ATM / SF - CRM / SF - ATM" — every machine on a Full / Self
  // Funding site has a Monthly EOD (before: CRM machines only)
  const funding = eodFundingOf(site.siteType)
  if (!funding) return null
  const monthlyId = monthlyIdOf(month, site.siteId)
  const meta = metaIn !== undefined ? metaIn : await MonthlyEod.findOne({ monthlyId }).lean()
  const m = meta ?? { corrections: [], accepted: [], reviews: [] }
  const src = await sourceDays(site, funding, month)
  const acks = await EodHistory.find({ atmId: site.atmId, date: monthWindow(month), source: { $ne: 'NCR / Perto EOD mark' } }).lean()
  const ackBy = new Map<string, number>()
  for (const h of acks) {
    const b = businessDateOf(h.date, h.at)
    if (!b.date.startsWith(`${month}-`)) continue
    if (b.afterCutoff) src.late.set(b.date, [...(src.late.get(b.date) ?? []), h.refId])
    ackBy.set(b.date, (ackBy.get(b.date) ?? 0) + (h.amountPaise ?? 0))
  }
  const dates = new Set([...src.days.map((d) => d.date), ...ackBy.keys(), ...src.late.keys()])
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
    return { date, source: s, eod, eodAcknowledged: ackBy.has(date), corrected, accepted, mismatch: differs && !accepted, afterCutoff: src.late.get(date) ?? [] }
  })
  const mismatchDays = days.filter((d) => d.mismatch).length
  const afterCutoff = days.reduce((n, d) => n + d.afterCutoff.length, 0)
  // client UAT 16.12.2026: the DMS database (Operations › DMS Database) feeds the "Fund Movements as per DMS" figures —
  // its report-month totals of Actual ATM Dispense / Customer Deposit (ICD) prefill dmsDispense / icdDeposit when those
  // are still empty in the saved balances (user-entered values are never overwritten).
  const dmsTotals = await dmsMonthTotals(site.atmId, month)
  const dms = dmsTotals
    ? {
        ...dmsTotals,
        source: 'DMS database',
        prefill: {
          ...(meta?.balances?.dmsDispense == null ? { dmsDispense: dmsTotals.dispensePaise } : {}),
          // CRM machines have no DMS deposit figure (Deposit TXN excluded, 17.12.2026): ICD Deposit is not prefilled
          ...(meta?.balances?.icdDeposit == null && dmsTotals.icdPaise != null ? { icdDeposit: dmsTotals.icdPaise } : {}),
        },
      }
    : null
  const status: MonthlyStatus = meta?.approvedBy ? 'Approved' : meta?.verifiedBy ? 'Verified' : month >= currentMonth() ? 'Month open'
    : mismatchDays ? (m.reviews.length ? 'Under Review' : 'Mismatch') : meta?.reconciledBy ? 'Reconciled' : m.corrections.length || m.accepted.length ? 'Corrected' : 'Matched'
  return {
    monthlyId, month, siteId: site.siteId, atmId: site.atmId, frId: site.frId, franchiseName: await franchiseNameOf(site.frId), funding,
    machineType: meta?.balances?.machineType ?? machineTypeOf(site.machineType),
    source: funding === 'Full Funding' ? 'CBR Master' : 'Cash Loading Master', sourceOrigin: src.origin, days,
    totals: { source: sum(days.map((d) => d.source)), eod: sum(days.map((d) => d.eod)) }, mismatchDays, afterCutoff, status, meta: m, dms,
    notes: { formula: FORMULA_PENDING_NOTE, businessClose: BUSINESS_CLOSE_NOTE },
  }
}
export type MonthlyRow = NonNullable<Awaited<ReturnType<typeof buildMonthly>>>

/** Store / refresh the Monthly EOD master row (eod_monthly_rows) for a computed month. */
export async function saveMonthlyRow(row: MonthlyRow, by = currentActor().name) {
  const doc = {
    monthlyId: row.monthlyId, month: row.month, siteId: row.siteId, atmId: row.atmId, frId: row.frId, franchiseName: row.franchiseName, funding: row.funding, source: row.source, sourceOrigin: row.sourceOrigin,
    days: row.days.map((d) => ({ date: d.date, source: d.source, eod: d.eod, eodAcknowledged: d.eodAcknowledged, mismatch: d.mismatch, afterCutoff: d.afterCutoff })),
    totals: row.totals, mismatchDays: row.mismatchDays, afterCutoff: row.afterCutoff, status: row.status, generatedAt: new Date(), generatedBy: by,
  }
  await MonthlyEodRow.updateOne({ monthlyId: row.monthlyId }, { $set: doc }, { upsert: true })
}

/** Generate / refresh the stored Monthly EOD master for every CRM site on Full / Self Funding (job + on demand). */
export async function refreshMonthlyMaster(month = currentMonth(), filter: { siteId?: string; frId?: string } = {}) {
  const sites = await Site.find({ machineType: 'CRM', siteType: { $in: ['FFM', 'SF'] }, ...filter }, { siteId: 1, atmId: 1, frId: 1, siteType: 1, machineType: 1 }).lean()
  let saved = 0
  for (const site of sites) {
    const row = await buildMonthly(site, month)
    if (!row) continue
    await saveMonthlyRow(row, 'System (Monthly EOD refresh)')
    saved++
  }
  return { month, sites: sites.length, saved }
}
/** Daily job: refresh the running month and the previous month (late approvals / corrections land there). */
export async function monthlyMasterJob() {
  const cur = currentMonth()
  const prev = isoAdd(`${cur}-01`, -1).slice(0, 7)
  return [await refreshMonthlyMaster(prev), await refreshMonthlyMaster(cur)]
}

export async function listMonthly(q: { month: string; frId?: string; atmId?: string; funding?: 'Full Funding' | 'Self Funding'; machine?: MonthlyMachineType; page: number; limit: number }) {
  // `funding` (optional): only Full Funding (FFM) or only Self Funding (SF) sites — Sumit's two Monthly EOD tabs;
  // `machine` (optional, client UAT 16.12.2026): CRM machines or the other ATMs, by the Site Master machine type
  const f: Record<string, unknown> = { siteType: q.funding ? (q.funding === 'Full Funding' ? 'FFM' : 'SF') : { $in: ['FFM', 'SF'] } }
  if (q.machine) f.machineType = q.machine === 'CRM' ? 'CRM' : { $ne: 'CRM' }
  if (q.frId) f.frId = q.frId
  if (q.atmId) f.atmId = q.atmId.toUpperCase()
  const [sites, total] = await Promise.all([Site.find(f, { siteId: 1, atmId: 1, frId: 1, siteType: 1, machineType: 1 }).sort('atmId').skip((q.page - 1) * q.limit).limit(q.limit).lean(), Site.countDocuments(f)])
  const metas = await MonthlyEod.find({ monthlyId: { $in: sites.map((s) => monthlyIdOf(q.month, s.siteId)) } }).lean()
  const byId = new Map(metas.map((x) => [x.monthlyId, x]))
  const items = []
  for (const s of sites) {
    const row = await buildMonthly(s, q.month, byId.get(monthlyIdOf(q.month, s.siteId)) ?? null)
    if (!row) continue
    await saveMonthlyRow(row) // on-demand refresh of the stored master
    items.push({ ...row, days: undefined, dayCount: row.days.length })
  }
  return { month: q.month, items, page: q.page, limit: q.limit, total, pages: Math.max(1, Math.ceil(total / q.limit)) }
}

export async function getMonthly(siteRef: string, month: string, franchiseId?: string) {
  const site = await Site.findOne({ $or: [{ siteId: siteRef }, { atmId: siteRef.toUpperCase() }], ...(franchiseId ? { frId: franchiseId } : {}) }).lean()
  if (!site) throw notFound('Site')
  const row = await buildMonthly(site, month)
  if (!row) throw badRequest('Monthly EOD applies to Full Funding / Self Funding sites only', undefined, 'MONTHLY_NOT_APPLICABLE')
  await saveMonthlyRow(row)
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

const prevMonthOf = (month: string) => isoAdd(`${month}-01`, -1).slice(0, 7)

/**
 * Save the month's balance positions for the site. Locked once verified. Client UAT 16.12.2026:
 * - the opening position (B) not sent is carried from the same site's previous month closing (DMS machine balance,
 *   FR EOD physical balance);
 * - Actual Overage / Shortage = physical − DMS, at opening (B) and closing (D: FR EOD − DMS machine balance of C);
 * - the machine type (CRM / ATM) defaults to the Site Master machine type.
 */
export function saveBalances(siteRef: string, month: string, b: Omit<MonthlyBalances, 'at' | 'by' | 'byName'>) {
  return mutate(siteRef, month, async (m, row) => {
    lockedGuard(m)
    const a = currentActor()
    const next: MonthlyBalances = { ...b }
    if (next.openDms == null || next.openPhys == null) {
      const prev = (await MonthlyEod.findOne({ monthlyId: monthlyIdOf(prevMonthOf(month), row.siteId) }, { balances: 1 }, sess()).lean())?.balances
      if (next.openDms == null && prev?.closeDms != null) next.openDms = prev.closeDms
      if (next.openPhys == null && prev?.closePhys != null) next.openPhys = prev.closePhys
    }
    // DMS database totals fill Dispense Amount (DMS) / ICD Deposit when the form left them empty (never overwrite)
    if ((next.dmsDispense == null || next.icdDeposit == null) && row.dms) {
      if (next.dmsDispense == null) next.dmsDispense = row.dms.dispensePaise
      if (next.icdDeposit == null && row.dms.icdPaise != null) next.icdDeposit = row.dms.icdPaise // CRM: no DMS deposit (17.12.2026)
    }
    if (next.openDms != null && next.openPhys != null) next.openOverage = next.openPhys - next.openDms
    if (next.closeDms != null && next.closePhys != null) next.closeOverage = next.closePhys - next.closeDms
    if (!next.machineType) next.machineType = row.machineType
    // attachment + "Counter" file (section E): must be uploaded files; names come from the file store, bound to Monthly EOD
    for (const k of ['attachment', 'counter'] as const) {
      const id = next[`${k}FileId`]
      if (!id) {
        delete next[`${k}FileName`]
        continue
      }
      const [ref] = await docRefs([id], a, 'MonthlyEod')
      next[`${k}FileName`] = ref!.name
    }
    m.balances = { ...next, at: new Date(), by: a.userId, byName: a.name }
    return 'Monthly balances saved'
  }, 'Monthly EOD balances saved')
}

/**
 * Monthly EOD history of one site (client UAT 16.12.2026: "click on ATM ID then data history will open"): every month
 * with a saved record, newest first, with the balance positions, attachments and sign-off state.
 */
export async function monthlyHistory(siteRef: string, franchiseId?: string) {
  const site = await Site.findOne({ $or: [{ siteId: siteRef }, { atmId: siteRef.toUpperCase() }], ...(franchiseId ? { frId: franchiseId } : {}) }, { siteId: 1, atmId: 1, frId: 1, siteType: 1, machineType: 1 }).lean()
  if (!site) throw notFound('Site')
  const funding = eodFundingOf(site.siteType)
  if (!funding) throw badRequest('Monthly EOD applies to Full Funding / Self Funding sites only', undefined, 'MONTHLY_NOT_APPLICABLE')
  const docs = await MonthlyEod.find({ siteId: site.siteId, balances: { $exists: true } }).sort({ month: -1 }).lean()
  const franchiseName = await franchiseNameOf(site.frId)
  return {
    siteId: site.siteId, atmId: site.atmId, frId: site.frId, franchiseName, funding, machineType: machineTypeOf(site.machineType),
    items: docs.filter((d) => d.balances).map((d) => ({
      monthlyId: d.monthlyId, month: d.month, siteId: d.siteId, atmId: d.atmId, frId: d.frId, franchiseName, funding,
      machineType: d.balances!.machineType ?? machineTypeOf(site.machineType), balances: d.balances,
      verifiedByName: d.verifiedByName, verifiedAt: d.verifiedAt, approvedByName: d.approvedByName, approvedAt: d.approvedAt,
    })),
  }
}

/** Remove the month's balance positions ("Delete Record"); the day-wise EOD data and reviews stay. Locked once verified. */
export function clearBalances(siteRef: string, month: string) {
  return mutate(siteRef, month, (m) => {
    lockedGuard(m)
    if (!m.balances) throw notFound('Monthly EOD record')
    ;(m as unknown as { balances?: MonthlyBalances }).balances = undefined
    return 'Monthly balances deleted'
  }, 'Monthly EOD balances deleted')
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
