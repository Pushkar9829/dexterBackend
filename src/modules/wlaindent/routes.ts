// /wla-indents — Operations › WLA Indent (client spec "Final Draft for Web CRM – 14.11.2026": dedicated page & database).
// Operations matrix module "WLA Indent": View (list / export / CBR reference), Create (save + submit an indent), Process
// (issue / withdraw), Review (Finance check note; may reject), Approve (Admin). Franchise users are refused
// (blockFranchisee at the mount + no Franchise rights). Maker-checker: the person who created or submitted an indent
// cannot approve it. Every change is audited and kept in the row history.
import { Router } from 'express'
import type { FilterQuery } from 'mongoose'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { masterValues } from '../../lib/masters.js'
import { escapeRegex, paginationQuery } from '../../lib/pagination.js'
import { istDayOf, validate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { EXPORT_CAP, sendCsvFile, sendXlsx } from '../opsintel/mis.js'
import { attachFile, franchiseName, hist, isValidIsoDate, opsGuard, resolveSite, type Col, type FieldDiff } from '../opsintel/shared.js'
import { DEFAULT_WLA, INDENT_STATUSES, WlaIndent, type Denominations, type IndentStatus, type WlaIndentDoc } from './model.js'

import { chainGuard, chainSignoff, pendingBody } from '../access/chains.js'

export const wlaIndentRouter = Router()
const M = 'WLA Indent'
const HIDE = { _id: 0 } as const
const VIEW = opsGuard(M, ['View'])
const CREATE = opsGuard(M, ['Create'])
const PROCESS = opsGuard(M, ['Process'])
const REVIEW = opsGuard(M, ['Review'])
const APPROVE = opsGuard(M, ['Approve'])
const DECIDE = opsGuard(M, ['Approve', 'Review'])
// RBAC phase 5: approval chain ops.wla-indent.indent (legacy guards unchanged in legacy / shadow mode)
const CH = 'ops.wla-indent.indent'

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected a date (YYYY-MM-DD)').refine(isValidIsoDate, 'Not a valid date')
const paise = z.number().int('Amounts are whole paise').min(0).max(1e13)
const count = z.number().int().min(0).max(1e6)
const todayIst = () => istDayOf(new Date())
const rupees = (p?: number) => (p === undefined || p === null ? '' : p / 100)
const SORTABLE = ['indentDate', 'atmId', 'franchiseeName', 'wla', 'indentAmountPaise', 'status', 'issuedDate', 'createdAt', 'updatedAt'] as const

/** Table / export columns (spec order). */
export const INDENT_COLS: Col[] = [
  { key: 'sn', label: 'S.N.' }, { key: 'indentId', label: 'Indent No.' }, { key: 'indentDate', label: 'Indent Date' }, { key: 'atmId', label: 'ATM ID' }, { key: 'siteId', label: 'Site ID' },
  { key: 'franchiseeName', label: 'FR Name' }, { key: 'wla', label: 'WLA' }, { key: 'indentAmount', label: 'Indent Amount (₹)' }, { key: 'n100', label: '₹100 notes' }, { key: 'n200', label: '₹200 notes' },
  { key: 'n500', label: '₹500 notes' }, { key: 'requestedBy', label: 'Requested By' }, { key: 'status', label: 'Status' }, { key: 'issuedAmount', label: 'Issued Amount (₹)' }, { key: 'issuedDate', label: 'Issued Date' },
  { key: 'withdrawnAmount', label: 'Withdrawn Amount (₹)' }, { key: 'referenceNo', label: 'Reference No.' }, { key: 'remarks', label: 'Remarks' },
]
const exportRow = (r: WlaIndentDoc, i: number) => ({
  ...r, sn: i + 1, indentAmount: rupees(r.indentAmountPaise), n100: r.denominations?.d100 ?? 0, n200: r.denominations?.d200 ?? 0, n500: r.denominations?.d500 ?? 0,
  issuedAmount: rupees(r.issuedAmountPaise), withdrawnAmount: rupees(r.withdrawnAmountPaise),
})

/** Denomination total in paise. */
const denomPaise = (d: Denominations) => (d.d100 * 100 + d.d200 * 200 + d.d500 * 500) * 100
/** Counts given → the amount is their total (a different typed amount is refused); no counts → the typed amount. */
function amountOf(amount: number | undefined, d: Denominations) {
  const byNotes = denomPaise(d)
  if (byNotes > 0) {
    if (amount !== undefined && amount !== byNotes) throw badRequest(`Indent amount ₹${amount / 100} does not match the notes (₹${byNotes / 100})`, { amount, notes: byNotes }, 'DENOMINATION_MISMATCH')
    return byNotes
  }
  if (!amount) throw badRequest('Enter the indent amount or the note counts', { fields: ['indentAmountPaise'] }, 'AMOUNT_REQUIRED')
  return amount
}

async function siteFill(atmOrSite: string) {
  const s = await resolveSite(atmOrSite)
  return { atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseeName: await franchiseName(s.frId), siteType: s.siteType ?? '' }
}
async function load(id: string) {
  const r = await WlaIndent.findOne({ indentId: id }, null, sess())
  if (!r) throw notFound('WLA indent')
  return r
}
const strip = <T extends { _id?: unknown }>(o: T) => {
  const { _id: _i, ...rest } = o
  return rest
}
async function attachDocs(ids: string[], ref: string, frId: string) {
  for (const id of ids) await attachFile(id, { entity: 'WlaIndent', ref, frId })
}

// ── Options / look-up / CBR reference ───────────────────────────────────
wlaIndentRouter.get('/options', VIEW, async (_req, res) => {
  // form options = the admin-editable 'wlaOperators' master (HPY locked); list filters also keep values stored on older indents
  const active = await masterValues('wlaOperators')
  const stored = ((await WlaIndent.distinct('wla')) as string[]).filter((w) => w && !active.includes(w)).sort((a, b) => a.localeCompare(b))
  const wlas = [...new Set([...(active.length ? active : [DEFAULT_WLA]), ...stored])]
  res.json({ statuses: INDENT_STATUSES, wlas, defaultWla: DEFAULT_WLA, denominations: [100, 200, 500], columns: INDENT_COLS, today: todayIst() })
})
wlaIndentRouter.get('/lookup/:atm', VIEW, async (req, res) => {
  const s = await siteFill(String(req.params.atm))
  const last = await WlaIndent.findOne({ atmId: s.atmId }, { wla: 1 }).sort('-createdAt').lean()
  res.json({ ...s, wla: last?.wla || DEFAULT_WLA })
})
/**
 * CBR reference (read-only): the WLA indents of an ATM for a date, for the CBR "Issued Indent / Withdrawal Indent" fields.
 * Rejected / draft indents are left out.
 */
wlaIndentRouter.get('/for-cbr', VIEW, validate({ query: z.object({ atmId: z.string().trim().min(3).max(40).toUpperCase(), date: isoDay }) }), async (req, res) => {
  const q = req.valid.query
  const items = await WlaIndent.find({ atmId: q.atmId, indentDate: q.date, status: { $nin: ['Draft', 'Rejected'] } }, { _id: 0, indentId: 1, indentDate: 1, status: 1, indentAmountPaise: 1, issuedAmountPaise: 1, withdrawnAmountPaise: 1, referenceNo: 1, wla: 1 }).sort('createdAt').lean()
  res.json({ atmId: q.atmId, date: q.date, items })
})

// ── List / export ───────────────────────────────────────────────────────
const listQuery = paginationQuery.extend({
  limit: z.coerce.number().int().min(1).max(500).default(25),
  from: isoDay.optional(),
  to: isoDay.optional(),
  status: z.enum(INDENT_STATUSES).optional(),
  wla: z.string().trim().max(80).optional(),
  atmId: z.string().trim().max(40).toUpperCase().optional(),
  frId: z.string().trim().max(40).optional(),
})
type ListQuery = z.infer<typeof listQuery>
function listFilter(q: ListQuery): FilterQuery<WlaIndentDoc> {
  const f: FilterQuery<WlaIndentDoc> = {}
  if (q.from || q.to) f.indentDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  if (q.status) f.status = q.status
  if (q.wla) f.wla = new RegExp(`^${escapeRegex(q.wla)}$`, 'i')
  if (q.atmId) f.atmId = q.atmId
  if (q.frId) f.frId = q.frId
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), 'i')
    f.$or = ['indentId', 'atmId', 'siteId', 'franchiseeName', 'wla', 'requestedBy', 'referenceNo', 'remarks', 'status'].map((k) => ({ [k]: rx }))
  }
  return f
}
function sortOf(sort?: string): Record<string, 1 | -1> {
  const key = sort?.replace(/^-/, '')
  const dir = sort?.startsWith('-') ? -1 : 1
  return key && (SORTABLE as readonly string[]).includes(key) ? { [key]: dir, createdAt: -1 } : { indentDate: -1, createdAt: -1 }
}
async function tiles(match: FilterQuery<WlaIndentDoc>) {
  const agg = await WlaIndent.aggregate<{ _id: IndentStatus; n: number; indent: number; issued: number; withdrawn: number }>([
    { $match: match },
    { $group: { _id: '$status', n: { $sum: 1 }, indent: { $sum: '$indentAmountPaise' }, issued: { $sum: { $ifNull: ['$issuedAmountPaise', 0] } }, withdrawn: { $sum: { $ifNull: ['$withdrawnAmountPaise', 0] } } } },
  ])
  const counts = Object.fromEntries(INDENT_STATUSES.map((s) => [s, agg.find((a) => a._id === s)?.n ?? 0])) as Record<IndentStatus, number>
  const live = agg.filter((a) => a._id !== 'Rejected')
  return { total: agg.reduce((a, x) => a + x.n, 0), counts, indentPaise: live.reduce((a, x) => a + x.indent, 0), issuedPaise: live.reduce((a, x) => a + x.issued, 0), withdrawnPaise: live.reduce((a, x) => a + x.withdrawn, 0) }
}
wlaIndentRouter.get('/', VIEW, validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query
  const f = listFilter(q)
  const [items, total, t] = await Promise.all([
    WlaIndent.find(f, { ...HIDE, history: 0 }).sort(sortOf(q.sort)).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    WlaIndent.countDocuments(f),
    tiles(f),
  ])
  res.json({ items: items.map((r, i) => ({ ...r, sn: (q.page - 1) * q.limit + i + 1 })), total, page: q.page, limit: q.limit, pages: Math.max(1, Math.ceil(total / q.limit)), tiles: t })
})
wlaIndentRouter.get('/export', VIEW, validate({ query: listQuery.extend({ format: z.enum(['csv', 'xlsx']).default('csv') }) }), async (req, res) => {
  const q = req.valid.query
  const items = await WlaIndent.find(listFilter(q), { ...HIDE, history: 0 }).sort(sortOf(q.sort)).limit(EXPORT_CAP).lean()
  const rows = items.map(exportRow)
  const span = [q.from, q.to].filter(Boolean).join('_to_') || 'all-dates'
  await audit({ entity: 'WlaIndent', ref: span, action: `WLA indents exported (${q.format.toUpperCase()})`, detail: JSON.stringify({ rows: rows.length, status: q.status ?? null }) })
  if (q.format === 'xlsx') return void (await sendXlsx(res, `wla-indents-${span}`, 'WLA Indent', INDENT_COLS, rows, [`WLA Indent — ${span}`, `Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`]))
  sendCsvFile(res, `wla-indents-${span}`, INDENT_COLS, rows)
})
wlaIndentRouter.get('/:id', VIEW, async (req, res) => {
  const r = await WlaIndent.findOne({ indentId: String(req.params.id) }, HIDE).lean()
  if (!r) throw notFound('WLA indent')
  res.json(r)
})

