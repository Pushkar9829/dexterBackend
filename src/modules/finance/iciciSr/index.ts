// ICICI SR (client spec "Final Draft for Web CRM – 14.11.2026": page & database development). An ICICI SR is a
// settlement / fund request raised for an ATM whose settlement is mapped to ICICI (Account Mapping type "ICICI SR",
// backend mapping type 'ICICI'). One finance engine record per SR (Draft → Submitted → Approved, maker-checker, audit,
// versions, correction). Business status of the SR itself: Raised → Credited | Rejected.
// The ATM ID fills the FR name and the ICICI bank / account / SOL-ID / HPY code from the site's ICICI account mapping
// (approved mapping first, else the Site Master account when its type is ICICI); the mapping record id is kept as the link.
// Extra routes (mounted before the engine router, finance/index.ts): /options, /lookup/:atm, /export, /:id/mail (the
// "<ATM ID>_ICICI SR_<DD.Mon.YYYY>" e-mail of the client's sample, editable template ICICI_SR_MAIL — mail.ts).
import { Router } from 'express'
import { z } from 'zod'
import { sess } from '../../../db/transaction.js'
import { badRequest } from '../../../lib/errors.js'
import { escapeRegex } from '../../../lib/pagination.js'
import { validate } from '../../../lib/validate.js'
import { requireRight } from '../../../middleware/rbac.js'
import { audit } from '../../audit/service.js'
import { Franchise } from '../../franchises/model.js'
import type { Col } from '../../opsintel/shared.js'
import { zDate, zPaise } from '../../payout/common.js'
import { Site } from '../../sites/model.js'
import { financeModel, financeModule, FIN_STATUSES } from '../engine.js'
import { scopeOfReq } from '../scope.js'
import { requireFiles, zFileIds, zIfsc, zText, zUtr } from '../shared.js'
import { rupeesOf, sendSheet } from '../sheet.js'
import { ensureIciciSrTemplate, ICICI_SR_TEMPLATE_CODE, ICICI_SR_VARS, sendSrMail, srMailPreview } from './mail.js'

export const SR_STATUSES = ['Raised', 'Credited', 'Rejected'] as const

const body = z.object({
  srDate: zDate,
  srNumber: zText(40).min(2, 'Enter the SR number'),
  frName: zText(160).optional(),
  bankName: zText(80).optional(),
  accountNumber: z.string().trim().regex(/^[A-Za-z0-9]{4,30}$/, 'Account number: 4-30 letters / digits').optional(),
  ifscCode: zIfsc.optional(),
  branchSolId: zText(20).optional(),
  hpyCode: zText(40).optional(),
  mappingRecordId: zText(30).optional(), // server: the ICICI account mapping used
  mappingStatus: zText(40).optional(), // server: Mapped / Mapping pending approval / Not mapped
  requestedAmount: zPaise.refine((n) => n > 0, 'Requested amount must be more than 0'),
  approvedAmount: zPaise.optional(),
  creditDate: zDate.optional(),
  utrNumber: zUtr.optional(),
  srStatus: z.enum(SR_STATUSES).default('Raised'),
  remarks: zText(500).optional(),
  documentFileIds: zFileIds,
})
type D = z.infer<typeof body>

