import type { FilterQuery } from 'mongoose'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { assertMaster } from '../../lib/masters.js'
import { audit } from '../audit/service.js'
import { CbrDaily, qtyPaise } from '../cbr/model.js'
import { CashLoadingRecord } from '../cashloading/model.js'
import { TxnRecord } from '../txndata/model.js'
import { daysBetween, isoAdd } from '../cbr/shared.js'
import { Site } from '../sites/model.js'
import { Franchise } from '../franchises/model.js'
import { EmailLog } from '../workflow/model.js'
import { emitWorkflow } from '../workflow/service.js'
import { ALF_MAX_DAYS, AlfForecast, CashForecast, type AlfEmailStatus, type AlfForecastDoc, type CashForecastDoc, type ForecastKind, type ForecastStatus } from './model.js'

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
    i.craFeasibility = (await assertMaster('craAgencies', i.craFeasibility, { field: 'craFeasibility' })) ?? 'CMS'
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
    if (patch.craFeasibility !== undefined) patch.craFeasibility = (await assertMaster('craAgencies', patch.craFeasibility, { allowStored: f.craFeasibility, field: 'craFeasibility' }))!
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
// Client UAT 16.12.2026: "ALF Forecast" (the SF cash forecast and ALF register tiles merged). Form: ATM ID (FR name /
// mobile from the Site Master), ALF Type Monthly / Weekend, Requested To HPY / Bank, requested amount, funding date,
// reversal date, purpose / remark, issued fund, received fund. Save (Draft) → View → Submit → Email (status on the record).
export type AlfFcInput = {
  atmId: string; type: AlfForecastDoc['type']; start: string; reversal: string; amountPaise: number; purpose: string
  requestedTo?: AlfForecastDoc['requestedTo']; issuedFundPaise?: number; receivedFundPaise?: number
}
async function validateAlfFc(i: AlfFcInput, ignoreId?: string) {
  const site = await Site.findOne({ atmId: i.atmId.trim().toUpperCase() }, null, sess()).lean()
  if (!site) throw badRequest(`${i.atmId} not found in Site Master`, undefined, 'SITE_NOT_FOUND')
  if (i.reversal <= i.start) throw badRequest('Reversal date must be after the start date', undefined, 'INVALID_DATES')
  if (daysBetween(i.start, i.reversal) > ALF_MAX_DAYS[i.type]) throw badRequest(`${i.type} ALF can run at most ${ALF_MAX_DAYS[i.type]} days`, undefined, 'PERIOD_TOO_LONG')
  const clash = await AlfForecast.findOne({ alfFcId: { $ne: ignoreId ?? '' }, atmId: site.atmId, status: { $nin: ['Rejected', 'Reversed'] }, start: { $lt: i.reversal }, reversal: { $gt: i.start } }, null, sess()).lean()
  if (clash) throw conflict(`${site.atmId} already has ALF ${clash.start}–${clash.reversal} (${clash.status})`, 'ALF_OVERLAP', { alfFcId: clash.alfFcId })
  return site
}

/** FR name / mobile of the site's franchise (Site Master → Franchise registry). */
async function frContact(frId: string) {
  const fr = await Franchise.findOne({ frId }, { name: 1, contactMobile: 1, contactEmail: 1 }, sess()).lean()
  return { frName: fr?.name ?? '', mobile: fr?.contactMobile ?? '', email: fr?.contactEmail ?? '' }
}

/** Form auto-fill: ATM ID → site + FR name / mobile (Site Master → Franchise registry). */
export async function alfSiteInfo(atmId: string) {
  const site = await Site.findOne({ atmId: atmId.trim().toUpperCase() }, { atmId: 1, siteId: 1, frId: 1, siteType: 1, state: 1, district: 1 }).lean()
  if (!site) throw notFound(`ATM ${atmId.trim().toUpperCase()} in the Site Master`)
  const { frName, mobile } = await frContact(site.frId)
  return { atmId: site.atmId, siteId: site.siteId, frId: site.frId, siteType: site.siteType, state: site.state, city: site.district, frName, mobile }
}

