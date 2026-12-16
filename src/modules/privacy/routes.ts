import { Router } from 'express'
import { limitedTo, requireAccess } from '../access/enforce.js'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { requireAction } from '../../middleware/rbac.js'
import { audit } from '../audit/service.js'
import { bizId } from '../projects/common.js'
import {
  BREACH_SEVERITIES, BREACH_STATUSES, GRIEVANCE_CATEGORIES, GRIEVANCE_STATUSES, LEGAL_BASES, OPEN_STATES, PRIORITIES, PrivacyBreach, PrivacyConsent, PrivacyConsentEvent, PrivacyDeletion,
  PrivacyGrievance, PrivacyNotice, PrivacyRetention, PrivacyRightsRequest, PrivacyVendor, RIGHT_TYPES, RIGHTS_STATUSES, VENDOR_SERVICES, type BreachDoc,
} from './model.js'
import * as svc from './service.js'

/**
 * DPDP compliance. Privacy officers (Super Admin / Admin / Legal Team) run the registers; any staff member may
 * register a grievance or report a breach (Create right). Self-service lives in myPrivacyRouter.
 */
export const privacyRouter = Router()
// phase 4: privacy officer routes name their privacy.* catalogue key (legacy rule: Super Admin / Admin / Legal Team)
const officer = (key: string, action: Parameters<typeof requireAccess>[1]) => requireAccess(key, action, limitedTo(['Super Admin', 'Admin', 'Legal Team']))
const p = (v: unknown) => String(v)
const now = () => Date.now()

privacyRouter.get('/dashboard', officer('privacy.compliance', 'View'), async (_req, res) => {
  const s = await svc.getSettings()
  const [consents, withdrawn, grievOpen, grievOverdue, rightsOpen, breachesOpen, breaches, deletionDue, vendorsPending] = await Promise.all([
    PrivacyConsent.countDocuments({ status: 'Active' }), PrivacyConsent.countDocuments({ status: 'Withdrawn' }), PrivacyGrievance.countDocuments({ draft: false, status: { $in: OPEN_STATES } }),
    PrivacyGrievance.countDocuments({ draft: false, status: { $in: OPEN_STATES }, dueAt: { $lt: new Date() } }), PrivacyRightsRequest.countDocuments({ status: { $in: ['Submitted', 'Identity Verification', 'In Progress'] } }),
    PrivacyBreach.countDocuments({ draft: false, status: { $ne: 'Closed' } }), PrivacyBreach.find({ draft: false, status: { $ne: 'Closed' } }).lean(), PrivacyDeletion.countDocuments({ status: 'Due' }), PrivacyVendor.countDocuments({ dpaStatus: { $in: ['Pending', 'Expired'] } }),
  ])
  res.json({ settings: s, consents: { active: consents, withdrawn }, grievances: { open: grievOpen, overdue: grievOverdue }, rights: { open: rightsOpen }, breaches: { open: breachesOpen, timers: breaches.map((b) => ({ breachId: b.breachId, title: b.title, severity: b.severity, ...svc.breachTimer(b, s.breachDetailedReportHours) })) }, deletionDue, vendorsPending })
})
privacyRouter.get('/settings', requireAction('View'), async (_req, res) => {
  res.json(await svc.getSettings())
})
privacyRouter.patch('/settings', requireAccess('privacy.settings', 'Edit', limitedTo(['Super Admin', 'Admin'])), validate({ body: z.object({ dpo: z.object({ name: z.string().max(100), designation: z.string().max(100), email: z.string().email(), phone: z.string().max(20), address: z.string().max(300) }).optional(), grievanceSlaDays: z.object({ High: z.number().int().min(1).max(90), Medium: z.number().int().min(1).max(90), Low: z.number().int().min(1).max(90) }).optional(), escalationAuthority: z.string().max(100).optional(), rightsSlaDays: z.number().int().min(1).max(90).optional(), breachDetailedReportHours: z.number().int().min(1).max(72).optional(), breachAlertRecipients: z.array(z.string().email()).min(1).max(20).optional() }).strict() }), async (req, res) => {
  res.json(await svc.updateSettings(req.valid.body))
})