/** The site's ICICI mapping: approved first (latest effective date), else a pending one; plus the Site Master account if ICICI. */
export async function iciciMappingOf(siteId: string) {
  const m = financeModel<any>('settlement-mappings')
  const proj = { recordId: 1, status: 1, data: 1 }
  const rec: any =
    (await m.findOne({ siteId, status: 'Approved', 'data.mappingType': 'ICICI' }, proj, sess()).sort({ 'data.effectiveDate': -1, updatedAt: -1 }).lean()) ??
    (await m.findOne({ siteId, status: { $in: ['Draft', 'Submitted', 'Verified'] }, 'data.mappingType': 'ICICI' }, proj, sess()).sort({ updatedAt: -1 }).lean())
  const site = await Site.findOne({ siteId }, { account: 1, frId: 1 }, sess()).lean()
  const acc = site?.account?.type === 'ICICI' ? site.account : undefined
  const fr = site ? await Franchise.findOne({ frId: site.frId }, { name: 1 }, sess()).lean() : null
  return {
    mappingRecordId: rec?.recordId as string | undefined,
    mappingStatus: rec ? (rec.status === 'Approved' ? 'Mapped' : 'Mapping pending approval') : acc?.accountNo ? 'Mapped (Site Master)' : 'Not mapped',
    frName: (rec?.data?.franchiseeName as string | undefined) || fr?.name,
    bankName: (rec?.data?.bankName as string | undefined) || acc?.bank || (rec || acc ? 'ICICI Bank' : undefined),
    accountNumber: (rec?.data?.accountNumber as string | undefined) || acc?.accountNo,
    ifscCode: (rec?.data?.ifscCode as string | undefined) || acc?.ifsc,
    branchSolId: rec?.data?.branchSolId as string | undefined,
    hpyCode: rec?.data?.hpyCode as string | undefined,
  }
}

export const iciciSr = financeModule({
  key: 'icici-sr',
  label: 'ICICI SR',
  prefix: 'ISR',
  site: 'required',
  body,
  computed: ['mappingRecordId', 'mappingStatus'],
  searchFields: ['srNumber', 'frName', 'accountNumber', 'hpyCode', 'utrNumber', 'remarks'],
  filterFields: ['srStatus'],
  unique: [{ fields: ['srNumber'], message: 'This SR number is already recorded' }],
  hooks: {
    async prepare(d0, { site }) {
      await requireFiles(d0.documentFileIds ?? [])
      const m = site ? await iciciMappingOf(site.siteId) : null
      // bank fields typed on the form win; blanks are filled from the mapping
      return {
        ...d0,
        frName: d0.frName || m?.frName,
        bankName: d0.bankName || m?.bankName,
        accountNumber: d0.accountNumber || m?.accountNumber,
        ifscCode: d0.ifscCode || m?.ifscCode,
        branchSolId: d0.branchSolId || m?.branchSolId,
        hpyCode: d0.hpyCode || m?.hpyCode,
        mappingRecordId: m?.mappingRecordId,
        mappingStatus: m?.mappingStatus,
      } as D
    },
    check(d: D) {
      if (d.approvedAmount !== undefined && d.approvedAmount > d.requestedAmount)
        throw badRequest('Approved / credited amount cannot be more than the requested amount', { fields: ['approvedAmount'] }, 'AMOUNT_ABOVE_REQUEST')
      if (d.creditDate && d.creditDate < d.srDate) throw badRequest('Credit date cannot be before the SR date', { fields: ['creditDate'] }, 'DATE_ORDER')
      if (d.srStatus === 'Credited') {
        const miss = (['approvedAmount', 'creditDate', 'utrNumber'] as const).filter((k) => !d[k])
        if (miss.length) throw badRequest(`A credited SR needs ${miss.join(', ')}`, { fields: miss }, 'CREDIT_DETAILS_REQUIRED')
      }
      if (d.srStatus === 'Rejected' && !d.remarks) throw badRequest('Give the rejection reason in the remarks', { fields: ['remarks'] }, 'REMARKS_REQUIRED')
    },
  },
})

export const ICICI_SR_COLS: Col[] = [
  { key: 'sn', label: 'S.N.' }, { key: 'recordId', label: 'Record' }, { key: 'srDate', label: 'Date' }, { key: 'atmId', label: 'ATM ID' }, { key: 'siteId', label: 'Site ID' },
  { key: 'frName', label: 'FR Name' }, { key: 'bankName', label: 'Bank' }, { key: 'accountNumber', label: 'Account' }, { key: 'srNumber', label: 'SR Number' },
  { key: 'requestedAmount', label: 'Requested Amount (₹)' }, { key: 'approvedAmount', label: 'Approved / Credited Amount (₹)' }, { key: 'creditDate', label: 'Credit Date' },
  { key: 'utrNumber', label: 'UTR' }, { key: 'srStatus', label: 'SR Status' }, { key: 'remarks', label: 'Remarks' }, { key: 'mappingRecordId', label: 'Account Mapping' }, { key: 'status', label: 'Approval' },
]