// ── Create / edit (Draft) / submit ──────────────────────────────────────
const denomShape = z.object({ d100: count.default(0), d200: count.default(0), d500: count.default(0) })
const createBody = z.object({
  atmOrSite: z.string().trim().min(1).max(40),
  indentDate: isoDay.optional(), // default today (IST)
  wla: z.string().trim().min(1).max(80).optional(),
  indentAmountPaise: paise.optional(),
  denominations: denomShape.default({ d100: 0, d200: 0, d500: 0 }),
  requestedBy: z.string().trim().max(80).optional(), // default: the signed-in user
  referenceNo: z.string().trim().max(60).default(''),
  remarks: z.string().trim().max(1000).default(''),
  documentFileIds: z.array(z.string()).max(10).default([]),
  submit: z.boolean().optional(),
})
async function assertNoActive(atmId: string, indentDate: string, except?: string) {
  const dup = await WlaIndent.exists({ atmId, indentDate, status: { $nin: ['Rejected', 'Withdrawn'] }, ...(except ? { indentId: { $ne: except } } : {}) }).session(sess().session ?? null)
  if (dup) throw conflict(`${atmId} already has a WLA indent on ${indentDate}`, 'INDENT_EXISTS', { atmId, indentDate })
}
async function submitDoc(r: Awaited<ReturnType<typeof load>>) {
  if (!['Draft', 'Rejected'].includes(r.status)) throw conflict(`WLA indent ${r.indentId} is ${r.status}`, 'INVALID_STATE')
  const before = r.status
  r.status = 'Raised'
  r.submittedBy = currentActor().userId
  r.rejectReason = undefined
  r.updatedByName = currentActor().name
  r.history.push(hist('Submitted (Raised to the WLA)', [{ field: 'status', from: before, to: 'Raised' }]))
  await r.save(sess())
  await audit({ entity: 'WlaIndent', ref: r.indentId, action: 'WLA indent raised', after: { status: 'Raised' } })
}
wlaIndentRouter.post('/', CREATE, validate({ body: createBody }), async (req, res) => {
  const { atmOrSite, submit, indentDate: d, indentAmountPaise, denominations, requestedBy, wla, ...b } = req.valid.body
  const indentDate = d ?? todayIst()
  const out = await withTransaction(async () => {
    const s = await siteFill(atmOrSite)
    await assertNoActive(s.atmId, indentDate)
    const actor = currentActor()
    const indentId = await nextId('WIND', 5)
    const amount = amountOf(indentAmountPaise, denominations)
    await attachDocs(b.documentFileIds, indentId, s.frId)
    const [r] = await WlaIndent.create(
      [{ ...s, ...b, indentId, indentDate, wla: wla || DEFAULT_WLA, indentAmountPaise: amount, denominations, requestedBy: requestedBy || actor.name, status: 'Draft', createdBy: actor.userId, createdByName: actor.name, history: [hist(`Saved for ${indentDate}`)] }],
      sess(),
    )
    await audit({ entity: 'WlaIndent', ref: indentId, action: 'WLA indent created', after: r!.toObject() })
    if (submit) await submitDoc(r!)
    return r!.toObject()
  })
  res.status(201).json(strip(out))
})

