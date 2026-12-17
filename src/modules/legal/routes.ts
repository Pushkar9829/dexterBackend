import { Router } from 'express'
import { moduleRight } from '../access/enforce.js'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { zMaster } from '../../lib/masters.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { franchiseeOnly, requireAnyRight, sendCsv } from '../projects/common.js'
import {
  AUDIT_SOURCES, CHEQUE_ACK, CHEQUE_ALLOTTED, COURIER_STATUSES, DOC_KINDS, DOC_META, LEGAL_STATUSES, LegalCheque, LegalDocument, LegalEvent, LegalOtherDoc, LegalPvc,
  OTHER_STATUSES, PVC_STATUSES,
} from './model.js'
import * as svc from './service.js'
import { pvcComplianceRouter } from './pvcRoutes.js'
import { PERSON_TYPES } from './pvcModel.js'

/** Legal workspace (staff). Rights: right(Legal, …). */
export const legalRouter = Router()
const p = (v: unknown) => String(v)

const fileRef = z.object({ fileId: z.string().max(40).optional(), name: z.string().trim().min(1).max(200), sizeKb: z.number().int().min(0).max(1_000_000), type: z.string().max(80).default('application/pdf') })
const siteRef = { siteId: z.string().trim().max(40).optional(), atmId: z.string().trim().max(20).optional() }
const needSite = (o: { siteId?: string; atmId?: string }) => !!(o.siteId || o.atmId)

legalRouter.get('/overview', requireRight('Legal', 'View'), async (_req, res) => {
  res.json(await svc.overview())
})

// ── Sequence documents ──
const docList = paginationQuery.extend({ siteId: z.string().optional(), frId: z.string().optional(), kind: z.enum(DOC_KINDS).optional(), status: z.enum(LEGAL_STATUSES).optional(), needsAction: z.enum(['true', 'false']).optional(), overdue: z.enum(['true', 'false']).optional() })
const PENDING_WITH_FRANCHISE = ['Action Required', 'Resubmission Required']
/**
 * List / export filter. `q` searches ids plus franchise name, site location / district / state and signatory (server
 * side). `needsAction` = Action Required or Resubmission Required. `overdue` narrows (never replaces) the status filter.
 */
