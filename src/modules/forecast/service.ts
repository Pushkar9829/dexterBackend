import type { FilterQuery } from 'mongoose'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { CbrDaily, qtyPaise } from '../cbr/model.js'
import { CashLoadingRecord } from '../cashloading/model.js'
import { TxnRecord } from '../txndata/model.js'
import { daysBetween, isoAdd } from '../cbr/shared.js'
import { Site } from '../sites/model.js'
import { ALF_MAX_DAYS, AlfForecast, CashForecast, type AlfForecastDoc, type CashForecastDoc, type ForecastKind, type ForecastStatus } from './model.js'

const inr = (p: number) => `₹${(p / 100).toLocaleString('en-IN')}`

async function eligibleSite(kind: ForecastKind, atmId: string) {
  const site = await Site.findOne({ atmId: atmId.trim().toUpperCase() }, null, sess()).lean()
  if (!site) throw badRequest(`${atmId} not found in the Site Master`, undefined, 'SITE_NOT_FOUND')
  if (site.siteType !== kind) throw badRequest(`${site.atmId} is not a ${kind} site (Site Master type ${site.siteType})`, undefined, 'NOT_ELIGIBLE')
  return site
}

export type ForecastInput = { kind: ForecastKind; date: string; atmId: string; craFeasibility: string; morningBalancePaise: number; dispensedPaise: number; todaysIndentPaise: number; requiredIndentPaise: number; reason?: string }

function checkIndent(i: Pick<ForecastInput, 'requiredIndentPaise' | 'todaysIndentPaise' | 'reason'>) {
  if (!(i.requiredIndentPaise > 0)) throw badRequest('Required revised indent must be > 0', undefined, 'REQUIRED_INDENT')
  if (i.requiredIndentPaise !== i.todaysIndentPaise && !i.reason?.trim()) throw badRequest('Reason is required when the revised indent differs', undefined, 'REASON_REQUIRED')
}

export async function createForecast(i: ForecastInput) {
  return withTransaction(async () => {
    const actor = currentActor()
    checkIndent(i)
    const site = await eligibleSite(i.kind, i.atmId)
    if (await CashForecast.exists({ kind: i.kind, date: i.date, atmId: site.atmId }).session(sess().session ?? null)) throw conflict(`${site.atmId} already has a ${i.kind} forecast for ${i.date} — edit it in the list`, 'DUPLICATE_FORECAST')
    const [doc] = await CashForecast.create(
      [{
        forecastId: await nextId('FC', 6), kind: i.kind, date: i.date, atmId: site.atmId, siteId: site.siteId, frId: site.frId, state: site.state, city: site.district, bank: site.account?.bank ?? '—',
        nodalBranch: site.district, craFeasibility: i.craFeasibility, morningBalancePaise: i.morningBalancePaise, dispensedPaise: i.dispensedPaise, todaysIndentPaise: i.todaysIndentPaise,
        requiredIndentPaise: i.requiredIndentPaise, reason: i.reason?.trim() ?? '', status: 'Draft', maker: actor.userId, makerName: actor.name, log: [{ at: new Date(), by: actor.name, text: 'Created' }],
      }],
      sess(),
    )
    await audit({ entity: 'Cash Forecast', ref: doc!.forecastId, action: `${i.kind} forecast created`, after: doc!.toObject() })
    return doc!.toObject()
  })
}

export async function updateForecast(id: string, patch: Partial<Omit<ForecastInput, 'kind' | 'date' | 'atmId'>>) {
  return withTransaction(async () => {
    const actor = currentActor()
    const f = await CashForecast.findOne({ forecastId: id }, null, sess())
    if (!f) throw notFound('Forecast')
    if (f.status === 'Submitted' || f.status === 'Approved') throw conflict(`${f.status} forecasts cannot be edited`, 'NOT_EDITABLE')
    const before = f.toObject()
    Object.assign(f, patch)
    checkIndent(f)
    f.status = 'Draft'
    f.maker = actor.userId
    f.makerName = actor.name
    f.log.push({ at: new Date(), by: actor.name, text: `Edited — required indent ${inr(f.requiredIndentPaise)}` })
    await f.save(sess())
    await audit({ entity: 'Cash Forecast', ref: id, action: 'Forecast edited', before, after: f.toObject() })
    return f.toObject()
  })
}

