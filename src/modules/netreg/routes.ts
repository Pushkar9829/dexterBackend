import { Router } from 'express'
import { moduleRight } from '../access/enforce.js'
import { limitedTo, requireAccess } from '../access/enforce.js'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { forbidden, notFound } from '../../lib/errors.js'
import { escapeRegex, paginate, paginationQuery } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { authenticate } from '../../middleware/auth.js'
import { blockFranchisee, requireRight } from '../../middleware/rbac.js'
import { audit } from '../audit/service.js'
import { ENTITY_TYPES, PARENT_KINDS, TIERS } from '../franchises/model.js'
import { sendCsv } from '../projects/common.js'
import { IN_PROGRESS_STAGES, NETREG_METHODS, NETREG_STAGES, NetworkRegistration, type NetRegDoc_ } from './model.js'
import * as svc from './service.js'

/**
 * Franchise network registrations (SMF / MF / FR · Method A / B · Admin approval).
 * Mounted ONCE at /netreg before the global `authenticate`: only the two activation-link routes are public
 * (rate-limited, token-only); everything else below requires a live session and is staff-only.
 * Rights reuse the franchise registry's: Franchise › View / Create / Edit / Export; decisions need the
 * Admin or Super Admin role AND Franchise › Approve, maker-checker (creator / submitter cannot decide).
 */
export const netregRouter = Router()
const p = (v: unknown) => String(v)

// ── public: the franchisee's activation link (single use, expiring) ──
const linkLimiter = rateLimit({
  windowMs: env.AUTH_RATE_LIMIT_WINDOW_MIN * 60_000,
  limit: env.AUTH_RATE_LIMIT_MAX,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many attempts. Please wait and try again.' } }),
})
const tokenParam = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/, 'Invalid activation link') })
netregRouter.get('/activation/:token', linkLimiter, validate({ params: tokenParam }), async (req, res) => {
  res.json(await svc.peekActivation(req.valid.params.token))
})
netregRouter.post('/activation/:token/redeem', linkLimiter, validate({ params: tokenParam }), async (req, res) => {
  res.json(await svc.redeemActivation(req.valid.params.token))
})

// ── everything else: signed-in staff ──
netregRouter.use(authenticate, blockFranchisee)

const str = (max: number) => z.string().max(max)
/** All 8 form sections. Aadhaar: last 4 digits only — any other Aadhaar key (a full number) is refused (strict). */
const formSchema = z
  .object({
    partnerCode: str(40), contactName: str(150), mobile: str(15), email: str(150),
    entity: z.union([z.enum(ENTITY_TYPES), z.literal('')]),
    companyName: str(150), pan: str(12), gst: str(15),
    aadhaarLast4: z.string().regex(/^(\d{4}|XXXX XXXX \d{4})?$/, 'Aadhaar: last 4 digits only'),
    address: str(300), state: str(60), district: str(60), pin: str(6),
    bankName: str(100), accountNo: str(24), ifsc: str(11),
    agreementNo: str(60), agreementDate: str(10), agreementValidTill: str(10),
    reportingManager: str(100), assignedTeam: str(100),
    parentKind: z.union([z.enum(PARENT_KINDS), z.literal('')]), parentId: str(40),
  })
  .partial()
  .strict()
const docsSchema = z
  .record(z.string().trim().min(1).max(60), z.object({ name: z.string().trim().min(1).max(200), size: z.number().int().min(0).max(50_000_000).optional(), fileId: z.string().max(40).optional() }).nullable())
  .refine((o) => Object.keys(o).length <= 12, 'Too many documents')

