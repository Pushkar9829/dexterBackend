import { Router, type Request } from 'express'
import { z } from 'zod'
import { badRequest, notFound } from '../../lib/errors.js'
import { masterOptions, masterValues, zMaster } from '../../lib/masters.js'
import { validate } from '../../lib/validate.js'
import { blockFranchisee } from '../../middleware/rbac.js'
import { zDate, zPaise, zPosPaise } from '../cbr/shared.js'
import { opsLegacyAny, requireOps } from '../opsperm/middleware.js'
import { requireAppAccess } from '../access/enforce.js'
import { chainGuard } from '../access/chains.js'
import { Site } from '../sites/model.js'
import { ALF_EMAIL_STATUSES, ALF_FC_STATUSES, ALF_FC_TYPES, CashForecast, FORECAST_KINDS, FORECAST_STATUSES } from './model.js'
import * as svc from './service.js'

const fcBody = z.object({
  kind: z.enum(FORECAST_KINDS), date: zDate, atmId: z.string().trim().min(1).max(40), craFeasibility: zMaster('craAgencies', 120).default('CMS'), // master 'craAgencies' (seeded with CRA_OPTIONS codes); checked in the service
  morningBalancePaise: zPaise, dispensedPaise: zPaise, todaysIndentPaise: zPaise.default(0), requiredIndentPaise: zPosPaise, reason: z.string().trim().max(500).optional(),
}).strict()
const fcPatch = fcBody.omit({ kind: true, date: true, atmId: true }).partial().strict()
const fcQuery = z.object({ kind: z.enum(FORECAST_KINDS).optional(), date: zDate.optional(), bank: z.string().max(80).optional(), state: z.string().max(80).optional(), city: z.string().max(80).optional(), atmId: z.string().max(40).optional(), status: z.enum(FORECAST_STATUSES).optional(), frId: z.string().max(40).optional() })
// UAT 16.12.2026 (ALF Forecast): ALF Type Monthly / Weekend (Weekly kept for older clients), Requested To HPY / Bank,
// issued / received fund. The new fields are optional so older clients and records stay valid.
const alfBody = z.object({
  atmId: z.string().trim().min(1).max(40), type: z.enum(ALF_FC_TYPES), start: zDate, reversal: zDate, amountPaise: zPosPaise, purpose: z.string().trim().min(1).max(300),
  requestedTo: zMaster('alfRequestedTo', 40).optional(), issuedFundPaise: zPaise.optional(), receivedFundPaise: zPaise.optional(),
}).strict()
const alfQuery = z.object({ status: z.enum(ALF_FC_STATUSES).optional(), atmId: z.string().max(40).optional(), from: zDate.optional(), to: zDate.optional(), frId: z.string().max(40).optional() })
const alfSheetQuery = alfQuery.extend({ legacy: z.enum(['true', 'false']).transform((v) => v === 'true').optional() })
const alfIdParam = z.object({ id: z.string().min(3).max(40) })
const ids = (key: string) => z.object({ [key]: z.array(z.string().min(1).max(40)).min(1).max(500) })
const own = (req: Request) => ({ frId: req.auth!.franchiseId ?? '__none__' })

