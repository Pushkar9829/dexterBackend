// GST: franchise GST registration mapping + GST invoices (franchise → Dexter) with server-side tax maths and e-invoice IRN
// through the GSP provider on approval.
import { z } from 'zod'
import { sess } from '../../../db/transaction.js'
import { AppError, badRequest } from '../../../lib/errors.js'
import { GSTIN_RE, gsp } from '../../../providers/gsp.js'
import { pctOf, requireFranchise, zDate, zPaise } from '../../payout/common.js'
import { financeModel, financeModule } from '../engine.js'
import { getCompanySettings } from '../../settings/service.js'
import { DEXTER_GSTIN, requireFiles, zFy, zMobile, zPan, zText, zUtr } from '../shared.js'

// ── franchise GST mapping ────────────────────────────────────────────────
export const REGISTRATION_TYPES = ['Regular Taxpayer', 'Composition Scheme', 'SEZ Unit / Developer', 'Consumer / Unregistered'] as const
const mappingBody = z.object({
  franchiseId: z.string().trim().min(3).max(40),
  franchiseeName: zText(120).optional(),
  legalBusinessName: zText(160).min(2),
  tradeName: zText(160).default(''),
  gstin: z.string().trim().toUpperCase().regex(GSTIN_RE, 'GSTIN format 22AAAAA0000A1Z5').optional(),
  panNumber: zPan,
  state: zText(60).min(2),
  stateCode: z.string().regex(/^\d{2}$/),
  registrationType: z.enum(REGISTRATION_TYPES),
  filingFrequency: z.enum(['Monthly (GSTR-1 & 3B)', 'Quarterly (QRMP Scheme)']),
  reverseChargeApplicable: z.enum(['Yes', 'No']).default('No'),
  contactPerson: zText(120).default(''),
  contactPhone: zMobile.optional(),
  contactEmail: z.string().email().optional(),
  registeredAddress: zText(300).default(''),
  city: zText(80).default(''),
  pincode: z.string().regex(/^\d{6}$/).optional(),
  effectiveDate: zDate,
  verificationStatus: z.enum(['Verified', 'Pending Verification', 'Discrepancy', 'Suspended']).default('Pending Verification'),
  certificateFileId: z.string().optional(),
  lastAuditedDate: zDate.optional(),
  remarks: zText(500).optional(),
})
export const gstMappings = financeModule({
  key: 'gst-mappings',
  label: 'GST mapping',
  prefix: 'GSTM',
  site: 'none',
  body: mappingBody,
  searchFields: ['franchiseId', 'franchiseeName', 'legalBusinessName', 'gstin', 'panNumber'],
  filterFields: ['state', 'registrationType', 'verificationStatus'],
  unique: [{ fields: ['gstin'], message: 'This GSTIN is already mapped to a franchise' }, { fields: ['franchiseId', 'effectiveDate'], message: 'This franchise already has a GST mapping from that date' }],
  hooks: {
    async prepare(d) {
      const fr = await requireFranchise(d.franchiseId)
      if (d.registrationType !== 'Consumer / Unregistered') {
        if (!d.gstin) throw badRequest('GSTIN is required for a registered taxpayer', undefined, 'GSTIN_REQUIRED')
        if (d.gstin.slice(0, 2) !== d.stateCode) throw badRequest(`GSTIN state code ${d.gstin.slice(0, 2)} does not match state code ${d.stateCode}`, undefined, 'GSTIN_STATE_MISMATCH')
        if (d.gstin.slice(2, 12) !== d.panNumber) throw badRequest('GSTIN does not contain the PAN number', undefined, 'GSTIN_PAN_MISMATCH')
      }
      await requireFiles([d.certificateFileId])
      return { ...d, franchiseeName: fr.name }
    },
    beforeApprove(rec) {
      if (rec.data.registrationType !== 'Consumer / Unregistered' && rec.data.verificationStatus !== 'Verified') throw badRequest('Verify the GST certificate (verificationStatus = Verified) before approving', undefined, 'NOT_VERIFIED')
    },
  },
})
/** Approved GST mapping of a franchise in force on a date. */
export async function gstMappingFor(frId: string, date: string) {
  return financeModel<z.infer<typeof mappingBody>>('gst-mappings')
    .findOne({ frId, status: 'Approved', 'data.effectiveDate': { $lte: date } }, null, sess())
    .sort({ 'data.effectiveDate': -1 })
    .lean()
}

// ── GST invoices ─────────────────────────────────────────────────────────
export const INVOICE_STATUSES = ['Pending at Franchise', 'Pending at Team', 'Approved', 'Reconciled'] as const
const invoiceBody = z.object({
  fYear: zFy,
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  sapCode: zText(40).default(''),
  franchiseeName: zText(120).optional(),
  contactNo: zMobile.optional(),
  locationName: zText(200).optional(),
  gstNumber: z.string().trim().toUpperCase().regex(GSTIN_RE).optional(),
  state: zText(60).optional(),
  stateCode: z.string().regex(/^\d{2}$/).optional(),
  panNumber: zPan.optional(),
  address: zText(300).optional(),
  invoiceNumber: z.string().trim().min(1).max(16).regex(/^[A-Za-z0-9/-]+$/, 'Invoice no: letters, digits, / and - (max 16, GST rule)'),
  invoiceDate: zDate,
  basicAmount: zPaise,
  gstRatePct: z.union([z.literal(0), z.literal(5), z.literal(12), z.literal(18), z.literal(28)]).default(18),
  interState: z.boolean().default(false),
  roundOff: z.number().int().min(-99).max(99).default(0),
  tds: zPaise.default(0),
  cashShortageDeduction: zPaise.default(0),
  disputeDeduction: zPaise.default(0),
  chargebackDeduction: zPaise.default(0),
  gstRelatedDeduction: zPaise.default(0),
  paidAmount: zPaise.default(0),
  paymentDate: zDate.optional(),
  utrNumber: zUtr.optional(),
  invoiceStatus: z.enum(INVOICE_STATUSES).default('Pending at Team'),
  paymentStatus: z.enum(['Pending', 'Paid']).default('Pending'),
  remark: zText(500).default(''),
  invoiceFileId: z.string().optional(),
  // server-computed
  cgst: zPaise.optional(),
  sgst: zPaise.optional(),
  igst: zPaise.optional(),
  invoiceAmount: zPaise.optional(),
  totalDeductions: zPaise.optional(),
  netAmount: zPaise.optional(),
})
type Invoice = z.infer<typeof invoiceBody>
/**
 * Tax: intra-state → CGST = SGST = pctOf(basic, rate / 2) each; inter-state → IGST = pctOf(basic, rate). Each tax is
 * rounded half-up to the paisa separately. Invoice = basic + taxes + roundOff (±99 paise). Net = max(0, invoice − Σ
 * deductions (TDS, cash shortage, dispute, chargeback, GST-related)).
 */
