// /dms — Operations › DMS Database (client UAT 16.12.2026: "DMS database – Operation only in admin & Super admin
// editable"). Operations matrix module "DMS": View (list / summary / mail status), Export (CSV / Excel). Every write
// (add / edit / delete / bulk upload / send the Franchisee ATM Report e-mail) additionally requires the LOGIN role
// Super Admin or Admin, whatever the matrix or a per-user override says. Franchise users are refused here
// (blockFranchisee at the mount) and read their own ATMs through /my/dms (dmsSelfRouter).
// 17.12.2026 structure: type FFM / SF (Site Master funding) x machine CRM / ATM; CRM rows leave out Deposit TXN (ICD):
// null in API rows, blank in exports, not counted in totals (service.ts DMS_EXCLUDED). `byType` = row counts per type x machine.
import { allowed, requireAccess } from '../access/enforce.js'
import ExcelJS from 'exceljs'
import { Router, type Response } from 'express'
import type { FilterQuery } from 'mongoose'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { escapeRegex, paginationQuery } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { Franchise } from '../franchises/model.js'
import { EXPORT_CAP } from '../opsintel/mis.js'
import { franchiseName, frScope, hist, isValidIsoDate, opsGuard, parseTable, resolveSite, tableUpload, type Col, type FieldDiff } from '../opsintel/shared.js'
import { Site } from '../sites/model.js'
import { EmailLog } from '../workflow/model.js'
import { DMS_MONEY, DMS_SIGNED, DmsMail, DmsRow, type DmsMoneyKey, type DmsRowDoc } from './model.js'
import { apiRow, checkUpload, colsFor, crmAtmSet, DMS_COLS, DMS_EXCLUDED, DMS_HEADERS, DMS_MACHINES, DMS_TYPES, dmsMachineOf, missingHeaders, monthWord, RUPEE_KEY, reportMonthOf, reportSubject, rupeeRow, sendAtmReport, totalsOf } from './service.js'

export const dmsRouter = Router()
export const dmsSelfRouter = Router()
const HIDE = { _id: 0 } as const
const VIEW = opsGuard('DMS', ['View'])
const EXPORT = opsGuard('DMS', ['Export'])
/**
 * Writes: Super Admin / Admin only by default (client UAT 16.12.2026), regardless of the Operations matrix.
 * Phase 4: catalogue key ops.dms-admin (Create = add / template, Edit = edit / report mail, Delete, Import = upload).
 */
const DMS_DENY = { message: 'The DMS database is edited by Super Admin / Admin only. Other users can view it.', code: 'DMS_ADMIN_ONLY' }
const ADMIN_ONLY = (action: 'Create' | 'Edit' | 'Delete' | 'Import') => requireAccess('ops.dms-admin', action, DMS_DENY)

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected a date (YYYY-MM-DD)').refine(isValidIsoDate, 'Not a valid date')
const zMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Expected a month (YYYY-MM)')
const SORTABLE = ['transDate', 'atmId', 'reportMonth', 'indentIssuedDate', 'updatedAt', ...DMS_MONEY] as const
const csvCell = (v: unknown) => {
  const s = v === undefined || v === null ? '' : String(v)
  // formula-injection guard, but a plain (negative) number stays a number
  const safe = typeof v === 'number' || /^-?\d+(\.\d+)?$/.test(s) ? s : /^[=+\-@\t\r]/.test(s) ? `'${s}` : s
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}
function sendDmsCsv(res: Response, name: string, cols: Col[], rows: Record<string, unknown>[]) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\w.-]/g, '_')}.csv"`)
  res.send([cols.map((c) => csvCell(c.label)).join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c.key])).join(','))].join('\r\n'))
}