// tab = list group (onboarding list + approvals tabs); stage = exact stage
const TABS = ['all', 'in-progress', 'pending', 'approved', 'rejected', 'returned', 'closed'] as const
type Tab = (typeof TABS)[number]
const TAB_FILTER: Record<Tab, Record<string, unknown>> = {
  all: {},
  'in-progress': { stage: { $in: IN_PROGRESS_STAGES } },
  pending: { stage: 'Pending Approval' },
  approved: { stage: 'Approved' },
  rejected: { stage: 'Rejected' },
  returned: { stage: 'Returned' },
  closed: { stage: { $in: ['Rejected', 'Returned'] } },
}
const listQuery = paginationQuery.extend({
  tab: z.enum(TABS).optional(),
  stage: z.enum(NETREG_STAGES).optional(),
  tier: z.enum(TIERS).optional(),
  method: z.enum(NETREG_METHODS).optional(),
  frId: z.string().trim().max(40).optional(),
})
type ListQ = z.infer<typeof listQuery>
/** Filters except tab / stage (the counts are per tab / stage under these). */
function baseFilter(q: ListQ): Record<string, unknown> {
  const f: Record<string, unknown> = {}
  if (q.tier) f.tier = q.tier
  if (q.method) f.method = q.method
  if (q.frId) f.frId = q.frId
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), 'i')
    f.$or = ['regId', 'code', 'frId', 'form.companyName', 'form.contactName', 'form.mobile', 'form.email'].map((k) => ({ [k]: rx }))
  }
  return f
}
const listFilter = (q: ListQ) => ({ ...baseFilter(q), ...(q.tab ? TAB_FILTER[q.tab] : {}), ...(q.stage ? { stage: q.stage } : {}) })
const NO_TOKEN = { 'activation.token': 0 } as const

netregRouter.get('/', requireRight('Franchise', 'View'), validate({ query: listQuery }), async (req, res) => {
  const q: ListQ = req.valid.query
  const page = await paginate(NetworkRegistration, listFilter(q), q, { defaultSort: '-updatedAt', projection: NO_TOKEN })
  const base = baseFilter(q)
  const rows = await NetworkRegistration.aggregate<{ _id: string; n: number }>([{ $match: base }, { $group: { _id: '$stage', n: { $sum: 1 } } }])
  const byStage = Object.fromEntries(NETREG_STAGES.map((s) => [s, rows.find((r) => r._id === s)?.n ?? 0])) as Record<string, number>
  const sum = (ss: readonly string[]) => ss.reduce((t, s) => t + (byStage[s] ?? 0), 0)
  const byTab: Record<Tab, number> = {
    all: sum(NETREG_STAGES), 'in-progress': sum(IN_PROGRESS_STAGES), pending: byStage['Pending Approval']!, approved: byStage.Approved!,
    rejected: byStage.Rejected!, returned: byStage.Returned!, closed: sum(['Rejected', 'Returned']),
  }
  res.json({ ...page, items: page.items.map((r) => svc.present(r as NetRegDoc_)), counts: { byStage, byTab } })
})

netregRouter.get('/export.csv', requireRight('Franchise', 'Export'), validate({ query: listQuery }), async (req, res) => {
  const q: ListQ = req.valid.query
  const rows = (await NetworkRegistration.find(listFilter(q), NO_TOKEN).sort('-updatedAt').limit(10_000).lean()).map((r) => svc.present(r as NetRegDoc_))
  sendCsv(
    res,
    `network-registrations-${new Date().toISOString().slice(0, 10)}`,
    ['Registration', 'Code', 'Franchise ID', 'Tier', 'Method', 'Stage', 'Access', 'Company', 'Contact', 'Entity', 'PAN', 'GST', 'State', 'District', 'Bank', 'Account', 'IFSC', 'Parent', 'Created by', 'Created', 'Submitted by', 'Submitted', 'Decision', 'Decision by', 'Decision at', 'Reason', 'Updated'],
    rows.map((r) => [
      r.regId, r.code, r.frId, r.tier, r.method, r.stage, r.access, r.form.companyName, r.form.contactName, r.form.entity, r.form.pan, r.form.gst, r.form.state, r.form.district,
      r.form.bankName, r.form.accountNo, r.form.ifsc, [r.form.parentKind, r.form.parentId].filter(Boolean).join(' '), r.createdByName, r.createdAt, r.submittedByName, r.submittedAt,
      r.decision?.action, r.decision?.by, r.decision?.at, r.decision?.reason, r.updatedAt,
    ]),
  )
})

