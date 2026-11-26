// Daily denomination-wise CBR (Full Funding sites) — Consolidated Datewise CBR, Daily CBR and CBR EOD Summary
// (frontend data/cbr.ts). The daily record is the source of truth; consolidated rows are derived from it.
import { Router, type Request } from 'express'
import { z } from 'zod'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { env } from '../../config/env.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { paginationQuery } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { Site } from '../sites/model.js'
import { User } from '../users/model.js'
import { requireOps } from '../opsperm/middleware.js'
import { CbrCounterClear, CbrDaily, CbrRecord, GROUP_KEYS, GROUP_LABELS, qtyPaise, type CbrDailyDoc, type GroupKey, type Qty } from './model.js'
import { DENOS } from './schema.js'
import { checkSiteFor, docRefs, isFranchisee, isoAdd, todayIst, zDate } from './shared.js'

const zQty = z.array(z.number().int().nonnegative().nullable()).length(DENOS.length)
const groupsSchema = z.object(Object.fromEntries(GROUP_KEYS.map((k) => [k, zQty.optional()])) as Record<GroupKey, z.ZodOptional<typeof zQty>>).strict()

/** Opening − Dispensed − Purge + Replenishment + Overage − Shortage → expected closing (paise). */
export function reconcile(groups: Partial<Record<GroupKey, Qty>>) {
  const t = (k: GroupKey) => qtyPaise(groups[k])
  const expectedPaise = t('opening') - t('dispensed') - t('purge') + t('replenishment') + t('overage') - t('shortage')
  const closingPaise = t('closing')
  return { expectedPaise, closingPaise, diffPaise: closingPaise - expectedPaise }
}

export const toConsolidated = (d: CbrDailyDoc) => ({
  dailyId: d.dailyId, date: d.date, siteId: d.siteId, atmId: d.atmId, frId: d.frId, mfName: d.mfName, indentNo: d.indentNo, eodTime: d.eodTime,
  openingPaise: qtyPaise(d.groups.opening), dispensePaise: qtyPaise(d.groups.dispensed), purgePaise: qtyPaise(d.groups.purge), overagePaise: qtyPaise(d.groups.overage),
  shortagePaise: qtyPaise(d.groups.shortage), physicalPaise: qtyPaise(d.groups.physical), loadingPaise: qtyPaise(d.groups.replenishment), closingPaise: qtyPaise(d.groups.closing),
  switchBalancePaise: qtyPaise(d.groups.switch), remarks: d.remarks, reconcile: reconcile(d.groups),
})

export type DailyInput = { cra?: string; mfName?: string; indentNo?: string; eodTime?: string; remarks?: string; groups: Partial<Record<GroupKey, Qty>>; fileId?: string; correctionReason?: string }

/**
 * Why a day's row is locked: older than CBR_DAILY_LOCK_DAYS, or the day's CBR master record is approved. A locked
 * day can only be changed by staff as a correction with a reason (kept in `corrections`).
 */
export async function dailyLockReason(atmId: string, date: string): Promise<string | null> {
  if (date < isoAdd(todayIst(), -env.CBR_DAILY_LOCK_DAYS)) return `older than ${env.CBR_DAILY_LOCK_DAYS} day(s)`
  if (await CbrRecord.findOne({ atmId, date, status: 'Approved' }, { _id: 1 }, sess()).lean()) return 'the CBR record of this day is approved'
  return null
}

