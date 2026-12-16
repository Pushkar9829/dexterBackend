import { Router } from 'express'
import { limitedTo, requireAccess } from '../access/enforce.js'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { PARENT_KINDS } from '../franchises/model.js'
import { EXIT_STATUSES, Exit, TRANSFER_SCOPES, TRANSFER_STAGES, TRANSFER_STATUSES, TRANSFER_TYPES, Transfer } from './model.js'
import * as svc from './service.js'

export const transfersRouter = Router()
export const exitsRouter = Router()

const remark = z.object({ remark: z.string().trim().max(500).optional() })
const requiredRemark = z.object({ remark: z.string().trim().min(3).max(500) })

transfersRouter.get('/meta', (_req, res) => {
  res.json({ types: TRANSFER_TYPES, scopes: TRANSFER_SCOPES, stages: TRANSFER_STAGES, statuses: TRANSFER_STATUSES })
})
transfersRouter.get('/', requireRight('Franchise', 'View'), validate({ query: paginationQuery.extend({ status: z.enum(TRANSFER_STATUSES).optional(), type: z.enum(TRANSFER_TYPES).optional(), subjectId: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(Transfer, { ...pickFilters(q, ['status', 'type']), ...(q.subjectId ? { subjectIds: q.subjectId } : {}), ...textFilter(q.q, ['transferId', 'reason', 'requestedBy']) }, q, { defaultSort: '-requestedOn' }))
})
transfersRouter.get('/:transferId', requireRight('Franchise', 'View'), async (req, res) => {
  const t = await Transfer.findOne({ transferId: String(req.params.transferId) }).lean()
  if (!t) throw notFound('Transfer')
  res.json({ ...t, stageName: TRANSFER_STAGES[t.stage] })
})
transfersRouter.post(
  '/',
  requireRight('Franchise', 'Create'),
  validate({
    body: z.object({
      type: z.enum(TRANSFER_TYPES),
      subjectIds: z.array(z.string().trim().min(2).max(40)).min(1).max(50),
      scope: z.enum(TRANSFER_SCOPES),
      next: z.object({ kind: z.enum(PARENT_KINDS), id: z.string().max(40).optional() }),
      siteIds: z.array(z.string().max(40)).max(200).optional(),
      memberIds: z.array(z.string().trim().min(2).max(40)).max(200).optional(),
      targetFrId: z.string().max(40).optional(),
      reason: z.string().trim().min(3).max(500),
      effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      documents: z.object({ requestLetter: z.string().max(200).optional(), supporting: z.array(z.string().max(200)).max(20).optional() }).optional(),
      emailRef: z.string().max(100).optional(),
      correspondence: z.string().max(1000).optional(),
    }),
  }),
  async (req, res) => {
    res.status(201).json(await svc.createTransfer(req.valid.body))
  },
)
transfersRouter.post('/:transferId/noc', requireRight('Franchise', 'Edit'), validate({ body: z.object({ noc: z.string().trim().min(2).max(200) }) }), async (req, res) => {
  res.json(await svc.submitNoc(String(req.params.transferId), req.valid.body.noc))
})
transfersRouter.post('/:transferId/noc-override', requireAccess('franchise.transfer-final-approval', 'Control', limitedTo(['Super Admin'])), validate({ body: requiredRemark }), async (req, res) => {
  res.json(await svc.overrideNoc(String(req.params.transferId), req.valid.body.remark))
})
transfersRouter.post('/:transferId/accept', requireRight('Franchise', 'Edit'), validate({ body: remark }), async (req, res) => {
  res.json(await svc.acceptByNewParent(String(req.params.transferId), req.valid.body.remark))
})
transfersRouter.post('/:transferId/verify', requireRight('Franchise', 'Approve'), validate({ body: remark }), async (req, res) => {
  res.json(await svc.verifyTransfer(String(req.params.transferId), req.valid.body.remark))
})
/** Final transfer approval — Super Admin only (routeBlock /franchise/transfers/:id/approve). */
transfersRouter.post('/:transferId/approve', requireAccess('franchise.transfer-final-approval', 'Approve', limitedTo(['Super Admin'])), validate({ body: requiredRemark }), async (req, res) => {
  res.json(await svc.approveTransfer(String(req.params.transferId), req.valid.body.remark))
})
transfersRouter.post('/:transferId/reject', requireRight('Franchise', 'Reject'), validate({ body: requiredRemark }), async (req, res) => {
  res.json(await svc.rejectTransfer(String(req.params.transferId), req.valid.body.remark))
})

// ── Exits ──
exitsRouter.get('/', requireRight('Franchise', 'View'), validate({ query: paginationQuery.extend({ status: z.enum(EXIT_STATUSES).optional(), frId: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(Exit, { ...pickFilters(q, ['status', 'frId']), ...textFilter(q.q, ['exitId', 'reason']) }, q, { defaultSort: '-requestedOn' }))
})
exitsRouter.get('/:exitId', requireRight('Franchise', 'View'), async (req, res) => {
  const e = await Exit.findOne({ exitId: String(req.params.exitId) }).lean()
  if (!e) throw notFound('Exit request')
  res.json(e)
})
exitsRouter.post(
  '/',
  requireRight('Franchise', 'Create'),
  validate({
    body: z.object({
      frId: z.string().trim().min(3).max(40),
      reason: z.string().trim().min(3).max(500),
      networkTo: z.object({ kind: z.enum(PARENT_KINDS), id: z.string().max(40).optional() }).optional(),
      effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      remark: z.string().trim().max(300).optional(),
    }),
  }),
  async (req, res) => {
    res.status(201).json(await svc.requestExit(req.valid.body))
  },
)
exitsRouter.patch('/:exitId/checklist', requireRight('Franchise', 'Edit'), validate({ body: z.object({ settlementCleared: z.boolean().optional(), documentsReturned: z.boolean().optional(), nocIssued: z.boolean().optional() }).strict() }), async (req, res) => {
  res.json(await svc.updateExitChecklist(String(req.params.exitId), req.valid.body))
})
exitsRouter.post('/:exitId/approve', requireAccess('franchise.transfer-final-approval', 'Approve', limitedTo(['Super Admin'])), validate({ body: requiredRemark }), async (req, res) => {
  res.json(await svc.approveExit(String(req.params.exitId), req.valid.body.remark))
})
exitsRouter.post('/:exitId/reject', requireRight('Franchise', 'Reject'), validate({ body: requiredRemark }), async (req, res) => {
  res.json(await svc.rejectExit(String(req.params.exitId), req.valid.body.remark))
})
