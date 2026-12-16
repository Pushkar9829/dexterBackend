// /site-meta — Master Data UI state the current app kept in the browser (mounted behind blockFranchisee).
//   GET    /                    config (custom fields, hidden columns, stuck days) + custom values  — any Master Data part
//   PUT    /columns             custom field definitions and hidden columns (org-wide)              — Super Admin / Admin
//   PUT    /stuck-days          "stuck in one stage" threshold for the Overview insights            — Master Data 'full'
//   PUT    /values/:siteId      custom field values of one site                                     — Master Data project part + Edit
//   GET    /reminders           Task-department reminders (newest first)                            — Master Data 'full'
//   POST   /reminders           send reminders for pending work (toUserId preferred; importKey = one-time browser import) — Master Data 'full'
//   GET    /drafts              my drafts; GET/PUT/DELETE /drafts/:key one draft (per user)          — any Master Data part
import { limitedTo, requireAccess } from '../access/enforce.js'
import { Router, type Request } from 'express'
import { z } from 'zod'
import { validate } from '../../lib/validate.js'
import { requireAction, requireMasterAccess } from '../../middleware/rbac.js'
import { DEPARTMENTS } from './model.js'
import * as svc from './service.js'

export const siteMetaRouter = Router()
const ANY = requireMasterAccess('project', 'finance', 'legal')
const p = (v: unknown) => String(v)
const canSeeValues = (req: Request) => ['full', 'project'].includes((req as any).masterAccess)

const fieldKey = z.string().regex(/^cf_[a-z0-9]{1,24}$/, 'Field key: cf_ followed by a-z / 0-9')
const draftKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/, 'Draft key: letters, digits, . _ - (1-80)')
const shortText = z.string().max(2000)

siteMetaRouter.get('/', ANY, async (req, res) => {
  const [cfg, values] = await Promise.all([svc.getConfig(), canSeeValues(req) ? svc.allValues() : Promise.resolve({})])
  res.json({ custom: cfg.custom, hidden: cfg.hidden, stuckDays: cfg.stuckDays, values, updatedAt: cfg.updatedAt, updatedBy: cfg.updatedBy })
})

const columnsBody = z
  .object({
    custom: z.array(z.object({ key: fieldKey, label: z.string().trim().min(1, 'Enter a column name').max(60) }).strict()).max(60).optional(),
    hidden: z.array(z.string().trim().min(1).max(40)).max(120).optional(),
  })
  .strict()
  .refine((b) => b.custom || b.hidden, 'Send custom and/or hidden')
siteMetaRouter.put('/columns', requireAccess('system.master-columns', 'Edit', limitedTo(['Super Admin', 'Admin'])), validate({ body: columnsBody }), async (req, res) => {
  const cfg = await svc.saveColumns(req.valid.body)
  res.json({ custom: cfg.custom, hidden: cfg.hidden, stuckDays: cfg.stuckDays })
})

siteMetaRouter.put('/stuck-days', requireMasterAccess(), validate({ body: z.object({ days: z.number().int().min(1).max(365) }).strict() }), async (req, res) => {
  const cfg = await svc.saveStuckDays(req.valid.body.days)
  res.json({ stuckDays: cfg.stuckDays })
})

siteMetaRouter.put('/values/:siteId', requireMasterAccess('project'), requireAction('Edit'), validate({ body: z.object({ values: z.record(fieldKey, z.string().max(500)) }).strict() }), async (req, res) => {
  res.json(await svc.saveValues(p(req.params.siteId), req.valid.body.values))
})

siteMetaRouter.get('/reminders', requireMasterAccess(), validate({ query: z.object({ siteId: z.string().max(40).optional(), limit: z.coerce.number().int().min(1).max(3000).default(3000) }) }), async (req, res) => {
  res.json({ items: await svc.listReminders(req.valid.query) })
})
const reminderItem = z.object({
  to: z.string().trim().min(1).max(100),
  siteId: z.string().trim().min(1).max(40),
  dept: z.enum(DEPARTMENTS),
  work: z.string().trim().min(1).max(200),
  pendingDays: z.number().int().min(0).max(100_000),
  /** The picked recipient (preferred over the name match); must be an existing, Active user. */
  toUserId: z.string().trim().min(1).max(40).optional(),
  /** One-time browser import: the local reminder id (recorded only, never notifies; skipped when already stored). */
  importKey: z.string().trim().min(1).max(80).optional(),
  /** Browser import only: when it was originally sent. */
  at: z.string().datetime({ offset: true }).optional(),
}).strict().refine((i) => !i.at || i.importKey, { message: 'at is only accepted with importKey', path: ['at'] })
siteMetaRouter.post('/reminders', requireMasterAccess(), validate({ body: z.object({ items: z.array(reminderItem).min(1).max(500) }).strict() }), async (req, res) => {
  const { items, skipped } = await svc.sendReminders(req.valid.body.items)
  res.status(201).json({ count: items.length, notified: items.filter((i) => i.notified).length, skipped, items })
})

siteMetaRouter.get('/drafts', ANY, async (_req, res) => {
  res.json({ items: await svc.listDrafts() })
})
siteMetaRouter.get('/drafts/:key', ANY, validate({ params: z.object({ key: draftKey }) }), async (req, res) => {
  res.json({ draft: await svc.getDraft(req.valid.params.key) })
})
const draftBody = z.object({ data: z.record(z.string().max(60), shortText).refine((d) => Object.keys(d).length <= 100, 'At most 100 fields') }).strict()
siteMetaRouter.put('/drafts/:key', ANY, validate({ params: z.object({ key: draftKey }), body: draftBody }), async (req, res) => {
  res.json({ draft: await svc.saveDraft(req.valid.params.key, req.valid.body.data) })
})
siteMetaRouter.delete('/drafts/:key', ANY, validate({ params: z.object({ key: draftKey }) }), async (req, res) => {
  res.json(await svc.clearDraft(req.valid.params.key))
})
