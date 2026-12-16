import { Router } from 'express'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { escapeRegex, paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireRight, scopeFilter } from '../../middleware/rbac.js'
import { OnboardingApplication } from '../onboarding/model.js'
import { Site } from '../sites/model.js'
import { SiteInstallation } from '../projects/model.js'
import { User } from '../users/model.js'
import { ENTITY_TYPES, Franchise, KYC_STATUSES, NETWORK_STATUSES, PARENT_KINDS, TIERS } from './model.js'
import * as svc from './service.js'
import { dossierBody } from './dossier.js'
import { addDocument, documentBody, listDocuments, profileFields, seesFullAccount, viewFranchise } from './profile.js'
import { franchiseRequestsRouter, listForFranchiseHandler, raiseBody, raiseHandler } from './requests.js'

export const franchisesRouter = Router()

/** UAT 06.12 §20: the GST certificate status of the application that created each franchise (network.frId), so
 *  Master Data shows it as soon as it is uploaded / verified. */
type AppGst = { appId: string; status: string; gstin?: string; name?: string; fileId?: string; uploadedAt?: Date; verifiedAt?: Date; verifiedBy?: string }
async function gstOfFranchises(frIds: string[]): Promise<Map<string, AppGst>> {
  if (!frIds.length) return new Map()
  const apps = await OnboardingApplication.find({ 'network.frId': { $in: frIds } }, { appId: 1, gst: 1, 'network.frId': 1, 'form.gstin': 1, _id: 0 }).lean()
  return new Map(
    apps.map((a) => {
      const g = a.gst
      return [a.network!.frId, { appId: a.appId, status: g?.status ?? 'Pending', gstin: g?.gstin ?? (a.form as { gstin?: string } | undefined)?.gstin, name: g?.name, fileId: g?.fileId, uploadedAt: g?.uploadedAt, verifiedAt: g?.verifiedAt, verifiedBy: g?.verifiedBy, via: g?.via }]
    }),
  )
}

const parentRef = z.object({ kind: z.enum(PARENT_KINDS), id: z.string().trim().max(40).optional() })
const createBody = z.object({
  name: z.string().trim().min(2).max(150),
  tier: z.enum(TIERS),
  state: z.string().trim().min(2).max(60),
  city: z.string().trim().min(2).max(60),
  atms: z.number().int().min(0).max(10000).optional(),
  entity: z.enum(ENTITY_TYPES).optional(),
  parent: parentRef,
  agreementNo: z.string().max(60).optional(),
  agreementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  agreementValidTill: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  reportingManager: z.string().max(100).optional(),
  assignedTeam: z.string().max(100).optional(),
  contactEmail: z.string().email().optional(),
  contactMobile: z.string().regex(/^[6-9]\d{9}$/).optional(),
})
const updateBody = createBody.omit({ tier: true, parent: true }).partial().extend({ nocPending: z.boolean().optional(), kyc: z.enum(KYC_STATUSES).optional(), ...profileFields, dossier: dossierBody.optional() }).strict()

const listQuery = paginationQuery.extend({
  tier: z.enum(TIERS).optional(),
  state: z.string().optional(),
  status: z.enum(NETWORK_STATUSES).optional(),
  /** Every status except this one (the list's "Not active" tab: notStatus=Active). */
  notStatus: z.enum(NETWORK_STATUSES).optional(),
  kyc: z.enum(KYC_STATUSES).optional(),
  parentId: z.string().optional(),
})

/** status / notStatus combined: an exact status that is also excluded matches nothing. */
function statusFilter(q: { status?: string; notStatus?: string }) {
  if (q.status) return { status: q.status === q.notStatus ? { $in: [] } : q.status }
  return q.notStatus ? { status: { $ne: q.notStatus } } : {}
}

/** Free-text filter for the franchise list: franchise fields, plus franchises owning a site whose ATM ID / Site ID matches. */
async function franchiseText(q?: string) {
  const base = textFilter(q, ['name', 'frId', 'code', 'city', 'partnerCode', 'owner', 'state'])
  if (!q) return base
  const rx = new RegExp(escapeRegex(q), 'i')
  const owners = await Site.distinct('frId', { $or: [{ atmId: rx }, { siteId: rx }] })
  return owners.length ? { $or: [...(base.$or ?? []), { frId: { $in: owners } }] } : base
}