/** Bulk Submit (Draft / Rejected → Submitted) or Approve / Reject (Submitted, maker-checker). */
export async function bulkForecastStatus(ids: string[], to: 'Submitted' | 'Approved' | 'Rejected') {
  return withTransaction(async () => {
    const actor = currentActor()
    const from: ForecastStatus[] = to === 'Submitted' ? ['Draft', 'Rejected'] : ['Submitted']
    const rows = await CashForecast.find({ forecastId: { $in: ids } }, null, sess())
    const done: string[] = []
    const skipped: { forecastId: string; reason: string }[] = ids.filter((i) => !rows.some((r) => r.forecastId === i)).map((i) => ({ forecastId: i, reason: 'Not found' }))
    for (const r of rows) {
      if (!from.includes(r.status)) skipped.push({ forecastId: r.forecastId, reason: `Needs status ${from.join(' / ')} (now ${r.status})` })
      else if (to !== 'Submitted' && r.maker === actor.userId) skipped.push({ forecastId: r.forecastId, reason: 'Maker-checker: you prepared this forecast' })
      else {
        r.status = to
        if (to !== 'Submitted') Object.assign(r, { checker: actor.userId, checkerName: actor.name, checkedAt: new Date() })
        r.log.push({ at: new Date(), by: actor.name, text: to })
        await r.save(sess())
        done.push(r.forecastId)
      }
    }
    if (done.length) await audit({ entity: 'Cash Forecast', ref: done.join(','), action: `${done.length} forecast(s) ${to.toLowerCase()}` })
    return { updated: done, skipped }
  })
}

export type ForecastQuery = { kind?: ForecastKind; date?: string; bank?: string; state?: string; city?: string; atmId?: string; status?: ForecastStatus; frId?: string }
export async function listForecasts(q: ForecastQuery, scope: Record<string, unknown>) {
  const f: FilterQuery<CashForecastDoc> = { ...scope }
  for (const k of ['kind', 'date', 'bank', 'state', 'city', 'status'] as const) if (q[k]) f[k] = q[k]
  if (q.frId && !scope.frId) f.frId = q.frId
  if (q.atmId) f.atmId = { $regex: q.atmId.replace(/[^A-Za-z0-9-]/g, ''), $options: 'i' }
  const items = await CashForecast.find(f).sort({ date: -1, atmId: 1 }).limit(1000).lean()
  const siteFilter: Record<string, unknown> = { siteType: q.kind ?? { $in: ['BM', 'FFM'] }, ...(scope.frId ? { frId: scope.frId } : {}) }
  if (q.state) siteFilter.state = q.state
  if (q.city) siteFilter.district = q.city
  const sum = (k: keyof CashForecastDoc) => items.reduce((s, r) => s + (r[k] as number), 0)
  return {
    items,
    kpi: { siteCount: await Site.countDocuments(siteFilter), forecasts: items.length, morningBalancePaise: sum('morningBalancePaise'), dispensedPaise: sum('dispensedPaise'), todaysIndentPaise: sum('todaysIndentPaise'), requiredIndentPaise: sum('requiredIndentPaise') },
  }
}

/**
 * Suggested required indent (PROVISIONAL rule, to be confirmed with Operations): average daily dispense of the last
 * 7 days (FFM: daily CBR; SF: approved Cash Loading withdrawals; BM: earlier forecasts) × 2 days of cover − morning balance, rounded up to ₹10,000.
 */
