import { Router } from 'express'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { escapeRegex, paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { requireAnyRight, sendCsv } from '../projects/common.js'
import { APP_STATUSES, APPLICANT_TYPES, EMP_STATUSES, KYC_CASE_STATUSES, KYC_DOCS, KycCase, OnboardingApplication, OnboardingEmployee, type OnbEmployeeDoc } from './model.js'
import * as svc from './service.js'

/** Onboarding: applications, KYC verification, employee onboarding. Rights: right(Onboarding, …). */
export const onboardingRouter = Router()
const p = (v: unknown) => String(v)
const reviewer = requireAnyRight(['Onboarding', 'Edit'], ['Onboarding', 'Approve'])
const form = z.record(z.string().max(60), z.unknown()).refine((o) => JSON.stringify(o).length <= 100_000, 'Form too large')

// ── Applications ──
/** `frId`: the application whose approval created this franchise (network.frId) — the franchise dossier reads it. */
onboardingRouter.get('/applications', requireRight('Onboarding', 'View'), validate({ query: paginationQuery.extend({ status: z.enum(APP_STATUSES).optional(), type: z.enum(APPLICANT_TYPES).optional(), state: z.string().optional(), frId: z.string().trim().min(1).max(40).optional() }) }), async (req, res) => {
  const q = req.valid.query
  const page = await paginate(OnboardingApplication, { ...pickFilters(q, ['status', 'type', 'state']), ...(q.frId ? { 'network.frId': q.frId } : {}), ...textFilter(q.q, ['appId', 'applicantName', 'applicantEmail', 'city']) }, q, { defaultSort: '-updatedAt' })
  const counts = Object.fromEntries(await Promise.all(APP_STATUSES.map(async (s) => [s, await OnboardingApplication.countDocuments({ status: s })])))
  // Bank account numbers masked in the list as on GET /applications/:id.
  // Client 09.12.2026: each row carries its KYC case status, so Master data shows the real KYC state of an application.
  const caseIds = page.items.map((a) => a.kycCaseId).filter(Boolean) as string[]
  const kycOf = new Map((caseIds.length ? await KycCase.find({ caseId: { $in: caseIds } }, { caseId: 1, status: 1 }).lean() : []).map((k) => [k.caseId, k.status]))
  res.json({ ...page, items: page.items.map((a) => ({ ...a, kycStatus: a.kycCaseId ? kycOf.get(a.kycCaseId) : undefined, form: { ...(a.form ?? {}), ...('accountNumber' in (a.form ?? {}) ? { accountNumber: svc.maskAccount(a.form.accountNumber) } : {}) } })), counts })
})
onboardingRouter.get('/applications/export.csv', requireRight('Onboarding', 'Export'), async (_req, res) => {
  const rows = await OnboardingApplication.find().sort('appId').lean()
  sendCsv(res, 'onboarding-applications', ['Application ID', 'Applicant', 'Email', 'Type', 'Status', 'State', 'City', 'Submitted', 'KYC case'], rows.map((a) => [a.appId, a.applicantName, a.applicantEmail, a.type, a.status, a.state, a.city, a.submittedAt, a.kycCaseId]))
})
onboardingRouter.get('/applications/:id', requireRight('Onboarding', 'View'), async (req, res) => {
  const a = await OnboardingApplication.findOne({ appId: p(req.params.id) }).lean()
  if (!a) throw notFound('Application')
  res.json({ ...a, form: { ...a.form, accountNumber: svc.maskAccount(a.form.accountNumber) } })
})
const appBody = z.object({ applicantName: z.string().trim().max(150).optional(), applicantEmail: z.string().email().optional(), type: z.enum(APPLICANT_TYPES).optional(), form, submit: z.boolean().default(false), source: z.string().max(40).optional() })
onboardingRouter.post('/applications', requireRight('Onboarding', 'Create'), validate({ body: appBody }), async (req, res) => {
  res.status(201).json(await svc.saveApplication(null, req.valid.body))
})
onboardingRouter.put('/applications/:id', requireRight('Onboarding', 'Edit'), validate({ body: appBody }), async (req, res) => {
  res.json(await svc.saveApplication(p(req.params.id), req.valid.body))
})
/** Soft delete of a DRAFT application (reason mandatory, audited). */
onboardingRouter.delete('/applications/:id', requireAnyRight(['Onboarding', 'Delete'], ['Onboarding', 'Edit']), validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.deleteApplication(p(req.params.id), req.valid.body.reason))
})
/**
 * Status moves. 'KYC pending' is the admin approval of the submitted data and documents (KYC may start after it) and
 * 'Draft' returns the application to the maker for correction — both need the Approve right (maker-checker in the
 * service); 'Under review' (resubmit) needs Edit.
 */