/** /forecast — BM / FFM cash forecast (required revised indent) and ALF forecast. */
export const forecastRouter = Router()
forecastRouter.use(blockFranchisee)
forecastRouter.get('/meta', async (_req, res) =>
  res.json({ kinds: FORECAST_KINDS, statuses: FORECAST_STATUSES, cra: await masterValues('craAgencies'), craOptions: (await masterOptions('craAgencies')).filter((o) => o.active).map((o) => ({ value: o.value, label: o.label })), alf: { types: ALF_FC_TYPES, statuses: ALF_FC_STATUSES, requestedTo: await masterValues('alfRequestedTo'), emailStatuses: ALF_EMAIL_STATUSES } }),
)
forecastRouter.get('/cash', requireOps('Forecasting', 'View'), validate({ query: fcQuery }), async (req, res) => res.json(await svc.listForecasts(req.valid.query, {})))
forecastRouter.get('/cash/suggest', requireOps('Forecasting', 'View'), validate({ query: z.object({ kind: z.enum(FORECAST_KINDS), atmId: z.string().min(1).max(40), date: zDate, morningBalancePaise: z.coerce.number().int().nonnegative().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await svc.suggestIndent(q.kind, q.atmId, q.date, q.morningBalancePaise))
})
forecastRouter.get('/business', requireOps('Forecasting', 'View'), validate({ query: z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional(), funding: z.enum(['Full Funding', 'Self Funding', 'Business Model', 'CRA']).optional(), frId: z.string().max(40).optional() }) }), async (req, res) => res.json(await svc.businessForecast(req.valid.query)))
forecastRouter.post('/cash', requireOps('Forecasting', 'Analyze'), validate({ body: fcBody }), async (req, res) => res.status(201).json(await svc.createForecast(req.valid.body)))
forecastRouter.patch('/cash/:id', requireOps('Forecasting', 'Analyze'), validate({ body: fcPatch }), async (req, res) => res.json(await svc.updateForecast(String(req.params.id), req.valid.body)))
forecastRouter.post('/cash/submit', requireOps('Forecasting', 'Analyze'), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.bulkForecastStatus(req.valid.body.ids, 'Submitted')))
forecastRouter.post('/cash/approve', chainGuard('ops.forecasting.cash', 'Approve', requireOps('Forecasting', 'Approve')), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.bulkForecastStatus(req.valid.body.ids, 'Approved')))
forecastRouter.post('/cash/reject', chainGuard('ops.forecasting.cash', 'Approve', requireOps('Forecasting', 'Approve')), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.bulkForecastStatus(req.valid.body.ids, 'Rejected')))

forecastRouter.get('/alf', requireOps('Forecasting', 'View'), validate({ query: alfQuery }), async (req, res) => res.json(await svc.listAlfFc(req.valid.query, {})))
/** UAT 16.12.2026 merged ALF Forecast list (ALF forecasts + older SF cash forecasts with the new fields blank). */
forecastRouter.get('/alf/sheet', requireOps('Forecasting', 'View'), validate({ query: alfSheetQuery }), async (req, res) => res.json(await svc.alfSheet(req.valid.query, {})))
/** ATM ID → FR name / mobile from the Site Master (form auto-fill). */
forecastRouter.get('/alf/site-info', requireOps('Forecasting', 'View'), validate({ query: z.object({ atmId: z.string().trim().min(1).max(40) }) }), async (req, res) => res.json(await svc.alfSiteInfo(req.valid.query.atmId)))
forecastRouter.get('/alf/:id', requireOps('Forecasting', 'View'), validate({ params: alfIdParam }), async (req, res) => res.json(await svc.getAlfFc(req.valid.params.id)))
/** Save → View → Submit → Email: submit one record (emails on submit) / re-send a failed email. */
forecastRouter.post('/alf/:id/submit', requireOps('Forecasting', 'Analyze'), validate({ params: alfIdParam }), async (req, res) => res.json(await svc.submitAlfFcOne(req.valid.params.id)))
forecastRouter.post('/alf/:id/email', requireOps('Forecasting', 'Analyze'), validate({ params: alfIdParam }), async (req, res) => res.json(await svc.resendAlfFcEmail(req.valid.params.id)))
forecastRouter.post('/alf', requireOps('Forecasting', 'Analyze'), validate({ body: alfBody }), async (req, res) => res.status(201).json(await svc.createAlfFc(req.valid.body)))
forecastRouter.patch('/alf/:id', requireOps('Forecasting', 'Analyze'), validate({ body: alfBody.partial().strict() }), async (req, res) => res.json(await svc.updateAlfFc(String(req.params.id), req.valid.body)))
forecastRouter.delete('/alf/:id', requireOps('Forecasting', 'Analyze'), async (req, res) => res.json(await svc.deleteAlfFc(String(req.params.id))))
forecastRouter.post('/alf/submit', requireOps('Forecasting', 'Analyze'), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.alfFcStatus(req.valid.body.ids, 'Submitted')))
forecastRouter.post('/alf/approve', chainGuard('ops.forecasting.alf', 'Approve', requireOps('Forecasting', 'Approve')), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.alfFcStatus(req.valid.body.ids, 'Approved')))
forecastRouter.post('/alf/reject', chainGuard('ops.forecasting.alf', 'Approve', requireOps('Forecasting', 'Approve')), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.alfFcStatus(req.valid.body.ids, 'Rejected')))
forecastRouter.post('/alf/reverse', chainGuard('ops.forecasting.alf', 'Approve', requireOps('Forecasting', 'Approve')), validate({ body: ids('ids') }), async (req, res) => res.json(await svc.alfFcStatus(req.valid.body.ids, 'Reversed')))

