// Deterministic Finance register demo data from the seeded sites / franchises / employees.
import { bumpCounter } from '../../db/counter.js'
import { Employee } from '../employees/model.js'
import { Franchise } from '../franchises/model.js'
import { Site } from '../sites/model.js'
import { fakePan, rng } from '../payout/seed.js'
import { FIN_STATUSES, financeModel, type FinStatus } from './engine.js'
import { gstMaths } from './gst/index.js'
import { salaryMaths } from './salary/index.js'
import { pctOf } from '../payout/common.js'

const AT = new Date('2026-11-04T10:00:00.000Z')
const rec = (key: string, prefix: string, n: number, status: FinStatus, data: Record<string, unknown>, site?: { siteId: string; atmId: string; frId: string }, ext: Record<string, unknown> = {}) => ({
  recordId: `${prefix}-${String(n).padStart(4, '0')}`, module: key, status, data, siteId: site?.siteId, atmId: site?.atmId, frId: (data.franchiseId as string | undefined) ?? site?.frId, version: 1, versions: [], locked: status === 'Approved', ext,
  createdBy: 'USR-005', createdByName: 'Priya Nair', submittedBy: status === 'Draft' ? undefined : 'USR-005', approvedBy: status === 'Approved' ? 'USR-001' : undefined, approvedByName: status === 'Approved' ? 'Paras Dubey' : undefined, approvedAt: status === 'Approved' ? AT : undefined,
  rejectReason: status === 'Rejected' ? 'Supporting document missing' : undefined, trail: [{ at: AT, by: 'SYSTEM', byName: 'System (seed)', action: 'Created (seed)' }], createdAt: AT, updatedAt: AT,
})
const cycle = (i: number): FinStatus => FIN_STATUSES[[2, 2, 1, 0, 2, 3][i % 6]!]!

