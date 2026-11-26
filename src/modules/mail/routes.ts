import { Router } from 'express'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireRight, requireRole } from '../../middleware/rbac.js'
import { MAIL_PRIORITIES, MAIL_STATUSES, MailMessage } from './model.js'
import * as svc from './service.js'

/** Internal mailbox + case email. Rights: right(Email, …). Every query is limited to the caller's own mailbox. */
export const mailRouter = Router()
const p = (v: unknown) => String(v)

const listQ = paginationQuery.extend({ folder: z.enum(['inbox', 'sent', 'drafts', 'archived', 'starred', 'scheduled']).default('inbox'), status: z.enum(MAIL_STATUSES).optional(), priority: z.enum(MAIL_PRIORITIES).optional(), department: z.string().optional(), unread: z.enum(['true', 'false']).optional(), refId: z.string().optional() })
mailRouter.get('/', requireRight('Email', 'View'), validate({ query: listQ }), async (req, res) => {
  const q = req.valid.query
  const base: Record<string, unknown> = { ownerUserId: req.auth!.userId, deleted: false, ...pickFilters(q, ['status', 'priority', 'department']), ...(q.unread === 'true' ? { read: false } : {}), ...(q.refId ? { 'link.refId': q.refId } : {}), ...textFilter(q.q, ['subject', 'fromName', 'fromEmail', 'to', 'body']) }
  const folder = q.folder === 'archived' ? { archived: true } : q.folder === 'starred' ? { starred: true } : q.folder === 'scheduled' ? { folder: 'sent', sendState: 'Scheduled' } : { folder: q.folder, archived: false }
  const page = await paginate(MailMessage, { ...base, ...folder }, q, { defaultSort: '-at' })
  const unread = await MailMessage.countDocuments({ ownerUserId: req.auth!.userId, deleted: false, folder: 'inbox', archived: false, read: false })
  res.json({ ...page, unread })
})
mailRouter.get('/threads/:threadId', requireRight('Email', 'View'), async (req, res) => {
  res.json({ items: await MailMessage.find({ ownerUserId: req.auth!.userId, deleted: false, threadId: p(req.params.threadId) }).sort('at').lean() })
})
mailRouter.get('/cases/:refId', requireRight('Email', 'View'), async (req, res) => {
  res.json(await svc.caseTimeline(p(req.params.refId)))
})
mailRouter.get('/:id', requireRight('Email', 'View'), async (req, res) => {
  const m = await MailMessage.findOneAndUpdate({ mailId: p(req.params.id), ownerUserId: req.auth!.userId, deleted: false }, { read: true }, { new: true }).lean()
  if (!m) throw notFound('Mail')
  res.json(m)
})
const compose = z.object({
  to: z.array(z.string().max(200)).max(100).optional(), cc: z.array(z.string().max(200)).max(100).optional(), bcc: z.array(z.string().max(200)).max(100).optional(),
  subject: z.string().max(300).optional(), body: z.string().max(100_000).optional(), priority: z.enum(MAIL_PRIORITIES).optional(), department: z.string().max(60).optional(),
  attachments: z.array(z.object({ fileId: z.string().max(40).optional(), name: z.string().max(200), size: z.number().int().min(0) })).max(20).optional(), replyTo: z.string().max(40).optional(),
  link: z.object({ module: z.string().max(60), refId: z.string().max(80) }).optional(),
})
mailRouter.post('/drafts', requireRight('Email', 'Create'), validate({ body: compose }), async (req, res) => {
  res.status(201).json(await svc.saveDraft(null, req.valid.body))
})
mailRouter.patch('/drafts/:id', requireRight('Email', 'Edit'), validate({ body: compose }), async (req, res) => {
  res.json(await svc.saveDraft(p(req.params.id), req.valid.body))
})
mailRouter.delete('/drafts/:id', requireRight('Email', 'Delete'), async (req, res) => {
  res.json(await svc.deleteDraft(p(req.params.id)))
})
mailRouter.post('/send', requireRight('Email', 'Create'), validate({ body: compose.extend({ draftId: z.string().max(40).optional(), scheduledAt: z.string().datetime({ offset: true }).optional() }) }), async (req, res) => {
  const { draftId, ...rest } = req.valid.body
  res.status(201).json(await svc.send(draftId ?? null, rest))
})
mailRouter.post('/run-scheduler', requireRole('Super Admin', 'Admin'), async (_req, res) => {
  res.json(await svc.deliverDue())
})
mailRouter.patch('/:id', requireRight('Email', 'Edit'), validate({ body: z.object({ read: z.boolean(), starred: z.boolean(), archived: z.boolean(), status: z.enum(MAIL_STATUSES), priority: z.enum(MAIL_PRIORITIES) }).partial().strict() }), async (req, res) => {
  res.json(await svc.updateFlags(p(req.params.id), req.valid.body))
})
mailRouter.delete('/:id', requireRight('Email', 'Delete'), async (req, res) => {
  res.json(await svc.trash(p(req.params.id)))
})
