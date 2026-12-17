// /masters — dynamic dropdown masters (docs/masters-design.md).
// Reads: any signed-in user (dropdowns, web + mobile); inactive rows only for master editors (?all=1).
// Writes: access catalogue key system.categories (Create = add / import, Edit = label / order / activate / meta).
// Rules: locked rows cannot be deactivated; codesLocked lists accept no new values; the stored value never changes;
// nothing is ever hard-deleted (old records keep their values valid). Every write is audited and clears the cache.
import { Router, type Request } from 'express'
import { z } from 'zod'
import { sess, withTransaction } from '../../db/transaction.js'
import { csvCell } from '../../lib/csv.js'
import { conflict, notFound } from '../../lib/errors.js'
import { byOrder, defOrThrow, invalidateMasters, masterOptions, masterUsage, rowValue, toOption } from '../../lib/masters.js'
import { validate } from '../../lib/validate.js'
import { allowed, requireAccess } from '../access/enforce.js'
import { audit } from '../audit/service.js'
import { Category, type CategoryDoc } from '../categories/model.js'
import { MASTER_DEFS, SECTION_TITLES, isLockedValue, isMasterKey, masterDef, type MasterDef } from './registry.js'
import { codeFor } from './seed.js'

export const MASTERS_ACCESS_KEY = 'system.categories'
export const mastersRouter = Router()

const keyParam = z.object({ key: z.string().refine(isMasterKey, 'Unknown master key') })
const codeParam = keyParam.extend({ code: z.string().trim().min(1).max(40) })
const canEdit = (req: Request) => allowed(req.auth!, MASTERS_ACCESS_KEY, 'View')

const defOut = (d: MasterDef) => ({
  key: d.key, title: d.title, section: d.section, module: d.module, description: d.description ?? '', codesLocked: !!d.codesLocked,
  lockedCodes: d.lockedCodes ?? [], allowInlineAdd: !!d.allowInlineAdd, parentKey: d.parentKey, hasUsage: !!d.usage?.length,
  usage: (d.usage ?? []).map((u) => ({ collection: u.collection, field: u.field, label: u.label })), fields: d.fields ?? [],
  tags: d.tags,
})

/**
 * Registry + options. ?keys=a,b limits the keys; ?summary=1 returns counts without options (admin screen);
 * ?all=1 (master editors only) includes inactive options.
 */
mastersRouter.get('/', validate({ query: z.object({ keys: z.string().max(4000).optional(), summary: z.enum(['1', 'true']).optional(), all: z.enum(['1', 'true']).optional() }) }), async (req, res) => {
  const q = req.valid.query
  const wanted = q.keys ? new Set(q.keys.split(',').map((k: string) => k.trim())) : null
  const defs = MASTER_DEFS.filter((d) => !wanted || wanted.has(d.key))
  const all = !!q.all && (await canEdit(req))
  const masters = []
  for (const d of defs) {
    const opts = await masterOptions(d.key)
    const counts = { active: opts.filter((o) => o.active).length, total: opts.length }
    masters.push(q.summary ? { ...defOut(d), counts } : { ...defOut(d), counts, options: all ? opts : opts.filter((o) => o.active) })
  }
  res.json({ sections: SECTION_TITLES, canEdit: await canEdit(req), masters })
})

mastersRouter.get('/:key', validate({ params: keyParam, query: z.object({ all: z.enum(['1', 'true']).optional() }) }), async (req, res) => {
  const d = defOrThrow(req.valid.params.key)
  const editor = await canEdit(req)
  const opts = await masterOptions(d.key)
  res.json({ ...defOut(d), canEdit: editor, options: req.valid.query.all && editor ? opts : opts.filter((o) => o.active) })
})