export async function seedFinance(): Promise<Record<string, number>> {
  if (await financeModel('gst-mappings').exists({})) return {}
  const r = rng(303)
  const sites = await Site.find({ operational: true }, { _id: 0, siteId: 1, atmId: 1, frId: 1, state: 1, location: 1, address: 1 }).sort({ siteId: 1 }).limit(12).lean()
  const frs = new Map((await Franchise.find({ frId: { $in: sites.map((s) => s.frId) } }, { frId: 1, name: 1, city: 1 }).lean()).map((f) => [f.frId, f]))
  const counts: Record<string, number> = {}
  const put = async (key: string, docs: any[]) => {
    if (!docs.length) return
    await financeModel(key).insertMany(docs)
    counts[`finance:${key}`] = docs.length
  }

  // GST mappings (approved) + invoices
  const mappings: any[] = []
  const invoices: any[] = []
  sites.slice(0, 8).forEach((s, i) => {
    const pan = fakePan(r)
    const sc = GST_STATE_CODE[s.state] ?? '09' // numeric GST state code (e.g. Maharashtra = 27)
    const gstin = withGstinChecksum(`${sc}${pan}1Z`)
    const fr = frs.get(s.frId)
    mappings.push(rec('gst-mappings', 'GSTM', i + 1, 'Approved', { franchiseId: s.frId, franchiseeName: fr?.name ?? s.frId, legalBusinessName: `${fr?.name ?? s.frId} Enterprises`, tradeName: fr?.name ?? '', gstin, panNumber: pan, state: s.state, stateCode: sc, registrationType: 'Regular Taxpayer', filingFrequency: i % 2 ? 'Quarterly (QRMP Scheme)' : 'Monthly (GSTR-1 & 3B)', reverseChargeApplicable: 'No', contactPerson: fr?.name ?? '', registeredAddress: s.address ?? '', city: fr?.city ?? '', effectiveDate: '2026-04-01', verificationStatus: 'Verified' }))
    const basicAmount = (20000 + Math.floor(r() * 30000)) * 100
    const base = { basicAmount, gstRatePct: 18 as const, interState: false, roundOff: 0, tds: pctOf(basicAmount, 2), cashShortageDeduction: 0, disputeDeduction: i % 4 === 1 ? 150000 : 0, chargebackDeduction: 0, gstRelatedDeduction: 0 }
    const st = cycle(i)
    invoices.push(rec('gst-invoices', 'GST', i + 1, st, { fYear: '2026-27', month: '2026-09', sapCode: `SAP${4100 + i}`, franchiseeName: fr?.name ?? s.frId, locationName: s.location, gstNumber: gstin, state: s.state, stateCode: sc, panNumber: pan, address: s.address, invoiceNumber: `INV/26-27/${String(100 + i)}`, invoiceDate: '2026-10-03', ...base, ...gstMaths(base), paidAmount: 0, invoiceStatus: st === 'Approved' ? 'Approved' : 'Pending at Team', paymentStatus: 'Pending', remark: '' }, s, st === 'Approved' ? { irnStatus: 'Generated (seed)', irn: `seed-irn-${i + 1}`, gsp: 'dev-gsp' } : {}))
  })
  await put('gst-mappings', mappings)
  await put('gst-invoices', invoices)

  await put('clf', sites.slice(0, 6).map((s, i) => rec('clf', 'CLF', i + 1, cycle(i), { clfStatus: ['1st', '2nd', '3rd'][i % 3], clfAmount: (5000 + i * 500) * 100, paymentType: 'NEFT', paymentDate: `2026-10-${String(5 + i).padStart(2, '0')}`, settlementBank: 'Axis Indent', utr: `CLFUTR${String(880100 + i * 13)}`, franchiseeName: frs.get(s.frId)?.name ?? s.frId, franchiseeNo: s.frId }, s)))
  await put('security-deposits', sites.slice(0, 6).map((s, i) => rec('security-deposits', 'SD', i + 1, cycle(i), { paymentType: 'NEFT', paymentDate: `2026-09-${String(10 + i).padStart(2, '0')}`, txnNumber: `SDTXN${String(552200 + i * 7)}`, amount: 5_000_000, depositCategory: 'Security Deposit', frBankName: 'HDFC Bank', accountHolder: frs.get(s.frId)?.name ?? s.frId, frAccount: String(500100200300 + i), frIfsc: 'HDFC0001234', franchiseeName: frs.get(s.frId)?.name ?? s.frId, franchiseeNo: s.frId, receiptNo: `RCPT-${String(5001 + i).padStart(6, '0')}`, sdStatus: cycle(i) === 'Approved' ? 'Verified' : 'Pending Verification' }, s)))
  await put('settlement-banks', [
    rec('settlement-banks', 'SB', 1, 'Approved', { bankName: 'Axis Bank', accountNo: '921020054812301', accountName: 'Dexter Technologies Primary Nodal A/C', accountType: 'Nodal', ifscCode: 'UTIB0000124', branchLocation: 'Noida Sector 18', dailyLimit: 50_000_000_00, settlementCycle: 'T+1 (End of Day)', bankStatus: 'Primary Nodal', registeredDate: '2024-04-01' }),
    rec('settlement-banks', 'SB', 2, 'Approved', { bankName: 'ICICI Bank', accountNo: '004105012345', accountName: 'Dexter Escrow A/C', accountType: 'Escrow', ifscCode: 'ICIC0000041', branchLocation: 'Lucknow Hazratganj', dailyLimit: 20_000_000_00, settlementCycle: 'T+0 (Instant)', bankStatus: 'Active', registeredDate: '2025-01-15' }),
    rec('settlement-banks', 'SB', 3, 'Draft', { bankName: 'HDFC Bank', accountNo: '50200012345678', accountName: 'Dexter Standby A/C', accountType: 'Current', ifscCode: 'HDFC0000240', branchLocation: 'Kanpur Civil Lines', dailyLimit: 5_000_000_00, settlementCycle: 'T+2 (Batch)', bankStatus: 'Standby', registeredDate: '2026-06-01' }),
  ])
  await put('settlement-mappings', sites.slice(0, 5).map((s, i) => rec('settlement-mappings', 'SAM', i + 1, cycle(i), { mappingType: (['WLA', 'Axis Indent', 'ICICI'] as const)[i % 3], franchiseeName: frs.get(s.frId)?.name ?? s.frId, contact: `98765${String(43210 + i)}`, emailId: `franchise${i + 1}@partner.example`, nameAsPerBank: frs.get(s.frId)?.name ?? s.frId, bankName: 'Axis Bank', accountNumber: String(917020000100 + i), ifscCode: 'UTIB0000999', panNo: fakePan(r), vendorKyc: [], documentFileIds: [], effectiveDate: '2026-04-01' }, s)))
  await put('account-openings', sites.slice(0, 5).map((s, i) => rec('account-openings', 'AO', i + 1, i < 2 ? 'Approved' : 'Draft', { franchiseeName: frs.get(s.frId)?.name ?? s.frId, mobileNo: `98112${String(10000 + i)}`, bankName: 'ICICI Bank', accountType: 'Current', applicationDate: '2026-09-01', kycStatus: i < 3 ? 'Verified' : 'Pending KYC', stage: i < 2 ? 'Account Created' : 'Bank Processing', accountNumber: i < 2 ? String(123405000100 + i) : undefined, ifscCode: i < 2 ? 'ICIC0001234' : undefined, authorizedSignatory: frs.get(s.frId)?.name ?? s.frId, accountStatus: i < 2 ? 'Active' : 'In Process', documentFileIds: [] }, s)))
  await put('payout-accounts', sites.slice(0, 5).map((s, i) => rec('payout-accounts', 'PAY', i + 1, cycle(i), { loiCode: `LOI-${2600 + i}`, panName: frs.get(s.frId)?.name ?? s.frId, panNo: fakePan(r), accName: frs.get(s.frId)?.name ?? s.frId, accNo: String(602000100200 + i), bankName: 'State Bank of India', ifsc: 'SBIN0001234', payoutStatus: cycle(i) === 'Approved' ? 'Active' : 'Pending verification' }, s)))

  const emps = await Employee.find({}, { _id: 0, employeeId: 1, name: 1, designation: 1, department: 1 }).sort({ employeeId: 1 }).limit(8).lean()
  await put('salaries', emps.map((e, i) => {
    const pay = { basicSalary: (30000 + i * 2500) * 100, hra: (12000 + i * 1000) * 100, specialAllowance: 8000_00, conveyance: 1600_00, pfDeduction: 3600_00, esiDeduction: 0, profTax: 200_00, tdsDeduction: (1500 + i * 200) * 100, otherDeductions: 0 }
    return rec('salaries', 'SAL', i + 1, i < 5 ? 'Approved' : 'Draft', { empId: e.employeeId, empName: e.name, designation: e.designation, department: e.department, fYear: '2026-27', month: 'October', workingDays: 26, paidDays: 26, ...pay, ...salaryMaths(pay), paymentStatus: i < 5 ? 'Paid' : 'Pending', paymentDate: i < 5 ? '2026-11-01' : undefined, utrNumber: i < 5 ? `SALUTR${String(100200 + i)}` : undefined })
  }))
  await put('staff-expenses', emps.slice(0, 6).map((e, i) => {
    const bill = (800 + i * 350) * 100
    return rec('staff-expenses', 'EXP', i + 1, cycle(i), { empId: e.employeeId, empName: e.name, department: e.department, category: (['Travel & Conveyance', 'Food & Meals', 'Fuel & Mileage'] as const)[i % 3], claimDate: '2026-10-20', expenseDate: '2026-10-15', billNumber: `BILL-${7700 + i}`, billAmount: bill, approvedAmount: bill, taxAmount: 0, deductionAmount: 0, reimbursementAmount: bill, description: 'Field visit', paymentStatus: cycle(i) === 'Approved' ? 'Approved' : 'Pending' })
  }))
  await put('tds-compliance', sites.slice(0, 6).map((s, i) => {
    const w = (1_00_00_000 + i * 25_00_000) * 100
    return rec('tds-compliance', 'TDSC', i + 1, cycle(i), { franchiseName: frs.get(s.frId)?.name ?? s.frId, panNo: fakePan(r), sectionCode: '194N', financialYear: '2026-27', annualWithdrawal: w, tdsRate: 2, tdsDeducted: pctOf(w, 2), challanBsrCode: '0510002', form15GStatus: 'Not Submitted', complianceStatus: i % 3 === 0 ? 'Compliant' : 'Certificate Pending' }, s)
  }))

  const bumps: [string, number][] = [['GSTM', mappings.length], ['GST', invoices.length], ['CLF', 6], ['SD', 6], ['SB', 3], ['SAM', 5], ['AO', 5], ['PAY', 5], ['SAL', emps.length], ['EXP', 6], ['TDSC', 6], ['SDRCPT', 5006]]
  await Promise.all(bumps.map(([k, v]) => bumpCounter(k, v)))
  return counts
}

