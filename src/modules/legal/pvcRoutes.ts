import { Router, type Request } from 'express'
import { assertAccess } from '../access/enforce.js'
import { z } from 'zod'
import { zMaster } from '../../lib/masters.js'
import { escapeRegex } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { requireAnyRight, sendCsv } from '../projects/common.js'
import { ROLES } from '../../config/constants.js'
import { BLOCK_LEVELS, NOTIFICATION_TYPES, PERSON_TYPES, PVC_OPERATIONS } from './pvcModel.js'
import * as pvc from './pvcService.js'

const p = (v: unknown) => String(v)
const certBody = z.object({
  certificateNumber: z.string().trim().max(100).optional(),
  issuingAuthority: z.string().trim().max(200).optional(),
  policeStation: z.string().trim().max(200).optional(),
  issueDate: zIsoDate.optional(),
  expiryDate: zIsoDate.optional(),
  fileId: z.string().max(40).optional(),
  fileName: z.string().trim().max(255).optional(),
  fileSizeKb: z.number().int().min(0).max(1_000_000).optional(),
  remark: z.string().max(500).optional(),
  sitePvcId: z.string().max(40).optional(),
})
const reason = z.string().trim().min(3).max(500)

/**
 * Staff PVC compliance (mounted at /legal/pvc-compliance, behind blockFranchisee). Rights: Legal View to read,
 * Legal Create to add persons / upload, Legal Edit to edit / exit / remind. Verify, final approval, modification
 * requests and overrides are further limited to the roles named in the PVC policy (maker-checker across the three).
 */
export const pvcComplianceRouter = Router()

pvcComplianceRouter.get('/policy', requireRight('Legal', 'View'), async (_req, res) => {
  res.json(await pvc.getPvcPolicy())
})
/** Phase 4: catalogue key legal.pvc-policy · Edit (legacy: Super Admin / Admin). */
const adminOnly = (req: Request) => assertAccess(req.auth, 'legal.pvc-policy', 'Edit', { message: 'The PVC compliance policy is changed by Super Admin and Admin.' })
const lvl = z.enum(BLOCK_LEVELS)
const roles = z.array(z.enum(ROLES)).max(ROLES.length)
const policyBody = z.object({
  name: z.string().trim().min(3).max(120),
  active: z.boolean(),
  mandatory: z.boolean(),
  applicablePersonTypes: z.array(z.enum(PERSON_TYPES)).max(PERSON_TYPES.length),
  reminders: z.object({ d30: z.boolean(), d15: z.boolean(), d7: z.boolean(), daily: z.boolean(), afterExpiry: z.boolean(), notSubmitted: z.boolean() }).partial(),
  expiringSoonDays: z.number().int().min(7).max(120),
  escalationEnabled: z.boolean(),
  escalateAfterDays: z.number().int().min(1).max(30),
  acknowledgementRequired: z.boolean(),
  reuploadAfterApprovalRestricted: z.boolean(),
  overrideAllowed: z.boolean(),
  maxOverrideDays: z.number().int().min(1).max(365),
  waiverCountsAsCompliant: z.boolean(),
  blockingEnabled: z.boolean(),
  levels: z.object({ notSubmitted: lvl, pendingVerification: lvl, rejected: lvl, modificationRequired: lvl, expired: lvl, expiringSoon: lvl }).partial(),
  restrictedOperations: z.array(z.enum(PVC_OPERATIONS)).max(PVC_OPERATIONS.length),
  verifierRoles: roles,
  approverRoles: roles,
  overrideRoles: roles,
  complianceEmployeeIds: z.array(z.string().max(40)).max(20),
}).partial().strict()
pvcComplianceRouter.put('/policy', requireRight('Legal', 'View'), validate({ body: policyBody }), async (req, res) => {
  await adminOnly(req)
  res.json(await pvc.updatePvcPolicy(req.valid.body))
})

