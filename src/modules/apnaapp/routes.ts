import { Router, type Response } from 'express'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { csvCell } from '../../lib/csv.js'
import { conflict, notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { audit } from '../audit/service.js'
import { hashPassword } from '../users/password.js'
import { ApnaApp, type ApnaAppDoc } from './model.js'

/**
 * Apna app registrations (/apna-app). Same fields and actions as the current screens (list with filters, CSV export,
 * create, edit, delete); rights are the Franchise module's (View / Create / Edit / Delete). Every change is audited.
 * The Apna app password is write-only (hashed; `hasPassword` / `passwordSetAt` are returned instead).
 */
export const apnaAppRouter = Router()

const HIDE = { _id: 0, passwordHash: 0 } as const
type Plain = Omit<ApnaAppDoc, 'passwordHash'> & { hasPassword: boolean }
const view = (d: Partial<ApnaAppDoc> & Record<string, unknown>): Plain => {
  const { passwordHash, _id, ...rest } = d as Record<string, unknown>
  void _id
  return { ...(rest as Omit<ApnaAppDoc, 'passwordHash'>), hasPassword: Boolean(passwordHash ?? rest.passwordSetAt) }
}

const txt = (max: number) => z.string().trim().max(max)
const req = (label: string, max: number) => z.string().trim().min(1, `${label} is required`).max(max)
const email = z.union([z.literal(''), z.string().trim().email('Enter a valid email address').max(120)])
const contact = (label: string) => req(label, 30).regex(/^[0-9+()\-\s]{6,30}$/, `${label} must be a phone number`)
const optContact = z.union([z.literal(''), z.string().trim().regex(/^[0-9+()\-\s]{6,30}$/, 'Enter a valid contact number')])

const fields = {
  sn: req('Serial number (S.N.)', 12),
  siteLoiNumber: req('Site / LOI number', 60),
  atmId: req('ATM ID', 40),
  location: req('Location', 200),
  franchiseName: req('Franchise name', 150),
  franchiseContact: contact('Franchise contact'),
  franchiseEmail: email.default(''),
  masterFranchise: txt(150).default(''),
  masterContact: optContact.default(''),
  masterEmail: email.default(''),
  userId: req('User ID', 60),
}
const password = z.string().min(4, 'Password must be at least 4 characters').max(100)
const createBody = z.object({ ...fields, password }).strict()
/** Edit: every field optional; a password sets a new one (blank / absent keeps the current password). */
const updateBody = z
  .object({ ...fields, password: z.union([z.literal(''), password]) })
  .partial()
  .strict()

const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
const listQuery = paginationQuery.extend({
  siteLoiNumber: z.string().trim().max(60).optional(),
  atmId: z.string().trim().max(40).optional(),
  location: z.string().trim().max(200).optional(),
  franchiseName: z.string().trim().max(150).optional(),
  masterFranchise: z.string().trim().max(150).optional(),
  from: dateOnly.optional(),
  to: dateOnly.optional(),
})
type ListQuery = z.infer<typeof listQuery>

function listFilter(q: ListQuery) {
  const created: Record<string, Date> = {}
  if (q.from) created.$gte = new Date(`${q.from}T00:00:00+05:30`)
  if (q.to) created.$lt = new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + 86_400_000)
  return {
    ...pickFilters(q, ['siteLoiNumber', 'atmId', 'location', 'franchiseName', 'masterFranchise']),
    ...(q.from || q.to ? { createdAt: created } : {}),
    ...textFilter(q.q, ['appId', 'sn', 'siteLoiNumber', 'atmId', 'location', 'franchiseName', 'franchiseEmail', 'masterFranchise', 'userId']),
  }
}

/** Next free numeric S.N. (highest numeric S.N. + 1), as the current screen suggests for a new record. */
async function nextSn() {
  const [r] = await ApnaApp.aggregate<{ max: number | null }>([{ $group: { _id: null, max: { $max: { $convert: { input: '$sn', to: 'int', onError: null, onNull: null } } } } }])
  return String((r?.max ?? 0) + 1)
}

async function find(id: string) {
  const d = await ApnaApp.findOne({ $or: [{ appId: id }, { sn: id }] }, HIDE).lean()
  if (!d) throw notFound('Apna app registration')
  return d
}

apnaAppRouter.get('/', requireRight('Franchise', 'View'), validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query as ListQuery
  res.json(await paginate(ApnaApp, listFilter(q), q, { defaultSort: '-createdAt', projection: HIDE }).then((p) => ({ ...p, items: p.items.map((d) => view(d as any)) })))
})

/** Values for the list's filter drop-downs (whole register, not the current page). */
apnaAppRouter.get('/options', requireRight('Franchise', 'View'), async (_req, res) => {
  const keys = ['siteLoiNumber', 'atmId', 'location', 'franchiseName', 'masterFranchise'] as const
  const vals = await Promise.all(keys.map((k) => ApnaApp.distinct(k)))
  res.json({ ...Object.fromEntries(keys.map((k, i) => [k, (vals[i] as string[]).filter(Boolean).sort()])), nextSn: await nextSn() })
})