export async function suggestIndent(kind: ForecastKind, atmId: string, date: string, morningBalancePaise = 0) {
  const site = await eligibleSite(kind, atmId)
  const from = isoAdd(date, -7)
  let samples: number[]
  if (kind === 'FFM') samples = (await CbrDaily.find({ atmId: site.atmId, date: { $gte: from, $lt: date } }).lean()).map((d) => qtyPaise(d.groups.dispensed))
  // Self Funding: the franchise's approved Cash Loading records (cash withdrawn / dispensed per day)
  else if (kind === 'SF') samples = (await CashLoadingRecord.find({ atmId: site.atmId, status: 'Approved', date: { $gte: from, $lt: date } }, { cashWithdrawalPaise: 1 }).lean()).map((d) => d.cashWithdrawalPaise)
  else samples = (await CashForecast.find({ kind, atmId: site.atmId, date: { $gte: from, $lt: date } }).lean()).map((d) => d.dispensedPaise)
  const avg = samples.length ? Math.round(samples.reduce((s, x) => s + x, 0) / samples.length) : 0
  const step = 10_000_00
  const required = Math.max(0, Math.ceil((avg * 2 - morningBalancePaise) / step) * step)
  return { kind, atmId: site.atmId, date, samples: samples.length, avgDailyDispensePaise: avg, coverDays: 2, morningBalancePaise, suggestedRequiredIndentPaise: required, rule: 'PROVISIONAL: avg dispense (7 d) × 2 − morning balance, rounded up to ₹10,000' }
}

// ── ALF forecast ──
export type AlfFcInput = { atmId: string; type: 'Monthly' | 'Weekly'; start: string; reversal: string; amountPaise: number; purpose: string }
async function validateAlfFc(i: AlfFcInput, ignoreId?: string) {
  const site = await Site.findOne({ atmId: i.atmId.trim().toUpperCase() }, null, sess()).lean()
  if (!site) throw badRequest(`${i.atmId} not found in Site Master`, undefined, 'SITE_NOT_FOUND')
  if (i.reversal <= i.start) throw badRequest('Reversal date must be after the start date', undefined, 'INVALID_DATES')
  if (daysBetween(i.start, i.reversal) > ALF_MAX_DAYS[i.type]) throw badRequest(`${i.type} ALF can run at most ${ALF_MAX_DAYS[i.type]} days`, undefined, 'PERIOD_TOO_LONG')
  const clash = await AlfForecast.findOne({ alfFcId: { $ne: ignoreId ?? '' }, atmId: site.atmId, status: { $nin: ['Rejected', 'Reversed'] }, start: { $lt: i.reversal }, reversal: { $gt: i.start } }, null, sess()).lean()
  if (clash) throw conflict(`${site.atmId} already has ALF ${clash.start}–${clash.reversal} (${clash.status})`, 'ALF_OVERLAP', { alfFcId: clash.alfFcId })
  return site
}

export async function createAlfFc(i: AlfFcInput) {
  return withTransaction(async () => {
    const actor = currentActor()
    const site = await validateAlfFc(i)
    const [doc] = await AlfForecast.create([{ alfFcId: await nextId('ALFFC', 6), ...i, atmId: site.atmId, siteId: site.siteId, frId: site.frId, purpose: i.purpose.trim(), status: 'Draft', maker: actor.userId, makerName: actor.name, log: [{ at: new Date(), by: actor.name, text: 'Created' }] }], sess())
    await audit({ entity: 'ALF Forecast', ref: doc!.alfFcId, action: 'ALF forecast created', after: doc!.toObject() })
    return doc!.toObject()
  })
}

async function loadFc(id: string) {
  const r = await AlfForecast.findOne({ alfFcId: id }, null, sess())
  if (!r) throw notFound('ALF forecast')
  return r
}