pvcComplianceRouter.get('/dashboard', requireRight('Legal', 'View'), async (_req, res) => {
  res.json(await pvc.dashboard())
})
/** Compliance gate for other modules / screens (spec §34 GET /pvc/compliance/check/{personId}). */
pvcComplianceRouter.get('/check/:ref', requireRight('Legal', 'View'), async (req, res) => {
  res.json(await pvc.checkPvcCompliance(p(req.params.ref)))
})

// ── persons (PVC master) ──
const personList = z.object({
  q: z.string().max(100).optional(),
  personType: z.enum(PERSON_TYPES).optional(),
  frId: z.string().max(40).optional(),
  status: z.enum(['Active', 'Exited']).optional(),
  compliance: z.enum(['COMPLIANT', 'WARNING', 'NON_COMPLIANT', 'NOT_REQUIRED', 'EXITED', 'WAIVED']).optional(),
  reason: z.string().max(40).optional(),
})
async function persons(q: z.infer<typeof personList>) {
  const rx = q.q?.trim() ? new RegExp(escapeRegex(q.q.trim()), 'i') : null
  const filter: Record<string, unknown> = { ...(q.personType ? { personType: q.personType } : {}), ...(q.frId ? { frId: q.frId } : {}), ...(q.status ? { status: q.status } : {}) }
  if (rx) filter.$or = ['personId', 'name', 'employeeId', 'frId', 'franchiseName', 'mobile', 'email'].map((f) => ({ [f]: rx }))
  const rows = await pvc.personRows(filter)
  return rows.filter((r) => (!q.compliance || r.compliance.complianceStatus === q.compliance) && (!q.reason || r.compliance.reason === q.reason))
}
pvcComplianceRouter.get('/persons', requireRight('Legal', 'View'), validate({ query: personList }), async (req, res) => {
  const items = await persons(req.valid.query)
  res.json({ items, total: items.length })
})
pvcComplianceRouter.get('/persons/export.csv', requireRight('Legal', 'Export'), validate({ query: personList }), async (req, res) => {
  const rows = await persons(req.valid.query)
  sendCsv(res, 'pvc-compliance-master', ['Person ID', 'Person', 'Person type', 'Franchise', 'Master franchise', 'PVC mandatory', 'Person status', 'Compliance', 'Status', 'Reason', 'Certificate number', 'Issue date', 'Expiry date', 'Days remaining', 'Verification', 'Approval', 'Last notification', 'Reminders not acknowledged', 'Override until'],
    rows.map((r) => [r.personId, r.name, r.personType, r.franchiseName ?? r.frId ?? '', r.masterFrId ?? '', r.pvcMandatory ? 'Yes' : 'No', r.status, r.compliance.complianceStatus, r.compliance.status, r.compliance.reason ?? '', r.current?.certificateNumber ?? '', r.current?.issueDate ?? '', r.current?.expiryDate ?? '', r.compliance.daysRemaining ?? '', (r.current ?? r.pending)?.verificationStatus ?? '', (r.current ?? r.pending)?.approvalStatus ?? '', r.lastNotification ? `${r.lastNotification.type} · ${r.lastNotification.status}` : '', r.ackPending, r.compliance.override?.endDate ?? '']))
})
pvcComplianceRouter.get('/persons/:id', requireRight('Legal', 'View'), async (req, res) => {
  res.json(await pvc.personDetail(p(req.params.id)))
})
const personBody = z.object({
  personType: z.enum(PERSON_TYPES),
  name: z.string().trim().min(2).max(200).optional(),
  mobile: z.string().trim().regex(/^[6-9]\d{9}$/, 'Mobile: 10 digits starting 6-9').optional(),
  email: z.string().trim().email().optional(),
  employeeId: z.string().trim().max(40).optional(),
  frId: z.string().trim().max(40).optional(),
  masterFrId: z.string().trim().max(40).optional(),
  managerEmployeeId: z.string().trim().max(40).optional(),
  pvcMandatory: z.boolean().optional(),
  joinedAt: zIsoDate.optional(),
}).strict()
pvcComplianceRouter.post('/persons', requireRight('Legal', 'Create'), validate({ body: personBody }), async (req, res) => {
  res.status(201).json(await pvc.createPerson(req.valid.body))
})
pvcComplianceRouter.patch('/persons/:id', requireRight('Legal', 'Edit'), validate({ body: z.object({ name: z.string().trim().min(2).max(200), mobile: z.string().trim().max(15), email: z.string().trim().email().or(z.literal('')), managerEmployeeId: z.string().max(40), pvcMandatory: z.boolean(), personType: z.enum(PERSON_TYPES) }).partial().strict() }), async (req, res) => {
  res.json(await pvc.updatePerson(p(req.params.id), req.valid.body))
})
pvcComplianceRouter.post('/persons/:id/exit', requireRight('Legal', 'Edit'), validate({ body: z.object({ reason, date: zIsoDate.optional() }) }), async (req, res) => {
  res.json(await pvc.exitPerson(p(req.params.id), req.valid.body.reason, req.valid.body.date))
})
pvcComplianceRouter.post('/persons/:id/reactivate', requireRight('Legal', 'Edit'), validate({ body: z.object({ note: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await pvc.reactivatePerson(p(req.params.id), req.valid.body.note))
})
pvcComplianceRouter.post('/persons/:id/remind', requireRight('Legal', 'Edit'), validate({ body: z.object({ note: z.string().max(300).optional() }) }), async (req, res) => {
  res.status(201).json(await pvc.sendManualReminder(p(req.params.id), req.valid.body.note))
})
pvcComplianceRouter.post('/persons/:id/certificates', requireRight('Legal', 'Create'), validate({ body: certBody.extend({ submit: z.boolean().default(true) }) }), async (req, res) => {
  const { submit, ...b } = req.valid.body
  res.status(201).json(await pvc.submitCertificate(p(req.params.id), b, { submit, source: 'Workspace' }))
})

// ── certificates ──
pvcComplianceRouter.patch('/certificates/:certId', requireRight('Legal', 'Edit'), validate({ body: certBody.strict() }), async (req, res) => {
  res.json(await pvc.editCertificate(p(req.params.certId), req.valid.body))
})
pvcComplianceRouter.post('/certificates/:certId/submit', requireRight('Legal', 'Create'), async (req, res) => {
  res.json(await pvc.submitDraft(p(req.params.certId)))
})
pvcComplianceRouter.post('/certificates/:certId/start-verification', requireRight('Legal', 'Approve'), async (req, res) => {
  res.json(await pvc.startVerification(p(req.params.certId)))
})
pvcComplianceRouter.post('/certificates/:certId/verify', requireAnyRight(['Legal', 'Approve'], ['Legal', 'Reject']), validate({ body: z.object({ decision: z.enum(['Verified', 'Rejected']), remark: z.string().trim().max(500).optional() }) }), async (req, res) => {
  res.json(await pvc.verifyCertificate(p(req.params.certId), req.valid.body.decision, req.valid.body.remark))
})
pvcComplianceRouter.post('/certificates/:certId/approve', requireAnyRight(['Legal', 'Approve'], ['Legal', 'Reject']), validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), remark: z.string().trim().max(500).optional() }) }), async (req, res) => {
  res.json(await pvc.approveCertificate(p(req.params.certId), req.valid.body.decision, req.valid.body.remark))
})
pvcComplianceRouter.post('/certificates/:certId/request-modification', requireRight('Legal', 'Approve'), validate({ body: z.object({ code: zMaster('pvcModificationReasons', 80), remark: reason }) }), async (req, res) => {
  res.json(await pvc.requestModification(p(req.params.certId), req.valid.body.code, req.valid.body.remark))
})
pvcComplianceRouter.delete('/certificates/:certId', requireAnyRight(['Legal', 'Delete'], ['Legal', 'Edit']), validate({ body: z.object({ reason }) }), async (req, res) => {
  res.json(await pvc.deleteCertificate(p(req.params.certId), req.valid.body.reason))
})

