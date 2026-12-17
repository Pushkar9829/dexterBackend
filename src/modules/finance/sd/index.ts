// Security Deposit: collection (verified by the checker on approval), refund and dispute as controlled changes.
import { z } from 'zod'
import { nextSeq } from '../../../db/counter.js'
import { sess, withTransaction } from '../../../db/transaction.js'
import { badRequest, conflict } from '../../../lib/errors.js'
import { validate } from '../../../lib/validate.js'
import { requireRight } from '../../../middleware/rbac.js'
import { audit } from '../../audit/service.js'
import { requireFranchise, trail, zDate, zPaise } from '../../payout/common.js'
import { financeModule, financeModel } from '../engine.js'
import { assertStageRole } from '../approvalChain.js'
import { groupOf } from '../groups.js'
import { currentActor } from '../../../lib/context.js'
import { forbidden } from '../../../lib/errors.js'
import { requireFiles, zAcc, zIfsc, zText, zUtr } from '../shared.js'
import { escapeRegex } from '../../../lib/pagination.js'
import { Category } from '../../categories/model.js'
import { assertMaster, zMaster } from '../../../lib/masters.js'
import { requireAccountMapping, siteAccounts } from '../accountMap.js'

/**
 * UAT 07.12.2026 §2: the Required SD must be the selected plan's SD amount, and what is received for a site cannot go
 * over it (other non-rejected deposits of the site, less refunds, count against it). Plans without an amount set in
 * Master Data › Categories › Plans are not checked.
 */
async function checkSdPlan(d: { sdPlan?: string; requiredSd?: number; amount: number }, siteId?: string, recordId?: string) {
  if (d.sdPlan) {
    const plan = await Category.findOne({ key: 'plans', $or: [{ code: d.sdPlan.toUpperCase() }, { name: new RegExp(`^${escapeRegex(d.sdPlan)}$`, 'i') }] }, { amount: 1, name: 1 }, sess()).lean()
    const amt = Number(plan?.amount) || 0
    if (amt > 0) {
      if (d.requiredSd === undefined || d.requiredSd === null) d.requiredSd = amt
      else if (d.requiredSd !== amt) throw badRequest(`Required SD does not match the ${plan!.name} plan (₹${(amt / 100).toLocaleString('en-IN')})`, { fields: ['requiredSd'], planAmount: amt }, 'SD_PLAN_MISMATCH')
    }
  }
  if (!siteId || !d.requiredSd) return
  const others = await financeModel<any>('security-deposits').find({ siteId, status: { $ne: 'Rejected' }, ...(recordId ? { recordId: { $ne: recordId } } : {}) }, { data: 1 }, sess()).lean()
  const net = others.reduce((a, r: any) => a + (Number(r.data.amount) || 0) - (r.data.sdStatus === 'Refunded' ? Number(r.data.refund?.amount) || 0 : 0), 0)
  const left = Math.max(0, d.requiredSd - net)
  if (d.amount > left) throw badRequest(`Amount is more than the SD still due for this site (₹${(left / 100).toLocaleString('en-IN')} of ₹${(d.requiredSd / 100).toLocaleString('en-IN')})`, { fields: ['amount'], left }, 'SD_OVER_PLAN')
}