mastersRouter.get('/:key/export.csv', requireAccess(MASTERS_ACCESS_KEY, 'View'), validate({ params: keyParam }), async (req, res) => {
  const d = defOrThrow(req.valid.params.key)
  const opts = await masterOptions(d.key)
  const head = ['value', 'label', 'parent', 'description', 'active', 'locked', 'sort']
  const lines = [head.join(','), ...opts.map((o) => [o.value, o.label, o.parent ?? '', o.description ?? '', o.active ? 'Yes' : 'No', o.locked ? 'Yes' : 'No', o.sort ?? ''].map(csvCell).join(','))]
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="master-${d.key}.csv"`)
  res.send(lines.join('\n'))
})

mastersRouter.get('/:key/:code/usage', requireAccess(MASTERS_ACCESS_KEY, 'View'), validate({ params: codeParam }), async (req, res) => {
  const d = defOrThrow(req.valid.params.key)
  const row = await Category.findOne({ key: d.key, code: req.valid.params.code.toUpperCase() }).lean<CategoryDoc>()
  if (!row) throw notFound('Master value')
  const value = rowValue(d, row)
  res.json({ key: d.key, code: row.code, value, ...(await masterUsage(d.key, value)) })
})

const metaSchema = z.record(z.string().max(40), z.unknown()).refine((m) => JSON.stringify(m).length <= 2000, 'meta too large')
const createBody = z.object({
  label: z.string().trim().min(1).max(120),
  /** stored value; defaults to the label */
  value: z.string().trim().min(1).max(120).optional(),
  parent: z.string().trim().max(120).optional(),
  description: z.string().trim().max(200).optional(),
  meta: metaSchema.optional(),
})

async function createOne(d: MasterDef, b: z.infer<typeof createBody>, by: string, taken?: Set<string>) {
  if (d.codesLocked) throw conflict(`${d.title} is a fixed list: values cannot be added (labels can be renamed).`, 'MASTER_FIXED')
  const value = (b.value ?? b.label).replace(/\s+/g, ' ')
  const rows = await Category.find({ key: d.key }, { code: 1, name: 1, value: 1, category: 1, sort: 1 }, sess()).lean<CategoryDoc[]>()
  const parent = b.parent ?? ''
  if (rows.some((r) => rowValue(d, r).toLowerCase() === value.toLowerCase() && (r.category ?? '') === parent)) throw conflict(`"${value}" already exists in ${d.title}`, 'DUPLICATE')
  const codes = taken ?? new Set(rows.map((r) => r.code))
  for (const r of rows) codes.add(r.code)
  const sort = Math.max(0, ...rows.map((r) => r.sort ?? 0)) + 10
  const [c] = await Category.create(
    [{ key: d.key, code: codeFor(value, codes), name: b.label, value, category: b.parent, description: b.description, meta: b.meta, sort, active: true, createdBy: by }],
    sess(),
  )
  return c!.toObject()
}

mastersRouter.post('/:key', requireAccess(MASTERS_ACCESS_KEY, 'Create'), validate({ params: keyParam, body: createBody }), async (req, res) => {
  const d = defOrThrow(req.valid.params.key)
  const doc = await withTransaction(async () => {
    const c = await createOne(d, req.valid.body, req.auth!.userId)
    await audit({ entity: 'Category', ref: `${d.key}/${c.code}`, action: 'Master value added', after: c })
    return c
  })
  invalidateMasters(d.key)
  res.status(201).json(toOption(d, doc as CategoryDoc))
})

/** CSV import (rows parsed by the client): new values are added, existing ones (same value + parent) skipped. */
mastersRouter.post(
  '/:key/import',
  requireAccess(MASTERS_ACCESS_KEY, 'Create'),
  validate({ params: keyParam, body: z.object({ rows: z.array(createBody).min(1).max(5000) }) }),
  async (req, res) => {
    const d = defOrThrow(req.valid.params.key)
    if (d.codesLocked) throw conflict(`${d.title} is a fixed list: values cannot be added (labels can be renamed).`, 'MASTER_FIXED')
    const out = await withTransaction(async () => {
      let added = 0
      let skipped = 0
      for (const r of req.valid.body.rows) {
        try {
          await createOne(d, r, req.auth!.userId)
          added++
        } catch (e: any) {
          if (e?.code === 'DUPLICATE') skipped++
          else throw e
        }
      }
      await audit({ entity: 'Category', ref: d.key, action: 'Master values imported', detail: `${added} added, ${skipped} skipped` })
      return { added, skipped }
    })
    invalidateMasters(d.key)
    res.status(201).json(out)
  },
)

const patchBody = z
  .object({
    label: z.string().trim().min(1).max(120),
    description: z.string().trim().max(200),
    parent: z.string().trim().max(120),
    sort: z.number().int().min(0).max(1_000_000),
    active: z.boolean(),
    meta: metaSchema,
  })
  .partial()
  .strict()

mastersRouter.patch('/:key/:code', requireAccess(MASTERS_ACCESS_KEY, 'Edit'), validate({ params: codeParam, body: patchBody }), async (req, res) => {
  const d = defOrThrow(req.valid.params.key)
  const b = req.valid.body
  const doc = await withTransaction(async () => {
    const c = await Category.findOne({ key: d.key, code: req.valid.params.code.toUpperCase() }, null, sess())
    if (!c) throw notFound('Master value')
    const value = rowValue(d, c)
    const locked = isLockedValue(d, value, c.locked)
    if (b.active === false && locked) throw conflict(`"${value}" is a reserved value of ${d.title}: the system depends on it, so it cannot be deactivated.`, 'MASTER_LOCKED')
    if (b.parent !== undefined && locked && b.parent !== (c.category ?? '')) throw conflict('The parent of a reserved value cannot change.', 'MASTER_LOCKED')
    const before = c.toObject()
    // rows created before the registry: pin the stored value before the label changes, so records keep matching
    if (!c.value) c.value = value
    if (b.label !== undefined) c.name = b.label
    if (b.description !== undefined) c.description = b.description
    if (b.parent !== undefined) c.category = b.parent || undefined
    if (b.sort !== undefined) c.sort = b.sort
    if (b.active !== undefined) c.active = b.active
    if (b.meta !== undefined) c.meta = { ...(c.meta ?? {}), ...b.meta }
    await c.save(sess())
    const action = b.active !== undefined && b.active !== before.active ? (b.active ? 'Master value activated' : 'Master value deactivated') : 'Master value edited'
    await audit({ entity: 'Category', ref: `${d.key}/${c.code}`, action, before, after: c.toObject() })
    return c.toObject()
  })
  invalidateMasters(d.key)
  res.json(toOption(d, doc as CategoryDoc))
})

/** Reorder: the given codes get sort 10, 20, 30 … in that order; codes not listed keep their sort after them. */
mastersRouter.post('/:key/reorder', requireAccess(MASTERS_ACCESS_KEY, 'Edit'), validate({ params: keyParam, body: z.object({ codes: z.array(z.string().trim().min(1).max(40)).min(1).max(5000) }) }), async (req, res) => {
  const d = defOrThrow(req.valid.params.key)
  const codes = req.valid.body.codes.map((c: string) => c.toUpperCase())
  await withTransaction(async () => {
    const rows = await Category.find({ key: d.key }, { code: 1, sort: 1, name: 1 }, sess()).lean<CategoryDoc[]>()
    const known = new Set(rows.map((r) => r.code))
    const missing = codes.filter((c: string) => !known.has(c))
    if (missing.length) throw notFound(`Master value ${missing[0]}`)
    const rest = rows.filter((r) => !codes.includes(r.code)).sort((a, b) => byOrder({ sort: a.sort, label: a.name }, { sort: b.sort, label: b.name }))
    const order = [...codes, ...rest.map((r) => r.code)]
    await Category.bulkWrite(order.map((code, i) => ({ updateOne: { filter: { key: d.key, code }, update: { $set: { sort: (i + 1) * 10 } } } })), sess())
    await audit({ entity: 'Category', ref: d.key, action: 'Master values reordered', detail: codes.join(', ') })
  })
  invalidateMasters(d.key)
  res.json({ key: d.key, options: await masterOptions(d.key) })
})

export { masterDef }