// ── overrides ──
pvcComplianceRouter.get('/overrides', requireRight('Legal', 'View'), validate({ query: z.object({ status: z.enum(['Active', 'Scheduled', 'Expired', 'Revoked']).optional(), personId: z.string().max(40).optional() }) }), async (req, res) => {
  const q = req.valid.query
  const rows = await pvc.listOverrides(q.personId ? { personId: q.personId } : {})
  const items = q.status ? rows.filter((r) => r.status === q.status) : rows
  res.json({ items, total: items.length })
})
pvcComplianceRouter.post('/persons/:id/overrides', requireRight('Legal', 'View'), validate({ body: z.object({ kind: z.enum(['Override', 'Waiver']).default('Override'), reason: z.string().trim().min(10).max(500), remarks: z.string().max(500).optional(), startDate: zIsoDate.optional(), endDate: zIsoDate }) }), async (req, res) => {
  res.status(201).json(await pvc.createOverride(p(req.params.id), req.valid.body))
})
pvcComplianceRouter.post('/overrides/:id/revoke', requireRight('Legal', 'View'), validate({ body: z.object({ reason }) }), async (req, res) => {
  res.json(await pvc.revokeOverride(p(req.params.id), req.valid.body.reason))
})

// ── notifications & acknowledgement ──
pvcComplianceRouter.get('/notifications', requireRight('Legal', 'View'), validate({ query: z.object({ personId: z.string().max(40).optional(), type: z.enum(NOTIFICATION_TYPES).optional(), status: z.enum(['Pending', 'Sent', 'Delivered', 'Viewed', 'Acknowledged', 'Cancelled']).optional(), escalated: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
  const q = req.valid.query
  const items = await pvc.listNotifications({ ...(q.personId ? { personId: q.personId } : {}), ...(q.type ? { type: q.type } : {}), ...(q.status ? { status: q.status } : {}), ...(q.escalated === 'true' ? { escalationLevel: { $gt: 0 } } : q.escalated === 'false' ? { escalationLevel: 0 } : {}) })
  res.json({ items, total: items.length })
})
/** Record an acknowledgement received another way (phone, visit): Legal Edit, note mandatory. */
pvcComplianceRouter.post('/notifications/:id/acknowledge', requireRight('Legal', 'Edit'), validate({ body: z.object({ note: reason }) }), async (req, res) => {
  res.json(await pvc.acknowledge(p(req.params.id), 'any', req.valid.body.note))
})
/** Run the daily job now (Super Admin / Admin): expiry, reminders, escalation. */
pvcComplianceRouter.post('/run-daily', requireRight('Legal', 'View'), async (req, res) => {
  await adminOnly(req)
  res.json(await pvc.runPvcDaily())
})

/**
 * Self-service "My PVC" (mounted at /my/pvc before the franchise-only /my router): every signed-in user — staff
 * (employees, field officers, engineers) and franchisees — sees and uploads THEIR OWN PVC. No Legal rights needed;
 * a franchisee also manages the PVC of the franchise's own staff.
 */
export const myPvcRouter = Router()
const me = (req: Request) => ({ userId: req.auth!.userId, role: req.auth!.role, employeeId: req.auth!.employeeId, franchiseId: req.auth!.franchiseId, name: req.auth!.name, email: req.auth!.email, ownFranchiseOnly: req.auth!.ownFranchiseOnly })
myPvcRouter.get('/', async (req, res) => {
  res.json(await pvc.myPvc(me(req)))
})
myPvcRouter.post('/upload', validate({ body: certBody.omit({ sitePvcId: true }).extend({ personId: z.string().max(40).optional(), source: z.enum(['Self-service', 'Mobile app']).optional() }) }), async (req, res) => {
  res.status(201).json(await pvc.myUpload(me(req), req.valid.body))
})
myPvcRouter.post('/staff', validate({ body: z.object({ name: z.string().trim().min(2).max(200), mobile: z.string().trim().regex(/^[6-9]\d{9}$/, 'Mobile: 10 digits starting 6-9').optional(), personType: z.enum(['Employee', 'Vendor']).optional() }) }), async (req, res) => {
  res.status(201).json(await pvc.myAddStaff(me(req), req.valid.body))
})
myPvcRouter.post('/notifications/:id/acknowledge', validate({ body: z.object({ note: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(await pvc.myAcknowledge(me(req), p(req.params.id), req.valid.body.note))
})
