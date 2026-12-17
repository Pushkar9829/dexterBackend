// TDS compliance per ATM (194N cash withdrawal etc.): TDS amount computed server-side.
import { z } from 'zod'
import { badRequest } from '../../../lib/errors.js'
import { pctOf, requireFranchise, zDate, zPaise, zPct } from '../../payout/common.js'
import { financeModule } from '../engine.js'
import { assertMaster, zMaster } from '../../../lib/masters.js'
import { requireFiles, zPan, zText } from '../shared.js'

const body = z.object({
  franchiseName: zText(120).optional(),
  panNo: zPan,
  /** Masters: 'tdsSections' (admin-editable; seeded 194N / 194C / 194J / 194H). */
  sectionCode: zMaster('tdsSections'),
  financialYear: z.string().regex(/^\d{4}-\d{2}$/),
  annualWithdrawal: zPaise,
  tdsRate: zPct(30),
  challanBsrCode: z.string().regex(/^\d{7}$/, 'BSR code: 7 digits').optional(),
  form15GStatus: z.enum(['Filed & Verified', 'Not Submitted', 'Exempted', 'Expired']),
  complianceStatus: z.enum(['Compliant', 'Certificate Pending', 'Threshold Warning', 'Audit Required']).default('Certificate Pending'),
  lastAuditDate: zDate.optional(),
  certificateFileId: z.string().optional(),
  tdsDeducted: zPaise.optional(),
})
/** TDS = pctOf(annual withdrawal, rate) — the frontend rule (no threshold netting; Finance to confirm 194N thresholds). */
export const tdsCompliance = financeModule({
  key: 'tds-compliance',
  label: 'TDS compliance record',
  prefix: 'TDSC',
  site: 'required',
  body,
  computed: ['tdsDeducted'],
  overridable: ['tdsDeducted'],
  searchFields: ['franchiseName', 'panNo', 'challanBsrCode'],
  filterFields: ['sectionCode', 'financialYear', 'complianceStatus', 'form15GStatus'],
  unique: [{ fields: ['panNo', 'sectionCode', 'financialYear'], message: 'A TDS compliance record for this PAN, section and year already exists' }],
  hooks: {
    async prepare(d, { site, existing }) {
      d.sectionCode = (await assertMaster('tdsSections', d.sectionCode, { allowStored: existing?.data.sectionCode, field: 'sectionCode' }))!
      if (d.complianceStatus === 'Compliant' && !d.challanBsrCode) throw badRequest('Challan BSR code is required to mark a record Compliant', undefined, 'CHALLAN_REQUIRED')
      await requireFiles([d.certificateFileId])
      const fr = site ? await requireFranchise(site.frId) : null
      return { ...d, franchiseName: fr?.name ?? d.franchiseName, tdsDeducted: pctOf(d.annualWithdrawal, d.tdsRate) }
    },
  },
})
