// Account management: account opening tracker, A/C change requests (settlement + payout account) and payout account
// mapping. Approved change requests / payout mappings update the Site Master through the Site service (history kept there).
import { z } from 'zod'
import { badRequest } from '../../../lib/errors.js'
import { requireFranchise, zDate } from '../../payout/common.js'
import { setAccount, setPayout } from '../../sites/service.js'
import { financeModule } from '../engine.js'
import { assertMaster, zMaster } from '../../../lib/masters.js'
import { requireDocTypes, requireFiles, zAcc, zEmail, zFileIds, zIfsc, zMobile, zPan, zText } from '../shared.js'

// ── account opening ──────────────────────────────────────────────────────
// client UAT 13.12.2026: Franchise Details (application date set by the system, account type + account opening name),
// Bank Details (branch), Documents Upload. KYC / stage / account fields stay: approval depends on them.
const openingBody = z.object({
  franchiseeName: zText(120).optional(),
  mobileNo: zMobile.optional(),
  emailId: zEmail.optional(),
  accountType: zText(40), // 'Individual Current Account' | 'Firm Name' (older records: Nodal / Escrow / Current / Virtual Pool)
  accountOpeningName: zText(160).optional(),
  applicationDate: zDate.optional(),
  bankName: zText(80).min(2),
  branchName: zText(120).optional(),
  ifscCode: zIfsc.optional(),
  solId: zText(20).optional(),
  branchAddress: zText(300).optional(),
  branchManagerName: zText(120).optional(),
  branchManagerMobile: zMobile.optional(),
  branchEmailId: zEmail.optional(),
  // client 13.12.2026: KYC status and stage are no longer on the form (older records keep them)
  kycStatus: z.enum(['Verified', 'Pending KYC', 'Rejected']).optional(),
  stage: z.enum(['Documents Pending', 'Bank Processing', 'Account Created', 'Rejected']).optional(),
  accountNumber: zAcc.optional(),
  cifNumber: zText(30).optional(),
  authorizedSignatory: zText(120).optional(),
  accountStatus: z.enum(['Active', 'In Process', 'On Hold']).default('In Process'),
  documentFileIds: z.array(z.string()).max(20).default([]),
})
export const accountOpenings = financeModule({
  key: 'account-openings',
  label: 'Account opening',
  prefix: 'AO',
  site: 'required',
  body: openingBody,
  computed: ['applicationDate'],
  searchFields: ['franchiseeName', 'accountOpeningName', 'bankName', 'accountNumber', 'cifNumber'],
  filterFields: ['stage', 'kycStatus', 'accountStatus', 'accountType'],
  hooks: {
    async prepare(d, { site, existing }) {
      await requireFiles(d.documentFileIds)
      await requireDocTypes(d.documentFileIds, 'accountOpening', existing?.data.documentFileIds)
      const fr = site ? await requireFranchise(site.frId) : null
      // application date: set by the system on the first save and kept after that
      const applicationDate = existing?.data.applicationDate ?? new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10)
      return { ...d, franchiseeName: d.franchiseeName?.trim() || fr?.name, applicationDate }
    },
    beforeApprove(rec) {
      // client 13.12.2026: approve once the bank has opened the account (generated account no. + IFSC)
      if (!rec.data.accountNumber || !rec.data.ifscCode) throw badRequest('Enter the generated account number and IFSC before approving', undefined, 'NOT_READY')
    },
    approvedData: (d) => ({ ...d, accountStatus: 'Active' as const }),
  },
})