const patchBody = z
  .object({
    atmOrSite: z.string().trim().min(1).max(40).optional(),
    indentDate: isoDay.optional(),
    wla: z.string().trim().min(1).max(80).optional(),
    indentAmountPaise: paise.optional(),
    denominations: denomShape.optional(),
    requestedBy: z.string().trim().max(80).optional(),
    referenceNo: z.string().trim().max(60).optional(),
    remarks: z.string().trim().max(1000).optional(),
    documentFileIds: z.array(z.string()).max(10).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update')
const SIMPLE = ['indentDate', 'wla', 'requestedBy', 'referenceNo', 'remarks'] as const
/** Draft / Rejected indents only (a rejected indent goes back to Draft on edit). Raised and later are changed by the actions. */
wlaIndentRouter.patch('/:id', CREATE, validate({ body: patchBody }), async (req, res) => {
  const body = req.valid.body
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (!['Draft', 'Rejected'].includes(r.status)) throw conflict(`WLA indent ${r.indentId} is ${r.status} — only Draft or Rejected indents are edited`, 'INVALID_STATE')
    const diff: FieldDiff[] = []
    const put = (k: string, v: unknown) => {
      const cur = r.get(k)
      if (JSON.stringify(cur ?? '') === JSON.stringify(v ?? '')) return
      diff.push({ field: k, from: cur ?? '', to: v })
      r.set(k, v)
    }
    if (body.atmOrSite) {
      const s = await siteFill(body.atmOrSite)
      for (const [k, v] of Object.entries(s)) put(k, v)
    }
    for (const k of SIMPLE) if (body[k] !== undefined) put(k, body[k])
    if (body.denominations || body.indentAmountPaise !== undefined) {
      const den = body.denominations ?? { d100: r.denominations?.d100 ?? 0, d200: r.denominations?.d200 ?? 0, d500: r.denominations?.d500 ?? 0 }
      put('denominations', den)
      put('indentAmountPaise', amountOf(body.indentAmountPaise, den))
    }
    if (body.documentFileIds) {
      await attachDocs(body.documentFileIds.filter((x: string) => !r.documentFileIds.includes(x)), r.indentId, r.frId)
      put('documentFileIds', body.documentFileIds)
    }
    await assertNoActive(r.atmId, r.indentDate, r.indentId)
    if (r.status === 'Rejected') {
      diff.push({ field: 'status', from: 'Rejected', to: 'Draft' })
      r.status = 'Draft'
    }
    if (!diff.length) return r.toObject()
    r.updatedByName = currentActor().name
    r.history.push(hist(`Edited ${diff.map((x) => x.field).join(', ')}`, diff))
    await r.save(sess())
    await audit({ entity: 'WlaIndent', ref: r.indentId, action: 'WLA indent edited', before: Object.fromEntries(diff.map((x) => [x.field, x.from])), after: Object.fromEntries(diff.map((x) => [x.field, x.to])) })
    return r.toObject()
  })
  res.json(strip(out))
})
wlaIndentRouter.post('/:id/submit', CREATE, async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    await assertNoActive(r.atmId, r.indentDate, r.indentId)
    await submitDoc(r)
    return r.toObject()
  })
  res.json(strip(out))
})