export const SD_PAYMENT_TYPES = ['NEFT', 'RTGS', 'IMPS', 'Cheque', 'UPI', 'Direct Transfer', 'Cash', 'Other'] as const
export const DEPOSIT_CATEGORIES = ['Security Deposit', 'Refundable Deposit', 'Additional Deposit', 'Top-up Deposit'] as const
const body = z.object({
  paymentType: z.enum(SD_PAYMENT_TYPES),
  /** UAT 07.12.2026 §3: Payment date = Transaction date; only the transaction date is entered, payment date mirrors it. */
  paymentDate: zDate.optional(),
  transactionDate: zDate.optional(),
  /** SD plan (category master `plans`, default the site's plan): its amount is the Required SD (§2). */
  sdPlan: zText(80).optional(),
  /** Paid to: vendor category (HPY or another vendor, master `payeeAccounts`) and that vendor's bank (§1). */
  payeeCategory: zText(60).optional(),
  payeeBank: zText(80).optional(),
  /** Auto-fetched: FR mobile and the settlement account a refund goes back to (§9). */
  frMobile: zText(20).optional(),
  settlementAccount: z.object({ bank: zText(80).optional(), accountNo: zText(40).optional(), ifsc: zText(20).optional() }).optional(),
  transferTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  txnNumber: z.string().trim().min(4).max(40),
  amount: zPaise.refine((n) => n > 0, 'Amount must be greater than 0'),
  /** Masters: 'depositCategories' (admin-editable; DEPOSIT_CATEGORIES is its seed, 'Security Deposit' reserved). */
  depositCategory: zMaster('depositCategories'),
  hpyAccount: zText(40).optional(),
  cashLiveDate: zDate.optional(),
  frBankName: zText(80),
  accountHolder: zText(120),
  frAccount: zAcc,
  frIfsc: zIfsc,
  branchName: zText(120).optional(),
  attachmentFileId: z.string().optional(),
  /** PDF of the e-mail conversation behind the approval (UAT 04.12.2026): CRM only, never sent to the franchise app. */
  conversationPdfFileId: z.string().max(40).optional(),
  franchiseeName: zText(120).optional(),
  franchiseeNo: zText(40).optional(),
  receiptNo: zText(40).optional(),
  sdStatus: z.enum(['Pending Verification', 'Under Review', 'Verified', 'Refunded', 'Disputed']).optional(),
  refund: z.object({ amount: zPaise, date: zDate, utr: zUtr, reason: zText(300) }).optional(),
  verifierRemarks: zText(500).optional(),
  /** Required SD for the site (spec §3.3); pending balance = required − approved received − refunded. */
  requiredSd: zPaise.optional(),
  /** Maker remarks (spec §3.3). */
  remarks: zText(500).optional(),
  /** Auto-fetched: the franchise's PAN group (spec §2.3). */
  groupId: zText(20).optional(),
  pan: zText(10).optional(),
  /** A refund waiting for its second approver (maker-checker on refunds). */
  refundRequest: z.object({ amount: zPaise, date: zDate, utr: zUtr, reason: zText(300), by: z.string(), byName: z.string(), at: z.string() }).optional(),
})
export const sd = financeModule({
  key: 'security-deposits',
  label: 'Security deposit',
  prefix: 'SD',
  site: 'required',
  body,
  computed: ['receiptNo', 'sdStatus', 'refund', 'groupId', 'pan', 'refundRequest', 'frMobile', 'settlementAccount'],
  twoStage: true,
  periodField: 'paymentDate',
  searchFields: ['txnNumber', 'receiptNo', 'franchiseeName'],
  filterFields: ['paymentType', 'depositCategory', 'sdStatus'],
  unique: [{ fields: ['txnNumber'], message: 'This transaction number is already recorded on another deposit' }],
  hooks: {
    async prepare(d0, { site, existing }) {
      const day = d0.transactionDate ?? d0.paymentDate
      if (!day) throw badRequest('Enter the transaction date', { fields: ['transactionDate'] }, 'DATE_REQUIRED')
      const d = { ...d0, transactionDate: day, paymentDate: day, sdPlan: d0.sdPlan || site?.plan || undefined }
      d.depositCategory = (await assertMaster('depositCategories', d.depositCategory, { allowStored: existing?.data.depositCategory, field: 'depositCategory' }))!
      await checkSdPlan(d, site?.siteId, existing?.recordId)
      if (d.paymentType === 'Cash' && d.amount > 20_000_000) throw badRequest('Cash deposits above ₹2,00,000 are not accepted (Income Tax s.269ST)', undefined, 'CASH_LIMIT')
      await requireFiles([d.attachmentFileId, d.conversationPdfFileId])
      if (!existing && !d.attachmentFileId && d.paymentType !== 'Cash') throw badRequest('Attach the deposit proof (bank receipt / UTR screenshot)', { fields: ['attachmentFileId'] }, 'PROOF_REQUIRED')
      const fr = site ? await requireFranchise(site.frId) : null
      const g = await groupOf(site?.frId)
      const acc = site?.siteId ? await siteAccounts({ siteId: site.siteId }) : null
      const settlementAccount = acc?.settlement ? { bank: acc.settlement.bank, accountNo: acc.settlement.accountNo, ifsc: acc.settlement.ifsc } : d.settlementAccount
      return { ...d, frMobile: acc?.frMobile ?? d.frMobile, settlementAccount, groupId: g?.groupId, pan: g?.pan, franchiseeName: fr?.name ?? d.franchiseeName, franchiseeNo: site?.frId ?? d.franchiseeNo, receiptNo: existing?.data.receiptNo ?? `RCPT-${String(await nextSeq('SDRCPT', 5000)).padStart(6, '0')}`, sdStatus: existing?.data.sdStatus ?? 'Pending Verification' }
    },
    approvedData: (d) => ({ ...d, sdStatus: 'Verified' as const }),
    beforeSubmit: (rec) => requireAccountMapping(rec.siteId, 'security deposit'),
  },
  extend(r, h) {
    /**
     * Refund of an approved (verified) deposit — maker-checker (spec §3.5): a Finance user requests it, a different
     * person on the approval chain's final stage approves it; only then the record gets a new version with the refund.
     */
    const refundBody = z.object({ amount: zPaise, date: zDate, utr: zUtr, reason: zText(300).min(3) })
    r.post('/:id/refund', requireRight('Finance', 'Edit'), validate({ body: refundBody }), async (req, res) => {
      const out = await withTransaction(async () => {
        const doc = await h.load(String(req.params.id))
        if (doc.status !== 'Approved' || doc.data.sdStatus !== 'Verified') throw conflict('Only verified (approved) deposits can be refunded', 'INVALID_STATE')
        if (doc.data.refundRequest) throw conflict('A refund is already waiting for approval on this deposit', 'REFUND_PENDING')
        const b = req.valid.body
        if (b.amount <= 0 || b.amount > doc.data.amount) throw badRequest(`Refund must be between 1 and ${doc.data.amount} paise`, undefined, 'REFUND_AMOUNT')
        const a = currentActor()
        doc.data = { ...doc.data, refundRequest: { ...b, by: a.userId, byName: a.name, at: new Date().toISOString() } }
        doc.markModified('data')
        doc.trail.push(trail('Refund requested', `${b.amount} paise · UTR ${b.utr} · ${b.reason}`))
        await doc.save(sess())
        await audit({ entity: 'Finance:security-deposits', ref: doc.recordId, action: 'Security deposit refund requested', detail: b.reason, after: { refundRequest: b } })
        await h.emit(doc.toObject(), 'Submit', 'Refund requested')
        return doc.toObject()
      })
      res.json(out)
    })
    r.post('/:id/refund/approve', requireRight('Finance', 'Approve'), async (req, res) => {
      const out = await withTransaction(async () => {
        const doc = await h.load(String(req.params.id))
        const rq = doc.data.refundRequest
        if (!rq) throw conflict('No refund is waiting for approval', 'INVALID_STATE')
        if (rq.by === currentActor().userId) throw forbidden('Maker-checker: the person who requested a refund cannot approve it.', 'MAKER_CHECKER')
        await assertStageRole('security-deposits', 'approve', 'Security deposit refund')
        const before = doc.toObject()
        h.snapshotAndBump(doc, `Refund: ${rq.reason}`)
        const { refundRequest: _r, ...rest } = doc.data as any
        doc.data = { ...rest, sdStatus: 'Refunded', refund: { amount: rq.amount, date: rq.date, utr: rq.utr, reason: rq.reason } }
        doc.markModified('data')
        doc.trail.push(trail('Refund approved', `${rq.amount} paise · UTR ${rq.utr}`))
        await doc.save(sess())
        await audit({ entity: 'Finance:security-deposits', ref: doc.recordId, action: 'Security deposit refunded', detail: rq.reason, before: before.data, after: doc.toObject().data })
        await h.emit(doc.toObject(), 'Approve', 'Refunded')
        return doc.toObject()
      })
      res.json(out)
    })
    r.post('/:id/refund/reject', requireRight('Finance', 'Approve'), validate({ body: z.object({ reason: zText(300).min(3) }) }), async (req, res) => {
      const out = await withTransaction(async () => {
        const doc = await h.load(String(req.params.id))
        const rq = doc.data.refundRequest
        if (!rq) throw conflict('No refund is waiting for approval', 'INVALID_STATE')
        if (rq.by === currentActor().userId) throw forbidden('Maker-checker: the person who requested a refund cannot decide on it.', 'MAKER_CHECKER')
        const { refundRequest: _r, ...rest } = doc.data as any
        doc.data = rest
        doc.markModified('data')
        doc.trail.push(trail('Refund request rejected', req.valid.body.reason))
        await doc.save(sess())
        await audit({ entity: 'Finance:security-deposits', ref: doc.recordId, action: 'Security deposit refund rejected', detail: req.valid.body.reason })
        return doc.toObject()
      })
      res.json(out)
    })
    /** SD ledger per site (spec §3.4–3.6): required, received (approved), refunded, pending balance + KPIs. */
    r.get('/ledger/summary', requireRight('Finance', 'View'), async (req, res) => {
      res.json(await sdLedger(typeof req.query.frId === 'string' ? req.query.frId : undefined))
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

/** Per-site SD ledger and the SD dashboard KPIs (amounts in paise). */
export async function sdLedger(frId?: string) {
  const rows = await financeModel<any>('security-deposits').find(frId ? { frId } : {}, { recordId: 1, status: 1, data: 1, siteId: 1, atmId: 1, frId: 1 }).lean()
  const bySite = new Map<string, { siteId: string; atmId?: string; frId?: string; franchiseeName?: string; groupId?: string; required: number; received: number; refunded: number; waiting: number; entries: number }>()
  for (const r of rows) {
    const k = r.siteId ?? r.recordId
    const e = bySite.get(k) ?? { siteId: k, atmId: r.atmId, frId: r.frId, franchiseeName: r.data.franchiseeName, groupId: r.data.groupId, required: 0, received: 0, refunded: 0, waiting: 0, entries: 0 }
    e.entries++
    e.required = Math.max(e.required, Number(r.data.requiredSd) || 0)
    if (r.status === 'Approved') e.received += Number(r.data.amount) || 0
    if (r.status === 'Approved' && r.data.sdStatus === 'Refunded') e.refunded += Number(r.data.refund?.amount) || 0
    if (r.status === 'Submitted' || r.status === 'Verified') e.waiting += Number(r.data.amount) || 0
    bySite.set(k, e)
  }
  const sites = [...bySite.values()].map((e) => ({ ...e, pending: Math.max(0, e.required - (e.received - e.refunded)) }))
  const tot = (f: (e: (typeof sites)[number]) => number) => sites.reduce((a, e) => a + f(e), 0)
  return {
    kpis: {
      required: tot((e) => e.required),
      received: tot((e) => e.received),
      refunded: tot((e) => e.refunded),
      pending: tot((e) => e.pending),
      waitingAmount: tot((e) => e.waiting),
      pendingAtFinance: rows.filter((r) => r.status === 'Submitted').length,
      pendingAtAdmin: rows.filter((r) => r.status === 'Verified').length,
      fullyPaidSites: sites.filter((e) => e.required > 0 && e.pending === 0).length,
      sitesWithBalance: sites.filter((e) => e.pending > 0).length,
      refundsWaiting: rows.filter((r) => r.data.refundRequest).length,
    },
    sites: sites.sort((a, b) => b.pending - a.pending),
  }
}
