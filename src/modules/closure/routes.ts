// Site Closure & FNF Settlement — /api/v1/site-closures (client spec 14.11.2026).
// Rights: Project / Franchise teams initiate + update + return cheques (Franchise Edit); Finance calculates the FNF and
// records the payment (Finance Edit); Admin / Super Admin give the Final Approval (never the maker).
import { limitedTo, moduleRight, requireAccess } from '../access/enforce.js'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import type { Action, AppModule } from '../../config/constants.js'
import { forbidden, unauthorized } from '../../lib/errors.js'
import { paginate, paginationQuery } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { DAK_DEPARTMENTS, PAID_BY_KINDS } from '../courier/model.js'
import { sendCsv } from '../opsintel/shared.js'
import { zDate, zPaise } from '../payout/common.js'
import { zMaster } from '../../lib/masters.js'
import { CHECKLIST_ITEMS, CLOSURE_STATUSES, DEDUCTION_HEADS, FNF_PAYMENT_MODES, OUTSTANDING_HEADS, RETURN_STATUSES, SiteClosure, type ChecklistKey } from './model.js'
import * as svc from './service.js'

import { chainGuard, chainSignoff, pendingBody } from '../access/chains.js'

export const closureRouter = Router()

/** Any one of the module rights (OR). */
function anyRight(...pairs: [AppModule, Action][]) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = req.auth
    if (!a) throw unauthorized()
    for (const [m, act] of pairs) if (await moduleRight(a, m, act)) return next()
    throw forbidden(`Your role (${a.role}) cannot use Site Closure here.`, 'FORBIDDEN', { needs: pairs })
  }
}
const VIEW = anyRight(['Franchise', 'View'], ['Finance', 'View'])
const EXPORT = anyRight(['Franchise', 'Export'], ['Finance', 'Export'])
const PROJECT = anyRight(['Franchise', 'Edit'])
const FINANCE = anyRight(['Finance', 'Edit'])
const EITHER = anyRight(['Franchise', 'Edit'], ['Finance', 'Edit'])
const APPROVER = requireAccess('projects.site-closure', 'Approve', limitedTo(['Super Admin', 'Admin']))
const CH = 'projects.site-closure.fnf'
const id = (req: Request) => String(req.params.closureId)
const rs = (p?: number | null) => (p == null ? '' : (p / 100).toFixed(2))

closureRouter.get('/meta', VIEW, async (_req, res) => {
  res.json(await svc.closureMeta())
})
closureRouter.get('/summary', VIEW, async (_req, res) => {
  res.json(await svc.closureCounts())
})
closureRouter.get('/site-lookup', VIEW, validate({ query: z.object({ ref: z.string().trim().min(2).max(40) }) }), async (req, res) => {
  res.json(await svc.sitePreview(req.valid.query.ref))
})

const listQuery = paginationQuery.extend({ tab: z.enum(['under', 'fnf', 'all']).optional(), status: z.enum(CLOSURE_STATUSES).optional(), frId: z.string().max(30).optional(), from: zIsoDate.optional(), to: zIsoDate.optional() })
closureRouter.get('/', VIEW, validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query
  const page = await paginate(SiteClosure, svc.listFilter(q), q, { defaultSort: '-createdAt', projection: { _id: 0, timeline: 0 } })
  res.json({ ...page, items: page.items.map((c) => ({ ...c, pending: svc.blockers(c) })) })
})
closureRouter.get('/export.csv', EXPORT, validate({ query: listQuery.omit({ page: true, limit: true, sort: true }) }), async (req, res) => {
  const q = req.valid.query
  const rows = await SiteClosure.find(svc.listFilter(q), { _id: 0 }).sort('-createdAt').limit(20_000).lean()
  if (q.tab === 'fnf')
    return void sendCsv(res, 'fnf-closure-sites', [
      { key: 'closureId', label: 'Closure ID' }, { key: 'siteId', label: 'Site ID' }, { key: 'atmId', label: 'ATM ID' }, { key: 'franchiseName', label: 'Franchise' }, { key: 'status', label: 'Status' },
      { key: 'sd', label: 'SD (INR)' }, { key: 'out', label: 'Outstanding (INR)' }, { key: 'ded', label: 'Deductions (INR)' }, { key: 'net', label: 'Net FNF (INR)' }, { key: 'direction', label: 'Direction' },
      { key: 'payDate', label: 'Payment date' }, { key: 'payAmt', label: 'Paid (INR)' }, { key: 'utr', label: 'UTR' }, { key: 'mode', label: 'Mode' }, { key: 'approval', label: 'Final approval' },
    ], rows.map((c) => ({ ...c, sd: rs(c.fnf?.sdNetPaise), out: rs(c.fnf?.outstandingPaise), ded: rs(c.fnf?.deductionsPaise), net: rs(c.fnf?.netPaise), direction: c.fnf?.direction ?? '', payDate: c.payment?.date ?? '', payAmt: rs(c.payment?.amountPaise), utr: c.payment?.utr ?? '', mode: c.payment?.mode ?? '', approval: c.approval?.status ?? '' })))
  sendCsv(res, 'under-closure-sites', [
    { key: 'closureId', label: 'Closure ID' }, { key: 'siteId', label: 'Site ID' }, { key: 'atmId', label: 'ATM ID' }, { key: 'frId', label: 'FR ID' }, { key: 'franchiseName', label: 'Franchise' }, { key: 'state', label: 'State' },
    { key: 'reason', label: 'Closure reason' }, { key: 'closureDate', label: 'Closure date' }, { key: 'status', label: 'Status' }, { key: 'checks', label: 'Formalities done' }, { key: 'returns', label: 'Cheques returned' }, { key: 'createdByName', label: 'Initiated by' },
  ], rows.map((c) => ({ ...c, checks: `${c.checklist.filter((i) => i.done).length}/${c.checklist.length}`, returns: c.chequeReturns.length })))
})

