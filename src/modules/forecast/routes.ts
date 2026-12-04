import { Router, type Request } from 'express'
import { z } from 'zod'
import { validate } from '../../lib/validate.js'
import { blockFranchisee } from '../../middleware/rbac.js'
import { zDate, zPaise, zPosPaise } from '../cbr/shared.js'
import { requireOps } from '../opsperm/middleware.js'
import { ALF_FC_STATUSES, ALF_FC_TYPES, CRA_OPTIONS, FORECAST_KINDS, FORECAST_STATUSES } from './model.js'
import * as svc from './service.js'

const fcBody = z.object({
  kind: z.enum(FORECAST_KINDS), date: zDate, atmId: z.string().trim().min(1).max(40), craFeasibility: z.enum(CRA_OPTIONS).default('CMS'),
  morningBalancePaise: zPaise, dispensedPaise: zPaise, todaysIndentPaise: zPaise.default(0), requiredIndentPaise: zPosPaise, reason: z.string().trim().max(500).optional(),
}).strict()
const fcPatch = fcBody.omit({ kind: true, date: true, atmId: true }).partial().strict()
const fcQuery = z.object({ kind: z.enum(FORECAST_KINDS).optional(), date: zDate.optional(), bank: z.string().max(80).optional(), state: z.string().max(80).optional(), city: z.string().max(80).optional(), atmId: z.string().max(40).optional(), status: z.enum(FORECAST_STATUSES).optional(), frId: z.string().max(40).optional() })
const alfBody = z.object({ atmId: z.string().trim().min(1).max(40), type: z.enum(ALF_FC_TYPES), start: zDate, reversal: zDate, amountPaise: zPosPaise, purpose: z.string().trim().min(1).max(300) }).strict()
const alfQuery = z.object({ status: z.enum(ALF_FC_STATUSES).optional(), atmId: z.string().max(40).optional(), from: zDate.optional(), to: zDate.optional(), frId: z.string().max(40).optional() })
const ids = (key: string) => z.object({ [key]: z.array(z.string().min(1).max(40)).min(1).max(500) })
const own = (req: Request) => ({ frId: req.auth!.franchiseId ?? '__none__' })

/** /forecast — BM / FFM cash forecast (required revised indent) and ALF forecast. */
export const forecastRouter = Router()
forecastRouter.use(blockFranchisee)
forecastRouter.get('/meta', (_req, res) => res.json({ kinds: FORECAST_KINDS, statuses: FORECAST_STATUSES, cra: CRA_OPTIONS, alf: { types: ALF_FC_TYPES, statuses: ALF_FC_STATUSES } }))
forecastRouter.get('/cash', requireOps('Forecasting', 'View'), validate({ query: fcQuery }), async (req, res) => res.json(await svc.listForecasts(req.valid.query, {})))
forecastRouter.get('/cash/suggest', requireOps('Forecasting', 'View'), validate({ query: z.object({ kind: z.enum(FORECAST_KINDS), atmId: z.string().min(1).max(40), date: zDate, morningBalancePaise: z.coerce.number().int().nonnegative().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await svc.suggestIndent(q.kind, q.atmId, q.date, q.morningBalancePaise))
})
forecastRouter.get('/business', requireOps('Forecasting', 'View'), validate({ query: z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional(), funding: z.enum(['Full Funding', 'Self Funding', 'Business Model', 'CRA']).optional(), frId: z.string().max(40).optional() }) }), async (req, res) => res.json(await svc.businessForecast(req.valid.query)))
forecastRouter.post('/cash', requireOps('Forecasting', 'Analyze'), validate({ body: fcBody }), async (req, res) => res.status(201).json(await svc.createForecast(req.valid.body)))
forecastRouter.patch('/cash/:id', requireOps('Forecasting', 'Analyze'), validate({ body: fcPatch }), async (req, res) => res.json(await svc.updateForecast(String(req.params.id), req.valid.body)))
forecastRouter.post('/cash/submit', requireOps('Forecasting', 'Analyze'), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.bulkForecastStatus(req.valid.body.ids, 'Submitted')))
forecastRouter.post('/cash/approve', requireOps('Forecasting', 'Approve'), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.bulkForecastStatus(req.valid.body.ids, 'Approved')))
forecastRouter.post('/cash/reject', requireOps('Forecasting', 'Approve'), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.bulkForecastStatus(req.valid.body.ids, 'Rejected')))

forecastRouter.get('/alf', requireOps('Forecasting', 'View'), validate({ query: alfQuery }), async (req, res) => res.json(await svc.listAlfFc(req.valid.query, {})))
forecastRouter.post('/alf', requireOps('Forecasting', 'Analyze'), validate({ body: alfBody }), async (req, res) => res.status(201).json(await svc.createAlfFc(req.valid.body)))
forecastRouter.patch('/alf/:id', requireOps('Forecasting', 'Analyze'), validate({ body: alfBody.partial().strict() }), async (req, res) => res.json(await svc.updateAlfFc(String(req.params.id), req.valid.body)))
forecastRouter.delete('/alf/:id', requireOps('Forecasting', 'Analyze'), async (req, res) => res.json(await svc.deleteAlfFc(String(req.params.id))))
forecastRouter.post('/alf/submit', requireOps('Forecasting', 'Analyze'), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.alfFcStatus(req.valid.body.ids, 'Submitted')))
forecastRouter.post('/alf/approve', requireOps('Forecasting', 'Approve'), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.alfFcStatus(req.valid.body.ids, 'Approved')))
forecastRouter.post('/alf/reject', requireOps('Forecasting', 'Approve'), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.alfFcStatus(req.valid.body.ids, 'Rejected')))
forecastRouter.post('/alf/reverse', requireOps('Forecasting', 'Approve'), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.alfFcStatus(req.valid.body.ids, 'Reversed')))

/** /my/forecast — franchise: view own forecasts. */
export const forecastSelfRouter = Router()
forecastSelfRouter.get('/cash', requireOps('Forecasting', 'View Own'), validate({ query: fcQuery }), async (req, res) => res.json(await svc.listForecasts(req.valid.query, own(req))))
forecastSelfRouter.get('/alf', requireOps('Forecasting', 'View Own'), validate({ query: alfQuery }), async (req, res) => res.json(await svc.listAlfFc(req.valid.query, own(req))))
