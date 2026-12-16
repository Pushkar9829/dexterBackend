import { Router, type Request } from 'express'
import { allowed } from '../access/enforce.js'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { notifyRecipients } from '../projects/common.js'
import { emitWorkflow } from '../workflow/service.js'
import { assertOwnSite, assertVisible, attachFile, franchiseName, frScope, hist, isFranchisee, resolveSite } from '../opsintel/shared.js'
import { FranchiseUpload, UPLOAD_KINDS, UPLOAD_STATUSES } from './model.js'

export const franchiseUploadsRouter = Router()
const HIDE = { _id: 0 } as const

/** Staff who verify franchise uploads: CRM (Sub-Admin), Operations, Admin, Super Admin. */
export const UPLOAD_REVIEWERS = ['Super Admin', 'Admin', 'Sub-Admin', 'Operations Team'] as const
/** Phase 4: catalogue key franchise.uploads (View / Verify; legacy rule: UPLOAD_REVIEWERS). */
const isReviewer = (req: Request, action: 'View' | 'Verify' = 'View') => !!req.auth && allowed(req.auth, 'franchise.uploads', action)
async function canSee(req: Request) {
  if (!isFranchisee(req) && !(await isReviewer(req))) throw forbidden(`Your role (${req.auth?.role}) cannot view franchise uploads.`, 'FORBIDDEN')
}

franchiseUploadsRouter.get(
  '/',
  validate({ query: paginationQuery.extend({ status: z.enum(UPLOAD_STATUSES).optional(), kind: z.enum(UPLOAD_KINDS).optional(), frId: z.string().optional(), siteId: z.string().optional() }) }),
  async (req, res) => {
    await canSee(req)
    const q = req.valid.query
    const f = { ...pickFilters(q, ['status', 'kind', 'frId', 'siteId']), ...textFilter(q.q, ['uploadId', 'title', 'category', 'franchiseName', 'atmId', 'siteId', 'docType']), ...frScope(req) }
    res.json(await paginate(FranchiseUpload, f, q, { defaultSort: '-uploadedAt', projection: HIDE }))
  },
)

franchiseUploadsRouter.get('/:uploadId', async (req, res) => {
  await canSee(req)
  const u = await FranchiseUpload.findOne({ uploadId: String(req.params.uploadId) }, HIDE).lean()
  assertVisible(req, u, 'Upload')
  res.json(u)
})

const createBody = z
  .object({
    kind: z.enum(UPLOAD_KINDS).default('Upload'),
    siteId: z.string().trim().max(40).optional(),
    category: z.string().trim().min(2).max(60),
    title: z.string().trim().max(200).default(''),
    remarks: z.string().trim().max(1000).default(''),
    docType: z.string().trim().max(60).default(''),
    docNumber: z.string().trim().max(40).default(''),
    fileId: z.string().trim().min(3).max(40),
  })
  .superRefine((b, ctx) => {
    if (b.kind === 'Upload' && !b.siteId) ctx.addIssue({ code: 'custom', path: ['siteId'], message: 'Select the site / ATM this upload belongs to' })
    if (b.kind === 'KYC' && !b.docType) ctx.addIssue({ code: 'custom', path: ['docType'], message: 'Document type is required for KYC uploads' })
  })

/** Franchise self-service: the file is uploaded first through POST /files, then referenced here. */
franchiseUploadsRouter.post('/', validate({ body: createBody }), async (req, res) => {
  if (!isFranchisee(req)) throw forbidden('Only franchise users submit uploads here — staff upload in the relevant module.', 'FRANCHISE_ONLY')
  const b = req.valid.body
  const actor = currentActor()
  const out = await withTransaction(async () => {
    let site = { siteId: '', atmId: '', frId: req.auth!.franchiseId ?? '' }
    if (b.siteId) {
      const s = await resolveSite(b.siteId)
      assertOwnSite(req, s)
      site = { siteId: s.siteId, atmId: s.atmId, frId: s.frId }
    }
    if (!site.frId) throw badRequest('Your account is not mapped to a franchise', undefined, 'NO_FRANCHISE')
    const uploadId = await nextId('UPL', 6)
    const file = await attachFile(b.fileId, { entity: 'FranchiseUpload', ref: uploadId, frId: site.frId }, req)
    const what = b.kind === 'KYC' ? `KYC · ${b.docType}` : b.category
    const [u] = await FranchiseUpload.create(
      [{ ...b, ...site, uploadId, franchiseName: await franchiseName(site.frId), file, uploadedBy: actor.userId, uploadedByName: actor.name, uploadedAt: new Date(), status: 'Pending Verification', history: [hist(`Uploaded from the franchise app (${what})`)] }],
      sess(),
    )
    await audit({ entity: 'FranchiseUpload', ref: uploadId, action: 'Franchise upload submitted', after: u!.toObject() })
    await emitWorkflow({
      module: 'Operations',
      event: 'Submit',
      refId: uploadId,
      frId: site.frId,
      vars: { Record_ID: uploadId, Site_ID: site.siteId, ATM_ID: site.atmId, Franchise_Name: u!.franchiseName, Current_Status: 'Pending Verification', Pending_Action: `Verify franchise upload – ${what}` },
      nextAction: { title: `Verify franchise upload ${uploadId} · ${what}${site.atmId ? ` · ${site.atmId}` : ''}`, dueHours: 48, priority: 'Low' },
    })
    const { _id, ...plain } = u!.toObject()
    void _id
    return plain
  })
  res.status(201).json(out)
})

franchiseUploadsRouter.post(
  '/:uploadId/review',
  validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), remark: z.string().trim().max(500).default('') }).refine((b) => b.decision === 'Approved' || b.remark.length >= 3, { path: ['remark'], message: 'A reason is required to reject' }) }),
  async (req, res) => {
    if (!(await isReviewer(req, 'Verify'))) throw forbidden(`Your role (${req.auth?.role}) cannot verify franchise uploads.`, 'FORBIDDEN')
    const { decision, remark } = req.valid.body
    const actor = currentActor()
    const out = await withTransaction(async () => {
      const u = await FranchiseUpload.findOne({ uploadId: String(req.params.uploadId) }, null, sess())
      if (!u) throw notFound('Upload')
      if (u.status !== 'Pending Verification') throw conflict(`Upload is already ${u.status}`, undefined, 'ALREADY_REVIEWED')
      const before = u.toObject()
      Object.assign(u, { status: decision, reviewedBy: actor.userId, reviewedByName: actor.name, reviewedAt: new Date(), reviewRemark: remark || undefined })
      u.history.push(hist(`${decision}${remark ? `: ${remark}` : ''}`))
      await u.save(sess())
      await audit({ entity: 'FranchiseUpload', ref: u.uploadId, action: `Franchise upload ${decision.toLowerCase()}`, before, after: u.toObject(), detail: remark || undefined })
      await emitWorkflow({ module: 'Operations', event: decision === 'Approved' ? 'Approve' : 'Reject', refId: u.uploadId, frId: u.frId, vars: { Record_ID: u.uploadId, Site_ID: u.siteId, ATM_ID: u.atmId, Current_Status: decision } })
      const label = u.kind === 'KYC' ? `KYC document (${u.docType})` : `upload "${u.title || u.category}"`
      await notifyRecipients({ module: 'Uploads', refId: u.uploadId, text: `Your ${label} was ${decision.toLowerCase()}${remark ? `: ${remark}` : ''}`, recipients: [{ userId: u.uploadedBy }], push: true })
      const { _id, ...plain } = u.toObject()
      void _id
      return plain
    })
    res.json(out)
  },
)