export async function upsertDaily(atmId: string, date: string, input: DailyInput, opts: { franchiseId?: string } = {}) {
  return withTransaction(async () => {
    const actor = currentActor()
    if (date > todayIst()) throw badRequest('Daily CBR date cannot be in the future', undefined, 'FUTURE_DATE')
    const { snap } = await checkSiteFor('CBR', atmId, 'Daily CBR')
    if (opts.franchiseId && snap.frId !== opts.franchiseId) throw notFound('Site')
    if (input.fileId) await docRefs([input.fileId], actor, 'CBRRecord')
    const dailyId = `${snap.siteId}-${date.replace(/-/g, '')}`
    const before = await CbrDaily.findOne({ dailyId }, null, sess()).lean()
    const franchise = !!opts.franchiseId
    if (franchise && before && (before.source ?? (await sourceOf(before.uploadedBy))) === 'Staff')
      throw forbidden('This day was entered by Dexter staff — ask your CRM to correct it.', 'STAFF_ENTRY')
    const locked = await dailyLockReason(snap.atmId, date)
    let correction: { at: Date; by: string; byName: string; reason: string; before: Record<string, unknown> } | undefined
    if (locked) {
      if (franchise) throw conflict(`Daily CBR for ${date} is locked (${locked}) — ask your CRM for a correction.`, 'DAILY_LOCKED', { reason: locked })
      if (!input.correctionReason?.trim()) throw conflict(`Daily CBR for ${date} is locked (${locked}) — send a correctionReason to correct it.`, 'DAILY_LOCKED', { reason: locked })
      correction = { at: new Date(), by: actor.userId, byName: actor.name, reason: input.correctionReason.trim(), before: before ? { groups: before.groups, remarks: before.remarks, indentNo: before.indentNo, eodTime: before.eodTime } : {} }
    }
    const blank: Qty = DENOS.map(() => null)
    const groups = Object.fromEntries(GROUP_KEYS.map((k) => [k, input.groups[k] ?? before?.groups[k] ?? blank])) as Record<GroupKey, Qty>
    const doc = {
      dailyId, siteId: snap.siteId, atmId: snap.atmId, frId: snap.frId, date, bank: snap.bank, atmLocation: snap.atmLocation,
      cra: input.cra ?? before?.cra ?? 'FR', mfName: input.mfName ?? before?.mfName ?? snap.franchiseName, indentNo: input.indentNo ?? before?.indentNo ?? '',
      eodTime: input.eodTime ?? before?.eodTime ?? '', remarks: input.remarks ?? before?.remarks ?? '', groups, fileId: input.fileId ?? before?.fileId,
      uploadedBy: before?.uploadedBy ?? actor.userId, uploadedByName: before?.uploadedByName ?? actor.name, updatedBy: actor.name,
      source: franchise ? 'Franchise' : 'Staff',
    }
    const after = await CbrDaily.findOneAndUpdate({ dailyId }, { $set: doc, ...(correction ? { $push: { corrections: correction } } : {}) }, { upsert: true, new: true, ...sess() }).lean()
    await audit({ entity: 'CBR Daily', ref: dailyId, action: correction ? 'Daily CBR corrected after lock' : before ? 'Daily CBR updated' : 'Daily CBR uploaded', detail: correction?.reason, before: before ?? undefined, after })
    return { ...after!, reconcile: reconcile(after!.groups) }
  })
}

/** Legacy rows without `source`: the role of the user who first entered them. */
async function sourceOf(userId?: string): Promise<'Franchise' | 'Staff'> {
  const u = userId ? await User.findOne({ userId }, { role: 1 }, sess()).lean() : null
  return u?.role === 'Franchisee' ? 'Franchise' : 'Staff'
}

const rangeQuery = paginationQuery.extend({ atmId: z.string().max(40).optional(), siteId: z.string().max(40).optional(), frId: z.string().max(40).optional(), from: zDate.optional(), to: zDate.optional() })
type RangeQ = z.infer<typeof rangeQuery>

function dailyFilter(q: Partial<RangeQ>, req: Request) {
  const f: Record<string, unknown> = {}
  if (isFranchisee(req)) f.frId = req.auth!.franchiseId ?? '__none__'
  else if (q.frId) f.frId = q.frId
  if (q.atmId) f.atmId = q.atmId.toUpperCase()
  if (q.siteId) f.siteId = q.siteId
  if (q.from || q.to) f.date = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  return f
}