const exportQuery = z.object({
  format: z.enum(['csv', 'xlsx']).default('xlsx'),
  q: z.string().trim().max(100).optional(),
  status: z.enum(FIN_STATUSES).optional(),
  srStatus: z.enum(SR_STATUSES).optional(),
  atmId: z.string().trim().max(40).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
})

export function iciciSrExtras() {
  const r = Router()
  r.get('/options', requireRight('Finance', 'View'), async (_req, res) => {
    await ensureIciciSrTemplate()
    res.json({ srStatuses: SR_STATUSES, columns: ICICI_SR_COLS, mailTemplate: { code: ICICI_SR_TEMPLATE_CODE, vars: ICICI_SR_VARS } })
  })
  /** SR e-mail preview (template filled for this SR) + the e-mails already sent for it. */
  r.get('/:id/mail', requireRight('Finance', 'View'), async (req, res) => {
    res.json(await srMailPreview(String(req.params.id)))
  })
  /** Send the SR e-mail (To defaults to the franchise contact e-mail). */
  const mailBody = z.object({ to: z.array(z.string().trim().max(160)).max(10).optional(), cc: z.array(z.string().trim().max(160)).max(10).optional() }).strict()
  r.post('/:id/mail', requireRight('Finance', 'Edit'), validate({ body: mailBody }), async (req, res) => {
    res.status(201).json(await sendSrMail(String(req.params.id), req.valid.body as z.infer<typeof mailBody>))
  })
  /** ATM ID → site, FR name and the ICICI account mapping (for the form). */
  r.get('/lookup/:atm', requireRight('Finance', 'View'), async (req, res) => {
    const site = await Site.findOne({ atmId: String(req.params.atm).trim().toUpperCase() }, { siteId: 1, atmId: 1, frId: 1 }).lean()
    if (!site) throw badRequest(`${req.params.atm} is not in the Site Master`, undefined, 'UNMAPPED_SITE')
    res.json({ atmId: site.atmId, siteId: site.siteId, frId: site.frId, ...(await iciciMappingOf(site.siteId)) })
  })
  r.get('/export', requireRight('Finance', 'Export'), validate({ query: exportQuery }), async (req, res) => {
    const q = req.valid.query
    const scope = await scopeOfReq(req)
    const f: Record<string, unknown> = {}
    const and: Record<string, unknown>[] = []
    if (Object.keys(scope).length) and.push(scope)
    if (q.q) and.push({ $or: ['recordId', 'atmId', 'siteId', 'data.srNumber', 'data.frName', 'data.accountNumber', 'data.hpyCode', 'data.utrNumber', 'data.remarks'].map((k) => ({ [k]: new RegExp(escapeRegex(q.q!), 'i') })) })
    if (and.length) f.$and = and
    if (q.status) f.status = q.status
    if (q.srStatus) f['data.srStatus'] = q.srStatus
    if (q.atmId) f.atmId = q.atmId.toUpperCase()
    if (q.from || q.to) f['data.srDate'] = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
    const items = await iciciSr.model.find(f, { _id: 0, trail: 0, versions: 0 }).sort({ 'data.srDate': -1, recordId: 1 }).limit(50_000).lean()
    const rows = items.map((x, i) => ({ ...x.data, sn: i + 1, recordId: x.recordId, atmId: x.atmId, siteId: x.siteId, status: x.status, requestedAmount: rupeesOf(x.data.requestedAmount), approvedAmount: rupeesOf(x.data.approvedAmount) }))
    await audit({ entity: 'Finance:icici-sr', ref: 'export', action: `ICICI SR exported (${q.format.toUpperCase()})`, detail: JSON.stringify({ rows: rows.length }) })
    await sendSheet(res, q.format, 'icici-sr', 'ICICI SR', ICICI_SR_COLS, rows, ['ICICI SR', `Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`])
  })
  return r
}