// ── Review / approve / reject (Finance review, Admin approval) ─────────
const noteBody = z.object({ note: z.string().trim().max(500).optional() })
wlaIndentRouter.post('/:id/review', chainGuard(CH, 'Review', REVIEW), validate({ body: noteBody }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Raised') throw conflict(`WLA indent ${r.indentId} is ${r.status}, not Raised`, 'INVALID_STATE')
    const a = currentActor()
    Object.assign(r, { reviewedByName: a.name, reviewedAt: new Date(), reviewNote: req.valid.body.note ?? '', updatedByName: a.name })
    r.history.push(hist(`Reviewed by Finance${req.valid.body.note ? `: ${req.valid.body.note}` : ''}`))
    await r.save(sess())
    await audit({ entity: 'WlaIndent', ref: r.indentId, action: 'WLA indent reviewed', detail: req.valid.body.note })
    return r.toObject()
  })
  res.json(strip(out))
})
wlaIndentRouter.post('/:id/approve', chainGuard(CH, 'Approve', APPROVE), validate({ body: noteBody }), async (req, res) => {
  const pre = await load(String(req.params.id))
  if (pre.status === 'Raised') {
    const so = await chainSignoff(req.auth, CH, 'Approve', { id: pre.indentId, amountPaise: pre.indentAmountPaise, actors: [pre.createdBy, pre.submittedBy], round: `${pre.status}|${pre.submittedBy ?? ''}|${pre.history.length}` })
    if (!so.proceed) return void res.status(202).json(pendingBody(so))
  }
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Raised') throw conflict(`WLA indent ${r.indentId} is ${r.status}, not Raised`, 'INVALID_STATE')
    const a = currentActor()
    if ([r.createdBy, r.submittedBy].includes(a.userId)) throw forbidden('Maker-checker: you cannot approve a WLA indent you created or submitted.', 'MAKER_CHECKER')
    Object.assign(r, { status: 'Approved', approvedBy: a.userId, approvedByName: a.name, approvedAt: new Date(), updatedByName: a.name })
    r.history.push(hist(`Approved${req.valid.body.note ? `: ${req.valid.body.note}` : ''}`, [{ field: 'status', from: 'Raised', to: 'Approved' }]))
    await r.save(sess())
    await audit({ entity: 'WlaIndent', ref: r.indentId, action: 'WLA indent approved', detail: req.valid.body.note, after: { status: 'Approved' } })
    return r.toObject()
  })
  res.json(strip(out))
})
wlaIndentRouter.post('/:id/reject', chainGuard(CH, ['Approve', 'Review'], DECIDE), validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Raised') throw conflict(`WLA indent ${r.indentId} is ${r.status}, not Raised`, 'INVALID_STATE')
    if (r.createdBy === currentActor().userId) throw forbidden('Maker-checker: you cannot reject a WLA indent you created.', 'MAKER_CHECKER')
    Object.assign(r, { status: 'Rejected', rejectReason: req.valid.body.reason, updatedByName: currentActor().name })
    r.history.push(hist(`Rejected: ${req.valid.body.reason}`, [{ field: 'status', from: 'Raised', to: 'Rejected' }]))
    await r.save(sess())
    await audit({ entity: 'WlaIndent', ref: r.indentId, action: 'WLA indent rejected', detail: req.valid.body.reason, after: { status: 'Rejected' } })
    return r.toObject()
  })
  res.json(strip(out))
})

