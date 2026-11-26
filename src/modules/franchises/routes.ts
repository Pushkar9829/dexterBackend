import { Router } from 'express'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireRight, scopeFilter } from '../../middleware/rbac.js'
import { ENTITY_TYPES, Franchise, KYC_STATUSES, NETWORK_STATUSES, PARENT_KINDS, TIERS } from './model.js'
import * as svc from './service.js'

export const franchisesRouter = Router()

const parentRef = z.object({ kind: z.enum(PARENT_KINDS), id: z.string().trim().max(40).optional() })
const createBody = z.object({
  name: z.string().trim().min(2).max(150),
  tier: z.enum(TIERS),
  state: z.string().trim().min(2).max(60),
  city: z.string().trim().min(2).max(60),
  atms: z.number().int().min(0).max(10000).optional(),
  entity: z.enum(ENTITY_TYPES).optional(),
  parent: parentRef,
  agreementNo: z.string().max(60).optional(),
  agreementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  agreementValidTill: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  reportingManager: z.string().max(100).optional(),
  assignedTeam: z.string().max(100).optional(),
  contactEmail: z.string().email().optional(),
  contactMobile: z.string().regex(/^[6-9]\d{9}$/).optional(),
})
const updateBody = createBody.omit({ tier: true, parent: true }).partial().extend({ nocPending: z.boolean().optional(), kyc: z.enum(KYC_STATUSES).optional() }).strict()

const listQuery = paginationQuery.extend({
  tier: z.enum(TIERS).optional(),
  state: z.string().optional(),
  status: z.enum(NETWORK_STATUSES).optional(),
  kyc: z.enum(KYC_STATUSES).optional(),
  parentId: z.string().optional(),
})

franchisesRouter.get('/', requireRight('Franchise', 'View'), validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query
  const filter = {
    ...pickFilters(q, ['tier', 'state', 'status', 'kyc']),
    ...(q.parentId ? { 'parent.id': q.parentId } : {}),
    ...textFilter(q.q, ['name', 'frId', 'code', 'city', 'partnerCode']),
    ...(await scopeFilter(req, 'frId')),
  }
  res.json(await paginate(Franchise, filter, q, { defaultSort: '-updatedAt', projection: { mappingHistory: 0, entityHistory: 0, statusHistory: 0 } }))
})
franchisesRouter.get('/stats', requireRight('Franchise', 'View'), async (_req, res) => {
  const rows = await Franchise.aggregate([{ $group: { _id: { tier: '$tier', status: '$status' }, count: { $sum: 1 }, atms: { $sum: '$atms' } } }])
  res.json({ rows: rows.map((r) => ({ tier: r._id.tier, status: r._id.status, count: r.count, atms: r.atms })) })
})
franchisesRouter.get('/:frId', requireRight('Franchise', 'View'), async (req, res) => {
  const f = await Franchise.findOne({ frId: String(req.params.frId), ...(await scopeFilter(req, 'frId')) }).lean()
  if (!f) throw notFound('Franchise')
  res.json(f)
})
franchisesRouter.get('/:frId/children', requireRight('Franchise', 'View'), async (req, res) => {
  res.json({ items: await svc.childrenOf(String(req.params.frId)) })
})
franchisesRouter.get('/:frId/history', requireRight('Franchise', 'View'), async (req, res) => {
  const f = await Franchise.findOne({ frId: String(req.params.frId) }, { mappingHistory: 1, entityHistory: 1, statusHistory: 1, frId: 1 }).lean()
  if (!f) throw notFound('Franchise')
  res.json(f)
})
franchisesRouter.post('/', requireRight('Franchise', 'Create'), validate({ body: createBody }), async (req, res) => {
  res.status(201).json(await svc.createFranchise(req.valid.body))
})
franchisesRouter.patch('/:frId', requireRight('Franchise', 'Edit'), validate({ body: updateBody }), async (req, res) => {
  res.json(await svc.updateFranchise(String(req.params.frId), req.valid.body))
})
franchisesRouter.post('/:frId/status', requireRight('Franchise', 'Approve'), validate({ body: z.object({ status: z.enum(NETWORK_STATUSES), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.changeStatus(String(req.params.frId), req.valid.body.status, req.valid.body.reason))
})
/** Direct parent remap by an approver (transfers go through /transfers). History is preserved. */
franchisesRouter.post('/:frId/remap', requireRight('Franchise', 'Approve'), validate({ body: z.object({ parent: parentRef, reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  const b = req.valid.body
  res.json(await svc.remapParent(String(req.params.frId), { kind: b.parent.kind, id: b.parent.id ?? '', name: '' }, b.reason, { approvedBy: req.auth!.name }))
})
