import { Router } from 'express'
import { z } from 'zod'
import { sess, withTransaction } from '../../db/transaction.js'
import { conflict, notFound } from '../../lib/errors.js'
import { escapeRegex } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireAction, requireMasterAccess } from '../../middleware/rbac.js'
import { audit } from '../audit/service.js'
import { invalidateMasters, rowValue } from '../../lib/masters.js'
import { MASTER_DEFS, isLockedValue, isMasterKey, masterDef } from '../masters/registry.js'
import { AUTO_CODE_PREFIX, Category, type CategoryKey } from './model.js'

/** Category masters — readable by any signed-in user (dropdowns); maintained by full Master Data access. */
export const categoriesRouter = Router()
// Keys come from the masters registry (src/modules/masters/registry.ts). New screens use /masters; these routes stay
// for the Categories page and older callers, with the same reserved-value rules.
const keyParam = z.object({ key: z.string().refine(isMasterKey, 'Unknown category') })
const fixedList = (key: string) => { const d = masterDef(key)!; if (d.codesLocked) throw conflict(`${d.title} is a fixed list: values cannot be added.`, 'MASTER_FIXED') }

categoriesRouter.get('/', async (_req, res) => {
  const all = await Category.find({}, { _id: 0 }).sort({ key: 1, code: 1 }).lean()
  const out = Object.fromEntries(MASTER_DEFS.map((d) => [d.key, all.filter((c) => c.key === d.key)]))
  res.json(out)
})
categoriesRouter.get('/:key', validate({ params: keyParam }), async (req, res) => {
  res.json({ items: await Category.find({ key: req.valid.params.key }, { _id: 0 }).sort({ code: 1 }).lean() })
})
/** Next free auto code for a master (VEN-0001, BNK-0001 …), or undefined when the master has no auto prefix. */
async function nextCode(key: CategoryKey, taken: Set<string>) {
  const prefix = AUTO_CODE_PREFIX[key]
  if (!prefix) return undefined
  const existing = await Category.find({ key, code: new RegExp(`^${prefix}-[0-9]+$`) }, { code: 1 }, sess()).lean()
  let n = Math.max(0, ...existing.map((c) => Number(c.code.split('-')[1]) || 0), ...[...taken].filter((c) => c.startsWith(`${prefix}-`)).map((c) => Number(c.split('-')[1]) || 0))
  let code: string
  do code = `${prefix}-${String(++n).padStart(4, '0')}`
  while (taken.has(code))
  return code
}
const itemBody = z.object({
  code: z.string().trim().regex(/^[A-Za-z0-9-]{2,20}$/).optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(200).optional(),
  category: z.string().max(120).optional(),
  contact: z.string().trim().max(120).optional(),
  mobile: z.string().trim().max(20).optional(),
  email: z.string().trim().max(120).optional(),
  gstin: z.string().trim().max(20).optional(),
  amount: z.number().int().min(0).optional(),
})
categoriesRouter.post('/:key', requireMasterAccess(), requireAction('Create'), validate({ params: keyParam, body: itemBody }), async (req, res) => {
  const key = req.valid.params.key
  const body = req.valid.body
  fixedList(key)
  const doc = await withTransaction(async () => {
    // Vendors always get a generated unique vendor code; other masters use the given code, else an auto one.
    const code = (key === 'vendors' ? undefined : body.code?.toUpperCase()) ?? (await nextCode(key, new Set()))
    if (!code) throw conflict('Code is required for this category', 'CODE_REQUIRED')
    if (await Category.findOne({ key, code }, null, sess())) throw conflict('Code already exists in this category', 'DUPLICATE')
    if (await Category.findOne({ key, name: new RegExp(`^${escapeRegex(body.name)}$`, 'i'), category: body.category ?? { $in: [null, ''] } }, null, sess())) throw conflict('An item with this name already exists', 'DUPLICATE')
    const def = masterDef(key)!
    const [c] = await Category.create([{ key, ...body, code, value: def.legacy?.valueField === 'code' ? code : body.name, active: true, createdBy: req.auth!.userId }], sess())
    await audit({ entity: 'Category', ref: `${key}/${c!.code}`, action: 'Category item created', after: c!.toObject() })
    return c!.toObject()
  })
  invalidateMasters(key)
  res.status(201).json(doc)
})
/** Bulk upload (e.g. the State / District / City sheet, bank branch list): rows already present (same name + parent) are skipped. */
categoriesRouter.post(
  '/:key/bulk',
  requireMasterAccess(),
  requireAction('Create'),
  validate({ params: keyParam, body: z.object({ rows: z.array(itemBody.pick({ code: true, name: true, category: true, description: true })).min(1).max(5000) }) }),
  async (req, res) => {
    const key = req.valid.params.key
    fixedList(key)
    const out = await withTransaction(async () => {
      const existing = await Category.find({ key }, { code: 1, name: 1, category: 1 }, sess()).lean()
      const seen = new Set(existing.map((c) => `${c.name.toLowerCase()}|${(c.category ?? '').toLowerCase()}`))
      const codes = new Set(existing.map((c) => c.code))
      const docs = []
      let skipped = 0
      for (const r of req.valid.body.rows) {
        const k = `${r.name.toLowerCase()}|${(r.category ?? '').toLowerCase()}`
        if (seen.has(k)) {
          skipped++
          continue
        }
        let code = r.code?.toUpperCase()
        if (!code || codes.has(code)) code = await nextCode(key, codes)
        if (!code) {
          skipped++
          continue
        }
        seen.add(k)
        codes.add(code)
        docs.push({ key, code, name: r.name, value: masterDef(key)!.legacy?.valueField === 'code' ? code : r.name, category: r.category, description: r.description, active: true, createdBy: req.auth!.userId })
      }
      if (docs.length) await Category.insertMany(docs, sess())
      await audit({ entity: 'Category', ref: key, action: 'Category items uploaded', detail: `${docs.length} added, ${skipped} skipped` })
      return { added: docs.length, skipped }
    })
    invalidateMasters(key)
    res.status(201).json(out)
  },
)
categoriesRouter.post('/:key/:code/toggle', requireMasterAccess(), requireAction('Edit'), validate({ params: keyParam.extend({ code: z.string().max(20) }) }), async (req, res) => {
  const { key, code } = req.valid.params
  const doc = await withTransaction(async () => {
    const c = await Category.findOne({ key, code: code.toUpperCase() }, null, sess())
    if (!c) throw notFound('Category item')
    if (c.active && isLockedValue(masterDef(key)!, rowValue(masterDef(key)!, c), c.locked)) throw conflict('This is a reserved value: the system depends on it, so it cannot be deactivated.', 'MASTER_LOCKED')
    c.active = !c.active
    await c.save(sess())
    await audit({ entity: 'Category', ref: `${key}/${c.code}`, action: 'Status changed', before: { active: !c.active }, after: { active: c.active } })
    return c.toObject()
  })
  invalidateMasters(key)
  res.json(doc)
})
/** Edit an item's details (name, description, category, contact, SD plan amount …); the code never changes. */
categoriesRouter.patch('/:key/:code', requireMasterAccess(), requireAction('Edit'), validate({ params: keyParam.extend({ code: z.string().max(20) }), body: itemBody.omit({ code: true }).partial() }), async (req, res) => {
  const { key, code } = req.valid.params
  const doc = await withTransaction(async () => {
    const c = await Category.findOne({ key, code: code.toUpperCase() }, null, sess())
    if (!c) throw notFound('Category item')
    const before = c.toObject()
    // pin the stored value before a rename, so records keep matching (name is only the label from now on)
    if (!c.value) c.value = rowValue(masterDef(key)!, c)
    Object.assign(c, req.valid.body)
    await c.save(sess())
    await audit({ entity: 'Category', ref: `${key}/${c.code}`, action: 'Category item edited', before, after: c.toObject() })
    return c.toObject()
  })
  invalidateMasters(key)
  res.json(doc)
})