onboardingRouter.post(
  '/applications/:id/status',
  (req, res, next) => requireRight('Onboarding', (req.body as { status?: string } | undefined)?.status === 'Under review' ? 'Edit' : 'Approve')(req, res, next),
  validate({ body: z.object({ status: z.enum(['Under review', 'KYC pending', 'Draft']), note: z.string().max(500).optional() }) }),
  async (req, res) => {
    res.json(await svc.setApplicationStatus(p(req.params.id), req.valid.body.status, req.valid.body.note))
  },
)
/** All documents uploaded for the application (form, PPT, photo, GST / MSME, KYC versions) with upload date. */
onboardingRouter.get('/applications/:id/documents', requireRight('Onboarding', 'View'), async (req, res) => {
  res.json(await svc.applicationDocuments(p(req.params.id)))
})
/** GST certificate after registration: upload (Edit) and verify (Approve). */
onboardingRouter.post('/applications/:id/gst', requireRight('Onboarding', 'Edit'), validate({ body: z.object({ fileId: z.string().max(40).optional(), name: z.string().trim().min(1).max(200), gstin: z.string().trim().max(15).optional() }) }), async (req, res) => {
  res.json(await svc.uploadApplicationGst(p(req.params.id), req.valid.body))
})
onboardingRouter.post('/applications/:id/gst/verify', requireRight('Onboarding', 'Approve'), validate({ body: z.object({ approve: z.boolean(), reason: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.verifyApplicationGst(p(req.params.id), req.valid.body.approve, req.valid.body.reason))
})
onboardingRouter.post('/applications/:id/decision', requireRight('Onboarding', 'Approve'), validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), reason: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.setApplicationStatus(p(req.params.id), req.valid.body.decision, req.valid.body.reason))
})