// Tab 2 — every returned cheque across closures (registered before /:closureId)
const returnsQuery = paginationQuery.extend({ status: z.enum(RETURN_STATUSES).optional(), frId: z.string().max(30).optional() })
closureRouter.get('/cheque-returns', VIEW, validate({ query: returnsQuery }), async (req, res) => {
  const q = req.valid.query
  const all = await svc.chequeReturnRows(q)
  res.json({ items: all.slice((q.page - 1) * q.limit, q.page * q.limit), page: q.page, limit: q.limit, total: all.length, pages: Math.max(1, Math.ceil(all.length / q.limit)) })
})
closureRouter.get('/cheque-returns/export.csv', EXPORT, validate({ query: returnsQuery.omit({ page: true, limit: true, sort: true }) }), async (req, res) => {
  sendCsv(res, 'fr-return-cheques', [
    { key: 'closureId', label: 'Closure ID' }, { key: 'siteId', label: 'Site ID' }, { key: 'atmId', label: 'ATM ID' }, { key: 'franchiseName', label: 'Franchise' }, { key: 'chequeRecordId', label: 'Cheque record' },
    { key: 'chequeNumber', label: 'Cheque no.' }, { key: 'bankName', label: 'Bank' }, { key: 'dakId', label: 'Dispatch ID' }, { key: 'courier', label: 'Courier' }, { key: 'awb', label: 'Tracking no.' },
    { key: 'dispatchDate', label: 'Dak sent on' }, { key: 'sentBy', label: 'Sent by' }, { key: 'sentByCode', label: 'Employee code' }, { key: 'status', label: 'Status' }, { key: 'deliveredOn', label: 'Received by FR on' },
  ], await svc.chequeReturnRows(req.valid.query))
})
closureRouter.get('/history/:ref', VIEW, async (req, res) => {
  res.json(await svc.closureHistory(String(req.params.ref)))
})

closureRouter.post('/', PROJECT, validate({ body: z.object({ ref: z.string().trim().min(2).max(40), reason: zMaster('closureReasons'), reasonDetail: z.string().trim().max(500).optional(), closureDate: zDate, remarks: z.string().trim().max(1000).optional() }) }), async (req, res) => {
  res.status(201).json(await svc.initiateClosure(req.valid.body))
})
closureRouter.get('/:closureId', VIEW, async (req, res) => {
  const c = await SiteClosure.findOne({ closureId: id(req) }, { _id: 0 }).lean()
  if (!c) return void res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Site closure not found' } })
  res.json({ ...c, pending: svc.blockers(c) })
})
closureRouter.patch('/:closureId', PROJECT, validate({ body: z.object({ reason: zMaster('closureReasons').optional(), reasonDetail: z.string().trim().max(500).optional(), closureDate: zDate.optional(), remarks: z.string().trim().max(1000).optional() }).strict() }), async (req, res) => {
  res.json(await svc.updateClosure(id(req), req.valid.body))
})
const checkKeys = CHECKLIST_ITEMS.map((c) => c.key) as [ChecklistKey, ...ChecklistKey[]]
closureRouter.post('/:closureId/checklist', PROJECT, validate({ body: z.object({ key: z.enum(checkKeys), done: z.boolean(), remark: z.string().trim().max(300).optional() }) }), async (req, res) => {
  const b = req.valid.body
  res.json(await svc.setChecklist(id(req), b.key, b.done, b.remark))
})
closureRouter.post('/:closureId/cancel', PROJECT, validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.cancelClosure(id(req), req.valid.body.reason))
})