/** CBR EOD Summary: upload tracker per FFM ATM for a date window + last switch-counter clear. */
export async function eodSummary(q: Partial<RangeQ>, req: Request) {
  const to = q.to ?? todayIst()
  const from = q.from ?? isoAdd(to, -6)
  const dates: string[] = []
  for (let d = from; d <= to && dates.length < 62; d = isoAdd(d, 1)) dates.push(d)
  const siteFilter: Record<string, unknown> = { siteType: 'FFM' }
  if (isFranchisee(req)) siteFilter.frId = req.auth!.franchiseId ?? '__none__'
  else if (q.frId) siteFilter.frId = q.frId
  if (q.atmId) siteFilter.atmId = q.atmId.toUpperCase()
  const page = q.page ?? 1
  const limit = q.limit ?? 25
  const [sites, total] = await Promise.all([
    Site.find(siteFilter, { siteId: 1, atmId: 1, frId: 1, machineType: 1, location: 1 }).sort('atmId').skip((page - 1) * limit).limit(limit).lean(),
    Site.countDocuments(siteFilter),
  ])
  const atmIds = sites.map((s) => s.atmId)
  const [dailies, clears] = await Promise.all([
    CbrDaily.find({ atmId: { $in: atmIds }, date: { $gte: from, $lte: to } }, { atmId: 1, date: 1, uploadedByName: 1, createdAt: 1, fileId: 1 }).lean(),
    CbrCounterClear.aggregate([{ $match: { atmId: { $in: atmIds } } }, { $sort: { clearedAt: -1 } }, { $group: { _id: '$atmId', clearedAt: { $first: '$clearedAt' }, byName: { $first: '$byName' }, make: { $first: '$make' } } }]),
  ])
  const up = new Map(dailies.map((d) => [`${d.atmId}|${d.date}`, d]))
  const cl = new Map(clears.map((c: any) => [c._id as string, c]))
  const items = sites.map((s) => {
    const days = dates.map((date) => {
      const d = up.get(`${s.atmId}|${date}`)
      return d ? { date, uploaded: true, by: d.uploadedByName, at: d.createdAt, fileId: d.fileId } : { date, uploaded: false }
    })
    const c = cl.get(s.atmId)
    return { siteId: s.siteId, atmId: s.atmId, frId: s.frId, make: s.machineType, location: s.location, uploadedDays: days.filter((x) => x.uploaded).length, pendingDays: days.filter((x) => !x.uploaded).length, days, lastCounterClear: c ? { at: c.clearedAt, by: c.byName } : null }
  })
  return { from, to, dates, items, page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) }
}

export async function recordCounterClear(input: { atmId: string; clearedAt: Date; eodAt?: Date; remarks?: string }, opts: { franchiseId?: string } = {}) {
  return withTransaction(async () => {
    const actor = currentActor()
    const { snap } = await checkSiteFor('CBR', input.atmId, 'CBR counter clear')
    if (opts.franchiseId && snap.frId !== opts.franchiseId) throw notFound('Site')
    if (input.clearedAt.getTime() > Date.now() + 60_000) throw badRequest('Clear time cannot be in the future', undefined, 'FUTURE_DATE')
    const [doc] = await CbrCounterClear.create([{ atmId: snap.atmId, siteId: snap.siteId, frId: snap.frId, make: snap.machineType, clearedAt: input.clearedAt, eodAt: input.eodAt, remarks: input.remarks, by: actor.userId, byName: actor.name }], sess())
    await audit({ entity: 'CBR Counter', ref: snap.atmId, action: 'Switch counter cleared', after: doc!.toObject() })
    return doc!.toObject()
  })
}

// ── routes (mounted at /cbr/daily for staff and /my/cbr/daily for the franchise) ──
const upsertBody = z.object({
  cra: z.string().trim().max(60).optional(), mfName: z.string().trim().max(120).optional(), indentNo: z.string().trim().max(60).optional(),
  eodTime: z.string().regex(/^\d{2}:\d{2}$/).optional(), remarks: z.string().trim().max(1000).optional(), groups: groupsSchema, fileId: z.string().max(40).optional(),
  correctionReason: z.string().trim().min(5).max(300).optional(),
}).strict()
const keyParams = z.object({ atmId: z.string().trim().min(1).max(40), date: zDate })
const own = (req: Request) => (isFranchisee(req) ? { franchiseId: req.auth!.franchiseId ?? '__none__' } : {})

