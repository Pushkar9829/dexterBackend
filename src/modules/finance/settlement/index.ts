// Settlement: company settlement bank master + per-ATM settlement account mapping (WLA / Axis Indent / ICICI).
import { z } from 'zod'
import { sess } from '../../../db/transaction.js'
import { badRequest } from '../../../lib/errors.js'
import { requireFranchise, zDate, zPaise } from '../../payout/common.js'
import { Site } from '../../sites/model.js'
import { setAccount } from '../../sites/service.js'
import { financeModule } from '../engine.js'
import { assertMaster, zMaster } from '../../../lib/masters.js'
import { assertKycDocTypes, requireDocTypes, requireFiles, zAcc, zIfsc, zMobile, zPan, zText } from '../shared.js'

const bankBody = z.object({
  bankName: zText(80).min(2),
  accountNo: zAcc,
  accountName: zText(160).min(2),
  /** Masters: 'settlementAccountTypes' / 'settlementCycles' (admin-editable; today's values are the seeds). */
  accountType: zMaster('settlementAccountTypes'),
  ifscCode: zIfsc,
  branchLocation: zText(160),
  dailyLimit: zPaise,
  settlementCycle: zMaster('settlementCycles'),
  bankStatus: z.enum(['Active', 'Primary Nodal', 'Standby', 'Under Audit']).default('Standby'),
  registeredDate: zDate,
})
export const settlementBanks = financeModule({
  key: 'settlement-banks',
  label: 'Settlement bank',
  prefix: 'SB',
  pad: 3,
  site: 'none',
  body: bankBody,
  searchFields: ['bankName', 'accountNo', 'accountName', 'ifscCode'],
  filterFields: ['accountType', 'bankStatus', 'settlementCycle'],
  unique: [{ fields: ['accountNo', 'ifscCode'], message: 'This bank account is already registered' }],
  hooks: {
    async prepare(d, { existing }) {
      d.accountType = (await assertMaster('settlementAccountTypes', d.accountType, { allowStored: existing?.data.accountType, field: 'accountType' }))!
      d.settlementCycle = (await assertMaster('settlementCycles', d.settlementCycle, { allowStored: existing?.data.settlementCycle, field: 'settlementCycle' }))!
      return d
    },
  },
})