export async function createAlfFc(i: AlfFcInput) {
  return withTransaction(async () => {
    const actor = currentActor()
    i.requestedTo = await assertMaster('alfRequestedTo', i.requestedTo, { field: 'requestedTo' })
    const site = await validateAlfFc(i)
    const { frName, mobile } = await frContact(site.frId)
    const [doc] = await AlfForecast.create(
      [{ alfFcId: await nextId('ALFFC', 6), ...i, atmId: site.atmId, siteId: site.siteId, frId: site.frId, frName, mobile, purpose: i.purpose.trim(), status: 'Draft', emailStatus: 'Not sent', maker: actor.userId, makerName: actor.name, log: [{ at: new Date(), by: actor.name, text: 'Created' }] }],
      sess(),
    )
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
    const next: AlfFcInput = {
      atmId: r.atmId, type: r.type, start: r.start, reversal: r.reversal, amountPaise: r.amountPaise, purpose: r.purpose,
      requestedTo: r.requestedTo, issuedFundPaise: r.issuedFundPaise, receivedFundPaise: r.receivedFundPaise, ...patch,
    }
    if (patch.requestedTo !== undefined) next.requestedTo = await assertMaster('alfRequestedTo', patch.requestedTo, { allowStored: r.requestedTo, field: 'requestedTo' })
    const site = await validateAlfFc(next, id)
    const { frName, mobile } = await frContact(site.frId)
    Object.assign(r, { ...next, atmId: site.atmId, siteId: site.siteId, frId: site.frId, frName, mobile, status: 'Draft', maker: actor.userId, makerName: actor.name })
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

/**
 * Submit → Email: the workflow engine's email (ALF · Submit template, else GENERIC_SUBMIT → Approver; the franchise's
 * contact e-mail in CC) is queued in the email log and dispatched after commit. The record keeps the email id and
 * status (Pending until the provider answers; the list reads the live Sent / Failed from the email log).
 */
async function emailAlfFc(r: InstanceType<typeof AlfForecast>) {
  const { frName, email } = await frContact(r.frId)
  const ev = await emitWorkflow({
    module: 'ALF', event: 'Submit', refId: r.alfFcId, frId: r.frId, franchiseEmail: email || undefined, cc: email ? [email] : undefined,
    vars: {
      Record_ID: r.alfFcId, Site_ID: r.siteId, ATM_ID: r.atmId, Franchise_Name: r.frName || frName || r.frId, Current_Status: 'Submitted', Pending_Action: 'ALF forecast approval',
      Email_Subject: `ALF Forecast ${r.alfFcId} – ${r.atmId} – ${r.type} ${inr(r.amountPaise)}${r.requestedTo ? ` (to ${r.requestedTo})` : ''}`,
    },
  })
  r.emailRef = ev.emailId
  r.emailAt = new Date()
  r.emailStatus = ev.emailId ? 'Pending' : 'Failed'
  r.log.push({ at: new Date(), by: 'System', text: ev.emailId ? `Email queued (${ev.emailId})` : 'Email not sent: no active template' })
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
        if (to === 'Submitted') {
          r.submittedAt = new Date()
          await emailAlfFc(r)
        }
        await r.save(sess())
        done.push(r.alfFcId)
      }
    }
    if (done.length) await audit({ entity: 'ALF Forecast', ref: done.join(','), action: `${done.length} ALF forecast(s) ${to.toLowerCase()}` })
    return { updated: done, skipped }
  })
}

/** Submit one ALF forecast (the View step's Submit button) and return it with its email status. */
export async function submitAlfFcOne(id: string) {
  const res = await alfFcStatus([id], 'Submitted')
  if (!res.updated.length) {
    const why = res.skipped[0]?.reason ?? 'Not submitted'
    if (why === 'Not found') throw notFound('ALF forecast')
    throw conflict(why, 'INVALID_STATE')
  }
  return getAlfFc(id)
}

/** Re-send the email of a submitted / approved ALF forecast whose email failed or was never sent. */
export async function resendAlfFcEmail(id: string) {
  await withTransaction(async () => {
    const r = await loadFc(id)
    if (r.status === 'Draft' || r.status === 'Rejected') throw conflict('Submit the ALF forecast first — the email goes out on Submit.', 'INVALID_STATE')
    const live = await liveEmailStatus([r.toObject()])
    const cur = live.get(r.alfFcId) ?? r.emailStatus
    if (cur === 'Sent' || cur === 'Pending') throw conflict(`Email already ${cur.toLowerCase()}.`, 'ALREADY_EMAILED')
    await emailAlfFc(r)
    await r.save(sess())
    await audit({ entity: 'ALF Forecast', ref: id, action: 'ALF forecast email re-sent', detail: r.emailRef })
  })
  return getAlfFc(id)
}

/** Email status from the email log (Sent / Failed once the provider answered), else the stored one. */
async function liveEmailStatus(rows: Pick<AlfForecastDoc, 'alfFcId' | 'emailRef' | 'emailStatus'>[]) {
  const refs = rows.map((r) => r.emailRef).filter((x): x is string => !!x)
  const logs = refs.length ? await EmailLog.find({ emailId: { $in: refs } }, { emailId: 1, status: 1 }).lean() : []
  const byRef = new Map(logs.map((l) => [l.emailId, l.status as string]))
  const out = new Map<string, AlfEmailStatus | undefined>()
  for (const r of rows) {
    const s = r.emailRef ? byRef.get(r.emailRef) : undefined
    out.set(r.alfFcId, s === 'Sent' || s === 'Failed' || s === 'Pending' ? s : r.emailStatus)
  }
  return out
}