export function makeDailyRouter() {
  const r = Router()
  const view = (req: Request) => (isFranchisee(req) ? 'View Own' : 'View') as 'View' | 'View Own'
  r.use((req, res, next) => requireOps('CBR', view(req))(req, res, next))
  r.get('/meta', (_req, res) => res.json({ denominations: DENOS, groups: GROUP_KEYS.map((k) => ({ key: k, label: GROUP_LABELS[k] })) }))
  r.get('/', validate({ query: rangeQuery }), async (req, res) => {
    const q = req.valid.query as RangeQ
    const f = dailyFilter(q, req)
    const [items, total] = await Promise.all([CbrDaily.find(f).sort(q.sort ?? '-date').skip((q.page - 1) * q.limit).limit(q.limit).lean(), CbrDaily.countDocuments(f)])
    res.json({ items: items.map((d) => ({ ...d, reconcile: reconcile(d.groups) })), page: q.page, limit: q.limit, total, pages: Math.max(1, Math.ceil(total / q.limit)) })
  })
  r.get('/consolidated', validate({ query: rangeQuery }), async (req, res) => {
    const q = req.valid.query as RangeQ
    const f = dailyFilter(q, req)
    const [items, total] = await Promise.all([CbrDaily.find(f).sort(q.sort ?? 'date').skip((q.page - 1) * q.limit).limit(q.limit).lean(), CbrDaily.countDocuments(f)])
    const rows = items.map(toConsolidated)
    const sum = (k: keyof ReturnType<typeof toConsolidated>) => rows.reduce((s, x) => s + (x[k] as number), 0)
    res.json({ items: rows, totals: { dispensePaise: sum('dispensePaise'), loadingPaise: sum('loadingPaise'), overagePaise: sum('overagePaise'), shortagePaise: sum('shortagePaise'), purgePaise: sum('purgePaise') }, page: q.page, limit: q.limit, total, pages: Math.max(1, Math.ceil(total / q.limit)) })
  })
  r.get('/eod-summary', validate({ query: rangeQuery }), async (req, res) => {
    res.json(await eodSummary(req.valid.query, req))
  })
  r.get('/counters', validate({ query: z.object({ atmId: z.string().max(40).optional(), latest: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
    const f: Record<string, unknown> = isFranchisee(req) ? { frId: req.auth!.franchiseId } : {}
    if (req.valid.query.atmId) f.atmId = String(req.valid.query.atmId).toUpperCase()
    if (req.valid.query.latest === 'true') {
      // the most recent counter clear per ATM (one row per ATM)
      const items = await CbrCounterClear.aggregate([{ $match: f }, { $sort: { clearedAt: -1 } }, { $group: { _id: '$atmId', doc: { $first: '$$ROOT' } } }, { $replaceRoot: { newRoot: '$doc' } }, { $project: { _id: 0 } }, { $sort: { atmId: 1 } }])
      return res.json({ items, latest: true })
    }
    res.json({ items: await CbrCounterClear.find(f, { _id: 0 }).sort('-clearedAt').limit(200).lean() })
  })
  r.post('/counters', requireOps('CBR', 'Create'), validate({ body: z.object({ atmId: z.string().trim().min(1).max(40), clearedAt: z.coerce.date(), eodAt: z.coerce.date().optional(), remarks: z.string().trim().max(500).optional() }) }), async (req, res) => {
    res.status(201).json(await recordCounterClear(req.valid.body, own(req)))
  })
  r.get('/:atmId/:date', validate({ params: keyParams }), async (req, res) => {
    const f = { ...dailyFilter({}, req), atmId: req.valid.params.atmId.toUpperCase(), date: req.valid.params.date }
    const d = await CbrDaily.findOne(f).lean()
    if (!d) throw notFound('Daily CBR')
    res.json({ ...d, reconcile: reconcile(d.groups), consolidated: toConsolidated(d) })
  })
  r.put('/:atmId/:date', requireOps('CBR', 'Create'), validate({ params: keyParams, body: upsertBody }), async (req, res) => {
    res.json(await upsertDaily(req.valid.params.atmId, req.valid.params.date, req.valid.body, own(req)))
  })
  return r
}