/**
 * A/C change requests (additive + idempotent): one Submitted request from the demo franchise FR-UP-00305 (awaiting the
 * Finance checker) and one Approved request for another site. Existing particulars come from the Site Master.
 */
export async function seedAcChangeRequests(): Promise<Record<string, number>> {
  const model = financeModel('ac-change-requests')
  if (await model.exists({ recordId: { $in: ['ACR-0001', 'ACR-0002'] } })) return {}
  const own = await Site.findOne({ frId: 'FR-UP-00305' }, { _id: 0, siteId: 1, atmId: 1, frId: 1, account: 1, payout: 1 }).sort({ siteId: 1 }).lean()
  const other = await Site.findOne({ operational: true, frId: { $ne: 'FR-UP-00305' } }, { _id: 0, siteId: 1, atmId: 1, frId: 1, account: 1, payout: 1 }).sort({ siteId: 1 }).lean()
  const docs: any[] = []
  const existing = (s: typeof own) => (s?.account ? { nameAsPerBank: s.account.holder, bankName: s.account.bank, accountNumber: s.account.accountNo, ifscCode: s.account.ifsc } : undefined)
  const names = new Map((await Franchise.find({ frId: { $in: [own?.frId, other?.frId].filter(Boolean) } }, { frId: 1, name: 1 }).lean()).map((f) => [f.frId, f.name]))
  if (own) {
    const d = rec('ac-change-requests', 'ACR', 1, 'Submitted', { franchiseeName: names.get(own.frId) ?? own.frId, mobileNo: '8126817131', emailId: 'ranjeetpal@gmail.com', requestDate: '2026-11-20', hasSettlementChange: true, settlementExisting: existing(own), settlementNew: { nameAsPerBank: 'Awadh Banking Point', bankName: 'ICICI Bank', accountNumber: '030505000777', ifscCode: 'ICIC0000305', reasonForChange: 'Moved the current account to ICICI' }, hasPayoutChange: false, documentFileIds: ['FIL-SEED-0001'], note: 'Cancelled cheque attached' }, own)
    docs.push({ ...d, createdBy: 'USR-009', createdByName: 'Ranjeet Pal', submittedBy: 'USR-009', trail: [{ at: d.createdAt, by: 'USR-009', byName: 'Ranjeet Pal', action: 'Submitted from the franchise app (seed)' }] })
  }
  if (other) docs.push(rec('ac-change-requests', 'ACR', 2, 'Approved', { franchiseeName: names.get(other.frId) ?? other.frId, mobileNo: '9811100022', requestDate: '2026-10-28', hasSettlementChange: false, hasPayoutChange: true, payoutExisting: other.payout ? { bankName: other.payout.bank, accountNumber: other.payout.accountNo, ifscCode: other.payout.ifsc } : undefined, payoutNew: { nameAsPerBank: names.get(other.frId) ?? other.frId, bankName: 'Axis Bank', accountNumber: '917020004455', ifscCode: 'UTIB0000917' }, documentFileIds: ['FIL-SEED-0001'], note: 'Payout account change after branch merger' }, other, { payoutSync: 'Site payout mapping updated (seed)' }))
  if (!docs.length) return {}
  await model.insertMany(docs)
  await bumpCounter('ACR', 2)
  return { 'finance:ac-change-requests': docs.length }
}