// ── List / export ───────────────────────────────────────────────────────
const listQuery = paginationQuery.extend({
  limit: z.coerce.number().int().min(1).max(500).default(25),
  atmId: z.string().trim().max(40).toUpperCase().optional(),
  month: zMonth.optional(),
  from: isoDay.optional(),
  to: isoDay.optional(),
  funding: z.enum(['FFM', 'SF']).optional(),
  machine: z.enum(DMS_MACHINES).optional(), // CRM / ATM (Site Master machine type, live)
})
type ListQuery = z.infer<typeof listQuery>
async function listFilter(q: ListQuery): Promise<FilterQuery<DmsRowDoc>> {
  const f: FilterQuery<DmsRowDoc> = { deleted: { $ne: true } }
  const and: FilterQuery<DmsRowDoc>[] = []
  if (q.atmId) f.atmId = new RegExp(escapeRegex(q.atmId), 'i')
  if (q.month) f.reportMonth = q.month
  if (q.from || q.to) f.transDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  // funding model from the Site Master (live, not the snapshot on the row)
  if (q.funding) and.push({ atmId: { $in: await Site.distinct('atmId', { siteType: q.funding }) } })
  if (q.machine) {
    const crm = [...(await crmAtmSet())]
    and.push({ atmId: q.machine === 'CRM' ? { $in: crm } : { $nin: crm } })
  }
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), 'i')
    and.push({ $or: ['atmId', 'siteId', 'frId', 'transDate', 'indentIssuedDate', 'reportMonth'].map((k) => ({ [k]: rx })) })
  }
  return and.length ? { ...f, $and: and } : f
}
function sortOf(sort?: string): Record<string, 1 | -1> {
  const key = sort?.replace(/^-/, '')
  const dir = sort?.startsWith('-') ? -1 : 1
  return key && (SORTABLE as readonly string[]).includes(key) ? { [key]: dir, atmId: 1, transDate: 1 } : { transDate: -1, atmId: 1 }
}
const sumGroup = Object.fromEntries(DMS_MONEY.filter((k) => k !== 'cashBalancePaise').map((k) => [k, { $sum: `$${k}` }]))

dmsRouter.get('/options', VIEW, async (req, res) => {
  const months = ((await DmsRow.distinct('reportMonth', { deleted: { $ne: true } })) as string[]).sort().reverse()
  res.json({
    columns: DMS_COLS, headers: DMS_HEADERS, months, canEdit: await allowed(req.auth!, 'ops.dms-admin', 'Edit'),
    // 17.12.2026: FFM / SF x CRM / ATM; per machine the columns left out (CRM: Deposit TXN)
    types: DMS_TYPES, machines: DMS_MACHINES, excluded: Object.fromEntries(DMS_MACHINES.map((m) => [m, DMS_EXCLUDED[m].map((k) => RUPEE_KEY[k])])),
  })
})

dmsRouter.get('/', VIEW, validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query as ListQuery
  const f = await listFilter(q)
  const crm = [...(await crmAtmSet())]
  // CRM rows do not count in the excluded (Deposit TXN) totals
  const group = { ...sumGroup, ...Object.fromEntries(DMS_EXCLUDED.CRM.map((k) => [k, { $sum: { $cond: [{ $in: ['$atmId', crm] }, 0, `$${k}`] } }])) }
  const [items, total, agg, perAtm] = await Promise.all([
    DmsRow.find(f, { ...HIDE, history: 0 }).sort(sortOf(q.sort)).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    DmsRow.countDocuments(f),
    DmsRow.aggregate([{ $match: f }, { $group: { _id: null, ...group, atms: { $addToSet: '$atmId' } } }]),
    DmsRow.aggregate<{ _id: string; n: number }>([{ $match: f }, { $group: { _id: '$atmId', n: { $sum: 1 } } }]),
  ])
  const a = agg[0] ?? {}
  const totals = { ...Object.fromEntries(DMS_MONEY.filter((k) => k !== 'cashBalancePaise').map((k) => [k, a[k] ?? 0])), atms: (a.atms ?? []).length, rows: total }
  // rows per type (FFM / SF / Other) x machine (CRM / ATM), from the live Site Master
  const crmSet = new Set(crm)
  const typeBy = new Map((await Site.find({ atmId: { $in: perAtm.map((x) => x._id) } }, { atmId: 1, siteType: 1 }).lean()).map((x) => [x.atmId, x.siteType]))
  const byType: Record<string, Record<string, number>> = {}
  for (const x of perAtm) {
    const st = typeBy.get(x._id) ?? ''
    const ty = st === 'FFM' || st === 'SF' ? st : 'Other'
    const m = crmSet.has(x._id) ? 'CRM' : 'ATM'
    const cur = byType[ty] ?? { CRM: 0, ATM: 0 }
    cur[m] = (cur[m] ?? 0) + x.n
    byType[ty] = cur
  }
  res.json({ items: items.map((r) => apiRow(r, crmSet.has(r.atmId) ? 'CRM' : 'ATM')), total, page: q.page, limit: q.limit, pages: Math.max(1, Math.ceil(total / q.limit)), totals, byType })
})

