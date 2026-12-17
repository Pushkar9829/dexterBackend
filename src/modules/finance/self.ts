// Franchise self-service finance (/my/finance/*): a Franchisee submits and follows its own GST invoices, CLF payments,
// security deposits and A/C change requests. Records go into the SAME registers the Finance team works on (same
// collections, validation hooks and maker-checker), created directly in Submitted state (workflow "Submit" fires), and
// every read / write is scoped to the caller's own franchise and sites. Staff-only fields (deductions, payment / invoice
// status, verification, refunds) cannot be sent.
import { Router, type Request } from 'express'
import { z } from 'zod'
import { badRequest, forbidden, notFound } from '../../lib/errors.js'
import { paginate, paginationQuery } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { StoredFile } from '../files/model.js'
import { Site } from '../sites/model.js'
import { zDate, zPaise } from '../payout/common.js'
import { acChangeRequests } from './accounts/index.js'
import { clf, CLF_STATUS } from './clf/index.js'
import { FIN_STATUSES } from './engine.js'
import { gstInvoices } from './gst/index.js'
import { myGroup } from './groups.js'
import { SD_PAYMENT_TYPES, sd } from './sd/index.js'
import { zMaster } from '../../lib/masters.js'
import { GSTIN_RE } from '../../providers/gsp.js'
import { zAcc, zFy, zIfsc, zMobile, zPan, zText, zUtr } from './shared.js'

const siteRef = { atmId: z.string().trim().min(3).max(20).optional(), siteId: z.string().trim().min(3).max(40).optional() }
const particulars = z.object({ nameAsPerBank: zText(160).min(2), bankName: zText(80).min(2), accountNumber: zAcc, ifscCode: zIfsc, nameOnPan: zText(160).optional(), panNo: zPan.optional(), aadhaarLinkedMobile: zMobile.optional(), emailId: z.string().email().optional(), reasonForChange: zText(300).optional() })

const KINDS = {
  'gst-invoices': {
    mod: gstInvoices,
    files: ['invoiceFileId'],
    body: z.object({
      ...siteRef,
      fYear: zFy,
      month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
      gstNumber: z.string().trim().toUpperCase().regex(GSTIN_RE).optional(),
      invoiceNumber: z.string().trim().min(1).max(16).regex(/^[A-Za-z0-9/-]+$/, 'Invoice no: letters, digits, / and - (max 16, GST rule)'),
      invoiceDate: zDate,
      basicAmount: zPaise,
      gstRatePct: z.union([z.literal(0), z.literal(5), z.literal(12), z.literal(18), z.literal(28)]).default(18),
      interState: z.boolean().default(false),
      roundOff: z.number().int().min(-99).max(99).default(0),
      remark: zText(500).default(''),
      invoiceFileId: z.string().max(40),
    }).strict(),
    fixed: { invoiceStatus: 'Pending at Team', paymentStatus: 'Pending', tds: 0, cashShortageDeduction: 0, disputeDeduction: 0, chargebackDeduction: 0, gstRelatedDeduction: 0, paidAmount: 0, sapCode: '' },
  },
  clf: {
    mod: clf,
    files: ['receiptFileId'],
    body: z.object({
      ...siteRef,
      clfStatus: z.enum(CLF_STATUS),
      clfAmount: zPaise.refine((n) => n > 0, 'CLF amount must be greater than 0'),
      paymentType: zMaster('paymentModes'),
      paymentDate: zDate.optional(),
      transactionDate: zDate.optional(),
      transferTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      settlementBank: zText(80).min(2),
      hpyCode: zText(40).optional(),
      hpyAccount: zText(40).optional(),
      utr: zUtr,
      senderName: zText(120).optional(),
      senderContact: zText(20).optional(),
      senderAccountNumber: zAcc.optional(),
      senderIfsc: zIfsc.optional(),
      receiptFileId: z.string().max(40).optional(),
    }).strict(),
    fixed: {},
  },
  'security-deposits': {
    mod: sd,
    files: ['attachmentFileId'],
    body: z.object({
      ...siteRef,
      paymentType: z.enum(SD_PAYMENT_TYPES),
      paymentDate: zDate.optional(),
      transactionDate: zDate.optional(),
      transferTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      txnNumber: z.string().trim().min(4).max(40),
      amount: zPaise.refine((n) => n > 0, 'Amount must be greater than 0'),
      depositCategory: zMaster('depositCategories'),
      frBankName: zText(80).min(2),
      accountHolder: zText(120).min(2),
      frAccount: zAcc,
      frIfsc: zIfsc,
      branchName: zText(120).optional(),
      attachmentFileId: z.string().max(40).optional(),
    }).strict(),
    fixed: {},
  },
  'ac-change-requests': {
    mod: acChangeRequests,
    files: ['documentFileIds'],
    body: z.object({
      ...siteRef,
      mobileNo: zMobile,
      emailId: z.string().email().optional(),
      requestDate: zDate,
      hasSettlementChange: z.boolean().default(true),
      settlementNew: particulars.optional(),
      hasPayoutChange: z.boolean().default(false),
      payoutNew: particulars.optional(),
      documentFileIds: z.array(z.string().max(40)).min(1).max(20),
      note: zText(500).optional(),
    }).strict(),
    fixed: {},
  },
} as const
type Kind = keyof typeof KINDS
const kindZ = z.enum(Object.keys(KINDS) as [Kind, ...Kind[]])