/** `?unmask=1` (Franchise › Edit, audited) returns PAN and bank account in full for editing; Aadhaar is only ever the last 4. */
netregRouter.get('/:id', requireRight('Franchise', 'View'), validate({ query: z.object({ unmask: z.enum(['0', '1']).optional() }) }), async (req, res) => {
  const unmask = req.valid.query.unmask === '1'
  if (unmask && !(await moduleRight(req.auth!, 'Franchise', 'Edit'))) throw forbidden(`Your role (${req.auth!.role}) cannot see unmasked registration details.`, 'FORBIDDEN', { module: 'Franchise', action: 'Edit' })
  const r = await NetworkRegistration.findOne({ regId: p(req.params.id) }, NO_TOKEN).lean()
  if (!r) throw notFound('Registration')
  if (unmask) await audit({ category: 'security', entity: 'NetworkRegistration', ref: r.regId, action: 'Sensitive registration fields viewed (PAN, bank account)' })
  res.json(svc.present(r as NetRegDoc_, { unmask }))
})

const createBody = z.object({ tier: z.enum(TIERS), method: z.enum(NETREG_METHODS), form: formSchema.default({}), docs: docsSchema.optional() }).strict()
netregRouter.post('/', requireRight('Franchise', 'Create'), validate({ body: createBody }), async (req, res) => {
  res.status(201).json(await svc.createRegistration(req.valid.body))
})
const updateBody = z.object({ tier: z.enum(TIERS).optional(), form: formSchema.optional(), docs: docsSchema.optional(), note: z.string().trim().max(200).optional() }).strict()
netregRouter.patch('/:id', requireRight('Franchise', 'Edit'), validate({ body: updateBody }), async (req, res) => {
  res.json(await svc.updateRegistration(p(req.params.id), req.valid.body))
})

// Method A
netregRouter.post('/:id/activation', requireRight('Franchise', 'Edit'), async (req, res) => {
  res.json(await svc.generateActivation(p(req.params.id)))
})
netregRouter.post('/:id/activation/send', requireRight('Franchise', 'Edit'), validate({ body: z.object({ channel: z.enum(['SMS', 'Email']) }).strict() }), async (req, res) => {
  res.json(await svc.sendActivation(p(req.params.id), req.valid.body.channel))
})
netregRouter.post('/:id/kyc', requireRight('Franchise', 'Edit'), validate({ body: z.object({ docs: docsSchema }).strict() }), async (req, res) => {
  res.json(await svc.recordKyc(p(req.params.id), req.valid.body.docs))
})
netregRouter.post('/:id/verify-docs', requireRight('Franchise', 'Edit'), async (req, res) => {
  res.json(await svc.verifyDocs(p(req.params.id)))
})

// submit / decide / reopen
netregRouter.post('/:id/submit', requireRight('Franchise', 'Edit'), async (req, res) => {
  res.json(await svc.submitRegistration(p(req.params.id)))
})
const approver = [requireAccess('franchise.network-final-approval', 'Approve', limitedTo(['Super Admin', 'Admin'])), requireRight('Franchise', 'Approve')] as const
netregRouter.post('/:id/approve', ...approver, validate({ body: z.object({ remark: z.string().trim().max(300).optional() }).strict() }), async (req, res) => {
  res.json(await svc.decideRegistration(p(req.params.id), 'Approved', req.valid.body.remark ?? ''))
})
netregRouter.post('/:id/return', ...approver, validate({ body: z.object({ remark: z.string().trim().min(5, 'Enter a reason (at least 5 characters)').max(300) }).strict() }), async (req, res) => {
  res.json(await svc.decideRegistration(p(req.params.id), 'Returned', req.valid.body.remark))
})
netregRouter.post('/:id/reject', ...approver, validate({ body: z.object({ reason: z.string().trim().min(5, 'Enter a reason (at least 5 characters)').max(300) }).strict() }), async (req, res) => {
  res.json(await svc.decideRegistration(p(req.params.id), 'Rejected', req.valid.body.reason))
})
netregRouter.post('/:id/reopen', requireRight('Franchise', 'Edit'), async (req, res) => {
  res.json(await svc.reopenRegistration(p(req.params.id)))
})