const CSV_COLS: [keyof ApnaAppDoc, string][] = [
  ['sn', 'S.N.'],
  ['siteLoiNumber', 'Site/LOI Number'],
  ['atmId', 'ATM ID'],
  ['location', 'Location'],
  ['franchiseName', 'Name of Franchise'],
  ['franchiseContact', 'Franchise Contact Number'],
  ['franchiseEmail', 'Franchise Email ID'],
  ['masterFranchise', 'Master Franchise'],
  ['masterContact', 'Master Franchise Contact'],
  ['masterEmail', 'Master Franchise Email'],
  ['userId', 'User ID'],
  ['createdAt', 'Created At'],
]
function sendCsv(res: Response, rows: Record<string, unknown>[]) {
  const lines = [CSV_COLS.map(([, l]) => csvCell(l)).join(','), ...rows.map((r) => CSV_COLS.map(([k]) => csvCell(r[k])).join(','))]
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="Apna_App_Registration_Data_${new Date().toISOString().slice(0, 10)}.csv"`)
  res.send('﻿' + lines.join('\r\n'))
}
/** CSV of the filtered register (same columns as the current export; never the password). */
apnaAppRouter.get('/export', requireRight('Franchise', 'View'), validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query as ListQuery
  const rows = await ApnaApp.find(listFilter(q), HIDE).sort(q.sort ?? '-createdAt').limit(20_000).lean()
  await audit({ entity: 'ApnaApp', ref: 'export', action: 'Apna app registrations exported', detail: `${rows.length} row(s)` })
  sendCsv(res, rows as unknown as Record<string, unknown>[])
})

apnaAppRouter.get('/:id', requireRight('Franchise', 'View'), async (req, res) => {
  res.json(view((await find(String(req.params.id))) as any))
})

apnaAppRouter.post('/', requireRight('Franchise', 'Create'), validate({ body: createBody }), async (req, res) => {
  const { password: pw, ...b } = req.valid.body as z.infer<typeof createBody>
  const actor = currentActor()
  const passwordHash = await hashPassword(pw)
  const out = await withTransaction(async () => {
    if (await ApnaApp.findOne({ sn: b.sn }, { appId: 1 }, sess()).lean()) throw conflict(`S.N. ${b.sn} is already used by another registration`, 'DUPLICATE_SN')
    const appId = await nextId('APP', 4)
    const [d] = await ApnaApp.create([{ ...b, appId, passwordHash, passwordSetAt: new Date(), passwordSetBy: actor.name, createdBy: actor.name, updatedBy: actor.name }], sess())
    const plain = view(d!.toObject() as any)
    await audit({ entity: 'ApnaApp', ref: appId, action: 'Apna app registration created', after: plain })
    return plain
  })
  res.status(201).json(out)
})

apnaAppRouter.patch('/:id', requireRight('Franchise', 'Edit'), validate({ body: updateBody }), async (req, res) => {
  const { password: pw, ...b } = req.valid.body as z.infer<typeof updateBody>
  const actor = currentActor()
  const passwordHash = pw ? await hashPassword(pw) : undefined
  const out = await withTransaction(async () => {
    const id = String(req.params.id)
    const d = await ApnaApp.findOne({ $or: [{ appId: id }, { sn: id }] }, null, sess())
    if (!d) throw notFound('Apna app registration')
    if (b.sn && b.sn !== d.sn && (await ApnaApp.findOne({ sn: b.sn, appId: { $ne: d.appId } }, { appId: 1 }, sess()).lean())) throw conflict(`S.N. ${b.sn} is already used by another registration`, 'DUPLICATE_SN')
    const before = view(d.toObject() as any)
    Object.assign(d, b, { updatedBy: actor.name })
    if (passwordHash) Object.assign(d, { passwordHash, passwordSetAt: new Date(), passwordSetBy: actor.name })
    await d.save(sess())
    const after = view(d.toObject() as any)
    await audit({ entity: 'ApnaApp', ref: d.appId, action: passwordHash ? 'Apna app registration updated (password reset)' : 'Apna app registration updated', before, after })
    return after
  })
  res.json(out)
})

apnaAppRouter.delete('/:id', requireRight('Franchise', 'Delete'), async (req, res) => {
  const out = await withTransaction(async () => {
    const id = String(req.params.id)
    const d = await ApnaApp.findOne({ $or: [{ appId: id }, { sn: id }] }, null, sess())
    if (!d) throw notFound('Apna app registration')
    const before = view(d.toObject() as any)
    await ApnaApp.deleteOne({ appId: d.appId }, sess())
    await audit({ entity: 'ApnaApp', ref: d.appId, action: 'Apna app registration deleted', before })
    return { ok: true, appId: d.appId, sn: d.sn }
  })
  res.json(out)
})