// ── Consent ──
privacyRouter.get('/consents', officer('privacy.consent', 'View'), validate({ query: paginationQuery.extend({ status: z.enum(['Active', 'Withdrawn', 'Expired']).optional(), principalType: z.string().optional(), principalRef: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(PrivacyConsent, { ...pickFilters(q, ['status', 'principalType', 'principalRef']), ...textFilter(q.q, ['consentId', 'principal', 'principalRef', 'purpose']) }, q, { defaultSort: '-givenOn' }))
})
privacyRouter.get('/consents/events', officer('privacy.consent', 'View'), validate({ query: paginationQuery.extend({ consentId: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(PrivacyConsentEvent, pickFilters(q, ['consentId']), q, { defaultSort: '-at' }))
})
privacyRouter.post('/consents', officer('privacy.consent', 'Edit'), validate({ body: z.object({ principal: z.string().trim().min(2).max(150), principalRef: z.string().trim().min(2).max(60), contact: z.string().max(150), principalType: z.enum(['Employee', 'Franchisee', 'Applicant', 'Customer']), purpose: z.string().trim().min(3).max(300), legalBasis: z.enum(LEGAL_BASES), channel: z.string().max(40), noticeVersion: z.string().max(20) }) }), async (req, res) => {
  res.status(201).json(await svc.recordConsent(req.valid.body))
})
privacyRouter.post('/consents/:id/withdraw', officer('privacy.consent', 'Edit'), validate({ body: z.object({ channel: z.string().max(40).default('Web Portal'), note: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(await svc.withdrawConsent(p(req.params.id), req.valid.body.channel, req.valid.body.note))
})
privacyRouter.get('/notices', requireAction('View'), async (_req, res) => {
  res.json({ items: await PrivacyNotice.find().sort('-publishedOn').lean() })
})
privacyRouter.post('/notices', officer('privacy.consent', 'Edit'), validate({ body: z.object({ version: z.string().max(20), title: z.string().max(200), language: z.string().max(40), summary: z.string().max(5000), publish: z.boolean().default(false) }) }), async (req, res) => {
  const { publish, ...rest } = req.valid.body
  if (publish) await PrivacyNotice.updateMany({ status: 'Published', language: rest.language }, { status: 'Superseded' })
  const n = await PrivacyNotice.create({ ...rest, noticeId: await bizId('PRVNOTICE', 'PN', 3), status: publish ? 'Published' : 'Draft', publishedOn: publish ? new Date() : undefined, updatedBy: req.auth!.name })
  await audit({ entity: 'PrivacyNotice', ref: n.noticeId, action: publish ? 'Privacy notice published' : 'Privacy notice drafted', after: n.toObject() })
  res.status(201).json(n.toObject())
})

// ── Grievances ──
const complainant = z.object({ name: z.string().trim().min(2).max(150), mobile: z.string().max(15).default(''), email: z.string().email().or(z.literal('')).default(''), ref: z.string().max(60).optional() })
const grievanceBody = z.object({ complainant, category: z.enum(GRIEVANCE_CATEGORIES), subject: z.string().trim().min(3).max(200), description: z.string().trim().min(10).max(5000), priority: z.enum(PRIORITIES).default('Medium'), evidence: z.array(z.object({ fileId: z.string().max(40).optional(), name: z.string().max(200), size: z.number().int().min(0) })).max(10).optional(), department: z.string().max(60).optional(), officer: z.string().max(100).optional(), draft: z.boolean().default(false), verificationMethod: z.enum(['', 'Registered account', 'Email OTP', 'Mobile OTP', 'ID document']).optional() })
privacyRouter.get('/grievances', officer('privacy.grievances', 'View'), validate({ query: paginationQuery.extend({ status: z.enum(GRIEVANCE_STATUSES).optional(), priority: z.enum(PRIORITIES).optional(), category: z.enum(GRIEVANCE_CATEGORIES).optional(), overdue: z.enum(['true', 'false']).optional(), draft: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
  const q = req.valid.query
  const filter = { ...pickFilters(q, ['status', 'priority', 'category']), draft: q.draft === 'true', ...(q.overdue === 'true' ? { status: { $in: OPEN_STATES }, dueAt: { $lt: new Date() } } : {}), ...textFilter(q.q, ['grievanceId', 'subject', 'complainant.name', 'complainant.email']) }
  const page = await paginate(PrivacyGrievance, filter, q, { defaultSort: '-createdAt' })
  res.json({ ...page, items: page.items.map((g) => ({ ...g, overdue: svc.isOverdue(g, now()) })) })
})
privacyRouter.get('/grievances/:id', officer('privacy.grievances', 'View'), async (req, res) => {
  const g = await PrivacyGrievance.findOne({ grievanceId: p(req.params.id) }).lean()
  if (!g) throw notFound('Grievance')
  res.json({ ...g, overdue: svc.isOverdue(g, now()) })
})
privacyRouter.post('/grievances', requireAction('Create'), validate({ body: grievanceBody }), async (req, res) => {
  res.status(201).json(await svc.createGrievance({ ...req.valid.body, source: 'Admin portal' }))
})
privacyRouter.post('/grievances/escalate-overdue', officer('privacy.grievances', 'Edit'), async (_req, res) => {
  res.json(await svc.escalateOverdue())
})
privacyRouter.post('/grievances/:id/submit', officer('privacy.grievances', 'Edit'), async (req, res) => {
  res.json(await svc.submitGrievanceDraft(p(req.params.id)))
})
privacyRouter.patch('/grievances/:id', officer('privacy.grievances', 'Edit'), validate({ body: z.object({ status: z.enum(GRIEVANCE_STATUSES).optional(), department: z.string().max(60).optional(), officer: z.string().max(100).optional(), priority: z.enum(PRIORITIES).optional(), resolutionRemarks: z.string().max(3000).optional(), verified: z.boolean().optional(), communication: z.object({ channel: z.enum(['Email', 'SMS', 'In-app', 'Phone']), message: z.string().trim().min(2).max(2000) }).optional(), closure: z.object({ details: z.string().trim().min(3).max(2000), userInformed: z.boolean() }).optional() }).strict() }), async (req, res) => {
  res.json(await svc.updateGrievance(p(req.params.id), req.valid.body))
})

// ── Breaches ──
privacyRouter.get('/breaches', officer('privacy.breaches', 'View'), validate({ query: paginationQuery.extend({ status: z.enum(BREACH_STATUSES).optional(), severity: z.enum(BREACH_SEVERITIES).optional() }) }), async (req, res) => {
  const q = req.valid.query
  const s = await svc.getSettings()
  const page = await paginate(PrivacyBreach, { ...pickFilters(q, ['status', 'severity']), ...textFilter(q.q, ['breachId', 'title', 'systems']) }, q, { defaultSort: '-detectedAt' })
  res.json({ ...page, items: page.items.map((b) => ({ ...b, timer: svc.breachTimer(b as BreachDoc, s.breachDetailedReportHours) })) })
})
privacyRouter.get('/breaches/:id', officer('privacy.breaches', 'View'), async (req, res) => {
  const b = await PrivacyBreach.findOne({ breachId: p(req.params.id) }).lean<BreachDoc>()
  if (!b) throw notFound('Breach')
  res.json(await svc.withTimer(b))
})
privacyRouter.post('/breaches', requireAction('Create'), validate({ body: z.object({ title: z.string().trim().min(3).max(200), detectedAt: z.string().datetime({ offset: true }), source: z.string().max(60), description: z.string().trim().min(10).max(5000), severity: z.enum(BREACH_SEVERITIES), dataTypes: z.array(z.string().max(60)).min(1).max(20), systems: z.string().max(300), draft: z.boolean().default(false) }) }), async (req, res) => {
  res.status(201).json(await svc.createBreach(req.valid.body))
})
const breachAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('submit') }),
  z.object({ kind: z.literal('resend-alert') }),
  z.object({ kind: z.literal('status'), status: z.enum(['Open', 'Contained', 'Under Investigation']) }),
  z.object({ kind: z.literal('block'), blockKind: z.enum(['Account', 'API', 'System']), target: z.string().trim().min(2).max(200) }),
  z.object({ kind: z.literal('evidence'), item: z.string().trim().min(2).max(300), location: z.string().trim().min(2).max(300) }),
  z.object({ kind: z.literal('investigation'), rootCause: z.string().max(3000).optional(), securityGap: z.string().max(3000).optional() }),
  z.object({ kind: z.literal('affected'), users: z.array(z.object({ name: z.string().max(150), contact: z.string().max(150), dataTypes: z.string().max(300) })).max(10_000) }),
  z.object({ kind: z.literal('notify-users'), channel: z.string().max(40), message: z.string().trim().min(10).max(5000) }),
  z.object({ kind: z.literal('board-initial'), ref: z.string().trim().min(2).max(100) }),
  z.object({ kind: z.literal('board-detailed'), ref: z.string().trim().min(2).max(100) }),
  z.object({ kind: z.literal('board-extension'), until: z.string().datetime({ offset: true }), letterRef: z.string().trim().min(2).max(100) }),
  z.object({ kind: z.literal('corrective-add'), action: z.string().trim().min(3).max(500), owner: z.string().max(100), due: zIsoDate }),
  z.object({ kind: z.literal('corrective-toggle'), actionId: z.string().max(60), done: z.boolean() }),
  z.object({ kind: z.literal('close'), summary: z.string().trim().min(10).max(3000) }),
])
privacyRouter.post('/breaches/:id/actions', officer('privacy.breaches', 'Edit'), validate({ body: breachAction }), async (req, res) => {
  res.json(await svc.breachAction(p(req.params.id), req.valid.body as svc.BreachAction))
})

// ── Rights requests ──
privacyRouter.get('/rights', officer('privacy.rights', 'View'), validate({ query: paginationQuery.extend({ status: z.enum(RIGHTS_STATUSES).optional(), type: z.enum(RIGHT_TYPES).optional() }) }), async (req, res) => {
  const q = req.valid.query
  const page = await paginate(PrivacyRightsRequest, { ...pickFilters(q, ['status', 'type']), ...textFilter(q.q, ['requestId', 'principal', 'principalRef']) }, q, { defaultSort: '-createdAt' })
  res.json({ ...page, items: page.items.map((r) => ({ ...r, overdue: svc.rightsOverdue(r, now()) })) })
})
privacyRouter.post('/rights', officer('privacy.rights', 'Edit'), validate({ body: z.object({ principal: z.string().trim().min(2).max(150), principalRef: z.string().max(60), contact: z.string().max(150), type: z.enum(RIGHT_TYPES), details: z.string().trim().min(5).max(3000), nominee: z.object({ name: z.string().max(150), relation: z.string().max(60), contact: z.string().max(150) }).optional() }) }), async (req, res) => {
  res.status(201).json(await svc.createRightsRequest({ ...req.valid.body, source: 'Admin portal' }))
})
privacyRouter.patch('/rights/:id', officer('privacy.rights', 'Edit'), validate({ body: z.object({ status: z.enum(RIGHTS_STATUSES), response: z.string().max(3000).optional() }) }), async (req, res) => {
  res.json(await svc.updateRightsRequest(p(req.params.id), req.valid.body))
})

// ── Retention, deletion queue, vendors ──
privacyRouter.get('/retention', officer('privacy.retention', 'View'), async (_req, res) => {
  res.json({ items: await PrivacyRetention.find().sort('category').lean() })
})
privacyRouter.put('/retention/:id', officer('privacy.retention', 'Edit'), validate({ body: z.object({ category: z.string().max(100), purpose: z.string().max(300), legalBasis: z.string().max(100), periodMonths: z.number().int().min(1).max(600), afterExpiry: z.enum(['Secure delete', 'Anonymise', 'Archive (encrypted)', 'Review']), owner: z.string().max(100) }) }), async (req, res) => {
  const before = await PrivacyRetention.findOne({ policyId: p(req.params.id) }).lean()
  const after = await PrivacyRetention.findOneAndUpdate({ policyId: p(req.params.id) }, { ...req.valid.body, updatedBy: req.auth!.name }, { upsert: true, new: true }).lean()
  await audit({ entity: 'PrivacyRetention', ref: p(req.params.id), action: before ? 'Retention policy changed' : 'Retention policy created', before, after })
  res.json(after)
})
privacyRouter.get('/deletion', officer('privacy.retention', 'View'), async (_req, res) => {
  res.json({ items: await PrivacyDeletion.find().sort('expiresOn').lean() })
})
privacyRouter.post('/deletion/:id/:action', officer('privacy.retention', 'Approve'), validate({ params: z.object({ id: z.string(), action: z.enum(['approve', 'delete', 'hold', 'release']) }), body: z.object({ reason: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(await svc.deletionAction(req.valid.params.id, req.valid.params.action, req.valid.body.reason))
})
privacyRouter.get('/vendors', officer('privacy.vendors', 'View'), async (_req, res) => {
  res.json({ items: await PrivacyVendor.find().sort('name').lean() })
})
privacyRouter.put('/vendors/:id', officer('privacy.vendors', 'Edit'), validate({ body: z.object({ name: z.string().max(150), service: z.enum(VENDOR_SERVICES), dataShared: z.string().max(300), location: z.string().max(100), dpaStatus: z.enum(['Signed', 'Pending', 'Expired', 'Not required']), dpaSignedOn: z.string().max(10).optional(), dpaExpiry: z.string().max(10).optional(), lastReview: z.string().max(10).optional(), contact: z.string().max(150), notes: z.string().max(1000).optional() }) }), async (req, res) => {
  const before = await PrivacyVendor.findOne({ vendorId: p(req.params.id) }).lean()
  const after = await PrivacyVendor.findOneAndUpdate({ vendorId: p(req.params.id) }, { ...req.valid.body, updatedBy: req.auth!.name }, { upsert: true, new: true }).lean()
  await audit({ entity: 'PrivacyVendor', ref: p(req.params.id), action: before ? 'Vendor updated' : 'Vendor added', before, after })
  res.json(after)
})

/** "My Privacy" — any signed-in user (staff and franchisees): own consents, rights requests and grievances. */
export const myPrivacyRouter = Router()
myPrivacyRouter.get('/', async (req, res) => {
  const me = await svc.principalOf(req.auth!.userId)
  const [consents, rights, grievances, settings] = await Promise.all([
    PrivacyConsent.find({ principalRef: { $in: me.refs } }).sort('-givenOn').lean(),
    PrivacyRightsRequest.find({ $or: [{ userId: me.userId }, { principalRef: { $in: me.refs } }] }).sort('-createdAt').lean(),
    PrivacyGrievance.find({ $or: [{ 'complainant.ref': { $in: me.refs } }, { 'complainant.userId': me.userId }] }, { history: 0 }).sort('-createdAt').lean(),
    svc.getSettings(),
  ])
  res.json({ principal: { name: me.name, ref: me.primaryRef, type: me.type }, dpo: settings.dpo, consents, rights, grievances })
})
myPrivacyRouter.post('/consents/:id/withdraw', validate({ body: z.object({ note: z.string().max(300).optional() }) }), async (req, res) => {
  const me = await svc.principalOf(req.auth!.userId)
  res.json(await svc.withdrawConsent(p(req.params.id), 'Self-service', req.valid.body.note, me.refs))
})
myPrivacyRouter.post('/rights', validate({ body: z.object({ type: z.enum(RIGHT_TYPES), details: z.string().trim().min(5).max(3000), nominee: z.object({ name: z.string().max(150), relation: z.string().max(60), contact: z.string().max(150) }).optional(), source: z.enum(['Self-service', 'Mobile App']).default('Self-service') }) }), async (req, res) => {
  const me = await svc.principalOf(req.auth!.userId)
  res.status(201).json(await svc.createRightsRequest({ ...req.valid.body, principal: me.name, principalRef: me.primaryRef, contact: me.contact, userId: me.userId }))
})
myPrivacyRouter.post('/grievances', validate({ body: grievanceBody.omit({ complainant: true, department: true, officer: true, verificationMethod: true }).extend({ mobile: z.string().max(15).default(''), source: z.enum(['Self-service', 'Mobile App']).default('Self-service') }) }), async (req, res) => {
  const me = await svc.principalOf(req.auth!.userId)
  const { mobile, source, ...rest } = req.valid.body
  res.status(201).json(await svc.createGrievance({ ...rest, complainant: { name: me.name, email: me.contact, mobile, ref: me.primaryRef, userId: me.userId }, source, verificationMethod: 'Registered account' }))
})
myPrivacyRouter.post('/grievances/:id/submit', async (req, res) => {
  const me = await svc.principalOf(req.auth!.userId)
  res.json(await svc.submitGrievanceDraft(p(req.params.id), me.refs))
})
