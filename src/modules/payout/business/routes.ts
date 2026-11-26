import { Router } from 'express'
import { z } from 'zod'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../../lib/pagination.js'
import { validate } from '../../../lib/validate.js'
import { canApprove, canCreate, canEdit, canView, zDate, zMonth, zPaise } from '../common.js'
import { BmExpense, BmPayout, BmSite, EXPENSE_HEADS, SiteCategory } from './model.js'
import * as svc from './service.js'

const note = z.object({ note: z.string().trim().max(500).optional() })
const reason = z.object({ reason: z.string().trim().min(3).max(500) })
const atm = z.string().trim().min(3).max(20)

export const businessRouter = Router()

// categories (both verticals)
const catBody = z.object({
  code: z.string().regex(/^(BMC|FRC)-\d{2,4}$/).optional(),
  vertical: z.enum(['Franchise Model', 'Business Model']),
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).default(''),
  businessModel: z.string().trim().max(80).optional(),
  applicablePayout: z.boolean().optional(),
  expenseRules: z.array(z.enum(EXPENSE_HEADS)).default([]),
  partnerShareRule: z.string().max(300).optional(),
  effectiveFrom: zDate,
  status: z.enum(['Active', 'Inactive']).optional(),
})
businessRouter.get('/categories', canView, validate({ query: z.object({ vertical: z.enum(['Franchise Model', 'Business Model']).optional() }) }), async (req, res) => {
  res.json({ items: await SiteCategory.find(pickFilters(req.valid.query, ['vertical'])).sort({ code: 1 }).lean() })
})
businessRouter.post('/categories', canCreate, validate({ body: catBody }), async (req, res) => {
  res.status(201).json(await svc.createCategory(req.valid.body))
})
businessRouter.patch('/categories/:code', canEdit, validate({ body: catBody.omit({ code: true, vertical: true }).partial() }), async (req, res) => {
  res.json(await svc.updateCategory(String(req.params.code), req.valid.body))
})

// BM sites
businessRouter.get('/sites', canView, validate({ query: paginationQuery.extend({ approval: z.enum(['Pending', 'Approved', 'Rejected']).optional(), status: z.enum(['Active', 'Inactive']).optional(), category: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(BmSite, { ...pickFilters(q, ['approval', 'status', 'category']), ...textFilter(q.q, ['code', 'atmId', 'siteId', 'mfName', 'superMfName', 'city']) }, q, { defaultSort: 'code' }))
})
businessRouter.post('/sites', canCreate, validate({ body: z.object({ atmId: atm, category: z.string(), mfId: z.string().optional(), superMfId: z.string().optional(), effectiveFrom: zDate, effectiveTo: zDate.nullable().optional(), agreementFileId: z.string().optional() }) }), async (req, res) => {
  res.status(201).json(await svc.createBmSite(req.valid.body))
})
businessRouter.post('/sites/:code/approve', canApprove, validate({ body: note }), async (req, res) => {
  res.json(await svc.decideBmSite(String(req.params.code), true, req.valid.body.note))
})
businessRouter.post('/sites/:code/reject', canApprove, validate({ body: reason }), async (req, res) => {
  res.json(await svc.decideBmSite(String(req.params.code), false, req.valid.body.reason))
})
businessRouter.patch('/sites/:code', canEdit, validate({ body: z.object({ category: z.string().optional(), mfId: z.string().nullable().optional(), superMfId: z.string().nullable().optional(), effectiveFrom: zDate.optional(), effectiveTo: zDate.nullable().optional(), agreementFileId: z.string().optional() }).merge(reason).strict() }), async (req, res) => {
  const { reason: why, ...changes } = req.valid.body
  res.json(await svc.proposeBmSiteChange(String(req.params.code), changes, why))
})
businessRouter.post('/sites/:code/changes/approve', canApprove, validate({ body: note }), async (req, res) => {
  res.json(await svc.decideBmSiteChange(String(req.params.code), true, req.valid.body.note))
})
businessRouter.post('/sites/:code/changes/reject', canApprove, validate({ body: reason }), async (req, res) => {
  res.json(await svc.decideBmSiteChange(String(req.params.code), false, req.valid.body.reason))
})
businessRouter.post('/sites/:code/status', canEdit, validate({ body: reason.extend({ status: z.enum(['Active', 'Inactive']) }) }), async (req, res) => {
  res.json(await svc.setBmSiteStatus(String(req.params.code), req.valid.body.status, req.valid.body.reason))
})

// received BM payouts
businessRouter.get('/payouts', canView, validate({ query: paginationQuery.extend({ month: zMonth.optional(), atmId: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(BmPayout, { ...pickFilters(q, ['month']), ...(q.atmId ? { atmId: q.atmId.toUpperCase() } : {}) }, q, { defaultSort: '-month' }))
})
businessRouter.put('/payouts', canCreate, validate({ body: z.object({ month: zMonth, atmId: atm, gross: zPaise, rentDeductedAtSource: zPaise.default(0), otherSourceDeductions: zPaise.default(0), reference: z.string().trim().min(1).max(80), date: zDate, documentFileId: z.string().optional() }) }), async (req, res) => {
  res.json(await svc.recordBmPayout(req.valid.body))
})

// site expenses with bills
businessRouter.get('/expenses', canView, validate({ query: paginationQuery.extend({ month: zMonth.optional(), atmId: z.string().optional(), head: z.enum(EXPENSE_HEADS).optional(), status: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(BmExpense, { ...pickFilters(q, ['month', 'head', 'status']), ...(q.atmId ? { atmId: q.atmId.toUpperCase() } : {}), ...textFilter(q.q, ['expenseId', 'vendor', 'invoiceNo']) }, q, { defaultSort: '-createdAt' }))
})
businessRouter.post('/expenses', canCreate, validate({ body: z.object({ month: zMonth, atmId: atm, head: z.enum(EXPENSE_HEADS), amount: zPaise, billDate: zDate, dueDate: zDate.optional(), vendor: z.string().max(120).optional(), invoiceNo: z.string().max(60).optional(), billFileId: z.string().optional(), remarks: z.string().max(300).optional() }) }), async (req, res) => {
  res.status(201).json(await svc.createExpense(req.valid.body))
})
businessRouter.post('/expenses/:expenseId/approve', canApprove, validate({ body: note }), async (req, res) => {
  res.json(await svc.decideExpense(String(req.params.expenseId), true, req.valid.body.note))
})
businessRouter.post('/expenses/:expenseId/reject', canApprove, validate({ body: reason }), async (req, res) => {
  res.json(await svc.decideExpense(String(req.params.expenseId), false, req.valid.body.reason))
})
businessRouter.post('/expenses/:expenseId/payments', canEdit, validate({ body: z.object({ amount: zPaise, paymentDate: zDate, paymentMode: z.enum(['Bank Transfer', 'NEFT', 'RTGS', 'IMPS', 'UPI', 'Cheque', 'Cash']), note: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(await svc.payExpense(String(req.params.expenseId), req.valid.body))
})

// P&L
businessRouter.get('/pnl', canView, validate({ query: z.object({ month: zMonth, atmId: z.string().optional() }) }), async (req, res) => {
  res.json(await svc.pnlForMonth(req.valid.query.month, req.valid.query.atmId))
})