onboardingRouter.post('/applications/:id/start-installation', requireRight('Onboarding', 'Edit'), validate({ body: z.object({ siteId: z.string().trim().regex(/^[A-Za-z0-9-]{4,40}$/, 'Site ID: 4–40 letters, digits or hyphens'), atmId: z.string().trim().regex(/^([A-Za-z0-9]{4,20})?$/, 'ATM ID: 4–20 letters or digits').optional(), executive: z.string().trim().min(1, 'Select the Project Executive'), crmExecutive: z.string().trim().min(1, 'Select the CRM Executive'), targetDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Target date: YYYY-MM-DD') }) }), async (req, res) => {
  res.json(await svc.startSiteInstallation(p(req.params.id), req.valid.body))
})
onboardingRouter.post('/applications/:id/provision', requireRight('Onboarding', 'Approve'), async (req, res) => {
  res.json(await svc.provisionApplication(p(req.params.id)))
})

// ── KYC ──
/**
 * `region`: the queue region, i.e. the part of the case region after the last comma ("Pune, Maharashtra" → "Maharashtra"),
 * or the whole region when it has no comma (case-insensitive). The list of regions is GET /kyc/regions.
 */
const regionFilter = (region?: string) => (region ? { region: new RegExp(`(^|,)\\s*${escapeRegex(region)}\\s*$`, 'i') } : {})
onboardingRouter.get('/kyc', requireRight('Onboarding', 'View'), validate({ query: paginationQuery.extend({ status: z.enum(KYC_CASE_STATUSES).optional(), franchiseId: z.string().optional(), region: z.string().trim().max(100).optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(KycCase, { ...pickFilters(q, ['status', 'franchiseId']), ...regionFilter(q.region), ...textFilter(q.q, ['caseId', 'applicant', 'loi', 'region', 'franchiseId']) }, q, { defaultSort: '-submittedAt' }))
})
/** Distinct queue regions with case counts, for the region filter (no need to load every case). */
onboardingRouter.get('/kyc/regions', requireRight('Onboarding', 'View'), async (_req, res) => {
  const items = await svc.kycRegions()
  res.json({ items, regions: items.map((r) => r.region) })
})
onboardingRouter.get('/kyc/:id', requireRight('Onboarding', 'View'), async (req, res) => {
  const k = await KycCase.findOne({ caseId: p(req.params.id) }).lean()
  if (!k) throw notFound('KYC case')
  // UAT 06.12 §20: the application's GST certificate status shows on the KYC record too.
  const a = k.applicationId ? await OnboardingApplication.findOne({ appId: k.applicationId }, { gst: 1, 'form.gstin': 1, _id: 0 }).lean() : null
  res.json(a ? { ...k, appGst: { ...(a.gst ?? { status: 'Pending' }), gstin: a.gst?.gstin ?? (a.form as { gstin?: string } | undefined)?.gstin } } : k)
})
const kycFields = z.object({ pan: z.string().regex(/^[A-Za-z]{5}\d{4}[A-Za-z]$/, 'Invalid PAN'), entityType: z.string().max(40), nameOnPan: z.string().trim().min(2).max(150), fatherName: z.string().max(150).optional(), dob: z.string().max(10), aadhaarLast4: z.string().regex(/^\d{4}$/, 'Last 4 digits of Aadhaar only'), address: z.string().max(300) })
onboardingRouter.post('/kyc', requireRight('Onboarding', 'Create'), validate({ body: z.object({ franchiseId: z.string().min(3).max(40), applicant: z.string().max(150).optional(), loi: z.string().max(40).optional(), fields: kycFields }) }), async (req, res) => {
  res.status(201).json(await svc.openKycCase(req.valid.body))
})
onboardingRouter.post('/kyc/:id/documents', requireRight('Onboarding', 'Edit'), validate({ body: z.object({ type: z.enum(KYC_DOCS), fileId: z.string().max(40).optional(), name: z.string().trim().min(1).max(200) }) }), async (req, res) => {
  res.json(await svc.addKycDocVersion(p(req.params.id), req.valid.body.type, req.valid.body))
})
/**
 * Case details a reviewer may correct while the case is open (not Approved). Formats as on opening a case; Aadhaar is
 * the last 4 digits only (a full number is refused); DOB is YYYY-MM-DD, not in the future. Changing PAN, name on PAN
 * or DOB clears the provider check (and "PAN active"), so the PAN check must be run again.
 */
const kycFieldsPatch = z
  .object({
    pan: z.string().trim().regex(/^[A-Za-z]{5}\d{4}[A-Za-z]$/, 'Invalid PAN'),
    entityType: z.string().trim().min(2).max(40),
    nameOnPan: z.string().trim().min(2).max(150),
    fatherName: z.string().trim().max(150),
    dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date of birth must be YYYY-MM-DD').refine((d) => !Number.isNaN(Date.parse(d)) && d <= new Date().toISOString().slice(0, 10), 'Date of birth cannot be in the future'),
    aadhaarLast4: z.string().regex(/^\d{4}$/, 'Last 4 digits of Aadhaar only'),
    address: z.string().trim().min(3).max(300),
  })
  .partial()
  .strict()
onboardingRouter.patch('/kyc/:id', reviewer, validate({ body: z.object({ note: z.string().max(1000).optional(), checklist: z.object({ panActive: z.boolean(), aadhaarConsent: z.boolean(), addressLegible: z.boolean(), rentValid: z.boolean() }).partial().optional(), checkedDocs: z.array(z.enum(KYC_DOCS)).optional(), fields: kycFieldsPatch.optional() }).strict() }), async (req, res) => {
  res.json(await svc.updateKycReview(p(req.params.id), req.valid.body))
})
/** Client 08.12.2026: verify or reject one KYC document; a rejection needs the reason and sends the case back for resubmission. */
onboardingRouter.post('/kyc/:id/document-review', reviewer, validate({ body: z.object({ type: z.enum(KYC_DOCS), status: z.enum(['Verified', 'Rejected']), reason: z.string().trim().max(500).optional() }).strict() }), async (req, res) => {
  res.json(await svc.reviewKycDoc(p(req.params.id), req.valid.body.type, req.valid.body.status, req.valid.body.reason))
})
onboardingRouter.post('/kyc/:id/verify', reviewer, async (req, res) => {
  res.json(await svc.runKycCheck(p(req.params.id)))
})
onboardingRouter.post('/kyc/:id/decision', requireRight('Onboarding', 'Approve'), validate({ body: z.object({ approve: z.boolean(), reason: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.decideKyc(p(req.params.id), req.valid.body.approve, req.valid.body.reason))
})

// ── Employee onboarding ──
const empBody = z.object({
  onboardAs: z.enum(['Permanent', 'Contractual']).optional(),
  fullName: z.string().trim().min(2).max(150),
  mobile: z.string().regex(/^[6-9]\d{9}$/).optional(),
  email: z.string().email().optional(),
  dateOfJoining: z.string().max(10).optional(),
  department: z.string().max(80).optional(),
  designation: z.string().max(80).optional(),
  reportingManager: z.string().max(100).optional(),
  project: z.string().max(100).optional(),
  profile: z.record(z.string().max(60), z.unknown()).refine((o) => JSON.stringify(o).length <= 100_000, 'Profile too large').optional(),
})
onboardingRouter.get('/employees', requireRight('Onboarding', 'View'), validate({ query: paginationQuery.extend({ status: z.enum(EMP_STATUSES).optional(), department: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  const page = await paginate(OnboardingEmployee, { ...pickFilters(q, ['status', 'department']), ...textFilter(q.q, ['onboardingId', 'employeeCode', 'tpCode', 'fullName', 'email', 'mobile']) }, q, { defaultSort: '-createdAt' })
  res.json({ ...page, items: page.items.map((e) => svc.maskEmployee(e as OnbEmployeeDoc)) })
})
onboardingRouter.get('/employees/:id', requireRight('Onboarding', 'View'), async (req, res) => {
  const e = await OnboardingEmployee.findOne({ $or: [{ onboardingId: p(req.params.id) }, { employeeCode: p(req.params.id) }, { tpCode: p(req.params.id) }] }).lean()
  if (!e) throw notFound('Employee onboarding record')
  res.json(svc.maskEmployee(e))
})
onboardingRouter.post('/employees', requireRight('Onboarding', 'Create'), validate({ body: empBody }), async (req, res) => {
  res.status(201).json(await svc.saveOnbEmployee(null, req.valid.body))
})
onboardingRouter.patch('/employees/:id', requireRight('Onboarding', 'Edit'), validate({ body: empBody.partial().strict() }), async (req, res) => {
  res.json(await svc.saveOnbEmployee(p(req.params.id), req.valid.body))
})
/** Soft delete of a not-yet-activated (Pending, no employee id) onboarding record (reason mandatory, audited). */
onboardingRouter.delete('/employees/:id', requireAnyRight(['Onboarding', 'Delete'], ['Onboarding', 'Edit']), validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.deleteOnbEmployee(p(req.params.id), req.valid.body.reason))
})
onboardingRouter.post('/employees/:id/status', requireRight('Onboarding', 'Approve'), validate({ body: z.object({ status: z.enum(EMP_STATUSES), reason: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(await svc.setOnbEmployeeStatus(p(req.params.id), req.valid.body.status, req.valid.body.reason))
})