/** /my/forecast — franchise: view own forecasts. */
export const forecastSelfRouter = Router()
forecastSelfRouter.get('/cash', requireOps('Forecasting', 'View Own'), validate({ query: fcQuery }), async (req, res) => res.json(await svc.listForecasts(req.valid.query, own(req))))
forecastSelfRouter.get('/alf', requireOps('Forecasting', 'View Own'), validate({ query: alfQuery }), async (req, res) => res.json(await svc.listAlfFc(req.valid.query, own(req))))

/**
 * Client UAT process sheet 14.12.2026 ("SF Cash Forecast — Mobile App + CRM Executive"): the franchise enters the
 * daily cash forecast of its own Self Funding ATMs in the app. Saved to the same cash_forecasts record the CRM page
 * (/operations/sf-cash-forecast) shows, kind forced to SF; Finance / Admin still approve (maker-checker unchanged).
 * Franchise users need Forecasting Create or View Own (same rule as the franchise TXN entry).
 * RBAC: the writes check the key · action the app shows the button on (ops.forecasting · Create) through the flag —
 * legacy / shadow = today's rule (matrix Create or View Own), new = the Super Admin's grant of ops.forecasting · Create.
 */
const FR_FC = requireOps('Forecasting', 'Create', 'View Own')
const FR_FC_WRITE = requireAppAccess('ops.forecasting', 'Create', (req) => opsLegacyAny(req.auth!, 'Forecasting', 'Create', 'View Own'), {
  message: 'Your Operations role cannot create / view own in Forecasting.', code: 'OPS_FORBIDDEN', details: { module: 'Forecasting', actions: ['Create', 'View Own'] },
})
const myFcBody = fcBody.omit({ kind: true }).extend({ submit: z.boolean().optional() }).strict()
const myFcPatch = fcPatch.extend({ submit: z.boolean().optional() }).strict()
async function ownSfSite(req: Request, atmId: string) {
  const site = await Site.findOne({ atmId: atmId.trim().toUpperCase() }, { atmId: 1, frId: 1, siteType: 1 }).lean()
  // another franchise's ATM reads as unknown (no existence leak)
  if (!site || site.frId !== own(req).frId) throw badRequest(`${atmId} is not one of your ATMs`, undefined, 'NOT_YOUR_SITE')
  if (site.siteType !== 'SF') throw badRequest(`${site.atmId} is not a Self Funding site — the forecast from the app is for Self Funding ATMs`, undefined, 'NOT_ELIGIBLE')
  return site
}
forecastSelfRouter.get('/cash/suggest', FR_FC, validate({ query: z.object({ atmId: z.string().min(1).max(40), date: zDate, morningBalancePaise: z.coerce.number().int().nonnegative().optional() }) }), async (req, res) => {
  const q = req.valid.query
  const site = await ownSfSite(req, q.atmId)
  res.json(await svc.suggestIndent('SF', site.atmId, q.date, q.morningBalancePaise))
})
forecastSelfRouter.post('/cash', FR_FC_WRITE, validate({ body: myFcBody }), async (req, res) => {
  const { submit, ...b } = req.valid.body
  await ownSfSite(req, b.atmId)
  const doc = await svc.createForecast({ ...b, kind: 'SF' })
  if (!submit) return res.status(201).json(doc)
  await svc.bulkForecastStatus([doc.forecastId], 'Submitted')
  res.status(201).json(await CashForecast.findOne({ forecastId: doc.forecastId }).lean())
})
/** Fix a Draft / Rejected forecast of an own SF ATM (Submitted / Approved stay locked, as on the web). */
forecastSelfRouter.patch('/cash/:id', FR_FC_WRITE, validate({ body: myFcPatch }), async (req, res) => {
  const id = String(req.params.id)
  const cur = await CashForecast.findOne({ forecastId: id }, { frId: 1, kind: 1 }).lean()
  if (!cur || cur.frId !== own(req).frId || cur.kind !== 'SF') throw notFound('Forecast')
  const { submit, ...patch } = req.valid.body
  const doc = await svc.updateForecast(id, patch)
  if (!submit) return res.json(doc)
  await svc.bulkForecastStatus([id], 'Submitted')
  res.json(await CashForecast.findOne({ forecastId: id }).lean())
})