franchisesRouter.get('/', requireRight('Franchise', 'View'), validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query
  const filter = {
    ...pickFilters(q, ['tier', 'state', 'kyc']),
    ...statusFilter(q),
    ...(q.parentId ? { 'parent.id': q.parentId } : {}),
    // Free text also matches owner and state (as the current franchise list's search did), and the ATM ID / Site ID of
    // the franchise's sites, server-side.
    ...(await franchiseText(q.q)),
    ...(await scopeFilter(req, 'frId')),
  }
  const page = await paginate(Franchise, filter, q, { defaultSort: '-updatedAt', projection: { mappingHistory: 0, entityHistory: 0, statusHistory: 0 } })
  // Each franchise's ATMs (Site ID + ATM ID), so the list can show one row per ATM.
  const frIds = page.items.map((f) => (f as { frId: string }).frId)
  const sites = frIds.length ? await Site.find({ frId: { $in: frIds } }, { siteId: 1, atmId: 1, frId: 1, location: 1, district: 1, state: 1, _id: 0 }).sort({ siteId: 1 }).lean() : []
  // Project cash live date per ATM (from the site installation's activation), for the master data list.
  const installs = sites.length ? await SiteInstallation.find({ siteId: { $in: sites.map((s) => s.siteId) } }, { siteId: 1, 'activation.cashLive': 1, 'activation.cashLiveDate': 1, _id: 0 }).lean() : []
  const live = new Map(installs.map((i) => [i.siteId, i.activation?.cashLive === 'Live' ? i.activation.cashLiveDate || '' : '']))
  type SiteRow = { siteId: string; atmId: string; location?: string; district?: string; state?: string; cashLiveDate?: string }
  const byFr = new Map<string, SiteRow[]>()
  for (const s of sites) byFr.set(s.frId, [...(byFr.get(s.frId) ?? []), { siteId: s.siteId, atmId: s.atmId, location: s.location, district: s.district, state: s.state, cashLiveDate: live.get(s.siteId) || undefined }])
  const gst = await gstOfFranchises(frIds)
  res.json({ ...page, items: page.items.map((f) => ({ ...f, sites: byFr.get((f as { frId: string }).frId) ?? [], appGst: gst.get((f as { frId: string }).frId) })) })
})
franchisesRouter.get('/stats', requireRight('Franchise', 'View'), async (_req, res) => {
  const rows = await Franchise.aggregate([{ $group: { _id: { tier: '$tier', status: '$status' }, count: { $sum: 1 }, atms: { $sum: '$atms' } } }])
  res.json({ rows: rows.map((r) => ({ tier: r._id.tier, status: r._id.status, count: r.count, atms: r.atms })) })
})
/** Change-request queue + decisions (registered before /:frId so the path is not read as a franchise id). */
franchisesRouter.use('/change-requests', franchiseRequestsRouter)
franchisesRouter.get('/:frId', requireRight('Franchise', 'View'), async (req, res) => {
  const f = await Franchise.findOne({ frId: String(req.params.frId), ...(await scopeFilter(req, 'frId')) }).select('+bank.accountNo').lean()
  if (!f) throw notFound('Franchise')
  const creator = f.createdBy ? await User.findOne({ userId: f.createdBy }, { name: 1 }).lean<{ name?: string }>() : null
  // createdBy holds the user id; the record shows the person's name
  res.json({ ...viewFranchise(f, await seesFullAccount(req.auth)), createdByName: creator?.name, appGst: (await gstOfFranchises([f.frId])).get(f.frId) })
})
// 09.12: full read-only report of the franchise — every site / ATM with each step up to handover + merged status history
franchisesRouter.get('/:frId/report', requireRight('Franchise', 'View'), async (req, res) => {
  const { franchiseReport } = await import('../onboarding/report.js')
  res.json(await franchiseReport(String(req.params.frId)))
})
franchisesRouter.get('/:frId/children', requireRight('Franchise', 'View'), async (req, res) => {
  res.json({ items: await svc.childrenOf(String(req.params.frId)) })
})
franchisesRouter.get('/:frId/history', requireRight('Franchise', 'View'), async (req, res) => {
  const f = await Franchise.findOne({ frId: String(req.params.frId) }, { mappingHistory: 1, entityHistory: 1, statusHistory: 1, frId: 1 }).lean()
  if (!f) throw notFound('Franchise')
  res.json(f)
})
franchisesRouter.post('/', requireRight('Franchise', 'Create'), validate({ body: createBody }), async (req, res) => {
  res.status(201).json(await svc.createFranchise(req.valid.body))
})
franchisesRouter.patch('/:frId', requireRight('Franchise', 'Edit'), validate({ body: updateBody }), async (req, res) => {
  res.json(viewFranchise(await svc.updateFranchise(String(req.params.frId), req.valid.body), await seesFullAccount(req.auth)))
})
franchisesRouter.post('/:frId/status', requireRight('Franchise', 'Approve'), validate({ body: z.object({ status: z.enum(NETWORK_STATUSES), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.changeStatus(String(req.params.frId), req.valid.body.status, req.valid.body.reason))
})
/** Direct parent remap by an approver (transfers go through /transfers). History is preserved. */
franchisesRouter.post('/:frId/remap', requireRight('Franchise', 'Approve'), validate({ body: z.object({ parent: parentRef, reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  const b = req.valid.body
  res.json(await svc.remapParent(String(req.params.frId), { kind: b.parent.kind, id: b.parent.id ?? '', name: '' }, b.reason, { approvedBy: req.auth!.name }))
})

/** Versioned documents (the files themselves are uploaded to /files first). NOC upload clears nocPending (audited). */
franchisesRouter.get('/:frId/documents', requireRight('Franchise', 'View'), async (req, res) => {
  const frId = String(req.params.frId)
  if (!(await Franchise.exists({ frId }))) throw notFound('Franchise')
  res.json({ items: await listDocuments(frId) })
})
franchisesRouter.post('/:frId/documents', requireRight('Franchise', 'Edit'), validate({ body: documentBody }), async (req, res) => {
  res.status(201).json(await addDocument(String(req.params.frId), req.valid.body))
})
/** Change requests of this franchise (mapping / entity / staff-remap); queue + decisions at /franchises/change-requests. Rights per type. */
franchisesRouter.get('/:frId/requests', listForFranchiseHandler)
franchisesRouter.post('/:frId/requests', validate({ body: raiseBody }), raiseHandler)