// ── Issue / withdraw (Operations) ───────────────────────────────────────
const issueBody = z.object({ issuedAmountPaise: paise.refine((n) => n > 0, 'Issued amount must be more than 0'), issuedDate: isoDay.optional(), referenceNo: z.string().trim().max(60).optional(), remarks: z.string().trim().max(1000).optional() })
wlaIndentRouter.post('/:id/issue', PROCESS, validate({ body: issueBody }), async (req, res) => {
  const b = req.valid.body
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Approved') throw conflict(`WLA indent ${r.indentId} is ${r.status}, not Approved`, 'INVALID_STATE')
    if (b.issuedAmountPaise > r.indentAmountPaise) throw badRequest(`Issued amount cannot exceed the indent amount (₹${r.indentAmountPaise / 100})`, { issued: b.issuedAmountPaise, indent: r.indentAmountPaise }, 'ISSUED_ABOVE_INDENT')
    const issuedDate = b.issuedDate ?? todayIst()
    if (issuedDate < r.indentDate) throw badRequest('Issued date cannot be before the indent date', { issuedDate, indentDate: r.indentDate }, 'DATE_ORDER')
    const diff: FieldDiff[] = [{ field: 'status', from: 'Approved', to: 'Issued' }, { field: 'issuedAmountPaise', from: '', to: b.issuedAmountPaise }, { field: 'issuedDate', from: '', to: issuedDate }]
    Object.assign(r, { status: 'Issued', issuedAmountPaise: b.issuedAmountPaise, issuedDate, updatedByName: currentActor().name })
    if (b.referenceNo !== undefined) r.referenceNo = b.referenceNo
    if (b.remarks !== undefined) r.remarks = b.remarks
    r.history.push(hist(`Issued ₹${b.issuedAmountPaise / 100} on ${issuedDate}`, diff))
    await r.save(sess())
    await audit({ entity: 'WlaIndent', ref: r.indentId, action: 'WLA indent issued', after: { issuedAmountPaise: b.issuedAmountPaise, issuedDate, referenceNo: r.referenceNo } })
    return r.toObject()
  })
  res.json(strip(out))
})
const withdrawBody = z.object({ withdrawnAmountPaise: paise.refine((n) => n > 0, 'Withdrawn amount must be more than 0'), withdrawnDate: isoDay.optional(), remarks: z.string().trim().max(1000).optional() })
wlaIndentRouter.post('/:id/withdraw', PROCESS, validate({ body: withdrawBody }), async (req, res) => {
  const b = req.valid.body
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Issued') throw conflict(`WLA indent ${r.indentId} is ${r.status}, not Issued`, 'INVALID_STATE')
    if (b.withdrawnAmountPaise > (r.issuedAmountPaise ?? 0)) throw badRequest(`Withdrawn amount cannot exceed the issued amount (₹${(r.issuedAmountPaise ?? 0) / 100})`, undefined, 'WITHDRAWN_ABOVE_ISSUED')
    const withdrawnDate = b.withdrawnDate ?? todayIst()
    Object.assign(r, { status: 'Withdrawn', withdrawnAmountPaise: b.withdrawnAmountPaise, withdrawnDate, updatedByName: currentActor().name })
    if (b.remarks !== undefined) r.remarks = b.remarks
    r.history.push(hist(`Withdrawn ₹${b.withdrawnAmountPaise / 100} on ${withdrawnDate}`, [{ field: 'status', from: 'Issued', to: 'Withdrawn' }, { field: 'withdrawnAmountPaise', from: '', to: b.withdrawnAmountPaise }]))
    await r.save(sess())
    await audit({ entity: 'WlaIndent', ref: r.indentId, action: 'WLA indent withdrawn', after: { withdrawnAmountPaise: b.withdrawnAmountPaise, withdrawnDate } })
    return r.toObject()
  })
  res.json(strip(out))
})
