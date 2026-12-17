import { Router } from 'express'
import { z } from 'zod'
import { notFound } from '../../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../../lib/pagination.js'
import { validate } from '../../../lib/validate.js'
import { zMaster } from '../../../lib/masters.js'
import { TEAM_LEADERS } from '../../../seed/frontendData.js'
import { canApprove, canCreate, canEdit, canView, zDate, zMonth } from '../common.js'
import { BENEFICIARY_TYPES, BeneficiaryAccount, TlRule, TlShare } from './model.js'
import * as svc from './service.js'

const note = z.object({ note: z.string().trim().max(500).optional() })
const reason = z.object({ reason: z.string().trim().min(3).max(500) })

// ── beneficiaries ──
export const beneficiariesRouter = Router()
const benBody = z.object({
  beneficiaryType: z.enum(BENEFICIARY_TYPES),
  beneficiaryId: z.string().trim().min(2).max(40),
  name: z.string().trim().min(2).max(120).optional(),
  atmId: z.string().trim().min(3).max(20).optional(),
  siteId: z.string().trim().min(3).max(40).optional(),
  pan: z.string().trim().toUpperCase().regex(svc.PAN_RE, 'PAN format AAAAA9999A'),
  bank: z.string().trim().min(2).max(80),
  holder: z.string().trim().min(2).max(120),
  accountNo: z.string().trim().regex(svc.ACC_RE, 'Account number: 9-18 digits'),
  ifsc: z.string().trim().toUpperCase().regex(svc.IFSC_RE, 'IFSC: 11 characters (4 letters + 7 letters or digits)'),
  /** Masters: 'bankAccountTypes' (admin-editable). */
  accountType: zMaster('bankAccountTypes'),
  /** Used when no site is given (with a site, the site's model decides). */
  vertical: z.enum(['Franchise Model', 'Business Model']).optional(),
  documentFileId: z.string().optional(),
  effectiveFrom: zDate,
})
beneficiariesRouter.get('/', canView, validate({ query: paginationQuery.extend({ status: z.string().optional(), beneficiaryType: z.enum(BENEFICIARY_TYPES).optional(), beneficiaryId: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(BeneficiaryAccount, { ...pickFilters(q, ['status', 'beneficiaryType', 'beneficiaryId']), ...textFilter(q.q, ['accountId', 'name', 'beneficiaryId', 'accountNo', 'atmId']) }, q))
})
beneficiariesRouter.get('/registered', canView, validate({ query: z.object({ frId: z.string(), atmId: z.string() }) }), async (req, res) => {
  res.json(await svc.registeredAccount(req.valid.query.frId, req.valid.query.atmId.toUpperCase()))
})
beneficiariesRouter.get('/:accountId', canView, async (req, res) => {
  const a = await BeneficiaryAccount.findOne({ accountId: String(req.params.accountId) }).lean()
  if (!a) throw notFound('Beneficiary account')
  res.json(a)
})
beneficiariesRouter.post('/', canCreate, validate({ body: benBody.extend({ draft: z.boolean().optional() }) }), async (req, res) => {
  res.status(201).json(await svc.createBeneficiary(req.valid.body))
})
beneficiariesRouter.patch('/:accountId', canEdit, validate({ body: benBody.partial().strict() }), async (req, res) => {
  res.json(await svc.updateBeneficiaryDraft(String(req.params.accountId), req.valid.body))
})
beneficiariesRouter.post('/:accountId/submit', canEdit, async (req, res) => {
  res.json(await svc.submitBeneficiary(String(req.params.accountId)))
})
beneficiariesRouter.post('/:accountId/approve', canApprove, validate({ body: note.extend({ kycVerified: z.boolean().default(true) }) }), async (req, res) => {
  res.json(await svc.decideBeneficiary(String(req.params.accountId), true, req.valid.body))
})
beneficiariesRouter.post('/:accountId/reject', canApprove, validate({ body: reason }), async (req, res) => {
  res.json(await svc.decideBeneficiary(String(req.params.accountId), false, { note: req.valid.body.reason }))
})

// ── Team Leader rules + shares ──
export const tlRouter = Router()
const ruleBody = z.object({
  tlId: z.string().regex(/^TL-\d{3}$/),
  siteAtmIds: z.array(z.string().trim().min(3).max(20)).min(1).max(500),
  type: z.enum(['Percentage', 'Fixed']),
  value: z.number().min(0).max(1e11),
  effectiveFrom: zDate,
  effectiveTo: zDate.nullable().optional(),
  reportingMf: z.string().max(120).optional(),
})
tlRouter.get('/team-leaders', canView, (_req, res) => {
  res.json({ items: TEAM_LEADERS.map((t) => ({ id: t.id, name: t.name, mobile: t.mobile, email: t.email })) })
})
tlRouter.get('/rules', canView, validate({ query: paginationQuery.extend({ status: z.enum(['Draft', 'Pending', 'Approved', 'Rejected']).optional(), tlId: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(TlRule, { ...pickFilters(q, ['status', 'tlId']), ...textFilter(q.q, ['ruleId', 'tlName', 'siteAtmIds']) }, q))
})
tlRouter.post('/rules', canCreate, validate({ body: ruleBody.extend({ draft: z.boolean().optional() }) }), async (req, res) => {
  res.status(201).json(await svc.createTlRule(req.valid.body))
})
tlRouter.post('/rules/:ruleId/submit', canEdit, async (req, res) => {
  res.json(await svc.submitTlRule(String(req.params.ruleId)))
})
tlRouter.patch('/rules/:ruleId', canEdit, validate({ body: ruleBody.partial() }), async (req, res) => {
  res.json(await svc.updateTlRule(String(req.params.ruleId), req.valid.body))
})
tlRouter.post('/rules/:ruleId/approve', canApprove, validate({ body: note }), async (req, res) => {
  res.json(await svc.decideTlRule(String(req.params.ruleId), true, req.valid.body.note))
})
tlRouter.post('/rules/:ruleId/reject', canApprove, validate({ body: reason }), async (req, res) => {
  res.json(await svc.decideTlRule(String(req.params.ruleId), false, req.valid.body.reason))
})
tlRouter.get('/calculation', canView, validate({ query: z.object({ month: zMonth, batchId: z.string().optional() }) }), async (req, res) => {
  res.json(await svc.previewTl(req.valid.query.month, req.valid.query.batchId))
})
tlRouter.post('/calculation', canCreate, validate({ body: z.object({ month: zMonth, batchId: z.string().optional() }) }), async (req, res) => {
  res.json(await svc.calculateTl(req.valid.body.month, req.valid.body.batchId))
})
tlRouter.get('/shares', canView, validate({ query: paginationQuery.extend({ month: zMonth.optional(), approval: z.enum(['Pending', 'Approved', 'Rejected']).optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(TlShare, { ...pickFilters(q, ['month', 'approval']), ...textFilter(q.q, ['shareId', 'tlName', 'tlId']) }, q))
})
tlRouter.post('/shares/:shareId/approve', canApprove, validate({ body: note }), async (req, res) => {
  res.json(await svc.decideTlShare(String(req.params.shareId), true, req.valid.body.note))
})
tlRouter.post('/shares/:shareId/reject', canApprove, validate({ body: reason }), async (req, res) => {
  res.json(await svc.decideTlShare(String(req.params.shareId), false, req.valid.body.reason))
})
tlRouter.post('/shares/:shareId/payment', canEdit, validate({ body: z.object({ payment: z.enum(['Pending', 'Paid', 'Hold']), utr: z.string().regex(/^[A-Z0-9]{10,22}$/).optional(), note: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(await svc.setTlPayment(String(req.params.shareId), req.valid.body.payment, req.valid.body.utr, req.valid.body.note))
})