const frOf = (req: Request) => {
  const fr = req.auth!.franchiseId
  if (!fr) throw forbidden('Your account is not linked to a franchise', 'NO_FRANCHISE')
  return fr
}
/** The site must belong to the caller's franchise (404 otherwise — other franchises' sites are invisible). */
async function ownSite(frId: string, ref: { atmId?: string; siteId?: string }) {
  if (!ref.atmId && !ref.siteId) throw badRequest('Select your site (atmId or siteId)', undefined, 'SITE_REQUIRED')
  const s = await Site.findOne({ frId, ...(ref.atmId ? { atmId: ref.atmId.toUpperCase() } : {}), ...(ref.siteId ? { siteId: ref.siteId } : {}) }, { siteId: 1, atmId: 1 }).lean()
  if (!s) throw notFound('Site')
  return s
}
/** Attachments must be files the caller uploaded (or files of the caller's franchise). */
async function ownFiles(req: Request, ids: string[]) {
  if (!ids.length) return
  const found = await StoredFile.find({ fileId: { $in: ids }, $or: [{ uploadedBy: req.auth!.userId }, { frId: frOf(req) }] }, { fileId: 1 }).lean()
  const missing = ids.filter((id) => !found.some((f) => f.fileId === id))
  if (missing.length) throw badRequest(`Unknown file id(s): ${missing.join(', ')} — upload via /files first`, { missing }, 'UNKNOWN_FILE')
}
/** Fields the franchise never sees (e.g. the SD e-mail conversation PDF kept for the CRM, UAT 04.12.2026). */
const STAFF_ONLY = ['conversationPdfFileId']
const staffOnly = (d: Record<string, any>) => (d?.data ? { ...d, data: Object.fromEntries(Object.entries(d.data).filter(([k]) => !STAFF_ONLY.includes(k))) } : d)
const VIEW = { _id: 0, recordId: 1, module: 1, status: 1, data: 1, siteId: 1, atmId: 1, frId: 1, version: 1, rejectReason: 1, approvedAt: 1, createdAt: 1, updatedAt: 1, 'ext.irn': 1, 'ext.irnStatus': 1 } as const

export const myFinanceRouter = Router()
/** Director view of the franchise's PAN group (Finance spec Part 2). */
myFinanceRouter.get('/group', myGroup)
myFinanceRouter.get('/summary', async (req, res) => {
  const frId = frOf(req)
  const out: Record<string, Record<string, number>> = {}
  for (const k of Object.keys(KINDS) as Kind[]) out[k] = Object.fromEntries(await Promise.all(FIN_STATUSES.map(async (s) => [s, await KINDS[k].mod.model.countDocuments({ frId, status: s })] as const)))
  res.json({ frId, modules: out })
})
myFinanceRouter.get('/:kind', validate({ params: z.object({ kind: kindZ }), query: paginationQuery.extend({ status: z.enum(FIN_STATUSES).optional(), atmId: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  const filter: Record<string, unknown> = { frId: frOf(req), ...(q.status ? { status: q.status } : {}), ...(q.atmId ? { atmId: String(q.atmId).toUpperCase() } : {}) }
  const page = await paginate(KINDS[req.valid.params.kind as Kind].mod.model as any, filter, q, { projection: VIEW as any })
  res.json({ ...page, items: (page.items as Record<string, any>[]).map(staffOnly) })
})
myFinanceRouter.get('/:kind/:id', validate({ params: z.object({ kind: kindZ, id: z.string().max(40) }) }), async (req, res) => {
  const d = await (KINDS[req.valid.params.kind as Kind].mod.model as any).findOne({ recordId: req.valid.params.id, frId: frOf(req) }, VIEW).lean()
  if (!d) throw notFound('Record')
  res.json(staffOnly(d))
})
myFinanceRouter.post('/:kind', validate({ params: z.object({ kind: kindZ }) }), async (req, res) => {
  const k = KINDS[req.valid.params.kind as Kind]
  const parsed = k.body.safeParse(req.body ?? {})
  if (!parsed.success) throw badRequest('Request validation failed', parsed.error.issues.map((i) => ({ location: 'body', path: i.path.join('.'), message: i.message })), 'VALIDATION_ERROR')
  const { atmId, siteId, ...data } = parsed.data as Record<string, any>
  const site = await ownSite(frOf(req), { atmId, siteId })
  await ownFiles(req, k.files.flatMap((f) => (Array.isArray(data[f]) ? data[f] : data[f] ? [data[f]] : [])))
  const rec = await (k.mod.create as (i: any) => Promise<any>)({ ...data, ...k.fixed, atmId: site.atmId, submit: true })
  const { _id, trail: _t, versions: _v, ...view } = rec
  void _id
  res.status(201).json(staffOnly(view))
})
