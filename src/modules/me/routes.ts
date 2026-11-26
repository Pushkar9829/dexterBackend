import { Router } from 'express'
import { z } from 'zod'
import { forbidden, notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { scopeFilter } from '../../middleware/rbac.js'
import { Franchise } from '../franchises/model.js'
import { Site } from '../sites/model.js'

/**
 * Franchise self-service (the data a Franchisee may see on the portal / mobile app).
 * Everything is filtered by the caller's data scope: a Franchisee only gets its own franchise.
 */
export const myRouter = Router()

const SELF_SITE_FIELDS = { _id: 0, siteId: 1, atmId: 1, projectId: 1, frId: 1, siteType: 1, machineType: 1, location: 1, address: 1, state: 1, district: 1, pin: 1, operational: 1, installation: 1, monthlyTxns: 1, 'engineer.name': 1, 'engineer.mobile': 1, 'manager.name': 1, 'manager.mobile': 1, 'manager.email': 1 } as const

myRouter.use((req, _res, next) => {
  if (req.auth!.role !== 'Franchisee') throw forbidden('Self-service endpoints are for franchise users', 'FRANCHISEE_ONLY')
  next()
})

myRouter.get('/franchise', async (req, res) => {
  const f = await Franchise.findOne(await scopeFilter(req, 'frId'), { _id: 0, frId: 1, name: 1, tier: 1, code: 1, state: 1, city: 1, atms: 1, kyc: 1, status: 1, parent: 1, agreementNo: 1, agreementValidTill: 1, reportingManager: 1 }).lean()
  if (!f) throw notFound('Franchise')
  res.json(f)
})
myRouter.get('/sites', validate({ query: paginationQuery }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(Site, { ...(await scopeFilter(req, 'frId')), ...textFilter(q.q, ['siteId', 'atmId', 'location']) }, q, { defaultSort: 'siteId', projection: SELF_SITE_FIELDS as any }))
})
myRouter.get('/sites/:siteId', validate({ params: z.object({ siteId: z.string().max(40) }) }), async (req, res) => {
  const s = await Site.findOne({ siteId: req.valid.params.siteId, ...(await scopeFilter(req, 'frId')) }, SELF_SITE_FIELDS as any).lean()
  if (!s) throw notFound('Site')
  res.json(s)
})
