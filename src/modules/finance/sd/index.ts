// Security Deposit: collection (verified by the checker on approval), refund and dispute as controlled changes.
import { z } from 'zod'
import { nextSeq } from '../../../db/counter.js'
import { sess, withTransaction } from '../../../db/transaction.js'
import { badRequest, conflict } from '../../../lib/errors.js'
import { validate } from '../../../lib/validate.js'
import { requireRight } from '../../../middleware/rbac.js'
import { audit } from '../../audit/service.js'
import { requireFranchise, trail, zDate, zPaise } from '../../payout/common.js'
import { financeModule } from '../engine.js'
import { requireFiles, zAcc, zIfsc, zText, zUtr } from '../shared.js'

export const SD_PAYMENT_TYPES = ['NEFT', 'RTGS', 'IMPS', 'Cheque', 'UPI', 'Direct Transfer', 'Cash'] as const
export const DEPOSIT_CATEGORIES = ['Security Deposit', 'Refundable Deposit', 'Additional Deposit', 'Top-up Deposit'] as const
const body = z.object({
  paymentType: z.enum(SD_PAYMENT_TYPES),
  paymentDate: zDate,
  transactionDate: zDate.optional(),
  transferTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  txnNumber: z.string().trim().min(4).max(40),
  amount: zPaise.refine((n) => n > 0, 'Amount must be greater than 0'),
  depositCategory: z.enum(DEPOSIT_CATEGORIES),
  hpyAccount: zText(40).optional(),
  cashLiveDate: zDate.optional(),
  frBankName: zText(80),
  accountHolder: zText(120),
  frAccount: zAcc,
  frIfsc: zIfsc,
  branchName: zText(120).optional(),
  attachmentFileId: z.string().optional(),
  franchiseeName: zText(120).optional(),
  franchiseeNo: zText(40).optional(),
  receiptNo: zText(40).optional(),
  sdStatus: z.enum(['Pending Verification', 'Under Review', 'Verified', 'Refunded', 'Disputed']).optional(),
  refund: z.object({ amount: zPaise, date: zDate, utr: zUtr, reason: zText(300) }).optional(),
  verifierRemarks: zText(500).optional(),
})
export const sd = financeModule({
  key: 'security-deposits',
  label: 'Security deposit',
  prefix: 'SD',
  site: 'required',
  body,
  computed: ['receiptNo', 'sdStatus', 'refund'],
  searchFields: ['txnNumber', 'receiptNo', 'franchiseeName'],
  filterFields: ['paymentType', 'depositCategory', 'sdStatus'],
  unique: [{ fields: ['txnNumber'], message: 'This transaction number is already recorded on another deposit' }],
  hooks: {
    async prepare(d, { site, existing }) {
      if (d.paymentType === 'Cash' && d.amount > 20_000_000) throw badRequest('Cash deposits above ₹2,00,000 are not accepted (Income Tax s.269ST)', undefined, 'CASH_LIMIT')
      await requireFiles([d.attachmentFileId])
      const fr = site ? await requireFranchise(site.frId) : null
      return { ...d, franchiseeName: fr?.name ?? d.franchiseeName, franchiseeNo: site?.frId ?? d.franchiseeNo, receiptNo: existing?.data.receiptNo ?? `RCPT-${String(await nextSeq('SDRCPT', 5000)).padStart(6, '0')}`, sdStatus: existing?.data.sdStatus ?? 'Pending Verification' }
    },
    approvedData: (d) => ({ ...d, sdStatus: 'Verified' as const }),
  },
  extend(r, h) {
    /** Refund or dispute an approved (verified) deposit: a new version with the refund details; audited. */
    r.post('/:id/refund', requireRight('Finance', 'Approve'), validate({ body: z.object({ amount: zPaise, date: zDate, utr: zUtr, reason: zText(300).min(3) }) }), async (req, res) => {
      const out = await withTransaction(async () => {
        const doc = await h.load(String(req.params.id))
        if (doc.status !== 'Approved' || doc.data.sdStatus !== 'Verified') throw conflict('Only verified (approved) deposits can be refunded', 'INVALID_STATE')
        const b = req.valid.body
        if (b.amount <= 0 || b.amount > doc.data.amount) throw badRequest(`Refund must be between 1 and ${doc.data.amount} paise`, undefined, 'REFUND_AMOUNT')
        const before = doc.toObject()
        h.snapshotAndBump(doc, `Refund: ${b.reason}`)
        doc.data = { ...doc.data, sdStatus: 'Refunded', refund: b }
        doc.markModified('data')
        doc.trail.push(trail('Refunded', `${b.amount} paise · UTR ${b.utr}`))
        await doc.save(sess())
        await audit({ entity: 'Finance:security-deposits', ref: doc.recordId, action: 'Security deposit refunded', detail: b.reason, before: before.data, after: doc.toObject().data })
        return doc.toObject()
      })
      res.json(out)
    })
    r.post('/:id/dispute', requireRight('Finance', 'Edit'), validate({ body: z.object({ reason: zText(300).min(3) }) }), async (req, res) => {
      const out = await withTransaction(async () => {
        const doc = await h.load(String(req.params.id))
        if (doc.status !== 'Approved') throw conflict('Only approved deposits can be disputed', 'INVALID_STATE')
        h.snapshotAndBump(doc, `Dispute: ${req.valid.body.reason}`)
        doc.data = { ...doc.data, sdStatus: 'Disputed', verifierRemarks: req.valid.body.reason }
        doc.markModified('data')
        doc.trail.push(trail('Disputed', req.valid.body.reason))
        await doc.save(sess())
        await audit({ entity: 'Finance:security-deposits', ref: doc.recordId, action: 'Security deposit disputed', detail: req.valid.body.reason })
        return doc.toObject()
      })
      res.json(out)
    })
  },
})