export function gstMaths(d: Pick<Invoice, 'basicAmount' | 'gstRatePct' | 'interState' | 'roundOff' | 'tds' | 'cashShortageDeduction' | 'disputeDeduction' | 'chargebackDeduction' | 'gstRelatedDeduction'>) {
  const igst = d.interState ? pctOf(d.basicAmount, d.gstRatePct) : 0
  const half = d.interState ? 0 : pctOf(d.basicAmount, d.gstRatePct / 2)
  const invoiceAmount = d.basicAmount + igst + 2 * half + d.roundOff
  const totalDeductions = d.tds + d.cashShortageDeduction + d.disputeDeduction + d.chargebackDeduction + d.gstRelatedDeduction
  return { cgst: half, sgst: half, igst, invoiceAmount, totalDeductions, netAmount: Math.max(0, invoiceAmount - totalDeductions) }
}
export const gstInvoices = financeModule({
  key: 'gst-invoices',
  label: 'GST invoice',
  prefix: 'GST',
  site: 'required',
  body: invoiceBody,
  computed: ['cgst', 'sgst', 'igst', 'invoiceAmount', 'totalDeductions', 'netAmount'],
  overridable: ['cgst', 'sgst', 'igst', 'invoiceAmount', 'totalDeductions', 'netAmount'],
  searchFields: ['invoiceNumber', 'franchiseeName', 'gstNumber', 'sapCode'],
  filterFields: ['fYear', 'month', 'invoiceStatus', 'paymentStatus'],
  unique: [{ fields: ['gstNumber', 'fYear', 'invoiceNumber'], message: 'This invoice number is already recorded for this GSTIN and financial year' }],
  hooks: {
    async prepare(d, { site }) {
      const fr = site ? await requireFranchise(site.frId) : null
      const m = site ? await gstMappingFor(site.frId, d.invoiceDate) : null
      const md = m?.data
      if (d.gstNumber && md?.gstin && d.gstNumber !== md.gstin) throw badRequest(`GSTIN ${d.gstNumber} differs from the franchise's approved GST mapping (${md.gstin})`, undefined, 'GSTIN_MISMATCH')
      if (d.paidAmount > 0 && d.paymentStatus === 'Paid' && !d.utrNumber) throw badRequest('UTR number is required for a paid invoice', undefined, 'UTR_REQUIRED')
      await requireFiles([d.invoiceFileId])
      const filled = {
        ...d,
        franchiseeName: fr?.name ?? d.franchiseeName,
        locationName: d.locationName ?? site?.location,
        gstNumber: d.gstNumber ?? md?.gstin,
        state: md?.state ?? d.state ?? site?.state,
        stateCode: md?.stateCode ?? d.stateCode,
        panNumber: md?.panNumber ?? d.panNumber,
        address: d.address ?? md?.registeredAddress,
      }
      return { ...filled, ...gstMaths(filled) }
    },
    // runs on the effective values: an overridden net payable is the one the paid amount is checked against
    check(d) {
      const net = d.netAmount ?? 0
      if (d.paidAmount > net) throw badRequest(`Paid amount exceeds the net payable (${net} paise)`, undefined, 'OVERPAID')
    },
    async onApprove(rec) {
      const d = rec.data
      if (!d.gstNumber) return { irnStatus: 'Not applicable (unregistered supplier)' }
      const r = await gsp().generateIrn({ supplierGstin: d.gstNumber, buyerGstin: (await getCompanySettings()).gstin || DEXTER_GSTIN, invoiceNo: d.invoiceNumber, invoiceDate: d.invoiceDate, taxablePaise: d.basicAmount, cgstPaise: d.cgst ?? 0, sgstPaise: d.sgst ?? 0, igstPaise: d.igst ?? 0, totalPaise: d.invoiceAmount ?? 0 })
      if (!r.ok) throw new AppError(422, 'GSP_ERROR', `E-invoice (IRN) generation failed: ${r.error}`, { code: r.code })
      return { irnStatus: 'Generated', irn: r.irn, ackNo: r.ackNo, ackDate: r.ackDate, signedQr: r.signedQr, gsp: gsp().name }
    },
    async onCorrect(rec) {
      if (rec.ext?.irn && rec.ext.irnStatus === 'Generated') {
        const r = await gsp().cancelIrn(rec.ext.irn, 'Data entry correction')
        if (!r.ok) throw new AppError(422, 'GSP_ERROR', `IRN cancellation failed: ${r.error}`)
        return { irnStatus: 'Cancelled', cancelledIrn: rec.ext.irn, irn: undefined }
      }
    },
  },
})