export const MAPPING_TYPES = ['WLA', 'Axis Indent', 'ICICI'] as const
/** Settlement mapping type → Site Master account type (category master `settlementTypes` codes). */
const SITE_ACCOUNT_TYPE: Record<(typeof MAPPING_TYPES)[number], string> = { WLA: 'WLA', 'Axis Indent': 'AXIS', ICICI: 'ICICI' }
const mappingBody = z.object({
  mappingType: z.enum(MAPPING_TYPES),
  hpyCode: zText(40).optional(),
  franchiseeName: zText(120).optional(),
  // UAT 07.12.2026 design, ICICI aligned with Sumit's form 12.12.2026: WLA = bank account details; Axis Indent and ICICI =
  // HPY code + bank branch (SOL-ID, address, IFSC) + vendor KYC, no account number. Account fields are required for WLA only.
  contact: zMobile.optional(),
  emailId: z.string().email().optional(), // asked on the WLA form only (required in prepare)
  location: zText(160).optional(),
  addressShortName: zText(80).optional(),
  nameAsPerBank: zText(160).min(2).optional(),
  bankName: zText(80).min(2).optional(),
  accountNumber: zAcc.optional(),
  ifscCode: zIfsc.optional(),
  nameOnPan: zText(160).optional(),
  panNo: zPan.optional(),
  aadhaarLinkedMobile: zMobile.optional(),
  branchSolId: zText(20).optional(),
  bankManagerName: zText(120).optional(),
  bankManagerMobile: zMobile.optional(),
  bankManagerEmail: z.string().email().optional(),
  branchAddress: zText(300).optional(),
  city: zText(80).optional(),
  state: zText(60).optional(),
  pincode: z.string().regex(/^\d{6}$/).optional(),
  vendorKyc: z.array(z.object({ person: zText(120), vendorName: zText(120), docType: zText(60), docRefNo: zText(60) })).max(10).default([]),
  documentFileIds: z.array(z.string()).max(20).default([]),
  remarks: zText(500).optional(),
  effectiveDate: zDate,
})
export const settlementMappings = financeModule({
  key: 'settlement-mappings',
  label: 'Settlement account mapping',
  prefix: 'SAM',
  site: 'required',
  body: mappingBody,
  searchFields: ['franchiseeName', 'accountNumber', 'bankName', 'hpyCode'],
  filterFields: ['mappingType'],
  unique: [{ fields: ['mappingType', 'accountNumber', 'effectiveDate'], message: 'This account is already mapped for this type from that date' }],
  hooks: {
    async prepare(d0, { site, existing }) {
      const indent = d0.mappingType !== 'WLA'
      const need = (keys: (keyof typeof d0)[], code: string, what: string) => {
        const miss = keys.filter((k) => d0[k] === undefined || d0[k] === null || d0[k] === '')
        if (miss.length) throw badRequest(`${what}: ${miss.join(', ')}`, { fields: miss }, code)
      }
      if (indent) need(['branchSolId', 'ifscCode'], 'AXIS_BRANCH_REQUIRED', `${d0.mappingType} needs the SOL-ID and IFSC`)
      else need(['nameAsPerBank', 'bankName', 'accountNumber', 'ifscCode'], 'ACCOUNT_REQUIRED', 'Enter the bank account details')
      if (d0.mappingType === 'WLA') need(['aadhaarLinkedMobile', 'emailId'], 'MOBILE_REQUIRED', 'Enter the mobile number linked with Aadhaar and the email ID')
      const d = {
        ...d0,
        contact: d0.contact ?? d0.aadhaarLinkedMobile,
        // Masters: document types read 'financeDocTypes' (vendorKyc / settlementWla / settlementAxisIcici lists)
        vendorKyc: await assertKycDocTypes((d0.vendorKyc ?? []).filter((k) => k.vendorName?.trim() || k.docRefNo?.trim()), existing?.data.vendorKyc),
      }
      await requireFiles(d.documentFileIds)
      await requireDocTypes(d.documentFileIds, indent ? 'settlementAxisIcici' : 'settlementWla', existing?.data.documentFileIds)
      const fr = site ? await requireFranchise(site.frId) : null
      // Axis Indent / ICICI: FR Name is typed on the form (Sumit's form); WLA takes the franchise's name
      return { ...d, franchiseeName: d.mappingType !== 'WLA' && d.franchiseeName?.trim() ? d.franchiseeName.trim() : fr?.name ?? d.franchiseeName }
    },
    /**
     * Approved mapping → Site Master account (sites service setAccount: the previous mapping moves to accountHistory
     * and the new one is in force at once, exactly like an approved A/C change request).
     */
    async onApprove(rec) {
      if (!rec.siteId) return
      const d = rec.data
      if (!d.accountNumber) return { siteSync: `${d.mappingType} branch mapping recorded — the Site Master account is unchanged` }
      const site = await Site.findOne({ siteId: rec.siteId }, { account: 1 }, sess()).lean()
      if (site?.account && site.account.accountNo === d.accountNumber && site.account.ifsc === d.ifscCode && site.account.approval !== 'Rejected')
        return { siteSync: 'Site Master already holds this account — unchanged' }
      await setAccount(rec.siteId, { type: SITE_ACCOUNT_TYPE[d.mappingType], bank: d.bankName ?? '', holder: d.nameAsPerBank ?? '', accountNo: d.accountNumber, ifsc: d.ifscCode ?? '', branch: d.branchAddress ?? d.city ?? '' })
      return { siteSync: `Site Master account updated (effective ${d.effectiveDate})` }
    },
  },
})
