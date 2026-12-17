// CLF (Cash Loading Fee / instalment) payments per site.
import { z } from 'zod'
import { badRequest } from '../../../lib/errors.js'
import { requireFranchise, zDate, zPaise } from '../../payout/common.js'
import { financeModule } from '../engine.js'
import { groupOf } from '../groups.js'
import { recordLimitChange } from '../clfLimit.js'
import { fundingOf } from '../../cbr/shared.js'
import { requireAccountMapping, siteAccounts } from '../accountMap.js'
import { assertMaster, zMaster } from '../../../lib/masters.js'
import { requireFiles, zAcc, zIfsc, zPan, zText, zUtr } from '../shared.js'

export const CLF_STATUS = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th', '10th'] as const
export const CLF_PAYMENT_TYPES = ['NEFT', 'RTGS', 'IMPS', 'UPI', 'Axis Indent', 'ICICI SR'] as const
const body = z.object({
  clfStatus: z.enum(CLF_STATUS),
  clfAmount: zPaise.refine((n) => n > 0, 'CLF amount must be greater than 0'),
  hpyCode: zText(40).optional(),
  hpyAccount: zText(40).optional(),
  cashLiveDate: zDate.optional(),
  /** Masters: 'paymentModes' (admin-editable; CLF_PAYMENT_TYPES are among its seed values). */
  paymentType: zMaster('paymentModes'),
  /** UAT 07.12.2026 §3: only the transaction date is entered; payment date mirrors it. */
  paymentDate: zDate.optional(),
  transactionDate: zDate.optional(),
  /** Auto-fetched from the core account mapping (§10): the site's WLA and payout accounts. */
  wlaAccount: z.object({ bank: zText(80).optional(), accountNo: zText(40).optional(), ifsc: zText(20).optional() }).optional(),
  payoutAccount: z.object({ bank: zText(80).optional(), accountNo: zText(40).optional(), ifsc: zText(20).optional() }).optional(),
  transferTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  settlementBank: zText(80),
  nameAsPerPan: zText(120).optional(),
  panNumber: zPan.optional(),
  beneficiaryName: zText(120).optional(),
  bankName: zText(80).optional(),
  accountNumber: zAcc.optional(),
  ifscCode: zIfsc.optional(),
  utr: zUtr,
  senderName: zText(120).optional(),
  /** Field 5 "Sender Contact" of the franchise-app CLF form (v1 numbering). */
  senderContact: zText(20).optional(),
  senderAccountNumber: zAcc.optional(),
  senderIfsc: zIfsc.optional(),
  receiptFileId: z.string().optional(),
  franchiseeName: zText(120).optional(),
  franchiseeNo: zText(40).optional(),
  /** Auto-fetched from the Site Master (spec §4.3): Self Funding sites link to the Cash Loading Register. */
  siteFundingType: zText(40).optional(),
  /** Auto-fetched PAN group (spec §4.3). */
  groupId: zText(20).optional(),
  groupPan: zText(10).optional(),
  remarks: zText(500).optional(),
  /** client 10.12.2026: CLF return (date + UTR) on the same record */
  returnDate: zDate.optional(),
  returnUtr: zText(30).optional(),
})
export const clf = financeModule({
  key: 'clf',
  label: 'CLF payment',
  prefix: 'CLF',
  site: 'required',
  body,
  twoStage: true,
  periodField: 'paymentDate',
  computed: ['siteFundingType', 'groupId', 'groupPan', 'wlaAccount', 'payoutAccount'],
  searchFields: ['utr', 'franchiseeName', 'hpyCode', 'groupId'],
  filterFields: ['clfStatus', 'paymentType', 'settlementBank', 'siteFundingType'],
  unique: [{ fields: ['utr'], message: 'This UTR is already recorded on another CLF payment' }],
  hooks: {
    beforeSubmit: (rec) => requireAccountMapping(rec.siteId, 'CLF payment'),
    async prepare(d0, { site, existing }) {
      const day = d0.transactionDate ?? d0.paymentDate
      if (!day) throw badRequest('Enter the transaction date', { fields: ['transactionDate'] }, 'DATE_REQUIRED')
      const d = { ...d0, transactionDate: day, paymentDate: day }
      d.paymentType = (await assertMaster('paymentModes', d.paymentType, { allowStored: existing?.data.paymentType, field: 'paymentType' }))!
      const acc = site?.siteId ? await siteAccounts({ siteId: site.siteId }) : null
      const pick = (a?: { bank?: string; accountNo?: string; ifsc?: string }) => (a ? { bank: a.bank, accountNo: a.accountNo, ifsc: a.ifsc } : undefined)
      d.wlaAccount = pick(acc?.wla) ?? d.wlaAccount
      d.payoutAccount = pick(acc?.payout) ?? d.payoutAccount
      await requireFiles([d.receiptFileId])
      const fr = site ? await requireFranchise(site.frId) : null
      const g = await groupOf(site?.frId)
      return { ...d, siteFundingType: site ? fundingOf(site.siteType) : d.siteFundingType, groupId: g?.groupId, groupPan: g?.pan, franchiseeName: fr?.name ?? d.franchiseeName, franchiseeNo: site?.frId ?? d.franchiseeNo }
    },
    async onApprove(rec) {
      // Self Funding: approved CLF raises the franchise's cash-loading limit (logged old → new)
      if (rec.data.siteFundingType === 'Self Funding') await recordLimitChange(rec.frId, 'CLF approved', rec.recordId, Number(rec.data.clfAmount) || 0)
    },
    async onCorrect(rec) {
      if (rec.data.siteFundingType === 'Self Funding') await recordLimitChange(rec.frId, 'CLF opened for correction', rec.recordId, -(Number(rec.data.clfAmount) || 0))
    },
  },
})