// ── Tab 2: cheque return → ONE linked outward dak ──
closureRouter.get('/:closureId/cheques', VIEW, async (req, res) => {
  res.json(await svc.chequesFor(id(req)))
})
closureRouter.post(
  '/:closureId/return-cheques',
  PROJECT,
  validate({
    body: z.object({
      cheques: z.array(z.object({ chequeRecordId: z.string().min(3).max(30), sn: z.number().int().min(1) })).min(1).max(50),
      addressId: z.string().max(20).optional(),
      dispatchDate: zDate,
      courierCompany: z.string().trim().min(2).max(80),
      awb: z.string().trim().max(40).default(''),
      chargesPaise: zPaise.default(0),
      paidBy: z.object({ kind: z.enum(PAID_BY_KINDS), name: z.string().trim().min(2).max(120) }).default({ kind: 'Company', name: 'Dexter India' }),
      paymentProofFileId: z.string().max(40).optional(),
      department: z.enum(DAK_DEPARTMENTS).default('Projects'),
      branch: z.string().trim().max(80).default(''),
      handledBy: z.string().trim().max(80).default(''),
      handledByCode: z.string().trim().max(40).default(''),
      remarks: z.string().trim().max(500).default(''),
    }),
  }),
  async (req, res) => {
    res.status(201).json(await svc.returnCheques(id(req), req.valid.body))
  },
)
closureRouter.post('/:closureId/no-cheques', PROJECT, validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.markNoCheques(id(req), req.valid.body.reason))
})

// ── Tab 3: FNF ──
closureRouter.get('/:closureId/fnf', VIEW, async (req, res) => {
  res.json(await svc.fnfPreview(id(req)))
})
const line = (heads: readonly [string, ...string[]]) => z.object({ head: z.enum(heads), amountPaise: zPaise.refine((n) => n > 0, 'Amount must be greater than 0'), ref: z.string().trim().max(60).optional(), remark: z.string().trim().max(300).optional() })
closureRouter.post('/:closureId/fnf', FINANCE, validate({ body: z.object({ outstanding: z.array(line(OUTSTANDING_HEADS)).max(30).default([]), deductions: z.array(line(DEDUCTION_HEADS)).max(30).default([]), remark: z.string().trim().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.saveFnf(id(req), req.valid.body))
})
closureRouter.post('/:closureId/payment', FINANCE, validate({ body: z.object({ date: zDate, amountPaise: zPaise, utr: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{6,22}$/, 'UTR: 6-22 letters / digits').optional(), mode: z.enum(FNF_PAYMENT_MODES), proofFileId: z.string().max(40).optional(), remark: z.string().trim().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.recordPayment(id(req), req.valid.body))
})

// ── Final Approval (maker-checker) ──
closureRouter.post('/:closureId/request-approval', EITHER, validate({ body: z.object({ note: z.string().trim().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.requestApproval(id(req), req.valid.body.note))
})
closureRouter.post('/:closureId/approval', chainGuard(CH, 'Approve', APPROVER), validate({ body: z.object({ decision: z.enum(['Approve', 'Reject']), remark: z.string().trim().max(500).optional() }) }), async (req, res) => {
  // RBAC phase 5: extra sign-offs / thresholds of the chain (new engine only) before the final approval runs
  const c = req.valid.body.decision === 'Approve' ? await SiteClosure.findOne({ closureId: id(req) }).lean() : null
  if (c?.approval?.status === 'Pending') {
    const so = await chainSignoff(req.auth, CH, 'Approve', { id: c.closureId, amountPaise: c.fnf?.netPaise ?? null, actors: [c.createdBy, c.fnf?.calculatedBy, c.payment?.by, c.approval.requestedBy], round: String(c.approval.requestedAt ? new Date(c.approval.requestedAt).getTime() : '') })
    if (!so.proceed) return void res.status(202).json(pendingBody(so))
  }
  res.json(await svc.decideApproval(id(req), req.valid.body.decision === 'Approve', req.valid.body.remark))
})