/** Numeric GST state codes (CBIC list) for the states the demo network uses. */
const GST_STATE_CODE: Record<string, string> = {
  'Jammu and Kashmir': '01', 'Himachal Pradesh': '02', Punjab: '03', Chandigarh: '04', Uttarakhand: '05', Haryana: '06', Delhi: '07', Rajasthan: '08',
  'Uttar Pradesh': '09', Bihar: '10', Sikkim: '11', 'Arunachal Pradesh': '12', Nagaland: '13', Manipur: '14', Mizoram: '15', Tripura: '16', Meghalaya: '17',
  Assam: '18', 'West Bengal': '19', Jharkhand: '20', Odisha: '21', Chhattisgarh: '22', 'Madhya Pradesh': '23', Gujarat: '24', Maharashtra: '27',
  Karnataka: '29', Goa: '30', Kerala: '32', 'Tamil Nadu': '33', Puducherry: '34', Telangana: '36', 'Andhra Pradesh': '37',
}
/** Appends the official GSTIN check character (base-36 weighted checksum) to the first 14 characters. */
function withGstinChecksum(first14: string): string {
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  let sum = 0
  for (let i = 0; i < 14; i++) {
    const p = chars.indexOf(first14[i]!) * (i % 2 ? 2 : 1)
    sum += Math.floor(p / 36) + (p % 36)
  }
  return first14 + chars[(36 - (sum % 36)) % 36]
}
