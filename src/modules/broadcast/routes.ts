import { Router } from 'express'
import { limitedTo, requireAccess } from '../access/enforce.js'
import { z } from 'zod'
import { ROLES } from '../../config/constants.js'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { zMaster } from '../../lib/masters.js'
import { requireRight } from '../../middleware/rbac.js'
import { franchiseeOnly, sendCsv } from '../projects/common.js'
import { BROADCAST_PRIORITIES, BROADCAST_STATUSES, Broadcast, BroadcastDelivery, CHANNELS, PushCampaign } from './model.js'
import * as svc from './service.js'

/** Broadcast (notices to staff / franchisees) + push campaigns. Rights: right(Broadcast, …). */
export const broadcastRouter = Router()
const p = (v: unknown) => String(v)

const audience = z.object({ allStaff: z.boolean().default(false), allFranchisees: z.boolean().default(false), roles: z.array(z.enum(ROLES)).max(12).default([]), departments: z.array(zMaster('departments', 60)).max(30).default([]), franchiseIds: z.array(z.string().max(40)).max(2000).default([]), states: z.array(z.string().max(60)).max(40).default([]) /* 'states' master is a legacy Category key with no seed: kept free */ })
const body = z.object({
  title: z.string().trim().min(3).max(200), subject: z.string().trim().max(250).default(''), type: zMaster('broadcastTypes', 60).default('Announcement'), audienceLabel: z.string().max(120).default(''), audience,
  priority: z.enum(BROADCAST_PRIORITIES).default('Normal'), language: zMaster('broadcastLanguages', 40).default('English'), message: z.string().trim().min(3).max(10_000), publishType: z.enum(['Instant', 'Scheduled']).default('Instant'),
  scheduledFor: z.string().datetime({ offset: true }).optional(), channels: z.array(z.enum(CHANNELS)).min(1).default(['In-App']), ackRequired: z.boolean().default(false), approvalLevel: zMaster('broadcastApprovalLevels', 60).or(z.literal('')).optional(),
  attachment: z.object({ fileId: z.string().max(40).optional(), name: z.string().max(200), sizeKb: z.number().int().min(0) }).optional(), submit: z.boolean().default(true),
})

/** status: one status or a comma list (e.g. "Scheduled,Approved"); audience: staff | franchisees | <department> (or dept:<department>). */
const listQ = paginationQuery.extend({
  status: z
    .string()
    .max(200)
    .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
    .pipe(z.array(z.enum(BROADCAST_STATUSES)).max(BROADCAST_STATUSES.length))
    .optional(),
  priority: z.enum(BROADCAST_PRIORITIES).optional(),
  type: z.string().max(60).optional(),
  audience: z.string().trim().max(80).optional(),
})
broadcastRouter.get('/', requireRight('Broadcast', 'View'), validate({ query: listQ }), async (req, res) => {
  const q = req.valid.query
  const page = await paginate(Broadcast, svc.listFilter(q), q, { defaultSort: '-createdAt', projection: { history: 0 } })
  const counts = Object.fromEntries(await Promise.all(BROADCAST_STATUSES.map(async (s) => [s, await Broadcast.countDocuments({ status: s })])))
  // read / acknowledgement percentages per broadcast (one aggregation for the page)
  const ids = page.items.map((b) => (b as { broadcastId: string }).broadcastId)
  const agg = await BroadcastDelivery.aggregate<{ _id: string; total: number; read: number; acked: number }>([
    { $match: { broadcastId: { $in: ids } } },
    { $group: { _id: '$broadcastId', total: { $sum: 1 }, read: { $sum: { $cond: [{ $ifNull: ['$readAt', false] }, 1, 0] } }, acked: { $sum: { $cond: [{ $ifNull: ['$ackAt', false] }, 1, 0] } } } },
  ])
  const by = new Map(agg.map((a) => [a._id, a]))
  const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0)
  const items = page.items.map((b) => {
    const s = by.get((b as { broadcastId: string }).broadcastId)
    return { ...b, readCount: s?.read ?? 0, ackCount: s?.acked ?? 0, readPct: pct(s?.read ?? 0, s?.total ?? 0), ackPct: pct(s?.acked ?? 0, s?.total ?? 0) }
  })
  res.json({ ...page, items, counts })
})
broadcastRouter.get('/approval-queue', requireRight('Broadcast', 'Approve'), async (req, res) => {
  res.json({ items: await Broadcast.find({ status: 'Pending Approval', createdBy: { $ne: req.auth!.userId } }).sort('submittedAt').lean() })
})
broadcastRouter.get('/inbox', async (req, res) => {
  res.json({ items: await svc.inbox(req.auth!.userId) })
})
broadcastRouter.get('/reports', requireRight('Broadcast', 'View'), async (_req, res) => {
  const pub = await Broadcast.find({ status: 'Published' }, { broadcastId: 1, title: 1, priority: 1, publishedAt: 1, ackRequired: 1 }).sort('-publishedAt').limit(200).lean()
  res.json({ items: await Promise.all(pub.map(async (b) => ({ ...b, ...(await svc.stats(b.broadcastId)) }))) })
})
/** Same filters as the list (page / limit ignored); same order as the list when a sort is given, else by id. */
broadcastRouter.get('/export.csv', requireRight('Broadcast', 'View'), validate({ query: listQ }), async (req, res) => {
  const q = req.valid.query
  const rows = await Broadcast.find(svc.listFilter(q), { history: 0 }).sort(q.sort ?? 'broadcastId').lean()
  sendCsv(res, 'broadcasts', ['ID', 'Title', 'Type', 'Audience', 'Recipients', 'Priority', 'Status', 'Publish', 'Scheduled for', 'Published at', 'Channels', 'Ack required', 'Created by'], rows.map((b) => [b.broadcastId, b.title, b.type, b.audienceLabel, b.recipientsCount, b.priority, b.status, b.publishType, b.scheduledFor, b.publishedAt, b.channels.join(' | '), b.ackRequired ? 'Yes' : 'No', b.createdByName]))
})
broadcastRouter.post('/run-scheduler', requireAccess('system.schedulers', 'Control', limitedTo(['Super Admin', 'Admin'])), async (_req, res) => {
  res.json(await svc.publishDue())
})

