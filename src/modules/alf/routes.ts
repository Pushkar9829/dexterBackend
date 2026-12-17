import { Router, type Request } from 'express'
import { z } from 'zod'
import { paginationQuery } from '../../lib/pagination.js'
import { masterOptions, masterValues, zMaster } from '../../lib/masters.js'
import { validate } from '../../lib/validate.js'
import { blockFranchisee } from '../../middleware/rbac.js'
import { zDate, zPosPaise } from '../cbr/shared.js'
import { requireOps } from '../opsperm/middleware.js'
import { chainGuard, chainSignoff, pendingBody } from '../access/chains.js'
import { ALF_STATUSES } from './model.js'
import * as svc from './service.js'

const idParam = z.object({ id: z.string().min(3).max(40) })
const createBody = z.object({ atmId: z.string().trim().min(1).max(40), requestDate: zDate, requestedAmountPaise: zPosPaise, purpose: zMaster('alfPurposes'), remarks: z.string().trim().max(1000).optional(), submit: z.boolean().optional() }).strict()
const updateBody = createBody.omit({ submit: true }).partial().strict()
/** Staff raising on behalf of a franchise: optional frId (site must belong to it) + mandatory reason (checked in the service). */
const staffCreateBody = createBody.extend({ frId: z.string().trim().min(1).max(40).optional(), onBehalfReason: z.string().trim().min(3).max(500).optional() }).strict()
/** Who may raise on behalf: Request (override) holders, CRM (Verify) and Admin (Approve); Super Admin always. */
const RAISE = requireOps('ALF', 'Request', 'Verify', 'Approve')
const listQuery = paginationQuery.extend({ status: z.enum(ALF_STATUSES).optional(), frId: z.string().max(40).optional(), atmId: z.string().max(40).optional(), from: zDate.optional(), to: zDate.optional() })
const reason = z.object({ reason: z.string().trim().min(3).max(500) })
const ownScope = (req: Request) => ({ frId: req.auth!.franchiseId ?? '__none__' })