async function docFilter(q: z.infer<typeof docList>) {
  let statuses: string[] | null = q.status ? [q.status] : q.needsAction === 'true' ? PENDING_WITH_FRANCHISE : null
  const overdue = q.overdue === 'true' ? { dueDate: { $lt: new Date().toISOString().slice(0, 10) } } : {}
  if (q.overdue === 'true') statuses = (statuses ?? PENDING_WITH_FRANCHISE).filter((s) => PENDING_WITH_FRANCHISE.includes(s))
  return { ...pickFilters(q, ['siteId', 'frId', 'kind']), ...(statuses ? { status: { $in: statuses } } : {}), ...overdue, ...(await svc.docSearchFilter(q.q)) }
}
legalRouter.get('/docs', requireRight('Legal', 'View'), validate({ query: docList }), async (req, res) => {
  const q = req.valid.query
  const page = await paginate(LegalDocument, await docFilter(q), q, { defaultSort: '-updatedAt' })
  // franchise name + signatory per row (batched), so the list needs no per-site lookups
  res.json({ ...page, items: await svc.withDocNames(page.items) })
})
legalRouter.get('/docs/export.csv', requireRight('Legal', 'Export'), validate({ query: docList }), async (req, res) => {
  const q = req.valid.query
  const rows = await svc.withDocNames(await LegalDocument.find(await docFilter(q)).sort('siteId').limit(20000).lean())
  sendCsv(res, 'legal-documents', ['Document ID', 'Site ID', 'ATM ID', 'Franchise', 'Franchise name', 'Signatory', 'Document', 'Version', 'Status', 'Due date', 'Uploads', 'Approved at'], rows.map((d) => [d.docId, d.siteId, d.atmId, d.frId, d.franchiseName, d.signatory, DOC_META[d.kind].title, d.version, d.status, d.dueDate, d.uploads.length, d.approvedAt]))
})
legalRouter.get('/docs/:docId', requireRight('Legal', 'View'), async (req, res) => {
  const d = await LegalDocument.findOne({ docId: p(req.params.docId) }).lean()
  if (!d) throw notFound('Legal document')
  res.json({ ...d, meta: DOC_META[d.kind], events: await LegalEvent.find({ ref: d.docId }).sort('-at').lean() })
})
const uploadBody = z.object({ ...siteRef, kind: z.enum(DOC_KINDS), fileId: z.string().max(40).optional(), fileName: z.string().trim().min(1).max(200), fileSizeKb: z.number().int().min(1).max(1_000_000), siteLoi: z.string().max(60).optional(), remarks: z.string().max(500).optional(), linkStatus: z.string().max(40).optional() }).refine(needSite, 'siteId or atmId is required')
legalRouter.post('/docs/upload', requireRight('Legal', 'Create'), validate({ body: uploadBody }), async (req, res) => {
  const b = req.valid.body
  res.status(201).json(await svc.workspaceUpload({ ...b, siteRef: b.siteId ?? b.atmId }))
})
const issueBody = z.object({ ...siteRef, kind: z.enum(DOC_KINDS), instructions: z.string().trim().min(3).max(1000), dueDate: zIsoDate, fileId: z.string().max(40).optional(), fileName: z.string().max(200).optional(), siteLoi: z.string().max(60).optional() }).refine(needSite, 'siteId or atmId is required')
legalRouter.post('/docs', requireRight('Legal', 'Create'), validate({ body: issueBody }), async (req, res) => {
  const b = req.valid.body
  res.status(201).json(await svc.issueOriginal({ ...b, siteRef: b.siteId ?? b.atmId }))
})
legalRouter.post('/docs/:docId/review', requireRight('Legal', 'Approve'), validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), reason: z.string().trim().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.reviewUpload(p(req.params.docId), req.valid.body.decision, req.valid.body.reason))
})
legalRouter.post('/docs/:docId/revision', requireRight('Legal', 'Edit'), validate({ body: z.object({ instructions: z.string().trim().min(3).max(1000), dueDate: zIsoDate, reason: z.string().trim().min(3).max(500), fileId: z.string().max(40).optional(), fileName: z.string().max(200).optional() }) }), async (req, res) => {
  res.json(await svc.shareRevision(p(req.params.docId), req.valid.body))
})
legalRouter.post('/docs/:docId/reminder', requireRight('Legal', 'Edit'), async (req, res) => {
  res.json(await svc.sendReminder(p(req.params.docId)))
})
legalRouter.post('/docs/:docId/access', requireRight('Legal', 'View'), validate({ body: z.object({ kind: z.enum(['Viewed', 'Downloaded']), source: z.enum(AUDIT_SOURCES).default('Workspace') }) }), async (req, res) => {
  res.json(await svc.recordAccess(p(req.params.docId), req.valid.body.kind, req.valid.body.source))
})
legalRouter.post('/docs/:docId/couriers', requireRight('Legal', 'Edit'), validate({ body: z.object({ direction: zMaster('legalCourierDirections', 60), courier: z.string().trim().min(2).max(60), awb: z.string().trim().min(3).max(40), dispatchedAt: zIsoDate.optional(), remark: z.string().max(300).optional() }) }), async (req, res) => {
  res.status(201).json(await svc.addCourier(p(req.params.docId), req.valid.body))
})
legalRouter.patch('/docs/:docId/couriers/:courierId', requireRight('Legal', 'Edit'), validate({ body: z.object({ status: z.enum(COURIER_STATUSES), deliveredAt: zIsoDate.optional(), receivedBy: z.string().max(100).optional(), remark: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(await svc.updateCourier(p(req.params.docId), p(req.params.courierId), req.valid.body))
})
legalRouter.post('/docs/:docId/esign', requireRight('Legal', 'Edit'), async (req, res) => {
  res.status(201).json(await svc.requestESign(p(req.params.docId)))
})
legalRouter.post('/docs/:docId/esign/refresh', requireRight('Legal', 'View'), async (req, res) => {
  res.json(await svc.refreshESign(p(req.params.docId)))
})

legalRouter.get('/sites/:ref', requireRight('Legal', 'View'), async (req, res) => {
  res.json(await svc.siteRecord(p(req.params.ref)))
})
/** Authorised signatory of a franchise site (Legal Edit; audited). */
const signatoryBody = z.object({
  name: z.string().trim().min(2).max(120),
  designation: z.string().trim().max(80).default(''),
  mobile: z.string().trim().regex(/^[6-9]\d{9}$/, 'Mobile: 10 digits starting 6-9').or(z.literal('')).default(''),
  email: z.string().trim().email().or(z.literal('')).default(''),
}).strict()
legalRouter.put('/sites/:ref/signatory', requireRight('Legal', 'Edit'), validate({ body: signatoryBody }), async (req, res) => {
  res.json(await svc.setSignatory(p(req.params.ref), req.valid.body))
})
legalRouter.get('/audit', requireRight('Legal', 'View'), validate({ query: paginationQuery.extend({ ref: z.string().optional(), siteId: z.string().optional(), event: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(LegalEvent, { ...pickFilters(q, ['ref', 'siteId', 'event']), ...textFilter(q.q, ['ref', 'actor', 'context']) }, q, { defaultSort: '-at' }))
})

// ── Cheques (FM checks) ──
const chequeBase = z.object({
  ...siteRef,
  franchiseeName: z.string().max(150).default(''),
  mobileNumber: z.string().regex(/^[6-9]\d{9}$/).or(z.literal('')).default(''),
  model: z.string().max(20).default(''),
  type: zMaster('chequePartyTypes', 60),
  frBankName: z.string().max(100).default(''),
  frPod: z.string().max(60).default(''),
  frPodDate: z.string().max(10).default(''),
  hitachiChequeNumber: z.string().max(20).default(''),
  dexterChequeNumber: z.string().max(20).default(''),
  podToBank: z.string().max(60).default(''),
  bankPodDate: z.string().max(10).default(''),
  acknowledgement: z.enum(CHEQUE_ACK).default('Pending'),
  dispatchedBy: z.string().max(100).default(''),
  receivedBy: z.string().max(100).default(''),
  courierName: z.string().trim().max(100).default(''),
  dispatchCourier: z.string().trim().max(100).default(''),
  dispatchedTo: z.union([zMaster('chequeDispatchTo', 60), z.literal('')]).default(''),
  documentType: zMaster('chequeDocTypes', 80).default('Cheque Scan PDF'),
  documents: z.array(fileRef).max(20).default([]),
  handoverStaff: z.string().max(100).default(''),
  remark: z.string().max(500).default(''),
  chequeEntries: z.array(z.object({ sn: z.number().int().min(1), bankName: z.string().trim().min(2).max(100), accountNumber: z.string().regex(/^\d{6,18}$/), chequeNumber: z.string().regex(/^\d{6}$/, 'Cheque number: 6 digits'), allottedTo: z.enum(CHEQUE_ALLOTTED) })).min(1).max(20),
})
legalRouter.get('/cheques', requireRight('Legal', 'View'), validate({ query: paginationQuery.extend({ siteId: z.string().optional(), frId: z.string().optional(), type: zMaster('chequePartyTypes', 60).optional(), acknowledgement: z.enum(CHEQUE_ACK).optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(LegalCheque, { deleted: false, ...pickFilters(q, ['siteId', 'frId', 'type', 'acknowledgement']), ...textFilter(q.q, ['chequeId', 'siteId', 'atmId', 'franchiseeName', 'hitachiChequeNumber', 'dexterChequeNumber']) }, q, { defaultSort: '-createdAt' }))
})
legalRouter.get('/cheques/export.csv', requireRight('Legal', 'Export'), async (_req, res) => {
  const rows = await LegalCheque.find({ deleted: false }).sort('chequeId').lean()
  sendCsv(res, 'legal-cheques', ['Record', 'Site ID', 'ATM ID', 'Franchisee', 'Type', 'Hitachi cheque', 'Dexter cheque', 'FR POD', 'POD to bank', 'Acknowledgement', 'Cheques', 'Remark'], rows.map((c) => [c.chequeId, c.siteId, c.atmId, c.franchiseeName, c.type, c.hitachiChequeNumber, c.dexterChequeNumber, c.frPod, c.podToBank, c.acknowledgement, c.chequeEntries.length, c.remark]))
})
legalRouter.get('/cheques/:id', requireRight('Legal', 'View'), async (req, res) => {
  const d = await LegalCheque.findOne({ chequeId: p(req.params.id), deleted: false }).lean()
  if (!d) throw notFound('Cheque record')
  res.json({ ...d, events: await LegalEvent.find({ ref: d.chequeId }).sort('-at').lean() })
})
legalRouter.post('/cheques', requireRight('Legal', 'Create'), validate({ body: chequeBase.refine(needSite, 'siteId or atmId is required') }), async (req, res) => {
  res.status(201).json(await svc.createCheque(req.valid.body))
})
legalRouter.patch('/cheques/:id', requireRight('Legal', 'Edit'), validate({ body: chequeBase.omit({ siteId: true, atmId: true }).partial().strict() }), async (req, res) => {
  res.json(await svc.updateCheque(p(req.params.id), req.valid.body))
})
/** Soft delete (reason mandatory, audited): Legal Delete, or Legal Edit (Legal Team has no global Delete right). */
const softDeleter = requireAnyRight(['Legal', 'Delete'], ['Legal', 'Edit'])
const deleteBody = validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) })
legalRouter.delete('/cheques/:id', softDeleter, deleteBody, async (req, res) => {
  res.json(await svc.deleteCheque(p(req.params.id), req.valid.body.reason))
})

// ── PVC ──
const pvcBase = z.object({ ...siteRef, siteLoi: z.string().max(60).optional(), franchiseName: z.string().max(150).optional(), mobileNumber: z.string().max(15).default(''), model: z.string().max(20).default(''), type: z.enum(PERSON_TYPES).optional(), email: z.string().email().or(z.literal('')).default(''), pvcDate: z.string().max(10).default(''), expiryDate: z.string().max(10).default(''), status: z.enum(PVC_STATUSES).default('Pending'), fileId: z.string().max(40).optional(), fileName: z.string().max(200).optional(), fileSizeKb: z.number().int().min(0).optional(), remark: z.string().max(500).default(''), personId: z.string().max(40).optional() })
/** Person-level PVC compliance (persons, versioned certificates, policy, overrides, reminders, reports). */
legalRouter.use('/pvc-compliance', pvcComplianceRouter)
legalRouter.get('/pvc', requireRight('Legal', 'View'), validate({ query: paginationQuery.extend({ siteId: z.string().optional(), status: z.enum(PVC_STATUSES).optional(), expiringBefore: zIsoDate.optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(LegalPvc, { deleted: false, ...pickFilters(q, ['siteId', 'status']), ...(q.expiringBefore ? { expiryDate: { $ne: '', $lte: q.expiringBefore } } : {}), ...textFilter(q.q, ['pvcId', 'siteId', 'atmId', 'franchiseName']) }, q, { defaultSort: '-createdAt' }))
})
legalRouter.get('/pvc/:id', requireRight('Legal', 'View'), async (req, res) => {
  const d = await LegalPvc.findOne({ pvcId: p(req.params.id), deleted: false }).lean()
  if (!d) throw notFound('PVC record')
  res.json({ ...d, events: await LegalEvent.find({ ref: d.pvcId }).sort('-at').lean() })
})
legalRouter.post('/pvc', requireRight('Legal', 'Create'), validate({ body: pvcBase.refine((o) => needSite(o) || !!o.personId, 'siteId, atmId or personId is required') }), async (req, res) => {
  res.status(201).json(await svc.createPvc(req.valid.body))
})
legalRouter.patch('/pvc/:id', requireRight('Legal', 'Edit'), validate({ body: pvcBase.omit({ siteId: true, atmId: true }).partial().strict() }), async (req, res) => {
  // only the fields actually sent (partial() still fills the schema defaults, which would overwrite / trip the lock)
  const sent = new Set(Object.keys((req.body ?? {}) as Record<string, unknown>))
  res.json(await svc.updatePvc(p(req.params.id), Object.fromEntries(Object.entries(req.valid.body).filter(([k]) => sent.has(k)))))
})
legalRouter.delete('/pvc/:id', softDeleter, deleteBody, async (req, res) => {
  res.json(await svc.deletePvc(p(req.params.id), req.valid.body.reason))
})
/** Active / Expired site PVCs are locked; this unlocks one for correction and keeps the locked values (Legal Approve). */
legalRouter.post('/pvc/:id/request-modification', requireRight('Legal', 'Approve'), validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  res.json(await svc.requestPvcModification(p(req.params.id), req.valid.body.reason))
})

// ── Other documents ──
const otherBase = z.object({ ...siteRef, franchiseeName: z.string().max(150).optional(), mobileNumber: z.string().max(15).default(''), model: z.string().max(20).default(''), email: z.string().trim().max(120).default(''), noticeType: zMaster('noticeTypes', 80).optional(), receivedDate: z.string().max(10).optional(), replyDueDate: z.string().max(10).optional(), category: zMaster('legalOtherCategories', 80), docTitle: z.string().trim().min(2).max(150), docRefNumber: z.string().max(60).default(''), issuingAuthority: z.string().max(150).default(''), issueDate: z.string().max(10).default(''), expiryDate: z.string().max(10).default(''), documents: z.array(fileRef).max(20).default([]), remark: z.string().max(500).default('') })
legalRouter.get('/other-docs', requireRight('Legal', 'View'), validate({ query: paginationQuery.extend({ siteId: z.string().optional(), category: zMaster('legalOtherCategories', 80).optional(), status: z.enum(OTHER_STATUSES).optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(LegalOtherDoc, { deleted: false, ...pickFilters(q, ['siteId', 'category', 'status']), ...textFilter(q.q, ['otherId', 'siteId', 'atmId', 'docTitle', 'docRefNumber', 'franchiseeName']) }, q, { defaultSort: '-createdAt' }))
})
legalRouter.get('/other-docs/:id', requireRight('Legal', 'View'), async (req, res) => {
  const d = await LegalOtherDoc.findOne({ otherId: p(req.params.id), deleted: false }).lean()
  if (!d) throw notFound('Document')
  res.json({ ...d, events: await LegalEvent.find({ ref: d.otherId }).sort('-at').lean() })
})
legalRouter.post('/other-docs', requireRight('Legal', 'Create'), validate({ body: otherBase.refine(needSite, 'siteId or atmId is required') }), async (req, res) => {
  res.status(201).json(await svc.createOtherDoc(req.valid.body))
})
/** Edit details (Legal Edit) and / or set the status (Legal Edit or Approve; Verified needs Approve; reason for Returned / Archived). */
const otherPatch = otherBase.omit({ siteId: true, atmId: true }).partial().extend({ status: z.enum(OTHER_STATUSES).optional(), statusReason: z.string().trim().max(500).optional() }).strict()
legalRouter.patch('/other-docs/:id', requireAnyRight(['Legal', 'Edit'], ['Legal', 'Approve']), validate({ body: otherPatch }), async (req, res) => {
  const [edit, approve] = await Promise.all([moduleRight(req.auth!, 'Legal', 'Edit'), moduleRight(req.auth!, 'Legal', 'Approve')])
  res.json(await svc.updateOtherDoc(p(req.params.id), req.valid.body, { edit, approve }))
})
legalRouter.delete('/other-docs/:id', softDeleter, deleteBody, async (req, res) => {
  res.json(await svc.deleteOtherDoc(p(req.params.id), req.valid.body.reason))
})
legalRouter.post('/other-docs/:id/verify', requireRight('Legal', 'Approve'), validate({ body: z.object({ decision: z.enum(['Verified', 'Action Required']), remark: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.verifyOtherDoc(p(req.params.id), req.valid.body.decision, req.valid.body.remark))
})

/** Franchisee self-service (mobile app): own legal documents + signed-copy upload. */
export const myLegalRouter = Router()
myLegalRouter.use(franchiseeOnly)
myLegalRouter.get('/docs', async (req, res) => {
  const docs = await LegalDocument.find({ frId: req.auth!.franchiseId }, { _id: 0, docId: 1, siteId: 1, atmId: 1, kind: 1, status: 1, version: 1, dueDate: 1, instructions: 1, feedback: 1, versions: 1, 'uploads.uploadId': 1, 'uploads.version': 1, 'uploads.file': 1, 'uploads.uploadedAt': 1, 'uploads.decision': 1, 'uploads.reason': 1, 'couriers.direction': 1, 'couriers.courier': 1, 'couriers.awb': 1, 'couriers.dispatchedAt': 1, 'couriers.status': 1, 'couriers.deliveredAt': 1 }).sort('siteId').lean()
  res.json({ items: docs.map((d) => ({ ...d, meta: DOC_META[d.kind] })) })
})
myLegalRouter.post('/docs/:docId/upload', validate({ body: z.object({ fileId: z.string().max(40).optional(), name: z.string().trim().min(1).max(200), sizeKb: z.number().int().min(1).max(1_000_000) }) }), async (req, res) => {
  res.json(await svc.submitSignedUpload(p(req.params.docId), req.auth!.franchiseId!, req.valid.body))
})
myLegalRouter.post('/docs/:docId/viewed', async (req, res) => {
  const d = await LegalDocument.findOne({ docId: p(req.params.docId), frId: req.auth!.franchiseId }, { _id: 1 }).lean()
  if (!d) throw notFound('Legal document')
  res.json(await svc.recordAccess(p(req.params.docId), 'Viewed', 'Mobile app'))
})

// ── Franchisee: own franchise's cheque / PVC / other-document registers (read-only) ──
const myList = paginationQuery.extend({ siteId: z.string().optional() })
const own = (frId: string | undefined, extra: Record<string, unknown> = {}) => ({ frId: frId ?? '__none__', deleted: false, ...extra })
myLegalRouter.get('/cheques', validate({ query: myList }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(LegalCheque, own(req.auth!.franchiseId, pickFilters(q, ['siteId'])), q, { defaultSort: '-createdAt', projection: { updatedBy: 0, createdBy: 0 } }))
})
myLegalRouter.get('/cheques/:id', async (req, res) => {
  const d = await LegalCheque.findOne(own(req.auth!.franchiseId, { chequeId: p(req.params.id) }), { updatedBy: 0, createdBy: 0 }).lean()
  if (!d) throw notFound('Cheque record')
  res.json(d)
})
/** Franchisee sends a security cheque (cheque details + courier / Speed Post docket + receipt photo). */
myLegalRouter.post(
  '/cheques',
  validate({
    body: z.object({
      siteId: z.string().trim().min(1).max(40),
      chequeNumber: z.string().trim().regex(/^\d{6}$/, 'Cheque number: 6 digits'),
      bankName: z.string().trim().min(2).max(120),
      accountNumber: z.string().trim().regex(/^\d{9,18}$/, 'Account number: 9 to 18 digits'),
      allottedTo: z.enum(['Hitachi', 'Dexter', 'Bank', 'Both']).default('Dexter'),
      purpose: z.string().trim().min(2).max(200),
      courierName: z.string().trim().min(2).max(80),
      docketNumber: z.string().trim().min(3).max(40),
      dispatchDate: zIsoDate,
      chequeFile: fileRef.optional(),
      receiptFile: fileRef.optional(),
    }),
  }),
  async (req, res) => {
    res.status(201).json(await svc.myAddCheque(req.auth!.franchiseId!, req.valid.body))
  },
)
myLegalRouter.get('/pvc', validate({ query: myList }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(LegalPvc, own(req.auth!.franchiseId, pickFilters(q, ['siteId'])), q, { defaultSort: '-createdAt', projection: { updatedBy: 0, createdBy: 0 } }))
})
myLegalRouter.get('/pvc/:id', async (req, res) => {
  const d = await LegalPvc.findOne(own(req.auth!.franchiseId, { pvcId: p(req.params.id) }), { updatedBy: 0, createdBy: 0 }).lean()
  if (!d) throw notFound('PVC record')
  res.json(d)
})
myLegalRouter.get('/other-docs', validate({ query: myList }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(LegalOtherDoc, own(req.auth!.franchiseId, pickFilters(q, ['siteId'])), q, { defaultSort: '-createdAt', projection: { updatedBy: 0, createdBy: 0 } }))
})
myLegalRouter.get('/other-docs/:id', async (req, res) => {
  const d = await LegalOtherDoc.findOne(own(req.auth!.franchiseId, { otherId: p(req.params.id) }), { updatedBy: 0, createdBy: 0 }).lean()
  if (!d) throw notFound('Document')
  res.json(d)
})