export async function updateAlfFc(id: string, patch: Partial<AlfFcInput>) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await loadFc(id)
    if (r.status !== 'Draft' && r.status !== 'Rejected') throw conflict(`${r.status} ALF cannot be edited — ask the approver to reject it first`, 'NOT_EDITABLE')
    const before = r.toObject()
    const next = { atmId: r.atmId, type: r.type, start: r.start, reversal: r.reversal, amountPaise: r.amountPaise, purpose: r.purpose, ...patch }
    const site = await validateAlfFc(next, id)
    Object.assign(r, { ...next, atmId: site.atmId, siteId: site.siteId, frId: site.frId, status: 'Draft', maker: actor.userId, makerName: actor.name })
    r.log.push({ at: new Date(), by: actor.name, text: 'Edited' })
    await r.save(sess())
    await audit({ entity: 'ALF Forecast', ref: id, action: 'ALF forecast edited', before, after: r.toObject() })
    return r.toObject()
  })
}

export async function deleteAlfFc(id: string) {
  return withTransaction(async () => {
    const r = await loadFc(id)
    if (r.status !== 'Draft' && r.status !== 'Rejected') throw conflict(`${r.status} ALF cannot be deleted`, 'NOT_DELETABLE')
    await AlfForecast.deleteOne({ alfFcId: id }, sess())
    await audit({ entity: 'ALF Forecast', ref: id, action: 'ALF forecast deleted', before: r.toObject() })
    return { deleted: id }
  })
}

const FC_FROM: Record<'Submitted' | 'Approved' | 'Rejected' | 'Reversed', AlfForecastDoc['status'][]> = { Submitted: ['Draft', 'Rejected'], Approved: ['Submitted'], Rejected: ['Submitted'], Reversed: ['Approved'] }
export async function alfFcStatus(ids: string[], to: 'Submitted' | 'Approved' | 'Rejected' | 'Reversed') {
  return withTransaction(async () => {
    const actor = currentActor()
    const rows = await AlfForecast.find({ alfFcId: { $in: ids } }, null, sess())
    const done: string[] = []
    const skipped: { alfFcId: string; reason: string }[] = ids.filter((i) => !rows.some((r) => r.alfFcId === i)).map((i) => ({ alfFcId: i, reason: 'Not found' }))
    for (const r of rows) {
      if (!FC_FROM[to].includes(r.status)) skipped.push({ alfFcId: r.alfFcId, reason: `Needs status ${FC_FROM[to].join(' / ')} (now ${r.status})` })
      else if ((to === 'Approved' || to === 'Rejected') && r.maker === actor.userId) skipped.push({ alfFcId: r.alfFcId, reason: 'Maker-checker: you prepared this ALF' })
      else {
        r.status = to
        if (to === 'Approved' || to === 'Rejected') Object.assign(r, { checker: actor.userId, checkerName: actor.name, checkedAt: new Date() })
        r.log.push({ at: new Date(), by: actor.name, text: to })
        await r.save(sess())
        done.push(r.alfFcId)
      }
    }
    if (done.length) await audit({ entity: 'ALF Forecast', ref: done.join(','), action: `${done.length} ALF forecast(s) ${to.toLowerCase()}` })
    return { updated: done, skipped }
  })
}

export async function listAlfFc(q: { status?: string; atmId?: string; from?: string; to?: string; frId?: string }, scope: Record<string, unknown>) {
  const f: FilterQuery<AlfForecastDoc> = { ...scope }
  if (q.status) f.status = q.status as AlfForecastDoc['status']
  if (q.frId && !scope.frId) f.frId = q.frId
  if (q.atmId) f.atmId = q.atmId.toUpperCase()
  if (q.from) f.reversal = { $gte: q.from }
  if (q.to) f.start = { $lte: q.to }
  const items = await AlfForecast.find(f).sort({ start: -1 }).limit(1000).lean()
  const live = items.filter((r) => r.status !== 'Rejected')
  return {
    items,
    kpi: { total: items.length, pendingApproval: items.filter((r) => r.status === 'Submitted').length, approvedPaise: items.filter((r) => r.status === 'Approved').reduce((s, r) => s + r.amountPaise, 0), livePaise: live.reduce((s, r) => s + r.amountPaise, 0) },
  }
}

