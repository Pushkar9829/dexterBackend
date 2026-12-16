import { Router } from 'express'
import { limitedTo, requireAccess } from '../access/enforce.js'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { AuditLog } from './model.js'
import { atmTrailRouter } from './atmTrail.js'

/** Audit log viewer — Super Admin / Admin only. Read-only (the collection is append-only). */
export const auditRouter = Router()
// phase 4: audit log = identity.audit; the ATM trail has its own key (projects.atm-audit-trail, in atmTrail.ts)

const query = paginationQuery.extend({
  category: z.enum(['data', 'security', 'request', 'workflow']).optional(),
  entity: z.string().max(60).optional(),
  ref: z.string().max(120).optional(),
  userId: z.string().max(40).optional(),
  outcome: z.enum(['success', 'failure']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
})

auditRouter.get('/', requireAccess('identity.audit', 'View', limitedTo(['Super Admin', 'Admin'])), validate({ query }), async (req, res) => {
  const q = req.valid.query
  const filter: Record<string, unknown> = {
    ...pickFilters(q, ['category', 'entity', 'ref', 'outcome']),
    ...(q.userId ? { 'actor.userId': q.userId } : {}),
    ...textFilter(q.q, ['action', 'detail', 'actor.name', 'ref']),
  }
  if (q.from || q.to) filter.at = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  res.json(await paginate(AuditLog, filter, q, { defaultSort: '-at' }))
})

/** ATM audit trail (registered before /:id). */
auditRouter.use('/atm-trail', atmTrailRouter)

auditRouter.get('/:id', requireAccess('identity.audit', 'View', limitedTo(['Super Admin', 'Admin'])), async (req, res) => {
  const id = String(req.params.id)
  if (!/^[a-f0-9]{24}$/i.test(id)) throw notFound('Audit entry')
  const doc = await AuditLog.findById(id).lean()
  if (!doc) throw notFound('Audit entry')
  res.json(doc)
})