/** /alf — ALF register (staff). */
export const alfRouter = Router()
alfRouter.use(blockFranchisee)
alfRouter.get('/meta', async (_req, res) =>
  res.json({ statuses: ALF_STATUSES, purposes: await masterValues('alfPurposes'), purposeOptions: (await masterOptions('alfPurposes')).filter((o) => o.active).map((o) => ({ value: o.value, label: o.label })) }),
)
alfRouter.get('/records', requireOps('ALF', 'View'), validate({ query: listQuery }), async (req, res) => res.json(await svc.listAlf(req.valid.query, {})))
alfRouter.get('/kpis', requireOps('ALF', 'View'), validate({ query: listQuery.partial() }), async (req, res) => res.json(await svc.alfKpis(req.valid.query, {})))
alfRouter.get('/outstanding', requireOps('ALF', 'View'), validate({ query: listQuery.partial() }), async (req, res) => res.json(await svc.alfOutstanding(req.valid.query, {})))
alfRouter.get('/records/:id', requireOps('ALF', 'View'), validate({ params: idParam }), async (req, res) => res.json(await svc.getAlf(req.valid.params.id, {})))
alfRouter.post('/records', RAISE, validate({ body: staffCreateBody }), async (req, res) => {
  const { submit, frId, onBehalfReason, ...input } = req.valid.body
  res.status(201).json(await svc.createAlf(input, { submit, channel: 'Web – Authorized Entry', franchiseId: frId, onBehalfReason }))
})
alfRouter.patch('/records/:id', RAISE, validate({ params: idParam, body: updateBody }), async (req, res) => res.json(await svc.updateAlf(req.valid.params.id, req.valid.body, { staff: true })))
alfRouter.post('/records/:id/submit', RAISE, validate({ params: idParam }), async (req, res) => res.json(await svc.submitAlf(req.valid.params.id, { staff: true })))
alfRouter.post('/records/:id/verify', chainGuard('ops.alf.request', 'Verify', requireOps('ALF', 'Verify', 'Review')), validate({ params: idParam, body: z.object({ remark: z.string().trim().max(500).optional() }) }), async (req, res) =>
  res.json(await svc.verifyAlf(req.valid.params.id, req.valid.body.remark)),
)
alfRouter.post('/records/:id/submit-email', requireOps('ALF', 'Verify', 'Review'), validate({ params: idParam }), async (req, res) => res.json(await svc.submitAlfForEmail(req.valid.params.id)))
alfRouter.post(
  '/records/:id/approve',
  chainGuard('ops.alf.request', 'Approve', requireOps('ALF', 'Approve')),
  validate({ params: idParam, body: z.object({ approvedAmountPaise: zPosPaise, disbursementDate: zDate, disbursementRef: z.string().trim().max(60).optional(), expectedRecoveryDate: zDate }).strict() }),
  async (req, res) => {
    const r = await svc.getAlf(req.valid.params.id, {})
    const so = await chainSignoff(req.auth, 'ops.alf.request', 'Approve', { id: r.alfId, amountPaise: r.requestedAmountPaise, actors: [r.trail?.createdBy, r.trail?.submittedBy, r.trail?.verifiedBy], round: `${r.status}|${new Date(r.updatedAt as Date).getTime()}` })
    if (!so.proceed) return void res.status(202).json(pendingBody(so))
    res.json(await svc.approveDisburse(req.valid.params.id, req.valid.body))
  },
)
alfRouter.post('/records/:id/reject', chainGuard('ops.alf.request', ['Verify', 'Approve'], requireOps('ALF', 'Verify', 'Approve')), validate({ params: idParam, body: reason }), async (req, res) => res.json(await svc.rejectAlf(req.valid.params.id, req.valid.body.reason)))
alfRouter.post('/records/:id/cash-loading', requireOps('ALF', 'Verify', 'Review', 'Approve'), validate({ params: idParam, body: z.object({ clIds: z.array(z.string().min(3).max(40)).max(20) }) }), async (req, res) =>
  res.json(await svc.mapCashLoading(req.valid.params.id, req.valid.body.clIds)),
)
alfRouter.post(
  '/records/:id/recoveries',
  requireOps('ALF', 'Verify', 'Review', 'Approve'),
  validate({ params: idParam, body: z.object({ date: zDate, amountPaise: zPosPaise, mode: z.enum(['Recovery', 'Adjustment']), clRef: z.string().max(40).optional(), remarks: z.string().trim().max(500).default('') }).strict() }),
  async (req, res) => res.status(201).json(await svc.addRecovery(req.valid.params.id, req.valid.body)),
)
alfRouter.post('/records/:id/close', requireOps('ALF', 'Approve'), validate({ params: idParam }), async (req, res) => res.json(await svc.closeAlf(req.valid.params.id)))

/** /my/alf — franchise self-service (request + view own). */
export const alfSelfRouter = Router()
alfSelfRouter.get('/records', requireOps('ALF', 'View Own'), validate({ query: listQuery }), async (req, res) => res.json(await svc.listAlf(req.valid.query, ownScope(req))))
alfSelfRouter.get('/kpis', requireOps('ALF', 'View Own'), async (req, res) => res.json(await svc.alfKpis({}, ownScope(req))))
alfSelfRouter.get('/records/:id', requireOps('ALF', 'View Own'), validate({ params: idParam }), async (req, res) => res.json(await svc.getAlf(req.valid.params.id, ownScope(req))))
alfSelfRouter.post('/records', requireOps('ALF', 'Request'), validate({ body: createBody }), async (req, res) => {
  const { submit, ...input } = req.valid.body
  res.status(201).json(await svc.createAlf(input, { submit, channel: 'Franchise App', franchiseId: ownScope(req).frId }))
})
alfSelfRouter.patch('/records/:id', requireOps('ALF', 'Request'), validate({ params: idParam, body: updateBody }), async (req, res) => res.json(await svc.updateAlf(req.valid.params.id, req.valid.body, { franchiseId: ownScope(req).frId })))
alfSelfRouter.post('/records/:id/submit', requireOps('ALF', 'Request'), validate({ params: idParam }), async (req, res) => res.json(await svc.submitAlf(req.valid.params.id, { franchiseId: ownScope(req).frId })))
