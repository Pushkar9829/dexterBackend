// /calling — Calling Module (client UAT 16.12.2026). Operations matrix module "Calling": View (list / export),
// Create (add ATM), Process (inline Call Status / Next Calling Date / Call Summary edits). Franchise users are refused
// (blockFranchisee at the mount + no Franchise rights in the matrix). Every change is audited and kept in the row history.
import { Router } from 'express'
import type { FilterQuery } from 'mongoose'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { conflict, notFound } from '../../lib/errors.js'
import { assertMaster, masterValues, zMaster } from '../../lib/masters.js'
import { escapeRegex, paginationQuery } from '../../lib/pagination.js'
import { istDayOf, validate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { Franchise } from '../franchises/model.js'
import { HampRow } from '../opsintel/model.js'
import { EXPORT_CAP, sendCsvFile, sendXlsx } from '../opsintel/mis.js'
import { franchiseName, hist, isValidIsoDate, opsGuard, resolveSite, type Col, type FieldDiff } from '../opsintel/shared.js'
import { Site } from '../sites/model.js'
import { CALL_SITE_TYPES, CALL_STATUSES, CallingRecord, type CallSiteType, type CallingRecordDoc } from './model.js'

export const callingRouter = Router()
const HIDE = { _id: 0 } as const
const VIEW = opsGuard('Calling', ['View'])
const CREATE = opsGuard('Calling', ['Create'])
const PROCESS = opsGuard('Calling', ['Process'])

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected a date (YYYY-MM-DD)').refine(isValidIsoDate, 'Not a valid date')
const todayIst = () => istDayOf(new Date())
const SORTABLE = ['date', 'atmId', 'spoc', 'franchiseeName', 'siteType', 'purpose', 'callStatus', 'nextCallingDate', 'createdAt', 'updatedAt'] as const

/** DOC (Date of Calling) as the client writes it: dd.mm.yyyy. */
const docOf = (iso: string) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}` : iso)
/**
 * Table / export columns (client order, 5:22 pm screenshot) + spec 14.11.2026 "Calling Sheet – Remarks Database":
 * Site Type after FR NAME, and the Call Summary is the sheet's Remark.
 */
export const CALLING_COLS: Col[] = [
  { key: 'sn', label: 'S.N.' }, { key: 'doc', label: 'DOC' }, { key: 'spoc', label: 'SPOC' }, { key: 'atmId', label: 'ATM ID' }, { key: 'franchiseeName', label: 'FR NAME' }, { key: 'siteType', label: 'Site Type' }, { key: 'mobile', label: 'Mobile' },
  { key: 'purpose', label: 'Purpose / Topic' }, { key: 'callStatus', label: 'Call Status' }, { key: 'nextCallingDate', label: 'Next Calling Date' }, { key: 'callSummary', label: 'Call Summary / Remark' },
]
/** Site Type from the Site Master funding: FFM / SF, else '' (BM / CRA sites are neither). */
const siteTypeOf = (t?: string): CallSiteType => ((CALL_SITE_TYPES as readonly string[]).includes(t ?? '') ? (t as CallSiteType) : '')

// ── Auto-fill (same sources as the HAMP report) ─────────────────────────
/**
 * SPOC: the ATM's last HAMP report entry, else the site's mapped manager (Site Master → Manager mapping), else the SPOC
 * of the ATM's last calling row. Mobile: the franchise contact mobile (as the HAMP report's Mobile column).
 */
async function autoFill(atmOrSite: string) {
  const s = await resolveSite(atmOrSite)
  const [lastHamp, site, lastCall, fr] = await Promise.all([
    HampRow.findOne({ atmId: s.atmId, spoc: { $nin: [null, ''] } }, { spoc: 1 }, sess()).sort('-createdAt').lean(),
    Site.findOne({ siteId: s.siteId }, { manager: 1 }, sess()).lean(),
    CallingRecord.findOne({ atmId: s.atmId, spoc: { $nin: [null, ''] } }, { spoc: 1 }, sess()).sort('-createdAt').lean(),
    Franchise.findOne({ frId: s.frId }, { contactMobile: 1 }, sess()).lean(),
  ])
  return {
    atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseeName: await franchiseName(s.frId), siteType: siteTypeOf(s.siteType),
    spoc: lastHamp?.spoc || site?.manager?.name || lastCall?.spoc || '', mobile: fr?.contactMobile ?? '',
  }
}
/** Rows saved without a mobile read the franchise contact mobile live; rows saved before Site Type existed read it from the Site Master. */
async function withMobile<T extends Pick<CallingRecordDoc, 'frId' | 'mobile' | 'atmId' | 'siteType'>>(items: T[]) {
  const frIds = [...new Set(items.filter((r) => !r.mobile).map((r) => r.frId).filter(Boolean))]
  const atmIds = [...new Set(items.filter((r) => r.siteType === undefined || r.siteType === null).map((r) => r.atmId))]
  const [frs, sites] = await Promise.all([
    frIds.length ? Franchise.find({ frId: { $in: frIds } }, { frId: 1, contactMobile: 1 }).lean() : [],
    atmIds.length ? Site.find({ atmId: { $in: atmIds } }, { atmId: 1, siteType: 1 }).lean() : [],
  ])
  const mob = new Map(frs.map((f) => [f.frId, f.contactMobile ?? '']))
  const typ = new Map(sites.map((x) => [x.atmId, siteTypeOf(x.siteType)]))
  return items.map((r) => ({ ...r, mobile: r.mobile || mob.get(r.frId) || '', siteType: r.siteType ?? typ.get(r.atmId) ?? '' }))
}

// ── List / tiles / export ───────────────────────────────────────────────
const listQuery = paginationQuery.extend({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  // client 16.12.2026 (5:22 pm "Calling Module Database"): all dates by default (newest first); date = one Date of Calling,
  // from / to = a DOC range. view=due: follow-ups whose Next Calling Date is `date` (default today, IST).
  date: isoDay.optional(),
  from: isoDay.optional(),
  to: isoDay.optional(),
  view: z.enum(['all', 'day', 'due']).default('all'),
  spoc: z.string().trim().max(80).optional(),
  callStatus: z.enum([...CALL_STATUSES, 'Blank']).optional(),
  purpose: zMaster('callPurposes').optional(),
  siteType: z.enum(CALL_SITE_TYPES).optional(),
  atmId: z.string().trim().max(40).toUpperCase().optional(),
})
type ListQuery = z.infer<typeof listQuery>
function listFilter(q: ListQuery): FilterQuery<CallingRecordDoc> {
  const f: FilterQuery<CallingRecordDoc> = {}
  if (q.view === 'due') f.nextCallingDate = q.date ?? todayIst()
  else if (q.date) f.date = q.date
  else if (q.from || q.to) f.date = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  if (q.spoc) f.spoc = new RegExp(`^${escapeRegex(q.spoc)}$`, 'i')
  if (q.callStatus) f.callStatus = q.callStatus === 'Blank' ? { $in: ['', null] } : q.callStatus
  if (q.purpose) f.purpose = q.purpose
  if (q.siteType) f.siteType = q.siteType
  if (q.atmId) f.atmId = q.atmId
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), 'i')
    f.$or = ['callId', 'atmId', 'spoc', 'franchiseeName', 'siteType', 'mobile', 'purpose', 'callStatus', 'callSummary'].map((k) => ({ [k]: rx }))
  }
  return f
}
function sortOf(sort?: string): Record<string, 1 | -1> {
  const key = sort?.replace(/^-/, '')
  const dir = sort?.startsWith('-') ? -1 : 1
  // default: newest Date of Calling first, then the order the rows were added
  return key && (SORTABLE as readonly string[]).includes(key) ? { [key]: dir, createdAt: 1, callId: 1 } : { date: -1, createdAt: 1, callId: 1 }
}
/** Tiles for the filtered set: Total / Connected / Not Connected / Follow-up (has a Next Calling Date) + follow-ups due on `dueOn`. */
export async function callingTiles(match: FilterQuery<CallingRecordDoc>, dueOn: string) {
  const [agg, due] = await Promise.all([
    CallingRecord.aggregate<{ total: number; connected: number; notConnected: number; followUp: number }>([
      { $match: match },
      {
        $group: {
          _id: null, total: { $sum: 1 }, connected: { $sum: { $cond: [{ $eq: ['$callStatus', 'Connected'] }, 1, 0] } }, notConnected: { $sum: { $cond: [{ $eq: ['$callStatus', 'Not Connected'] }, 1, 0] } },
          followUp: { $sum: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$nextCallingDate', ''] } }, 0] }, 1, 0] } },
        },
      },
    ]),
    CallingRecord.countDocuments({ nextCallingDate: dueOn }),
  ])
  const a = agg[0] ?? { total: 0, connected: 0, notConnected: 0, followUp: 0 }
  return { total: a.total, connected: a.connected, notConnected: a.notConnected, notCalled: a.total - a.connected - a.notConnected, followUp: a.followUp, dueFollowUps: due }
}

callingRouter.get('/options', VIEW, async (_req, res) => {
  const spocs = (await CallingRecord.distinct('spoc')).filter(Boolean).sort((a, b) => a.localeCompare(b))
  res.json({ purposes: await masterValues('callPurposes'), statuses: CALL_STATUSES, siteTypes: CALL_SITE_TYPES, spocs, columns: CALLING_COLS, today: todayIst() })
})
/** Add ATM preview: what the server will fill for this ATM. */
callingRouter.get('/lookup/:atm', VIEW, async (req, res) => {
  res.json(await autoFill(String(req.params.atm)))
})
callingRouter.get('/', VIEW, validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query
  const f = listFilter(q)
  const [items, total, tiles] = await Promise.all([
    CallingRecord.find(f, { ...HIDE, history: 0 }).sort(sortOf(q.sort)).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    CallingRecord.countDocuments(f),
    callingTiles(f, q.date ?? todayIst()),
  ])
  const rows = (await withMobile(items)).map((r, i) => ({ ...r, sn: (q.page - 1) * q.limit + i + 1, doc: docOf(r.date) }))
  res.json({ date: q.date ?? null, from: q.from ?? null, to: q.to ?? null, view: q.view, items: rows, total, page: q.page, limit: q.limit, pages: Math.max(1, Math.ceil(total / q.limit)), tiles })
})
callingRouter.get('/export', VIEW, validate({ query: listQuery.extend({ format: z.enum(['csv', 'xlsx']).default('csv') }) }), async (req, res) => {
  const q = req.valid.query
  const date = q.view === 'due' ? (q.date ?? todayIst()) : (q.date ?? [q.from, q.to].filter(Boolean).join('_to_'))
  const items = await CallingRecord.find(listFilter(q), { ...HIDE, history: 0 }).sort(sortOf(q.sort)).limit(EXPORT_CAP).lean()
  const rows = (await withMobile(items)).map((r, i) => ({ ...r, sn: i + 1, doc: docOf(r.date), callStatus: r.callStatus || '' }))
  await audit({ entity: 'CallingRecord', ref: date, action: `Calling list exported (${q.format.toUpperCase()})`, detail: JSON.stringify({ date, view: q.view, rows: rows.length }) })
  const file = `calling-${q.view === 'due' ? 'due-' : ''}${date || 'all-dates'}`
  if (q.format === 'xlsx') return void (await sendXlsx(res, file, 'Calling Module', CALLING_COLS, rows, [`Calling Module — ${q.view === 'due' ? 'follow-ups due' : 'Date of Calling'} ${date || 'all dates'}`, `Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`]))
  sendCsvFile(res, file, CALLING_COLS, rows)
})
callingRouter.get('/:id', VIEW, async (req, res) => {
  const r = await CallingRecord.findOne({ callId: String(req.params.id) }, HIDE).lean()
  if (!r) throw notFound('Calling record')
  res.json((await withMobile([r]))[0])
})

// ── Create (+ Add ATM) ──────────────────────────────────────────────────
const createBody = z.object({
  atmOrSite: z.string().trim().min(1).max(40),
  purpose: zMaster('callPurposes'),
  date: isoDay.optional(),
  spoc: z.string().trim().max(80).optional(), // blank → auto-filled
  mobile: z.string().trim().max(20).optional(),
  siteType: z.enum([...CALL_SITE_TYPES, '']).optional(), // absent → from the Site Master funding
  callStatus: z.enum([...CALL_STATUSES, '']).default(''),
  nextCallingDate: isoDay.or(z.literal('')).default(''),
  callSummary: z.string().trim().max(2000).default(''),
})
callingRouter.post('/', CREATE, validate({ body: createBody }), async (req, res) => {
  const { atmOrSite, spoc, mobile, siteType, date: d, ...b } = req.valid.body
  const date = d ?? todayIst()
  const out = await withTransaction(async () => {
    b.purpose = (await assertMaster('callPurposes', b.purpose, { field: 'purpose' }))!
    const a = await autoFill(atmOrSite)
    if (await CallingRecord.exists({ date, atmId: a.atmId, purpose: b.purpose }).session(sess().session ?? null))
      throw conflict(`${a.atmId} already has a "${b.purpose}" call on ${date}`, 'CALL_EXISTS', { atmId: a.atmId, date, purpose: b.purpose })
    const actor = currentActor()
    const callId = await nextId('CALL', 5)
    const [r] = await CallingRecord.create(
      [{ ...a, ...b, spoc: spoc || a.spoc, mobile: mobile || a.mobile, siteType: siteType ?? a.siteType, date, callId, createdBy: actor.userId, createdByName: actor.name, history: [hist(`Added for ${date} (${b.purpose})`)] }],
      sess(),
    )
    await audit({ entity: 'CallingRecord', ref: callId, action: 'Calling record created', after: r!.toObject() })
    return r!.toObject()
  })
  const { _id: _i, ...rest } = out as CallingRecordDoc & { _id?: unknown }
  res.status(201).json(rest)
})

// ── Inline edits ────────────────────────────────────────────────────────
const patchBody = z
  .object({
    callStatus: z.enum([...CALL_STATUSES, '']).optional(),
    nextCallingDate: isoDay.or(z.literal('')).optional(),
    callSummary: z.string().trim().max(2000).optional(),
    spoc: z.string().trim().max(80).optional(),
    purpose: zMaster('callPurposes').optional(),
    mobile: z.string().trim().max(20).optional(),
    siteType: z.enum([...CALL_SITE_TYPES, '']).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update')
const EDITABLE = ['callStatus', 'nextCallingDate', 'callSummary', 'spoc', 'purpose', 'mobile', 'siteType'] as const
callingRouter.patch('/:id', PROCESS, validate({ body: patchBody }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await CallingRecord.findOne({ callId: String(req.params.id) }, null, sess())
    if (!r) throw notFound('Calling record')
    const before = r.toObject()
    const diff: FieldDiff[] = []
    for (const k of EDITABLE) {
      let v = req.valid.body[k]
      if (v === undefined || (r.get(k) ?? '') === v) continue
      if (k === 'purpose') v = (await assertMaster('callPurposes', v, { allowStored: r.purpose, field: 'purpose' }))!
      diff.push({ field: k, from: r.get(k) ?? '', to: v })
      r.set(k, v)
    }
    if (!diff.length) return before
    r.updatedByName = currentActor().name
    r.history.push(hist(`Updated ${diff.map((x) => x.field).join(', ')}`, diff))
    await r.save(sess())
    await audit({ entity: 'CallingRecord', ref: r.callId, action: 'Calling record updated', before: Object.fromEntries(diff.map((x) => [x.field, x.from])), after: Object.fromEntries(diff.map((x) => [x.field, x.to])) })
    return r.toObject()
  })
  const { _id: _i, ...rest } = out as CallingRecordDoc & { _id?: unknown }
  res.json((await withMobile([rest]))[0])
})