// ── Business forecasting (§15 capability 12, server-side) ──
const pctOf = (a: number, b: number) => (b ? Math.round(((a - b) / b) * 100) : 0)
const daysInMonth = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate()

/**
 * Expected transactions and business for a month from verified Transaction Data: month-to-date run rate × days in
 * the month, compared with the previous month; plus the cash forecasts on file (by kind / status) that feed indent
 * and ALF planning. Default month = the latest month with transaction data.
 */
export async function businessForecast(q: { month?: string; funding?: string; frId?: string }) {
  const base: Record<string, unknown> = { verification: 'Verified' }
  if (q.funding) base.funding = q.funding
  if (q.frId) base.frId = q.frId
  const month = q.month ?? (await TxnRecord.findOne(base, { month: 1 }).sort({ month: -1 }).lean())?.month ?? new Date().toISOString().slice(0, 7)
  const prevMonth = isoAdd(`${month}-01`, -1).slice(0, 7)
  const agg = async (m: string) => {
    const [r] = await TxnRecord.aggregate<{ n: number; amt: number; days: string[]; atms: string[] }>([
      { $match: { ...base, month: m } },
      { $group: { _id: null, n: { $sum: '$txnCount' }, amt: { $sum: '$amountPaise' }, days: { $addToSet: '$txnDate' }, atms: { $addToSet: '$atmId' } } },
    ])
    return { txns: r?.n ?? 0, amountPaise: r?.amt ?? 0, days: r?.days.length ?? 0, atms: r?.atms.length ?? 0 }
  }
  const [cur, prev] = await Promise.all([agg(month), agg(prevMonth)])
  const dim = daysInMonth(month)
  const projTxns = cur.days ? Math.round((cur.txns / cur.days) * dim) : cur.txns
  const projAmountPaise = cur.days ? Math.round((cur.amountPaise / cur.days) * dim) : cur.amountPaise
  const fc = await CashForecast.aggregate<{ _id: { kind: string; status: string }; n: number; required: number }>([
    { $match: { date: { $gte: `${month}-01`, $lte: `${month}-31` }, ...(q.frId ? { frId: q.frId } : {}) } },
    { $group: { _id: { kind: '$kind', status: '$status' }, n: { $sum: 1 }, required: { $sum: '$requiredIndentPaise' } } },
  ])
  const forecasts = fc.map((f) => ({ kind: f._id.kind, status: f._id.status, count: f.n, requiredIndentPaise: f.required }))
  const approved = forecasts.filter((f) => f.status === 'Approved').reduce((s, f) => s + f.count, 0)
  const total = forecasts.reduce((s, f) => s + f.count, 0)
  const vsPrev = prev.txns ? pctOf(projTxns, prev.txns) : null
  return {
    month, prevMonth, daysInMonth: dim, basis: 'Verified transaction data (month-to-date run rate) + cash forecasts on file', rule: 'PROVISIONAL: month-to-date ÷ days with data × days in month',
    current: cur, previous: prev,
    projection: { txns: projTxns, amountPaise: projAmountPaise, vsPreviousPct: vsPrev },
    forecasts, forecastTotals: { total, approved },
    findings: [
      `Expected ${month} transactions ≈ ${projTxns.toLocaleString('en-IN')} (${inr(projAmountPaise)}) from ${cur.days} day(s) of data${vsPrev !== null ? ` — ${vsPrev > 0 ? '+' : ''}${vsPrev}% vs ${prevMonth} (${prev.txns.toLocaleString('en-IN')})` : ''}.`,
      `${total} BM / FFM / SF cash forecasts on file for ${month}, ${approved} approved — basis for indent and ALF planning.`,
    ],
  }
}
