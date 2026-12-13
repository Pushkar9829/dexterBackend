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
  // each register is seeded only when it is empty (a partly seeded DB gets the missing ones)
  const r = rng(303)
  const SITE_FIELDS = { _id: 0, siteId: 1, atmId: 1, frId: 1, state: 1, location: 1, address: 1 } as const
  let sites = await Site.find({ operational: true }, SITE_FIELDS).sort({ siteId: 1 }).limit(12).lean()
  // a small network: top up with sites still being set up so every register has a full demo list
  if (sites.length < 8) sites = [...sites, ...(await Site.find({ siteId: { $nin: sites.map((x) => x.siteId) }, atmId: { $exists: true, $ne: '' } }, SITE_FIELDS).sort({ siteId: 1 }).limit(12 - sites.length).lean())]
  /** n demo rows: one per site, reusing the sites round-robin when the network is smaller than n */
  const rows = (n: number) => (sites.length ? Array.from({ length: n }, (_, i) => sites[i % sites.length]!) : [])
  const frs = new Map((await Franchise.find({ frId: { $in: sites.map((s) => s.frId) } }, { frId: 1, name: 1, city: 1, contactMobile: 1, contactEmail: 1 }).lean()).map((f) => [f.frId, f]))
  const mob = (i: number, frId: string) => frs.get(frId)?.contactMobile || `98${String(76543210 + i * 1111).slice(0, 8)}`
  const mail = (i: number, frId: string) => frs.get(frId)?.contactEmail || `franchise${i + 1}@partner.example`
  const BANKS = [['State Bank of India', 'SBIN0001234', 'Hazratganj'], ['HDFC Bank', 'HDFC0000240', 'Civil Lines'], ['ICICI Bank', 'ICIC0000041', 'Gomti Nagar'], ['Axis Bank', 'UTIB0000124', 'Sector 18']] as const
  // invoice recipient / bill to (Part B): Dexter India
  const DEXTER_TO = { legalBusinessName: 'Dexter India Private Limited', address: 'Plot 14, Sector 63, Noida, Uttar Pradesh 201301', gstin: '09AAFCD5862R1Z4', panNumber: 'AAFCD5862R', stateCode: '09', placeOfSupply: 'Uttar Pradesh', registrationType: 'Regular Taxpayer', filingFrequency: 'Monthly (GSTR-1 & 3B)', gstRatePct: 18, cgstRatePct: 9, sgstRatePct: 9, igstRatePct: 18, hsnSac: '99940', serviceDescription: 'ATM Operating Services', email: 'accounts@dexterindia.example' }
  const counts: Record<string, number> = {}
  const put = async (key: string, docs: any[]) => {
    if (!docs.length || (await financeModel(key).exists({}))) return
    await financeModel(key).insertMany(docs)
    counts[`finance:${key}`] = docs.length
  }

  // GST mappings (approved) + invoices
  const mappings: any[] = []
  const invoices: any[] = []
  const gstOf = new Map<string, { gstin: string; pan: string; sc: string }>()
  sites.slice(0, 8).forEach((s, i) => {
    const pan = fakePan(r)
    const sc = GST_STATE_CODE[s.state] ?? '09' // numeric GST state code (e.g. Maharashtra = 27)
    const gstin = withGstinChecksum(`${sc}${pan}1Z`)
    const fr = frs.get(s.frId)
    mappings.push(rec('gst-mappings', 'GSTM', i + 1, 'Approved', { gstStatus: 'Applicable', atmId: s.atmId, franchiseId: s.frId, franchiseeName: fr?.name ?? s.frId, legalBusinessName: `${fr?.name ?? s.frId} Enterprises`, tradeName: fr?.name ?? '', gstin, panNumber: pan, state: s.state, stateCode: sc, registrationType: 'Regular Taxpayer', filingFrequency: i % 2 ? 'Quarterly (QRMP Scheme)' : 'Monthly (GSTR-1 & 3B)', reverseChargeApplicable: 'No', contactPerson: fr?.name ?? '', contactPhone: mob(i, s.frId), contactEmail: mail(i, s.frId), registeredAddress: s.address ?? '', city: fr?.city ?? '', pincode: '2260' + String(10 + i), effectiveDate: '2026-04-01', verificationStatus: 'Verified', siteId: s.siteId, placeOfSupply: s.state, gstRatePct: 18, cgstRatePct: 9, sgstRatePct: 9, igstRatePct: 18, hsnSac: '99940', serviceDescription: 'ATM Operating Services', recipient: DEXTER_TO, bankName: BANKS[i % 4]![0], accountNumber: String(502000611200 + i), ifscCode: BANKS[i % 4]![1], branchName: BANKS[i % 4]![2], remarks: 'GST certificate checked on the portal' }))
    gstOf.set(s.siteId, { gstin, pan, sc })
  })
  const MONTHS = ['2026-09', '2026-08', '2026-07', '2026-06']
  rows(8).forEach((s, i) => {
    const { gstin, pan, sc } = gstOf.get(s.siteId)!
    const fr = frs.get(s.frId)
    const month = MONTHS[Math.floor(i / Math.max(1, sites.length)) % 4]!
    const basicAmount = (20000 + Math.floor(r() * 30000)) * 100
    const base = { basicAmount, gstRatePct: 18 as const, interState: false, roundOff: 0, tds: pctOf(basicAmount, 2), cashShortageDeduction: 0, disputeDeduction: i % 4 === 1 ? 150000 : 0, chargebackDeduction: 0, gstRelatedDeduction: 0 }
    const invStatus = (['Pending at Franchise', 'Pending at Team', 'Approved', 'Reconciled'] as const)[i % 4]!
    const st: FinStatus = invStatus === 'Pending at Franchise' ? 'Draft' : invStatus === 'Pending at Team' ? 'Submitted' : 'Approved'
    invoices.push(rec('gst-invoices', 'GST', i + 1, st, { fYear: '2026-27', month, franchiseeName: fr?.name ?? s.frId, locationName: s.location, gstNumber: gstin, state: s.state, stateCode: sc, panNumber: pan, address: s.address, invoiceNumber: `INV/26-27/${String(100 + i)}`, invoiceDate: '2026-10-03', ...base, ...gstMaths(base), sapCode: '99940', dispatchDate: '2026-10-05', podNumber: `POD${String(66100 + i)}`, dispatchedBy: 'Priya Nair', contactNo: mob(i, s.frId), ...(invStatus === 'Reconciled' ? { paidAmount: gstMaths(base).netAmount, paymentStatus: 'Paid', paymentDate: '2026-10-20', utrNumber: `GSTUTR${String(770100 + i)}` } : { paidAmount: 0, paymentStatus: 'Unpaid' }), invoiceStatus: invStatus, remark: '' }, s, st === 'Approved' ? { irnStatus: 'Generated (seed)', irn: `seed-irn-${i + 1}`, gsp: 'dev-gsp' } : {}))
  })
  await put('gst-mappings', mappings)
  await put('gst-invoices', invoices)

  await put('clf', rows(6).map((s, i) => rec('clf', 'CLF', i + 1, cycle(i), { clfStatus: ['1st', '2nd', '3rd'][i % 3], clfAmount: (5000 + i * 500) * 100, paymentType: 'NEFT', paymentDate: `2026-10-${String(5 + i).padStart(2, '0')}`, settlementBank: 'Axis Indent', utr: `CLFUTR${String(880100 + i * 13)}`, franchiseeName: frs.get(s.frId)?.name ?? s.frId, franchiseeNo: s.frId }, s)))
  await put('security-deposits', rows(6).map((s, i) => rec('security-deposits', 'SD', i + 1, cycle(i), { paymentType: 'NEFT', paymentDate: `2026-09-${String(10 + i).padStart(2, '0')}`, txnNumber: `SDTXN${String(552200 + i * 7)}`, amount: 5_000_000, depositCategory: 'Security Deposit', frBankName: 'HDFC Bank', accountHolder: frs.get(s.frId)?.name ?? s.frId, frAccount: String(500100200300 + i), frIfsc: 'HDFC0001234', franchiseeName: frs.get(s.frId)?.name ?? s.frId, franchiseeNo: s.frId, receiptNo: `RCPT-${String(5001 + i).padStart(6, '0')}`, sdStatus: cycle(i) === 'Approved' ? 'Verified' : 'Pending Verification' }, s)))
  await put('settlement-banks', [
    rec('settlement-banks', 'SB', 1, 'Approved', { bankName: 'Axis Bank', accountNo: '921020054812301', accountName: 'Dexter Technologies Primary Nodal A/C', accountType: 'Nodal', ifscCode: 'UTIB0000124', branchLocation: 'Noida Sector 18', dailyLimit: 50_000_000_00, settlementCycle: 'T+1 (End of Day)', bankStatus: 'Primary Nodal', registeredDate: '2024-04-01' }),
    rec('settlement-banks', 'SB', 2, 'Approved', { bankName: 'ICICI Bank', accountNo: '004105012345', accountName: 'Dexter Escrow A/C', accountType: 'Escrow', ifscCode: 'ICIC0000041', branchLocation: 'Lucknow Hazratganj', dailyLimit: 20_000_000_00, settlementCycle: 'T+0 (Instant)', bankStatus: 'Active', registeredDate: '2025-01-15' }),
    rec('settlement-banks', 'SB', 3, 'Draft', { bankName: 'HDFC Bank', accountNo: '50200012345678', accountName: 'Dexter Standby A/C', accountType: 'Current', ifscCode: 'HDFC0000240', branchLocation: 'Kanpur Civil Lines', dailyLimit: 5_000_000_00, settlementCycle: 'T+2 (Batch)', bankStatus: 'Standby', registeredDate: '2026-06-01' }),
  ])
  await put('settlement-mappings', sites.slice(0, 5).map((s, i) => rec('settlement-mappings', 'SAM', i + 1, cycle(i), { mappingType: (['WLA', 'Axis Indent', 'ICICI'] as const)[i % 3], franchiseeName: frs.get(s.frId)?.name ?? s.frId, contact: `98765${String(43210 + i)}`, emailId: `franchise${i + 1}@partner.example`, nameAsPerBank: frs.get(s.frId)?.name ?? s.frId, bankName: 'Axis Bank', accountNumber: String(917020000100 + i), ifscCode: 'UTIB0000999', panNo: fakePan(r), ...mappingExtras(i, frs.get(s.frId)?.name ?? s.frId, s), documentFileIds: [], effectiveDate: '2026-04-01' }, s)))
  const OPEN_NAMES = ['Mukesh Singh', 'M/s Vivswan Technology', 'M/s Dexter India', 'Ranjeet Pal', 'M/s Awadh Banking Point']
  await put('account-openings', rows(5).map((s, i) => rec('account-openings', 'AO', i + 1, i < 2 ? 'Approved' : 'Draft', { franchiseeName: frs.get(s.frId)?.name ?? s.frId, mobileNo: mob(i, s.frId), emailId: mail(i, s.frId), accountType: OPEN_NAMES[i]!.startsWith('M/s') ? 'Firm Name' : 'Individual', accountOpeningName: OPEN_NAMES[i], bankName: BANKS[i % 4]![0], branchName: BANKS[i % 4]![2], ifscCode: BANKS[i % 4]![1], solId: String(1240 + i), branchAddress: `${BANKS[i % 4]![2]} branch, ${s.state}`, branchManagerName: ['Amit Verma', 'Neha Gupta', 'Rakesh Yadav', 'Sunita Rao', 'Vikas Jain'][i], branchManagerMobile: `99350${String(11000 + i)}`, branchEmailId: `branch${1240 + i}@bank.example`, applicationDate: '2026-09-01', kycStatus: i < 3 ? 'Verified' : 'Pending KYC', stage: i < 2 ? 'Account Created' : 'Bank Processing', accountNumber: i < 2 ? String(123405000100 + i) : undefined, cifNumber: i < 2 ? `CIF${String(88001 + i)}` : undefined, authorizedSignatory: frs.get(s.frId)?.name ?? s.frId, accountStatus: i < 2 ? 'Active' : 'In Process', documentFileIds: [] }, s)))
  await put('payout-accounts', rows(5).map((s, i) => rec('payout-accounts', 'PAY', i + 1, cycle(i), { frName: frs.get(s.frId)?.name ?? s.frId, mobileNo: mob(i, s.frId), emailId: mail(i, s.frId), loiCode: `LOI-${2600 + i}`, panName: frs.get(s.frId)?.name ?? s.frId, panNo: fakePan(r), accName: frs.get(s.frId)?.name ?? s.frId, accNo: String(602000100200 + i), bankName: BANKS[i % 4]![0], ifsc: BANKS[i % 4]![1], accountType: i % 2 ? 'Current' : 'Savings', effectiveFrom: '2026-11-01', documentFileIds: [], payoutStatus: cycle(i) === 'Approved' ? 'Active' : 'Pending verification' }, s)))

  const emps = await Employee.find({}, { _id: 0, employeeId: 1, name: 1, designation: 1, department: 1 }).sort({ employeeId: 1 }).limit(8).lean()
  await put('salaries', emps.map((e, i) => {
    const pay = { basicSalary: (30000 + i * 2500) * 100, hra: (12000 + i * 1000) * 100, specialAllowance: 8000_00, conveyance: 1600_00, pfDeduction: 3600_00, esiDeduction: 0, profTax: 200_00, tdsDeduction: (1500 + i * 200) * 100, otherDeductions: 0 }
    return rec('salaries', 'SAL', i + 1, i < 5 ? 'Approved' : 'Draft', { empId: e.employeeId, empName: e.name, designation: e.designation, department: e.department, fYear: '2026-27', month: 'October', workingDays: 26, paidDays: 26, ...pay, ...salaryMaths(pay), paymentStatus: i < 5 ? 'Paid' : 'Pending', paymentDate: i < 5 ? '2026-11-01' : undefined, utrNumber: i < 5 ? `SALUTR${String(100200 + i)}` : undefined })
  }))
  await put('staff-expenses', emps.slice(0, 6).map((e, i) => {
    const bill = (800 + i * 350) * 100
    return rec('staff-expenses', 'EXP', i + 1, cycle(i), { empId: e.employeeId, empName: e.name, department: e.department, category: (['Travel & Conveyance', 'Food & Meals', 'Fuel & Mileage'] as const)[i % 3], claimDate: '2026-10-20', expenseDate: '2026-10-15', billNumber: `BILL-${7700 + i}`, billAmount: bill, approvedAmount: bill, taxAmount: 0, deductionAmount: 0, reimbursementAmount: bill, description: 'Field visit', paymentStatus: cycle(i) === 'Approved' ? 'Approved' : 'Pending' })
  }))
  await put('tds-compliance', rows(6).map((s, i) => {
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
  const F = { _id: 0, siteId: 1, atmId: 1, frId: 1, account: 1, payout: 1 } as const
  // the franchise-app persona's site; on a small demo network any operational site
  const own = (await Site.findOne({ frId: 'FR-UP-00305' }, F).sort({ siteId: 1 }).lean()) ?? (await Site.findOne({ operational: true }, F).sort({ siteId: -1 }).lean())
  const other = await Site.findOne({ operational: true, siteId: { $ne: own?.siteId } }, F).sort({ siteId: 1 }).lean()
  const docs: any[] = []
  const existing = (s: typeof own) => (s?.account ? { nameAsPerBank: s.account.holder, bankName: s.account.bank, accountNumber: s.account.accountNo, ifscCode: s.account.ifsc } : undefined)
  const names = new Map((await Franchise.find({ frId: { $in: [own?.frId, other?.frId].filter(Boolean) } }, { frId: 1, name: 1 }).lean()).map((f) => [f.frId, f.name]))
  if (own) {
    const d = rec('ac-change-requests', 'ACR', 1, 'Submitted', { franchiseeName: names.get(own.frId) ?? own.frId, hpyCode: 'HPY-9921408', mobileNo: '8126817131', emailId: 'ranjeetpal@gmail.com', requestDate: '2026-11-20', hasSettlementChange: true, settlementExisting: { ...existing(own), nameOnPan: 'Ranjeet Pal', panNo: 'CSPPP1214E', aadhaarLinkedMobile: '8126817131', emailId: 'ranjeetpal@gmail.com' }, settlementNew: { nameAsPerBank: 'Awadh Banking Point', bankName: 'ICICI Bank', accountNumber: '030505000777', ifscCode: 'ICIC0000305', nameOnPan: 'Ranjeet Pal', panNo: 'CSPPP1214E', aadhaarLinkedMobile: '8126817131', emailId: 'ranjeetpal@gmail.com', reasonForChange: 'Axis Bank does not provide full cash daily; moved the current account to ICICI' }, hasPayoutChange: true, payoutExisting: own.payout ? { bankName: own.payout.bank, accountNumber: own.payout.accountNo, ifscCode: own.payout.ifsc } : undefined, payoutNew: { nameAsPerBank: 'Awadh Banking Point', bankName: 'ICICI Bank', accountNumber: '030505000777', ifscCode: 'ICIC0000305', nameOnPan: 'Ranjeet Pal', panNo: 'CSPPP1214E', aadhaarLinkedMobile: '8126817131', emailId: 'ranjeetpal@gmail.com', reasonForChange: 'Payout to the same new account' }, documentFileIds: ['FIL-SEED-0001'], note: 'Cancelled cheque attached' }, own)
    docs.push({ ...d, createdBy: 'USR-009', createdByName: 'Ranjeet Pal', submittedBy: 'USR-009', trail: [{ at: d.createdAt, by: 'USR-009', byName: 'Ranjeet Pal', action: 'Submitted from the franchise app (seed)' }] })
  }
  if (other) docs.push(rec('ac-change-requests', 'ACR', 2, 'Approved', { franchiseeName: names.get(other.frId) ?? other.frId, hpyCode: 'HPY-9921512', mobileNo: '9811100022', emailId: 'partner2@partner.example', requestDate: '2026-10-28', hasSettlementChange: false, hasPayoutChange: true, payoutExisting: other.payout ? { bankName: other.payout.bank, accountNumber: other.payout.accountNo, ifscCode: other.payout.ifsc } : undefined, payoutNew: { nameAsPerBank: names.get(other.frId) ?? other.frId, bankName: 'Axis Bank', accountNumber: '917020004455', ifscCode: 'UTIB0000917', nameOnPan: names.get(other.frId) ?? other.frId, panNo: 'AAKFS4821K', aadhaarLinkedMobile: '9811100022', emailId: 'partner2@partner.example', reasonForChange: 'Branch merger' }, documentFileIds: ['FIL-SEED-0001'], note: 'Payout account change after branch merger' }, other, { payoutSync: 'Site payout mapping updated (seed)' }))
  if (!docs.length) return {}
  await model.insertMany(docs)
  await bumpCounter('ACR', 2)
  return { 'finance:ac-change-requests': docs.length }
}

/** Branch, contact and KYC values of a demo settlement account mapping (every field of the form filled). */
export function mappingExtras(i: number, name: string, s: { state?: string; location?: string }) {
  const persons = ['First Person', 'Second Person', 'Third Person']
  const vendors = [name, 'Suresh Kumar', 'Anita Devi']
  return {
    hpyCode: `HPY-99214${String(10 + i)}`, location: s.location ?? '', nameOnPan: name, aadhaarLinkedMobile: `98765${String(43210 + i)}`,
    branchSolId: String(3050 + i), addressShortName: `BR-${3050 + i}`, branchAddress: `Main Road branch, ${s.location ?? ''}`.trim(), city: s.location ?? 'Lucknow', state: s.state ?? 'Uttar Pradesh', pincode: String(226010 + i),
    bankManagerName: ['Amit Verma', 'Neha Gupta', 'Rakesh Yadav', 'Sunita Rao', 'Vikas Jain'][i % 5], bankManagerMobile: `99350${String(22000 + i)}`, bankManagerEmail: `manager${3050 + i}@bank.example`,
    vendorKyc: persons.flatMap((person, p) => [
      { person, vendorName: vendors[p]!, docType: 'PAN Card', docRefNo: `ABCPK${String(1234 + p * 7 + i)}F`.slice(0, 10) },
      { person, vendorName: vendors[p]!, docType: 'Aadhaar No.', docRefNo: String(498712340000 + p * 101 + i) },
    ]),
    remarks: 'Branch details confirmed with the bank manager',
  }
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