dmsRouter.get('/export', EXPORT, validate({ query: listQuery.extend({ format: z.enum(['csv', 'xlsx']).default('csv') }) }), async (req, res) => {
  const q = req.valid.query as ListQuery & { format: 'csv' | 'xlsx' }
  const items = await DmsRow.find(await listFilter(q), { ...HIDE, history: 0 }).sort(sortOf(q.sort)).limit(EXPORT_CAP).lean()
  const crm = await crmAtmSet([...new Set(items.map((r) => r.atmId))])
  const rows = items.map((r) => rupeeRow(r, crm.has(r.atmId) ? 'CRM' : 'ATM'))
  // a CRM-only export drops the Deposit TXN column; a mixed one keeps the column order with blank CRM cells
  const cols = colsFor(q.machine)
  const scope = q.month ? monthWord(q.month) : [q.from, q.to].filter(Boolean).join('_to_') || 'all'
  await audit({ entity: 'DmsRow', ref: scope, action: `DMS database exported (${q.format.toUpperCase()})`, detail: JSON.stringify({ ...q, rows: rows.length }) })
  const file = `dms-database-${q.atmId ? `${q.atmId}-` : ''}${scope}`
  if (q.format === 'xlsx') return void (await sendXlsxNumbers(res, file, rows, [`DMS Database — ${q.month ? `report month ${monthWord(q.month)}` : scope}${q.atmId ? ` — ${q.atmId}` : ''}`, `Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC · amounts in ₹`], cols))
  sendDmsCsv(res, file, cols, rows)
})
/** Excel with the money columns as numbers (sendXlsx writes text; negative disputes must stay numeric). */
async function sendXlsxNumbers(res: Response, file: string, rows: Record<string, unknown>[], meta: string[], COLS: Col[] = DMS_COLS) {
  const wb = new ExcelJS.Workbook()
  wb.creator = 'Dexter India'
  const ws = wb.addWorksheet('DMS Database')
  // header in row 1 so an export / the template can be uploaded back as is; the scope line goes to the workbook title
  wb.title = meta.join(' · ')
  ws.addRow(COLS.map((c) => c.label)).font = { bold: true }
  for (const r of rows) ws.addRow(COLS.map((c) => r[c.key] ?? ''))
  ws.columns.forEach((col, i) => (col.width = Math.max(12, (COLS[i]?.label.length ?? 10) + 2)))
  const buf = await wb.xlsx.writeBuffer()
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename="${file.replace(/[^\w.-]/g, '_')}.xlsx"`)
  res.send(Buffer.from(buf as ArrayBuffer))
}

// ── Upload template ─────────────────────────────────────────────────────
const SAMPLE = [
  { atmId: 'MPB01434', transDate: '2026-11-30', dispense: 928000, icd: 0, reconSwitch: 0, dispute: 0, refund: 0, indentIssuedDate: '2026-12-01', indentIssued: 1670000, indentWithdrawn: 1000000, cashBalance: 538000 },
  { atmId: 'MPB01434', transDate: '2026-12-10', dispense: 515500, icd: 0, reconSwitch: 0, dispute: -10500, refund: 0, indentIssuedDate: '2026-12-11', indentIssued: 580000, indentWithdrawn: 580000, cashBalance: 2212000 },
]
dmsRouter.get('/template', ADMIN_ONLY('Import'), validate({ query: z.object({ format: z.enum(['csv', 'xlsx']).default('csv') }) }), async (req, res) => {
  if (req.valid.query.format === 'xlsx') return void (await sendXlsxNumbers(res, 'dms-upload-template', SAMPLE, ['DMS Database upload template']))
  sendDmsCsv(res, 'dms-upload-template', DMS_COLS, SAMPLE)
})

// ── Monthly summary (one ATM + report month) ────────────────────────────
async function lastMail(atmId: string, month: string) {
  const m = await DmsMail.findOne({ mailKey: `${atmId}|${month}` }, { _id: 0, log: 0 }).lean()
  if (!m) return null
  // live status from the email log once the provider answered (Pending → Sent / Failed)
  const log = m.emailId ? await EmailLog.findOne({ emailId: m.emailId }, { status: 1, error: 1 }).lean() : null
  return { ...m, status: (log?.status as typeof m.status) ?? m.status, error: log?.error || m.error || '' }
}
async function summaryOf(atmRef: string, month: string, frId?: string) {
  const s = await resolveSite(atmRef)
  if (frId && s.frId !== frId) throw notFound('ATM')
  const rows = await DmsRow.find({ atmId: s.atmId, reportMonth: month, deleted: { $ne: true } }, { ...HIDE, history: 0 }).sort({ transDate: 1 }).lean()
  const machine = dmsMachineOf(s.machineType)
  return {
    atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseName: await franchiseName(s.frId), siteType: s.siteType, machine, month, monthLabel: monthWord(month),
    rows: rows.map((r) => apiRow(r, machine)), totals: apiRow(totalsOf(rows, machine === 'CRM'), machine), columns: colsFor(machine),
  }
}
dmsRouter.get('/summary', VIEW, validate({ query: z.object({ atmId: z.string().trim().min(1).max(40), month: zMonth }) }), async (req, res) => {
  const out = await summaryOf(req.valid.query.atmId, req.valid.query.month)
  res.json({ ...out, mail: await lastMail(out.atmId, out.month), subject: reportSubject(out.atmId, out.month) })
})

// ── Franchisee ATM Report e-mail ────────────────────────────────────────
/** Mail status per ATM for a report month: every FFM ATM with DMS rows (plus any ATM already mailed). */
dmsRouter.get('/mail', VIEW, validate({ query: z.object({ month: zMonth, atmId: z.string().trim().max(40).toUpperCase().optional() }) }), async (req, res) => {
  const { month, atmId } = req.valid.query as { month: string; atmId?: string }
  const ffm = new Set((await Site.distinct('atmId', { siteType: 'FFM' })) as string[])
  const counts = await DmsRow.aggregate<{ _id: string; rows: number }>([{ $match: { reportMonth: month, deleted: { $ne: true }, ...(atmId ? { atmId } : {}) } }, { $group: { _id: '$atmId', rows: { $sum: 1 } } }])
  const mails = await DmsMail.find({ month, ...(atmId ? { atmId } : {}) }, { _id: 0, log: 0 }).lean()
  const logs = await EmailLog.find({ emailId: { $in: mails.map((m) => m.emailId).filter(Boolean) } }, { emailId: 1, status: 1, error: 1 }).lean()
  const logBy = new Map(logs.map((l) => [l.emailId, l]))
  const mailBy = new Map(mails.map((m) => [m.atmId, m]))
  const atms = [...new Set([...counts.filter((c) => ffm.has(c._id) || atmId).map((c) => c._id), ...mails.map((m) => m.atmId)])].sort()
  const rowsBy = new Map(counts.map((c) => [c._id, c.rows]))
  const sites = await Site.find({ atmId: { $in: atms } }, { atmId: 1, frId: 1, siteType: 1 }).lean()
  const siteBy = new Map(sites.map((s) => [s.atmId, s]))
  const frs = await Franchise.find({ frId: { $in: [...new Set(sites.map((s) => s.frId))] } }, { frId: 1, name: 1, contactEmail: 1 }).lean()
  const frBy = new Map(frs.map((f) => [f.frId, f]))
  const items = atms.map((a) => {
    const m = mailBy.get(a)
    const l = m?.emailId ? logBy.get(m.emailId) : undefined
    const s = siteBy.get(a)
    const fr = s ? frBy.get(s.frId) : undefined
    return {
      atmId: a, frId: s?.frId ?? '', franchiseName: fr?.name ?? '', siteType: s?.siteType ?? '', email: fr?.contactEmail ?? '', rows: rowsBy.get(a) ?? 0,
      status: m ? ((l?.status as string) ?? m.status) : 'Not sent', sentAt: m?.sentAt ?? null, sentByName: m?.sentByName ?? '', attempts: m?.attempts ?? 0, error: l?.error || m?.error || '', emailId: m?.emailId ?? '',
    }
  })
  res.json({ month, monthLabel: monthWord(month), items })
})

const sendBody = z.object({ month: zMonth, atmId: z.string().trim().max(40).toUpperCase().optional() }).strict()
/** Send (or resend) the report of one ATM, or of every FFM ATM with DMS rows for the month. Admin / Super Admin only. */
dmsRouter.post('/mail/send', ADMIN_ONLY('Edit'), validate({ body: sendBody }), async (req, res) => {
  const { month, atmId } = req.valid.body as z.infer<typeof sendBody>
  let atms: string[]
  if (atmId) {
    const s = await resolveSite(atmId)
    if (!(await DmsRow.exists({ atmId: s.atmId, reportMonth: month, deleted: { $ne: true } }))) throw badRequest(`${s.atmId} has no DMS rows for ${monthWord(month)}`, { atmId: s.atmId, month }, 'DMS_NO_ROWS')
    atms = [s.atmId]
  } else {
    const ffm = (await Site.distinct('atmId', { siteType: 'FFM' })) as string[]
    atms = ((await DmsRow.distinct('atmId', { reportMonth: month, deleted: { $ne: true }, atmId: { $in: ffm } })) as string[]).sort()
    if (!atms.length) throw badRequest(`No Full Funding (FFM) ATM has DMS rows for ${monthWord(month)}`, { month }, 'DMS_NO_ROWS')
  }
  const results = []
  // one transaction per ATM: a failure on one ATM does not hold back the others
  for (const a of atms) {
    results.push(
      await withTransaction(async () => {
        const r = await sendAtmReport(a, month)
        await audit({ entity: 'DmsMail', ref: `${a}|${month}`, action: 'Franchisee ATM Report e-mail queued', detail: `${r.subject} → ${r.to.join(', ') || '(no recipient)'} · ${r.rows} row(s) · ${r.emailId}` })
        return r
      }),
    )
  }
  res.status(201).json({ month, monthLabel: monthWord(month), sent: results.filter((r) => r.status !== 'Failed').length, failed: results.filter((r) => r.status === 'Failed').length, results })
})

// ── Bulk upload (preview → commit) ──────────────────────────────────────
dmsRouter.post('/upload', ADMIN_ONLY('Import'), tableUpload.single('file'), validate({ query: z.object({ dryRun: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
  const f = req.file
  if (!f) throw badRequest('Attach the CSV / Excel file in the "file" field', undefined, 'FILE_REQUIRED')
  const raw = await parseTable(f.buffer, f.originalname)
  if (!raw.length) throw badRequest('The file has no data rows', undefined, 'EMPTY_FILE')
  if (raw.length > 20_000) throw badRequest('At most 20,000 rows per upload', undefined, 'TOO_MANY_ROWS')
  const missing = missingHeaders(raw)
  if (missing.length) throw badRequest(`Missing column(s): ${missing.join(', ')}. Use the template headers.`, { missing, expected: DMS_HEADERS }, 'DMS_BAD_HEADERS')
  const checked = await checkUpload(raw)
  const valid = checked.filter((r) => !r.errors.length)
  const summary = { total: checked.length, valid: valid.length, invalid: checked.length - valid.length, create: valid.filter((r) => r.action === 'Create').length, update: valid.filter((r) => r.action === 'Update').length }
  const preview = checked.map((r) => ({ line: r.line, atmId: r.atmId, transDate: r.transDate, action: r.action ?? null, errors: r.errors, ...(r.values ? rupeeRow({ atmId: r.atmId, transDate: r.transDate, ...r.values }) : {}) }))
  if (req.valid.query.dryRun === 'true') return void res.json({ dryRun: true, summary, rows: preview })
  if (!valid.length) throw badRequest('No valid rows to upload', { rows: preview.filter((r) => r.errors.length).slice(0, 100) }, 'NO_VALID_ROWS')
  const file = f.originalname.replace(/[^\w.\- ()]/g, '_')
  const out = await withTransaction(async () => {
    let created = 0
    let updated = 0
    for (const r of valid) {
      const res1 = await upsertRow({ atmId: r.atmId, transDate: r.transDate, siteId: r.siteId!, frId: r.frId!, siteType: r.siteType ?? '' }, r.values!, 'Upload', `Uploaded (${file}, line ${r.line})`)
      if (res1 === 'created') created++
      else if (res1 === 'updated') updated++
    }
    await audit({ entity: 'DmsRow', ref: file, action: 'DMS database bulk upload', detail: `${valid.length} valid row(s): ${created} created, ${updated} updated, ${valid.length - created - updated} unchanged · ${summary.invalid} skipped with errors` })
    return { created, updated, unchanged: valid.length - created - updated }
  })
  res.status(201).json({ summary: { ...summary, ...out }, rows: preview.filter((r) => r.errors.length) })
})

type Values = Record<DmsMoneyKey, number> & { indentIssuedDate: string }
const FIELDS = [...DMS_MONEY, 'indentIssuedDate'] as const
/** Create or update the row of ATM + Trans Date (a deleted row is restored). Returns what happened. */
async function upsertRow(key: { atmId: string; transDate: string; siteId: string; frId: string; siteType: string }, v: Values, source: 'Manual' | 'Upload', note: string) {
  const a = currentActor()
  const cur = await DmsRow.findOne({ atmId: key.atmId, transDate: key.transDate }, null, sess())
  if (!cur) {
    const dmsId = await nextId('DMS', 6)
    await DmsRow.create([{ dmsId, ...key, reportMonth: reportMonthOf(key.transDate), ...v, source, createdBy: a.userId, createdByName: a.name, history: [hist(note)] }], sess())
    await audit({ entity: 'DmsRow', ref: dmsId, action: 'DMS row created', after: { ...key, ...v } })
    return 'created' as const
  }
  const diff: FieldDiff[] = []
  const restored = cur.deleted
  for (const k of FIELDS) {
    const from = cur.get(k) ?? (k === 'indentIssuedDate' ? '' : 0)
    if (from === v[k]) continue
    diff.push({ field: k, from, to: v[k] })
    cur.set(k, v[k])
  }
  if (!diff.length && !restored) return 'unchanged' as const
  if (restored) Object.assign(cur, { deleted: false, deletedAt: undefined, deletedByName: undefined, deleteReason: undefined })
  Object.assign(cur, { siteId: key.siteId, frId: key.frId, siteType: key.siteType, updatedByName: a.name, source })
  cur.history.push(hist(`${restored ? 'Restored · ' : ''}${note}${diff.length ? ` · updated ${diff.map((d) => d.field).join(', ')}` : ''}`, diff))
  await cur.save(sess())
  await audit({ entity: 'DmsRow', ref: cur.dmsId, action: restored ? 'DMS row restored' : 'DMS row updated', before: Object.fromEntries(diff.map((d) => [d.field, d.from])), after: Object.fromEntries(diff.map((d) => [d.field, d.to])) })
  return 'updated' as const
}

// ── Add / edit / delete (Admin / Super Admin) ───────────────────────────
const money = (k: DmsMoneyKey) => (DMS_SIGNED.includes(k) ? z.number().int() : z.number().int().min(0, 'Cannot be negative'))
const moneyShape = Object.fromEntries(DMS_MONEY.map((k) => [k, money(k)])) as Record<DmsMoneyKey, z.ZodNumber>
const createBody = z
  .object({ atmId: z.string().trim().min(1).max(40), transDate: isoDay, indentIssuedDate: isoDay.or(z.literal('')).default(''), ...Object.fromEntries(DMS_MONEY.map((k) => [k, money(k).default(0)])) })
  .strict()
dmsRouter.post('/', ADMIN_ONLY('Create'), validate({ body: createBody }), async (req, res) => {
  const b = req.valid.body as { atmId: string; transDate: string } & Values
  const out = await withTransaction(async () => {
    const s = await resolveSite(b.atmId)
    const ex = await DmsRow.findOne({ atmId: s.atmId, transDate: b.transDate }, { dmsId: 1, deleted: 1 }, sess()).lean()
    if (ex && !ex.deleted) throw conflict(`${s.atmId} already has a DMS row for ${b.transDate} (${ex.dmsId}) — edit it instead`, 'DMS_EXISTS', { dmsId: ex.dmsId })
    const v = Object.fromEntries(FIELDS.map((k) => [k, b[k]])) as Values
    await upsertRow({ atmId: s.atmId, transDate: b.transDate, siteId: s.siteId, frId: s.frId, siteType: s.siteType ?? '' }, v, 'Manual', ex ? 'Re-added' : 'Added')
    return DmsRow.findOne({ atmId: s.atmId, transDate: b.transDate }, HIDE, sess()).lean()
  })
  res.status(201).json(out)
})

dmsRouter.get('/:id', VIEW, async (req, res) => {
  const r = await DmsRow.findOne({ dmsId: String(req.params.id) }, HIDE).lean()
  if (!r) throw notFound('DMS row')
  res.json(r)
})

const patchBody = z
  .object({ indentIssuedDate: isoDay.or(z.literal('')).optional(), ...Object.fromEntries(DMS_MONEY.map((k) => [k, moneyShape[k].optional()])) })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update')
dmsRouter.patch('/:id', ADMIN_ONLY('Edit'), validate({ body: patchBody }), async (req, res) => {
  const body = req.valid.body as Partial<Values>
  const out = await withTransaction(async () => {
    const r = await DmsRow.findOne({ dmsId: String(req.params.id), deleted: { $ne: true } }, null, sess())
    if (!r) throw notFound('DMS row')
    const diff: FieldDiff[] = []
    for (const k of FIELDS) {
      const v = body[k]
      if (v === undefined || (r.get(k) ?? (k === 'indentIssuedDate' ? '' : 0)) === v) continue
      diff.push({ field: k, from: r.get(k) ?? '', to: v })
      r.set(k, v)
    }
    if (!diff.length) return r.toObject()
    r.updatedByName = currentActor().name
    r.history.push(hist(`Updated ${diff.map((d) => d.field).join(', ')}`, diff))
    await r.save(sess())
    await audit({ entity: 'DmsRow', ref: r.dmsId, action: 'DMS row updated', before: Object.fromEntries(diff.map((d) => [d.field, d.from])), after: Object.fromEntries(diff.map((d) => [d.field, d.to])) })
    return r.toObject()
  })
  const { _id: _i, ...rest } = out as DmsRowDoc & { _id?: unknown }
  res.json(rest)
})

dmsRouter.delete('/:id', ADMIN_ONLY('Delete'), validate({ body: z.object({ reason: z.string().trim().min(3, 'Give a reason (min 3 characters)').max(500) }) }), async (req, res) => {
  const reason = req.valid.body.reason as string
  await withTransaction(async () => {
    const r = await DmsRow.findOne({ dmsId: String(req.params.id), deleted: { $ne: true } }, null, sess())
    if (!r) throw notFound('DMS row')
    const a = currentActor()
    Object.assign(r, { deleted: true, deletedAt: new Date(), deletedByName: a.name, deleteReason: reason })
    r.history.push(hist(`Deleted: ${reason}`))
    await r.save(sess())
    await audit({ entity: 'DmsRow', ref: r.dmsId, action: 'DMS row deleted', detail: reason, before: rupeeRow(r.toObject()) })
  })
  res.json({ ok: true, dmsId: String(req.params.id) })
})

// ── Franchise app: /my/dms (own franchise's ATMs only) ──────────────────
dmsSelfRouter.get('/', opsGuard('DMS', ['View']), validate({ query: z.object({ month: zMonth, atmId: z.string().trim().max(40).toUpperCase().optional() }) }), async (req, res) => {
  const { month, atmId } = req.valid.query as { month: string; atmId?: string }
  const scope = frScope(req) as { frId?: string }
  const sites = await Site.find({ ...scope, ...(atmId ? { atmId } : {}) }, { atmId: 1, siteId: 1, siteType: 1, machineType: 1, location: 1 }).sort('atmId').lean()
  const own = sites.map((s) => s.atmId)
  const rows = await DmsRow.find({ atmId: { $in: own }, reportMonth: month, deleted: { $ne: true } }, { _id: 0, history: 0, createdBy: 0, createdByName: 0, updatedByName: 0, deleted: 0, source: 0 }).sort({ atmId: 1, transDate: 1 }).lean()
  const atms = sites
    .map((s) => {
      const mine = rows.filter((r) => r.atmId === s.atmId)
      const machine = dmsMachineOf(s.machineType)
      return { atmId: s.atmId, siteId: s.siteId, siteType: s.siteType, machine, location: s.location ?? '', rows: mine.map((r) => apiRow(r, machine)), totals: apiRow(totalsOf(mine, machine === 'CRM'), machine) }
    })
    .filter((x) => x.rows.length)
  // all ATMs: movement columns summed (CRM ATMs without Deposit TXN); Cash Balance = sum of each ATM's last balance of the month
  const crm = new Set(sites.filter((x) => dmsMachineOf(x.machineType) === 'CRM').map((x) => x.atmId))
  const totals = { ...totalsOf(rows, crm), cashBalancePaise: atms.reduce((t, x) => t + (x.totals.cashBalancePaise ?? 0), 0) }
  res.json({ month, monthLabel: monthWord(month), atms, totals, months: ((await DmsRow.distinct('reportMonth', { atmId: { $in: own }, deleted: { $ne: true } })) as string[]).sort().reverse() })
})
