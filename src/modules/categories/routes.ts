import { Router } from 'express'
import { z } from 'zod'
import { sess, withTransaction } from '../../db/transaction.js'
import { conflict, notFound } from '../../lib/errors.js'
import { validate } from '../../lib/validate.js'
import { requireAction, requireMasterAccess } from '../../middleware/rbac.js'
import { audit } from '../audit/service.js'
import { CATEGORY_KEYS, Category } from './model.js'

/** Category masters — readable by any signed-in user (dropdowns); maintained by full Master Data access. */
export const categoriesRouter = Router()
const keyParam = z.object({ key: z.enum(CATEGORY_KEYS) })

categoriesRouter.get('/', async (_req, res) => {
  const all = await Category.find({}, { _id: 0 }).sort({ key: 1, code: 1 }).lean()
  const out = Object.fromEntries(CATEGORY_KEYS.map((k) => [k, all.filter((c) => c.key === k)]))
  res.json(out)
})
categoriesRouter.get('/:key', validate({ params: keyParam }), async (req, res) => {
  res.json({ items: await Category.find({ key: req.valid.params.key }, { _id: 0 }).sort({ code: 1 }).lean() })
})
categoriesRouter.post(
  '/:key',
  requireMasterAccess(),
  requireAction('Create'),
  validate({ params: keyParam, body: z.object({ code: z.string().trim().regex(/^[A-Za-z0-9-]{2,20}$/), name: z.string().trim().min(1).max(80), description: z.string().max(200).optional(), category: z.string().max(60).optional() }) }),
  async (req, res) => {
    const key = req.valid.params.key
    const doc = await withTransaction(async () => {
      if (await Category.findOne({ key, code: req.valid.body.code.toUpperCase() }, null, sess())) throw conflict('Code already exists in this category', 'DUPLICATE')
      const [c] = await Category.create([{ key, ...req.valid.body, active: true, createdBy: req.auth!.userId }], sess())
      await audit({ entity: 'Category', ref: `${key}/${c!.code}`, action: 'Category item created', after: c!.toObject() })
      return c!.toObject()
    })
    res.status(201).json(doc)
  },
)
categoriesRouter.post('/:key/:code/toggle', requireMasterAccess(), requireAction('Edit'), validate({ params: keyParam.extend({ code: z.string().max(20) }) }), async (req, res) => {
  const { key, code } = req.valid.params
  const doc = await withTransaction(async () => {
    const c = await Category.findOne({ key, code: code.toUpperCase() }, null, sess())
    if (!c) throw notFound('Category item')
    c.active = !c.active
    await c.save(sess())
    await audit({ entity: 'Category', ref: `${key}/${c.code}`, action: 'Status changed', before: { active: !c.active }, after: { active: c.active } })
    return c.toObject()
  })
  res.json(doc)
})