// ── Push campaigns ──
broadcastRouter.get('/push', requireRight('Broadcast', 'View'), async (_req, res) => {
  const rows = await PushCampaign.find({ deleted: false }).sort('-createdAt').lean()
  res.json({ items: rows.map((c) => ({ ...c, status: svc.campaignStatus(c) })) })
})
broadcastRouter.post('/push', requireRight('Broadcast', 'Create'), validate({ body: z.object({ campaignName: z.string().trim().min(3).max(120), title: z.string().trim().min(3).max(120), description: z.string().trim().min(3).max(1000), organizationUnits: z.array(z.string().max(100)).max(20).default([]), departments: z.array(zMaster('departments', 100)).max(20).default([]), designations: z.array(zMaster('designations', 100)).max(20).default([]), audience: zMaster('pushAudiences').default('All Active Users (System-wide)'), fromDate: zIsoDate, toDate: zIsoDate, priority: z.enum(['High', 'Normal', 'Critical']).default('High') }) }), async (req, res) => {
  res.status(201).json(await svc.createCampaign(req.valid.body))
})
broadcastRouter.post('/push/:id/toggle', requireRight('Broadcast', 'Edit'), async (req, res) => {
  res.json(await svc.toggleCampaign(p(req.params.id)))
})
broadcastRouter.delete('/push/:id', requireRight('Broadcast', 'Edit'), async (req, res) => {
  res.json(await svc.deleteCampaign(p(req.params.id)))
})

broadcastRouter.get('/:id', requireRight('Broadcast', 'View'), async (req, res) => {
  const b = await Broadcast.findOne({ broadcastId: p(req.params.id) }).lean()
  if (!b) throw notFound('Broadcast')
  res.json({ ...b, stats: await svc.stats(b.broadcastId) })
})
broadcastRouter.get('/:id/recipients', requireRight('Broadcast', 'View'), validate({ query: paginationQuery.extend({ acknowledged: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(BroadcastDelivery, { broadcastId: p(req.params.id), ...(q.acknowledged ? { ackAt: { $exists: q.acknowledged === 'true' } } : {}), ...textFilter(q.q, ['name', 'email', 'frId']) }, q, { defaultSort: 'name' }))
})
broadcastRouter.post('/', requireRight('Broadcast', 'Create'), validate({ body }), async (req, res) => {
  res.status(201).json(await svc.createBroadcast(req.valid.body))
})
broadcastRouter.patch('/:id', requireRight('Broadcast', 'Edit'), validate({ body: body.partial() }), async (req, res) => {
  res.json(await svc.updateBroadcast(p(req.params.id), req.valid.body))
})
// Reschedule / cancel a Scheduled or Approved (not yet published) broadcast: the author or a Broadcast approver.
broadcastRouter.post('/:id/reschedule', requireRight('Broadcast', 'View'), validate({ body: z.object({ publishAt: z.string().datetime({ offset: true }), reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  res.json(await svc.rescheduleBroadcast(p(req.params.id), req.valid.body.publishAt, req.valid.body.reason))
})
broadcastRouter.post('/:id/cancel', requireRight('Broadcast', 'View'), validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  res.json(await svc.cancelBroadcast(p(req.params.id), req.valid.body.reason))
})
broadcastRouter.post('/:id/decision', requireRight('Broadcast', 'Approve'), validate({ body: z.object({ decision: z.enum(['Approve', 'Reject', 'Request Changes']), remarks: z.string().max(1000).optional() }) }), async (req, res) => {
  res.json(await svc.decideBroadcast(p(req.params.id), req.valid.body.decision, req.valid.body.remarks))
})
broadcastRouter.post('/:id/read', async (req, res) => {
  res.json(await svc.markRead(p(req.params.id), req.auth!.userId, false))
})
broadcastRouter.post('/:id/ack', async (req, res) => {
  res.json(await svc.markRead(p(req.params.id), req.auth!.userId, true))
})

/** Franchisee: own broadcast inbox + read / acknowledge. */
export const myBroadcastRouter = Router()
myBroadcastRouter.use(franchiseeOnly)
myBroadcastRouter.get('/', async (req, res) => {
  res.json({ items: await svc.inbox(req.auth!.userId) })
})
myBroadcastRouter.post('/:id/read', async (req, res) => {
  res.json(await svc.markRead(p(req.params.id), req.auth!.userId, false))
})
myBroadcastRouter.post('/:id/ack', async (req, res) => {
  res.json(await svc.markRead(p(req.params.id), req.auth!.userId, true))
})