async function frContacts(frIds: string[]) {
  const frs = await Franchise.find({ frId: { $in: [...new Set(frIds)] } }, { frId: 1, name: 1, contactMobile: 1 }).lean()
  return new Map(frs.map((f) => [f.frId, { frName: f.name ?? '', mobile: f.contactMobile ?? '' }]))
}

/** One ALF forecast for the View step (FR name / mobile filled from the franchise when the record predates them). */
export async function getAlfFc(id: string, scope: Record<string, unknown> = {}) {
  const r = await AlfForecast.findOne({ alfFcId: id, ...scope }).lean()
  if (!r) throw notFound('ALF forecast')
  const fr = await frContact(r.frId)
  const live = await liveEmailStatus([r])
  return { ...r, frName: r.frName || fr.frName, mobile: r.mobile || fr.mobile, emailStatus: live.get(r.alfFcId) ?? r.emailStatus }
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

/** One row of the merged "ALF Forecast" data table (UAT 16.12.2026 columns). */
export type AlfSheetRow = {
  id: string; source: 'ALF' | 'SF forecast'; atmId: string; siteId: string; frId: string; frName: string; mobile: string; type: string; requestedTo: string
  requestedAmountPaise: number; fundingDate: string; reversalDate: string; purpose: string; issuedFundPaise: number | null; receivedFundPaise: number | null
  emailStatus: string; status: string; makerName: string; updatedAt?: Date
}

/**
 * The merged ALF Forecast list: ALF forecasts (with the UAT 16.12 fields) plus, read-only, the SF cash forecasts made
 * before the rename (franchise app / old SF page) with the new fields blank — no data is lost or migrated.
 */
export async function alfSheet(q: { status?: string; atmId?: string; from?: string; to?: string; frId?: string; legacy?: boolean }, scope: Record<string, unknown>) {
  const { items } = await listAlfFc(q, scope)
  const sf: FilterQuery<CashForecastDoc> = { ...scope, kind: 'SF' }
  if (q.status) sf.status = q.status as CashForecastDoc['status']
  if (q.frId && !scope.frId) sf.frId = q.frId
  if (q.atmId) sf.atmId = q.atmId.toUpperCase()
  if (q.from || q.to) sf.date = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  const legacy = q.legacy === false || (q.status && q.status === 'Reversed') ? [] : await CashForecast.find(sf).sort({ date: -1 }).limit(1000).lean()
  const fr = await frContacts([...items.map((r) => r.frId), ...legacy.map((r) => r.frId)])
  const live = await liveEmailStatus(items)
  const rows: AlfSheetRow[] = [
    ...items.map((r) => ({
      id: r.alfFcId, source: 'ALF' as const, atmId: r.atmId, siteId: r.siteId, frId: r.frId, frName: r.frName || fr.get(r.frId)?.frName || '', mobile: r.mobile || fr.get(r.frId)?.mobile || '',
      type: r.type, requestedTo: r.requestedTo ?? '', requestedAmountPaise: r.amountPaise, fundingDate: r.start, reversalDate: r.reversal, purpose: r.purpose ?? '',
      issuedFundPaise: r.issuedFundPaise ?? null, receivedFundPaise: r.receivedFundPaise ?? null, emailStatus: live.get(r.alfFcId) ?? '', status: r.status, makerName: r.makerName ?? '', updatedAt: (r as { updatedAt?: Date }).updatedAt,
    })),
    ...legacy.map((r) => ({
      id: r.forecastId, source: 'SF forecast' as const, atmId: r.atmId, siteId: r.siteId, frId: r.frId, frName: fr.get(r.frId)?.frName ?? '', mobile: fr.get(r.frId)?.mobile ?? '',
      type: '', requestedTo: '', requestedAmountPaise: r.requiredIndentPaise, fundingDate: r.date, reversalDate: '', purpose: r.reason ?? '',
      issuedFundPaise: null, receivedFundPaise: null, emailStatus: '', status: r.status, makerName: r.makerName ?? '', updatedAt: (r as { updatedAt?: Date }).updatedAt,
    })),
  ].sort((a, b) => b.fundingDate.localeCompare(a.fundingDate) || a.atmId.localeCompare(b.atmId))
  const alf = rows.filter((r) => r.source === 'ALF')
  return {
    items: rows,
    kpi: {
      total: rows.length, alf: alf.length, legacySf: rows.length - alf.length, draft: alf.filter((r) => r.status === 'Draft').length, submitted: alf.filter((r) => r.status === 'Submitted').length,
      requestedPaise: alf.filter((r) => r.status !== 'Rejected').reduce((s, r) => s + r.requestedAmountPaise, 0), emailFailed: alf.filter((r) => r.emailStatus === 'Failed').length,
    },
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