// ── A/C change requests ──────────────────────────────────────────────────
const particulars = z.object({ nameAsPerBank: zText(160), bankName: zText(80), accountNumber: zAcc, ifscCode: zIfsc, nameOnPan: zText(160).optional(), panNo: zPan.optional(), aadhaarLinkedMobile: zMobile.optional(), emailId: z.string().email().optional(), reasonForChange: zText(300).optional() })
const changeBody = z.object({
  franchiseeName: zText(120).optional(),
  hpyCode: zText(40).optional(), // Sumit's A/C change request header (client 12.12.2026)
  mobileNo: zMobile,
  emailId: z.string().email().optional(),
  requestDate: zDate,
  hasSettlementChange: z.boolean().default(true),
  settlementExisting: particulars.partial().optional(),
  settlementNew: particulars.optional(),
  hasPayoutChange: z.boolean().default(false),
  payoutExisting: particulars.partial().optional(),
  payoutNew: particulars.optional(),
  documentFileIds: z.array(z.string()).max(20).default([]),
  note: zText(500).optional(),
  siteSync: z.object({ settlement: z.string().optional(), payout: z.string().optional() }).optional(),
})
export const acChangeRequests = financeModule({
  key: 'ac-change-requests',
  label: 'A/C change request',
  prefix: 'ACR',
  site: 'required',
  body: changeBody,
  computed: ['siteSync'],
  searchFields: ['franchiseeName', 'mobileNo'],
  hooks: {
    async prepare(d, { site, existing }) {
      if (d.hasSettlementChange && !d.settlementNew) throw badRequest('New settlement account particulars are required', undefined, 'SETTLEMENT_REQUIRED')
      if (d.hasPayoutChange && !d.payoutNew) throw badRequest('New payout account particulars are required', undefined, 'PAYOUT_REQUIRED')
      if (!d.hasSettlementChange && !d.hasPayoutChange) throw badRequest('Nothing to change — select the settlement and / or payout account')
      if (d.hasSettlementChange && d.settlementNew && d.settlementExisting?.accountNumber === d.settlementNew.accountNumber) throw badRequest('The new settlement account equals the existing one', undefined, 'SAME_ACCOUNT')
      // Sumit's form: documents are optional (client 12.12.2026)
      await requireFiles(d.documentFileIds)
      await requireDocTypes(d.documentFileIds, 'acChange', existing?.data.documentFileIds)
      const fr = site ? await requireFranchise(site.frId) : null
      // existing particulars come from the Site Master, not the client; the franchisee name is editable as in Sumit's form
      return {
        ...d,
        franchiseeName: d.franchiseeName?.trim() || fr?.name,
        settlementExisting: site?.account ? { nameAsPerBank: site.account.holder, bankName: site.account.bank, accountNumber: site.account.accountNo, ifscCode: site.account.ifsc } : d.settlementExisting,
        payoutExisting: site?.payout ? { bankName: site.payout.bank, accountNumber: site.payout.accountNo, ifscCode: site.payout.ifsc } : d.payoutExisting,
      }
    },
    /** Settlement change → Site Master account mapping (goes to its own Pending approval there); payout change → payout mapping. */
    async onApprove(rec) {
      const d = rec.data
      const out: Record<string, string> = {}
      if (d.hasSettlementChange && d.settlementNew && rec.siteId) {
        await setAccount(rec.siteId, { type: 'Settlement', bank: d.settlementNew.bankName, holder: d.settlementNew.nameAsPerBank, accountNo: d.settlementNew.accountNumber, ifsc: d.settlementNew.ifscCode, branch: '' })
        out.settlementSync = 'Site account mapping updated'
      }
      if (d.hasPayoutChange && d.payoutNew && rec.siteId) {
        await setPayout(rec.siteId, { bank: d.payoutNew.bankName, accountNo: d.payoutNew.accountNumber, ifsc: d.payoutNew.ifscCode }, { approvedVia: `A/C change request ${rec.recordId}`, maker: rec.createdBy })
        out.payoutSync = 'Site payout mapping updated'
      }
      return out
    },
  },
})

// ── payout account mapping (Finance › Payout records) ────────────────────
// client UAT 13.12.2026: Franchise Details | Beneficiary Details | Documents; effective date set by the system
const payoutBody = z.object({
  frName: zText(160).optional(),
  mobileNo: zMobile.optional(),
  emailId: zEmail.optional(),
  bankName: zText(80).min(2),
  accName: zText(160).min(2),
  accNo: zAcc,
  ifsc: zIfsc,
  /** Masters: 'bankAccountTypes' (admin-editable). */
  accountType: zMaster('bankAccountTypes').optional(),
  panName: zText(160).min(2),
  panNo: zPan,
  effectiveFrom: zText(10).optional(),
  documentFileIds: zFileIds,
  // older records (Sumit's payout record) — kept readable
  loiCode: zText(40).optional(),
  emailSubject: zText(200).optional(),
  documentFileId: z.string().optional(),
  payoutStatus: z.enum(['Active', 'Pending verification', 'Inactive']).default('Pending verification'),
})
export const payoutAccounts = financeModule({
  key: 'payout-accounts',
  label: 'Payout account mapping',
  prefix: 'PAY',
  site: 'required',
  body: payoutBody,
  computed: ['effectiveFrom'],
  searchFields: ['frName', 'mobileNo', 'panName', 'accName', 'accNo', 'loiCode'],
  filterFields: ['payoutStatus'],
  hooks: {
    async prepare(d, { site, existing }) {
      d.accountType = await assertMaster('bankAccountTypes', d.accountType, { allowStored: existing?.data.accountType, field: 'accountType' })
      await requireFiles([...d.documentFileIds, d.documentFileId])
      await requireDocTypes(d.documentFileIds, 'payoutAccount', existing?.data.documentFileIds)
      const fr = site ? await requireFranchise(site.frId) : null
      // effective date: the system sets it (today, IST) — not typed by the user
      return { ...d, frName: d.frName?.trim() || fr?.name, effectiveFrom: new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10) }
    },
    approvedData: (d) => ({ ...d, payoutStatus: 'Active' as const }),
    async onApprove(rec) {
      if (rec.siteId) await setPayout(rec.siteId, { bank: rec.data.bankName, accountNo: rec.data.accNo, ifsc: rec.data.ifsc }, { approvedVia: `Payout account mapping ${rec.recordId}`, maker: rec.createdBy })
      return { siteSync: 'Site payout mapping updated' }
    },
  },
})
