// Demo data — Finance / Payout section (flows "fin.*"). Drives /payout/* and /finance/* (and /my/finance as the
// franchisee) so the demo DB holds payout plans, plan mappings, beneficiary accounts, TL rules + shares, monthly batches
// and BM records — and every Finance register — in varied lifecycle states.
//
// Personas: finance (Priya, maker) · admin (Meera, checker) · sa (Paras, releases / second checker) · crm (Arjun,
// Sub-Admin, submits as a second maker) · fr (Ranjeet, franchisee self-service).
// Every flow is a small state machine over its DEMO records: it looks the records up first (by DEMO name / marker /
// deterministic key) and only performs the next missing transition, so a re-run reports DONE instead of duplicating.
// Months used by the demo batches: 2026-01, 2026-02, 2026-03 (no batch existed for them; found again by batch name).
import { Already, Skip, allPages, as, check, demo, eq, expectStatus, flowRunner, upload, type Flows, type Persona } from './lib.js'

/* ─────────────────────────── helpers ─────────────────────────── */
/** Call + assert status → body. */
async function call(p: Persona, method: string, path: string, body?: unknown, ...codes: number[]) {
  return expectStatus(await as(p, method, path, body), ...(codes.length ? codes : [200, 201]))
}
const uploadDoc = (p: Persona, name: string, purpose = 'payout-file', ref?: string) => upload(p, name, { purpose, ref })
const byName = (xs: any[], name: string) => xs.find((x) => String(x.name).toUpperCase() === name.toUpperCase())

/* ─────────────────────────── plans ─────────────────────────── */
const PLAN_MAIN = 'DEMO Growth Plus ATM Plan'
const PLAN_REACT = 'DEMO Festive Season ATM Plan'
const PLAN_PENDING_REACT = 'DEMO CRM Recycler Plan'

function planPayload(name: string, o: { effectiveFrom: string; crm?: boolean; guarantee?: boolean }) {
  return {
    name,
    vertical: 'Franchise Model',
    siteCategory: o.crm ? 'WLA CRM' : 'WLA ATM',
    planType: o.guarantee ? 'Fixed Rental Model' : 'Revenue Share Model',
    modelType: o.crm ? 'CRM' : 'ATM',
    applicableFor: 'Both',
    eligibility: demo('Operational WLA sites with ≥ 3 months of live transactions and KYC-verified payout account'),
    investment: { initial: 25_000_000, refundableDeposit: 10_000_000, upfrontFee: 15_000_000, gstRate: 18 },
    planCategory: 'Slab Wise Per TXN',
    txnSlabs: [
      { from: 1, to: 2000, fr: { cash: 350, nonCash: 60 }, mf: { cash: 100, nonCash: 10 }, tl: { cash: 25, nonCash: 5 } },
      { from: 2001, to: 5000, fr: { cash: 450, nonCash: 60 }, mf: { cash: 120, nonCash: 10 }, tl: { cash: 30, nonCash: 5 } },
      { from: 5001, to: null, fr: { cash: 600, nonCash: 75 }, mf: { cash: 150, nonCash: 15 }, tl: { cash: 35, nonCash: 5 } },
    ],
    depositSlabs: [{ from: 1, to: null, fr: 1200, mf: 100, tl: 50 }],
    incentives: [
      { name: 'Monthly volume bonus', type: 'Threshold-Based', applicableTo: 'Franchisee', basis: 'Financial transactions per month', txnType: 'Cash', threshold: 6000, amount: 250_000, frequency: 'Monthly' },
      { name: 'Go-live incentive', type: 'One-Time', applicableTo: 'MF', basis: 'Site live within 45 days of LOI', txnType: 'Both', threshold: null, amount: 500_000, frequency: 'One-Time' },
    ],
    incentiveEligibility: demo('Volume bonus only when uptime ≥ 95 % for the month and no open cash-shortage dispute'),
    incentiveRemarks: demo('Go-live incentive is paid once per site with the first monthly payout after go-live'),
    gstApplicable: true,
    rentalMg: o.guarantee ? [{ kind: 'Rental', from: 1, to: null, amount: 1_200_000, applicableTo: 'Franchisee' }] : [],
    guaranteeType: o.guarantee ? 'Fixed Rental' : 'None',
    noFixedMonthlyGuarantee: !o.guarantee,
    fixedFee: 0,
    tdsPct: 2,
    effectiveFrom: o.effectiveFrom,
    effectiveTo: null,
  }
}
/** All versions of the DEMO plan with this exact name (newest first) or [] */
async function planVersions(name: string): Promise<any[]> {
  const list = await allPages('finance', `/payout/plans?allVersions=true&q=${encodeURIComponent(name)}`)
  const hit = list.find((p) => p.name === name)
  if (!hit) return []
  return (await call('finance', 'GET', `/payout/plans/${hit.code}`)).versions
}
/** Create → submit → approve the v1 of a plan (resumable). Returns the v1 doc. */
async function ensureActivePlan(name: string, o: Parameters<typeof planPayload>[1], approver: Persona = 'admin') {
  for (let i = 0; i < 6; i++) {
    const vs = await planVersions(name)
    const v1 = vs.find((v) => v.version === 1)
    if (!v1) {
      await call('finance', 'POST', '/payout/plans', planPayload(name, o), 201)
      continue
    }
    if (v1.status === 'Draft') await call('finance', 'POST', `/payout/plans/${v1.code}/v/1/submit`)
    else if (v1.status === 'Pending Approval') await call(approver, 'POST', `/payout/plans/${v1.code}/v/1/approve`, { note: demo('slabs and incentives checked against the board-approved rate card') })
    else return v1
  }
  throw new Error(`plan ${name} did not reach Active`)
}

/* ─────────────────────────── sites used ─────────────────────────── */
// Batches (franchise ATM sites with a KYC-verified Active beneficiary account; none is in a TL rule of the seed)
const MAR = { A: 'DXDL70329', B: 'DXDL70357', C: 'DXDL71526', D: 'DXDL71540', E: 'DXGJ70021', F: 'DXGJ70028', G: 'DXKA70693' }
const FEB = ['DXKA71421', 'DXKA71428']
const JAN = ['DXKA72051', 'DXKA72058', 'DXKA72135']
// Plan mappings (Rajasthan WLA ATM sites)
const MAP_INDIVIDUAL = 'DXRJ70056'
const MAP_BULK = ['DXRJ70147', 'DXRJ70280', 'DXRJ70287', 'DXRJ70546', 'DXRJ70644']
// BM sites
const BM_APPROVED_EDIT = 'BMS-224' // DXGJ71953, BMC-03
const BM_PENDING_EDIT = 'BMS-223' // DXGJ71932

/* ─────────────────────────── batches helpers ─────────────────────────── */
async function findBatch(name: string) {
  const list = await allPages('finance', `/payout/batches?q=${encodeURIComponent(name)}`)
  return byName(list, name) as any | undefined
}
async function ensureBatch(name: string, month: string, type: string, siteCategory?: string) {
  const b = await findBatch(name)
  if (b) return b
  return call('finance', 'POST', '/payout/batches', { name, month, type, vertical: 'Franchise Model', ...(siteCategory ? { siteCategory } : {}) }, 201)
}
const batchLines = async (batchId: string) => (await call('finance', 'GET', `/payout/batches/${batchId}/lines?limit=200`)).items as any[]
const getBatch = (batchId: string) => call('finance', 'GET', `/payout/batches/${batchId}`)
const utrFor = (month: string, atm: string, attempt = 1) => `DEMO${month.replace('-', '').slice(2)}${atm.slice(2)}${attempt > 1 ? `R${attempt}` : ''}`

/* ─────────────────────────── finance registers ─────────────────────────── */
type RegSpec = {
  key: string
  /** body for the variant (site ref included); `fid` = an uploaded file id */
  body: (v: 'rej' | 'cor', fid: string) => Record<string, unknown>
  /** does this record (list item) belong to the variant? */
  is: (rec: any, v: 'rej' | 'cor') => boolean
  correct: { reason: string; changes: Record<string, unknown> }
  rejectReason: string
  filePurpose?: string
}
const mk = (v: 'rej' | 'cor') => (v === 'rej' ? 'DEMO-REJ' : 'DEMO-COR')

const TN = { fr: 'FR-TN-34118', site1: 'DXTN70553', site2: 'DXTN70560', site3: 'DXTN70567', site4: 'DXTN70574', site5: 'DXTN70588', site6: 'DXTN70595', site7: 'DXTN70672' }
const REGS: RegSpec[] = [
  {
    key: 'gst-mappings',
    body: (v, fid) => ({
      franchiseId: v === 'cor' ? TN.fr : 'FR-TN-66677',
      legalBusinessName: v === 'cor' ? 'Chola Cash Point Services LLP' : 'Kaveri ATM Solutions',
      tradeName: v === 'cor' ? 'Chola Cash Point' : 'Kaveri ATM',
      gstin: v === 'cor' ? '33AAJFT3411K1Z4' : '33AAKFT6667M1Z2',
      panNumber: v === 'cor' ? 'AAJFT3411K' : 'AAKFT6667M',
      state: 'Tamil Nadu',
      stateCode: '33',
      registrationType: 'Regular Taxpayer',
      filingFrequency: v === 'cor' ? 'Monthly (GSTR-1 & 3B)' : 'Quarterly (QRMP Scheme)',
      contactPerson: v === 'cor' ? 'S. Raghavan' : 'M. Karthik',
      contactPhone: v === 'cor' ? '9840011223' : '9840022334',
      registeredAddress: v === 'cor' ? '14, Anna Salai, Teynampet' : '7, Gandhi Road, Vellore',
      city: v === 'cor' ? 'Chennai' : 'Vellore',
      pincode: v === 'cor' ? '600018' : '632001',
      effectiveDate: v === 'cor' ? '2026-04-01' : '2026-10-01',
      verificationStatus: v === 'cor' ? 'Verified' : 'Discrepancy',
      certificateFileId: fid,
      remarks: demo(`${mk(v)} ${v === 'cor' ? 'GST REG-06 certificate verified on the GST portal' : 'trade name on REG-06 differs from the franchise agreement'}`),
    }),
    is: (r, v) => String(r.data?.remarks ?? '').includes(mk(v)),
    correct: { reason: demo('Registered address changed (amendment approved on the GST portal)'), changes: { registeredAddress: '22, Cathedral Road, Gopalapuram', pincode: '600086', lastAuditedDate: '2026-11-20' } },
    rejectReason: demo('Trade name on the REG-06 certificate does not match the franchise agreement — resubmit with the amended certificate'),
  },
  {
    key: 'gst-invoices',
    body: (v, fid) => ({
      atmId: TN.site1,
      fYear: '2026-27',
      month: v === 'cor' ? '2026-10' : '2026-09',
      sapCode: 'SAP-TN-34118',
      contactNo: '9840011223',
      invoiceNumber: v === 'cor' ? 'CCP/2610/0142' : 'CCP/2609/0131',
      invoiceDate: v === 'cor' ? '2026-11-03' : '2026-10-04',
      basicAmount: v === 'cor' ? 4_850_000 : 4_420_000,
      gstRatePct: 18,
      interState: false,
      invoiceFileId: fid,
      remark: demo(`${mk(v)} ${v === 'cor' ? 'October payout invoice against the payout statement' : 'September payout invoice'}`),
    }),
    is: (r, v) => String(r.data?.remark ?? '').includes(mk(v)),
    correct: { reason: demo('TDS u/s 194H was not deducted on the approved invoice — corrected and IRN re-generated'), changes: { tds: 97_000, remark: demo('DEMO-COR October payout invoice — TDS 2 % deducted after correction') } },
    rejectReason: demo('Invoice amount does not match the September payout statement — raise a fresh invoice'),
  },
  {
    key: 'clf',
    body: (v, fid) => ({
      atmId: TN.site2,
      clfStatus: v === 'cor' ? '3rd' : '4th',
      clfAmount: 1_180_000,
      hpyCode: 'HPY-TN-0080',
      paymentType: 'NEFT',
      paymentDate: v === 'cor' ? '2026-11-05' : '2026-11-18',
      transactionDate: v === 'cor' ? '2026-11-05' : '2026-11-18',
      settlementBank: 'Axis Bank',
      utr: v === 'cor' ? 'DEMOCLF26110501' : 'DEMOCLF26111802',
      senderName: 'Chola Cash Point Services LLP',
      receiptFileId: fid,
    }),
    is: (r, v) => r.data?.utr === (v === 'cor' ? 'DEMOCLF26110501' : 'DEMOCLF26111802'),
    correct: { reason: demo('Settlement bank captured wrongly — instalment was credited to the ICICI pool account'), changes: { settlementBank: 'ICICI Bank', transferTime: '11:42' } },
    rejectReason: demo('UTR not found in the Axis Bank settlement statement for 18-Nov — upload the bank-stamped receipt'),
  },
  {
    key: 'security-deposits',
    body: (v, fid) => ({
      atmId: TN.site3,
      paymentType: 'RTGS',
      paymentDate: v === 'cor' ? '2026-10-20' : '2026-11-12',
      txnNumber: v === 'cor' ? 'DEMOSD2610201' : 'DEMOSD2611122',
      amount: v === 'cor' ? 6_000_000 : 2_500_000,
      depositCategory: v === 'cor' ? 'Security Deposit' : 'Top-up Deposit',
      frBankName: 'Indian Bank',
      accountHolder: 'Chola Cash Point Services LLP',
      frAccount: '6050012345601',
      frIfsc: 'IDIB000T012',
      attachmentFileId: fid,
      verifierRemarks: demo(`${mk(v)} deposit receipt attached`),
    }),
    is: (r, v) => r.data?.txnNumber === (v === 'cor' ? 'DEMOSD2610201' : 'DEMOSD2611122'),
    correct: { reason: demo('Branch name missing on the verified deposit — added from the RTGS advice'), changes: { branchName: 'Teynampet, Chennai', verifierRemarks: demo('DEMO-COR branch added from the RTGS advice') } },
    rejectReason: demo('Top-up amount not received in the escrow account — RTGS returned by the beneficiary bank'),
  },
  {
    key: 'settlement-banks',
    body: (v) => ({
      bankName: 'Kotak Mahindra Bank',
      accountNo: v === 'cor' ? '7412580369001' : '7412580369002',
      accountName: v === 'cor' ? 'Dexter India Pvt Ltd - Settlement Escrow' : 'Dexter India Pvt Ltd - Standby Pool',
      accountType: v === 'cor' ? 'Escrow' : 'Current',
      ifscCode: 'KKBK0000958',
      branchLocation: 'Nariman Point, Mumbai',
      dailyLimit: v === 'cor' ? 5_000_000_000 : 1_000_000_000,
      settlementCycle: 'T+1 (End of Day)',
      bankStatus: 'Standby',
      registeredDate: '2026-10-15',
    }),
    is: (r, v) => r.data?.accountNo === (v === 'cor' ? '7412580369001' : '7412580369002'),
    correct: { reason: demo('Daily limit raised to ₹75 lakh after the escrow agreement addendum; account moved to Active'), changes: { dailyLimit: 7_500_000_000, bankStatus: 'Active' } },
    rejectReason: demo('Board resolution for opening a second current account is not on file'),
  },
  {
    key: 'settlement-mappings',
    body: (v, fid) => ({
      atmId: TN.site4,
      mappingType: v === 'cor' ? 'WLA' : 'ICICI',
      hpyCode: 'HPY-TN-0082',
      contact: '9840012345',
      emailId: 'chola.cashpoint@example.in',
      aadhaarLinkedMobile: '9840012345',
      nameAsPerBank: 'Chola Cash Point Services LLP',
      bankName: v === 'cor' ? 'Indian Bank' : 'ICICI Bank',
      accountNumber: v === 'cor' ? '6050012345671' : '6050012345672',
      ifscCode: v === 'cor' ? 'IDIB000T012' : 'ICIC0001234',
      panNo: 'AAJFT3411K',
      city: 'Chennai',
      state: 'Tamil Nadu',
      pincode: '600018',
      documentFileIds: [fid],
      effectiveDate: '2026-11-01',
      remarks: demo(`${mk(v)} settlement account mapping for ${TN.site4}`),
    }),
    is: (r, v) => String(r.data?.remarks ?? '').includes(mk(v)),
    correct: { reason: demo('Branch SOL ID and bank manager contact added for the settlement escalation matrix'), changes: { branchSolId: '0T012', bankManagerName: 'R. Venkatesh', bankManagerMobile: '9444012345', remarks: demo(`DEMO-COR settlement account mapping for ${TN.site4} — escalation contact added`) } },
    rejectReason: demo('Cancelled cheque is for a different account holder — re-upload'),
  },
  {
    key: 'account-openings',
    body: (v, fid) => ({
      atmId: TN.site5,
      mobileNo: '9840033445',
      bankName: 'Indian Overseas Bank',
      accountType: 'Current',
      applicationDate: v === 'cor' ? '2026-10-08' : '2026-11-16',
      kycStatus: v === 'cor' ? 'Verified' : 'Pending KYC',
      stage: v === 'cor' ? 'Account Created' : 'Documents Pending',
      ...(v === 'cor' ? { accountNumber: '1234500098761', ifscCode: 'IOBA0001234' } : {}),
      cifNumber: v === 'cor' ? 'DEMOCIF7058801' : 'DEMOCIF7058802',
      authorizedSignatory: 'S. Raghavan',
      documentFileIds: [fid],
    }),
    is: (r, v) => r.data?.cifNumber === (v === 'cor' ? 'DEMOCIF7058801' : 'DEMOCIF7058802'),
    correct: { reason: demo('Authorised signatory changed after the partnership deed amendment'), changes: { authorizedSignatory: 'S. Raghavan & K. Meenakshi (jointly)' } },
    rejectReason: demo('KYC documents incomplete — partnership deed and address proof missing'),
  },
  {
    key: 'ac-change-requests',
    filePurpose: 'ac-change-request',
    body: (v, fid) => ({
      atmId: TN.site6,
      mobileNo: '9840044556',
      emailId: 'kaveri.atm@example.in',
      requestDate: v === 'cor' ? '2026-11-10' : '2026-11-19',
      hasSettlementChange: true,
      settlementNew: { nameAsPerBank: 'Kaveri ATM Solutions', bankName: 'Canara Bank', accountNumber: v === 'cor' ? '50200098765431' : '50200098765432', ifscCode: 'CNRB0002345', reasonForChange: 'Old account frozen after bank merger' },
      hasPayoutChange: false,
      documentFileIds: [fid],
      note: demo(`${mk(v)} settlement account change requested by the franchisee`),
    }),
    is: (r, v) => String(r.data?.note ?? '').includes(mk(v)),
    correct: { reason: demo('Holder name must match the bank record exactly (with "Solutions Pvt Ltd")'), changes: { settlementNew: { nameAsPerBank: 'Kaveri ATM Solutions Pvt Ltd', bankName: 'Canara Bank', accountNumber: '50200098765431', ifscCode: 'CNRB0002345', reasonForChange: 'Old account frozen after bank merger' }, note: demo('DEMO-COR settlement account change — holder name corrected') } },
    rejectReason: demo('Request letter is not signed by the authorised signatory'),
  },
  {
    key: 'payout-accounts',
    body: (v, fid) => ({
      atmId: TN.site7,
      loiCode: v === 'cor' ? 'LOI-TN-0096' : 'LOI-TN-0097',
      panName: 'Marina Finserve',
      panNo: 'AAHFM9285Q',
      accName: 'Marina Finserve',
      accNo: v === 'cor' ? '3456789012341' : '3456789012342',
      bankName: 'Canara Bank',
      ifsc: 'CNRB0001234',
      emailSubject: demo(`${mk(v)} payout account mapping ${v === 'cor' ? 'LOI-TN-0096' : 'LOI-TN-0097'}`),
      documentFileId: fid,
    }),
    is: (r, v) => String(r.data?.emailSubject ?? '').includes(mk(v)),
    correct: { reason: demo('Account name on the cancelled cheque includes the proprietor name'), changes: { accName: 'Marina Finserve (Prop. A. Joseph)', emailSubject: demo('DEMO-COR payout account mapping LOI-TN-0096 — account name corrected') } },
    rejectReason: demo('PAN name does not match the LOI — wrong LOI code'),
  },
  {
    key: 'salaries',
    body: (v) => ({
      empId: v === 'cor' ? 'EMP-012' : 'EMP-014',
      fYear: '2026-27',
      month: 'November',
      workingDays: 30,
      paidDays: 30,
      basicSalary: v === 'cor' ? 3_500_000 : 4_200_000,
      hra: v === 'cor' ? 1_400_000 : 1_680_000,
      specialAllowance: 600_000,
      conveyance: 160_000,
      pfDeduction: 420_000,
      esiDeduction: 0,
      profTax: 20_000,
      tdsDeduction: 150_000,
      bankName: 'HDFC Bank',
      accountNumber: v === 'cor' ? '50100412345012' : '50100412345014',
      ifscCode: 'HDFC0000123',
      paymentStatus: 'Pending',
      remarks: demo(`${mk(v)} November payroll`),
    }),
    is: (r, v) => String(r.data?.remarks ?? '').includes(mk(v)),
    correct: { reason: demo('Two days loss of pay (unapproved leave 12–13 Nov) not applied'), changes: { paidDays: 28, otherDeductions: 233_000, remarks: demo('DEMO-COR November payroll — 2 days LOP applied') } },
    rejectReason: demo('HRA exceeds the approved CTC structure — recheck the revision letter'),
  },
  {
    key: 'staff-expenses',
    body: (v, fid) => ({
      empId: 'EMP-005',
      category: v === 'cor' ? 'Travel & Conveyance' : 'Client Entertainment',
      claimDate: '2026-11-12',
      expenseDate: v === 'cor' ? '2026-11-08' : '2026-11-09',
      billNumber: v === 'cor' ? 'DEMO-TRV-2611-01' : 'DEMO-ENT-2611-02',
      billAmount: v === 'cor' ? 456_000 : 1_250_000,
      taxAmount: 0,
      description: v === 'cor' ? 'Site audit visit Chennai → Vellore (taxi + toll)' : 'Dinner with bank relationship manager',
      billFileId: fid,
      bankName: 'HDFC Bank',
      accountNumber: '50100412345005',
      ifscCode: 'HDFC0000123',
      remarks: demo(`${mk(v)} staff claim`),
    }),
    is: (r, v) => String(r.data?.remarks ?? '').includes(mk(v)),
    correct: { reason: demo('Toll receipts for ₹360 missing — approved amount reduced'), changes: { approvedAmount: 420_000, remarks: demo('DEMO-COR staff claim — toll without receipt excluded') } },
    rejectReason: demo('Client entertainment needs prior approval from the department head'),
  },
  {
    key: 'tds-compliance',
    body: (v, fid) => ({
      atmId: v === 'cor' ? TN.site1 : TN.site6,
      panNo: v === 'cor' ? 'AAJFT3411K' : 'AAKFT6667M',
      sectionCode: '194N',
      financialYear: '2026-27',
      annualWithdrawal: v === 'cor' ? 2_450_000_000 : 1_180_000_000,
      tdsRate: 2,
      form15GStatus: 'Not Submitted',
      complianceStatus: v === 'cor' ? 'Certificate Pending' : 'Threshold Warning',
      certificateFileId: fid,
    }),
    is: (r, v) => r.data?.panNo === (v === 'cor' ? 'AAJFT3411K' : 'AAKFT6667M') && r.data?.financialYear === '2026-27' && r.data?.sectionCode === '194N',
    correct: { reason: demo('Challan deposited — BSR code recorded and record marked Compliant'), changes: { challanBsrCode: '0510308', complianceStatus: 'Compliant', lastAuditDate: '2026-11-21' } },
    rejectReason: demo('Annual withdrawal figure does not match the WLA statement for the year'),
  },
]

/** Approve / reject a register record; registers with a Finance verification stage get verified (or rejected) by Finance first. */
async function decide(path: string, id: string, how: 'approve' | 'reject', body: Record<string, unknown>) {
  const first = await as(how === 'approve' ? 'admin' : 'admin', 'POST', `${path}/${id}/${how}`, body)
  if (first.status < 300) return first.body
  const code = first.body?.error?.code
  if (how === 'approve' && code === 'NOT_VERIFIED') {
    expectStatus(await as('finance', 'POST', `${path}/${id}/verify`, {}), 200)
    return expectStatus(await as('admin', 'POST', `${path}/${id}/approve`, body), 200)
  }
  if (how === 'reject' && code === 'APPROVAL_STAGE') return expectStatus(await as('finance', 'POST', `${path}/${id}/reject`, body), 200)
  return expectStatus(first, 200)
}

/** SD / CLF need the site's WLA account (approved) and payout account (Mapped) first — map them once per demo site. */
async function ensureAccounts(atmId: string) {
  const s = (await as('admin', 'GET', `/sites/by-atm/${atmId}`)).body
  const site = s?.site ?? s
  if (!site?.siteId) return
  const wla = await allPages('finance', `/finance/settlement-mappings?q=${encodeURIComponent(`DEMO-MAP-${atmId}`)}`)
  if (!wla.some((r: any) => r.status === 'Approved' && r.data?.mappingType === 'WLA')) {
    const fid = await uploadDoc('finance', `cancelled-cheque-${atmId}.pdf`, 'ac-change-request')
    const c0 = await as('finance', 'POST', '/finance/settlement-mappings', { atmId, mappingType: 'WLA', franchiseeName: `DEMO-MAP-${atmId}`, nameAsPerBank: 'Demo Franchise Account', bankName: 'Indian Bank', accountNumber: `60500${atmId.replace(/\D/g, '').padStart(8, '0')}`, ifscCode: 'IDIB000T012', aadhaarLinkedMobile: '9840012345', emailId: 'demo.franchise@example.in', documentFileIds: [fid], effectiveDate: '2026-10-01', submit: true })
    const c = c0.body?.error?.code === 'DUPLICATE' ? null : expectStatus(c0, 201) // already mapped by an earlier run
    if (c) await decide('/finance/settlement-mappings', c.recordId, 'approve', { note: demo('cancelled cheque matches') })
  }
  if (site.payout?.status !== 'Mapped') {
    const fid = await uploadDoc('finance', `payout-proof-${atmId}.pdf`, 'ac-change-request')
    const c = await call('finance', 'POST', '/finance/payout-accounts', { atmId, loiCode: `LOI-${site.siteId}`, panName: 'DEMO FRANCHISE', panNo: 'AAJFT3411K', accName: 'Demo Franchise Account', accNo: `91200${atmId.replace(/\D/g, '').padStart(8, '0')}`, bankName: 'Axis Bank', ifsc: 'UTIB0000456', documentFileId: fid, submit: true }, 201)
    await decide('/finance/payout-accounts', c.recordId, 'approve', { note: demo('payout account verified') })
  }
}

/** Drive one register record to its target state (resumable). */
async function driveRegister(spec: RegSpec, v: 'rej' | 'cor') {
  const path = `/finance/${spec.key}`
  const maker: Persona = ['gst-invoices', 'clf', 'security-deposits'].includes(spec.key) ? 'mis' : 'finance'
  for (let i = 0; i < 8; i++) {
    const acted = i > 0
    const list = await allPages('finance', path)
    const rec = list.find((r) => spec.is(r, v))
    if (!rec) {
      const b0 = spec.body(v, 'x') as { atmId?: string }
      if (['clf', 'security-deposits'].includes(spec.key) && b0.atmId) await ensureAccounts(b0.atmId)
      const fid = await uploadDoc('finance', `demo-${spec.key}-${v}.pdf`, spec.filePurpose ?? 'ac-change-request')
      // registers with a Finance verification stage: MIS makes, so Finance can verify / reject (maker-checker)
      await call(['gst-invoices', 'clf', 'security-deposits'].includes(spec.key) ? 'mis' : 'finance', 'POST', path, { ...spec.body(v, fid), submit: true }, 201)
      continue
    }
    const id = rec.recordId
    if (v === 'rej') {
      if (rec.status === 'Rejected') return { id, done: rec.rejectReason ? 'Rejected' : 'Rejected (no reason)', acted }
      if (rec.status === 'Submitted' || rec.status === 'Verified') await decide(path, id, 'reject', { reason: spec.rejectReason })
      else if (rec.status === 'Draft') await call(maker, 'POST', `${path}/${id}/submit`)
      else throw new Error(`${id} is ${rec.status} — not the rejected DEMO record`)
      continue
    }
    if (rec.status === 'Approved' && rec.correctedBy) return { id, done: `Approved v${rec.version} (corrected)`, acted }
    if (rec.status === 'Submitted' || rec.status === 'Verified') await decide(path, id, 'approve', { note: demo(rec.correctedBy ? 'correction verified against the documents' : 'verified against the documents') })
    else if (rec.status === 'Approved' && maker === 'mis') return { id, done: 'Approved (the correction step needs a second Finance Team user: verification is Finance-only, maker-checker)', acted }
    else if (rec.status === 'Approved') await call(maker, 'POST', `${path}/${id}/correct`, spec.correct)
    else if (rec.status === 'Draft' || rec.status === 'Rejected') await call(maker, 'POST', `${path}/${id}/submit`)
  }
  throw new Error(`${spec.key} ${v}: target state not reached`)
}

/* ─────────────────────────── flows ─────────────────────────── */
export const flows: Flows = {
  /** Plans: v1 → v2 (v1 superseded), deactivate → re-activate approved, re-activation left pending, incentive notes. */
  'fin.plans': async () => {
    const step = flowRunner('fin.plans')
    await step(`"${PLAN_MAIN}" v1 created, submitted, approved (incentive eligibility / remarks)`, async () => {
      const ex = (await planVersions(PLAN_MAIN)).find((v) => v.version === 1)
      if (ex && ['Active', 'Inactive'].includes(ex.status)) throw new Already(`${ex.code} v1 ${ex.status}`)
      const v1 = await ensureActivePlan(PLAN_MAIN, { effectiveFrom: '2026-10-01' })
      check(v1.incentiveEligibility, 'incentiveEligibility not stored')
      return `${v1.code} v1 ${v1.status}`
    })
    await step('v2 (from 2027-01-01, higher cash rates) approved by Super Admin → v1 superseded', async () => {
      const vs = await planVersions(PLAN_MAIN)
      const code = vs[0]!.code
      let v2 = vs.find((v) => v.version === 2)
      if (v2?.status === 'Active' && vs.find((v) => v.version === 1)?.supersededBy === 2) throw new Already(`${code} v2 Active, v1 supersededBy 2`)
      if (!v2) {
        const base = planPayload(PLAN_MAIN, { effectiveFrom: '2027-01-01' })
        v2 = await call('finance', 'POST', `/payout/plans/${code}/versions`, { effectiveFrom: '2027-01-01', txnSlabs: base.txnSlabs.map((s) => ({ ...s, fr: { ...s.fr, cash: s.fr.cash + 50 } })), incentiveRemarks: demo('v2: cash rates +₹0.50 per TXN from Jan-2027 (rate card revision)') }, 201)
      }
      if (v2!.status === 'Draft') v2 = await call('finance', 'POST', `/payout/plans/${code}/v/2/submit`)
      if (v2!.status === 'Pending Approval') v2 = await call('sa', 'POST', `/payout/plans/${code}/v/2/approve`, { note: demo('rate card revision approved by management') })
      eq(v2!.status, 'Active', 'v2 status')
      const v1 = (await planVersions(PLAN_MAIN)).find((v) => v.version === 1)
      eq(v1?.supersededBy, 2, 'v1.supersededBy')
      return `${code}: v1 Inactive (to ${v1.effectiveTo}), v2 Active`
    })
    await step(`"${PLAN_REACT}" deactivated, re-activation requested (Finance) and approved (Super Admin)`, async () => {
      const v1 = await ensureActivePlan(PLAN_REACT, { effectiveFrom: '2026-10-01', guarantee: true })
      const hist = (v1.history ?? []).map((h: any) => h.action)
      if (v1.status === 'Active' && hist.includes('Re-activated')) throw new Already(`${v1.code} re-activated`)
      let p = v1
      if (p.status === 'Active') p = await call('admin', 'POST', `/payout/plans/${p.code}/v/1/deactivate`, { reason: demo('festive scheme paused — Diwali volumes closed') })
      if (p.status === 'Inactive' && !p.reactivation) p = await call('finance', 'POST', `/payout/plans/${p.code}/v/1/reactivate`, { reason: demo('scheme extended for the wedding season (Nov–Feb)') })
      if (p.reactivation) p = await call('sa', 'POST', `/payout/plans/${p.code}/v/1/reactivate/approve`, { note: demo('extension approved') })
      eq(p.status, 'Active', 'status after re-activation')
      return `${p.code} Active again (${p.activePeriods?.length ?? '?'} active periods)`
    })
    await step(`"${PLAN_PENDING_REACT}" (WLA CRM) rejected once, approved, deactivated, re-activation awaiting approval`, async () => {
      for (let i = 0; i < 8; i++) {
        const vs = await planVersions(PLAN_PENDING_REACT)
        let p = vs.find((v) => v.version === 1)
        if (!p) {
          await call('finance', 'POST', '/payout/plans', planPayload(PLAN_PENDING_REACT, { effectiveFrom: '2026-10-01', crm: true }), 201)
          continue
        }
        const hist = (p.history ?? []).map((h: any) => h.action as string)
        if (p.status === 'Inactive' && p.reactivation) {
          if (!i) throw new Already(`${p.code} re-activation pending approval`)
          return `${p.code} re-activation pending approval`
        }
        if (p.status === 'Draft') p = await call('finance', 'POST', `/payout/plans/${p.code}/v/1/submit`)
        else if (p.status === 'Pending Approval' && !hist.some((h: string) => h.startsWith('Rejected'))) p = await call('admin', 'POST', `/payout/plans/${p.code}/v/1/reject`, { reason: demo('CRM deposit slab missing — add the deposit commission before approval') })
        else if (p.status === 'Pending Approval') p = await call('admin', 'POST', `/payout/plans/${p.code}/v/1/approve`, { note: demo('deposit commission added — approved') })
        else if (p.status === 'Active') p = await call('admin', 'POST', `/payout/plans/${p.code}/v/1/deactivate`, { reason: demo('CRM recycler rollout on hold pending OEM certification') })
        else if (p.status === 'Inactive') p = await call('finance', 'POST', `/payout/plans/${p.code}/v/1/reactivate`, { reason: demo('OEM certification received — resume the CRM plan') })
      }
      throw new Error('plan did not reach the pending re-activation state')
    })
  },

  /** Site-wise plan mappings: individual (Franchisee) approved; bulk (MF) approved / rejected / pending. */
  'fin.mappings': async () => {
    const step = flowRunner('fin.mappings')
    let plan: any
    await step(`"${PLAN_MAIN}" has an Active version`, async () => {
      const vs = await planVersions(PLAN_MAIN)
      plan = vs.find((v) => v.status === 'Active')
      check(plan, `${PLAN_MAIN} has no Active version — run fin.plans first`)
      return `${plan.code} v${plan.version} (from ${plan.effectiveFrom})`
    })
    const list = async () => (await allPages('finance', `/payout/plan-mappings?planCode=${plan.code}`)) as any[]
    await step(`individual mapping ${MAP_INDIVIDUAL} (Franchisee) created by Finance, approved by Admin`, async () => {
      let m = (await list()).find((x) => x.atmId === MAP_INDIVIDUAL && x.beneficiaryType === 'Franchisee')
      if (m?.status === 'Active') throw new Already(`${m.mappingId} Active`)
      if (!m) {
        const r = await call('finance', 'POST', '/payout/plan-mappings', { vertical: 'Franchise Model', siteCategory: 'WLA ATM', planCode: plan.code, beneficiaryType: 'Franchisee', effectiveFrom: plan.effectiveFrom, atmIds: [MAP_INDIVIDUAL], source: 'Individual', remarks: demo('site upgraded to the Growth Plus plan on renewal') }, 201)
        check(r.created.length === 1, `not created: ${JSON.stringify(r.skipped)}`)
        m = r.created[0]
      }
      m = await call('admin', 'POST', `/payout/plan-mappings/${m.mappingId}/approve`, { remarks: demo('renewal agreement checked') })
      return `${m.mappingId} ${m.status}`
    })
    await step(`bulk mapping (MF, ${MAP_BULK.length} Rajasthan sites): approved ×3, rejected ×1, pending ×1`, async () => {
      let ms = (await list()).filter((x) => x.beneficiaryType === 'MF')
      const created = !ms.length
      if (!ms.length) {
        const r = await call('finance', 'POST', '/payout/plan-mappings', { vertical: 'Franchise Model', siteCategory: 'WLA ATM', planCode: plan.code, beneficiaryType: 'MF', effectiveFrom: plan.effectiveFrom, atmIds: MAP_BULK, source: 'Bulk', rule: demo('All Rajasthan WLA ATM sites of the Kisan Payments MF network'), remarks: demo('bulk mapping for the MF network') }, 201)
        check(r.created.length >= 3, `bulk created only ${r.created.length}: ${JSON.stringify(r.skipped)}`)
        ms = r.created
      }
      ms.sort((a, b) => a.atmId.localeCompare(b.atmId))
      const out: string[] = []
      let acted = created
      for (const [i, m] of ms.entries()) {
        const want = i < ms.length - 2 ? 'Active' : i === ms.length - 2 ? 'Rejected' : 'Pending Approval'
        if (m.status === 'Pending Approval' && want !== 'Pending Approval') acted = true
        if (m.status === 'Pending Approval' && want === 'Active') await call('admin', 'POST', `/payout/plan-mappings/${m.mappingId}/approve`, { remarks: demo('MF agreement covers the site') })
        if (m.status === 'Pending Approval' && want === 'Rejected') await call('admin', 'POST', `/payout/plan-mappings/${m.mappingId}/reject`, { reason: demo('site is under transfer to another MF — map after the transfer') })
        out.push(`${m.mappingId}/${m.atmId}→${want}`)
      }
      if (!acted) throw new Already(out.join(' '))
      return out.join(' ')
    })
    await step('time-bound Super MF mapping (effectiveTo 2027-12-31) approved by Super Admin', async () => {
      let m = (await list()).find((x) => x.beneficiaryType === 'Super MF' && x.status !== 'Rejected')
      if (m?.status === 'Active') throw new Already(`${m.mappingId} ${m.atmId} to ${m.effectiveTo}`)
      if (!m) {
        const r = await call('finance', 'POST', '/payout/plan-mappings', { vertical: 'Franchise Model', siteCategory: 'WLA ATM', planCode: plan.code, beneficiaryType: 'Super MF', effectiveFrom: plan.effectiveFrom, effectiveTo: '2027-12-31', atmIds: [MAP_INDIVIDUAL, ...MAP_BULK], source: 'Rule-based', rule: demo('Rajasthan sites with a Super MF in the hierarchy — 12-month launch override'), remarks: demo('launch override for calendar 2027 only') }, 201)
        check(r.created.length >= 1, `no Super MF mapping created: ${JSON.stringify(r.skipped).slice(0, 300)}`)
        m = r.created[0]
        // keep a single time-bound mapping: reject the others created by the rule run
        for (const x of r.created.slice(1)) await call('admin', 'POST', `/payout/plan-mappings/${x.mappingId}/reject`, { reason: demo('override applies to one pilot site only') })
      }
      m = await call('sa', 'POST', `/payout/plan-mappings/${m.mappingId}/approve`, { remarks: demo('pilot override approved for 2027') })
      return `${m.mappingId} ${m.atmId} ${m.effectiveFrom} → ${m.effectiveTo} ${m.status}`
    })
  },

  /** Beneficiary accounts: draft → submitted (2nd maker) → approved, superseded by a newer one, one rejected, one draft. */
  'fin.beneficiaries': async () => {
    const step = flowRunner('fin.beneficiaries')
    const FR = 'FR-UP-00305'
    const ATM = 'DXUP70042'
    const all = async () => (await allPages('finance', '/payout/beneficiaries?q=91880')) as any[]
    const find = async (acc: string) => (await all()).find((b) => b.accountNo === acc)
    let base: any
    await step(`${FR} reference account (PAN / holder)`, async () => {
      base = (await allPages('finance', `/payout/beneficiaries?beneficiaryId=${FR}`)).find((b) => !b.atmId) ?? (await allPages('finance', `/payout/beneficiaries?beneficiaryId=${FR}`))[0]
      check(base, `no beneficiary for ${FR}`)
      return `${base.accountId} ${base.holder}`
    })
    const ben = (acc: string, ifsc: string, bank: string) => ({ beneficiaryType: 'Franchisee', beneficiaryId: FR, atmId: ATM, pan: base.pan, bank, holder: base.holder, accountNo: acc, ifsc, accountType: 'Current', effectiveFrom: '2026-11-01' })
    await step(`ATM-specific account for ${ATM}: draft (Finance) → submitted (Sub-Admin) → approved (Admin)`, async () => {
      let a = await find('918800030501')
      if (a && a.status !== 'Draft' && a.status !== 'Pending') throw new Already(`${a.accountId} ${a.status}`)
      if (!a) {
        const fid = await uploadDoc('finance', 'demo-cancelled-cheque-dxup70042.pdf')
        a = await call('finance', 'POST', '/payout/beneficiaries', { ...ben('918800030501', 'PUNB0123400', 'Punjab National Bank'), documentFileId: fid, draft: true }, 201)
      }
      if (a.status === 'Draft') a = await call('crm', 'POST', `/payout/beneficiaries/${a.accountId}/submit`)
      if (a.status === 'Pending') a = await call('admin', 'POST', `/payout/beneficiaries/${a.accountId}/approve`, { note: demo('cancelled cheque and PAN verified'), kycVerified: true })
      return `${a.accountId} ${a.status} (submittedBy ${a.submittedBy})`
    })
    await step(`newer account for ${ATM} approved by Super Admin → the earlier one is Superseded`, async () => {
      let b = await find('918800030502')
      const a = await find('918800030501')
      if (b?.status === 'Active' && a?.status === 'Superseded') throw new Already(`${b.accountId} Active, ${a.accountId} supersededBy ${a.supersededBy}`)
      if (!b) {
        const fid = await uploadDoc('finance', 'demo-bank-letter-dxup70042.pdf')
        b = await call('finance', 'POST', '/payout/beneficiaries', { ...ben('918800030502', 'SBIN0004567', 'State Bank of India'), documentFileId: fid }, 201)
      }
      if (b.status === 'Pending') b = await call('sa', 'POST', `/payout/beneficiaries/${b.accountId}/approve`, { note: demo('account moved to SBI after PNB branch closure'), kycVerified: true })
      const old = await find('918800030501')
      eq(old?.status, 'Superseded', 'earlier account status')
      return `${b.accountId} Active, ${old.accountId} supersededBy ${old.supersededBy}`
    })
    await step('MF account (FR-DL-00091) rejected by Admin', async () => {
      let c = await find('918800009101')
      if (c?.status === 'Rejected') throw new Already(`${c.accountId} Rejected`)
      if (!c) {
        const fid = await uploadDoc('finance', 'demo-cheque-fr-dl-00091.pdf')
        c = await call('finance', 'POST', '/payout/beneficiaries', { beneficiaryType: 'MF', beneficiaryId: 'FR-DL-00091', pan: 'AABFC0091K', bank: 'Yes Bank', holder: 'Capital ATM Partners', accountNo: '918800009101', ifsc: 'YESB0000091', accountType: 'Current', documentFileId: fid, effectiveFrom: '2026-11-15' }, 201)
      }
      if (c.status === 'Pending') c = await call('admin', 'POST', `/payout/beneficiaries/${c.accountId}/reject`, { reason: demo('holder name on the cancelled cheque differs from the PAN name') })
      return `${c.accountId} ${c.status}`
    })
    await step('Team Leader TL-106 account saved as draft', async () => {
      const d = await find('918800010601')
      if (d) throw new Already(`${d.accountId} ${d.status}`)
      const r = await call('finance', 'POST', '/payout/beneficiaries', { beneficiaryType: 'Team Leader', beneficiaryId: 'TL-106', pan: 'BKCPC1066L', bank: 'Kotak Mahindra Bank', holder: 'Kavita Chauhan', accountNo: '918800010601', ifsc: 'KKBK0000106', accountType: 'Savings', effectiveFrom: '2026-12-01', draft: true }, 201)
      return `${r.accountId} ${r.status}`
    })
  },

  /** Monthly batches: Mar file batch (released, failed + confirmed + re-released, failed awaiting confirmation, line held),
   *  Feb manual batch rejected + resubmitted, Jan manual approved + auto batch with resolutions / reopened, on hold. */
  'fin.batches': async () => {
    const step = flowRunner('fin.batches')
    // ── March: file-based ──
    const MAR_NAME = 'DEMO-MAR26-FILE'
    const MONTH = '2026-03'
    let mar: any
    await step(`${MAR_NAME}: file-based batch with the payout CSV (PAN / A/C no per row, one row without counts)`, async () => {
      mar = await ensureBatch(MAR_NAME, MONTH, 'File-Based Payout', 'WLA ATM')
      if (!['Draft', 'Uploaded'].includes(mar.status)) throw new Already(`${mar.batchId} ${mar.status}`)
      const bens = await allPages('finance', '/payout/beneficiaries?status=Active')
      const sites = await allPages('admin', '/sites')
      const rows: string[] = ['ATM ID,Cash,Non Cash,Post Cash,Post Non Cash,Deposit,Fixed Fee / CRA Cost,Recovery,TDS/GST %,PAN,Acc No,Remarks']
      const counts: Record<string, [number, number, number]> = { A: [2140, 365, 120], B: [1875, 410, 80], C: [3020, 512, 150], D: [1610, 298, 60], E: [2455, 377, 95], F: [1320, 240, 40], G: [0, 0, 0] }
      for (const [k, atm] of Object.entries(MAR)) {
        const site = sites.find((s: any) => s.atmId === atm)
        const acc = await call('finance', 'GET', `/payout/beneficiaries/registered?frId=${site.frId}&atmId=${atm}`)
        const pan = bens.find((b) => b.beneficiaryId === site.frId)?.pan ?? ''
        const [cash, nonCash, dep] = counts[k]!
        rows.push(k === 'G' ? `${atm},,,0,0,0,0,0,2,${pan},${acc.accountNo ?? ''},${demo('WLA statement for March not received yet')}` : `${atm},${cash},${nonCash},0,0,${dep},${k === 'C' ? '1500.00' : '0'},${k === 'D' ? '850.00' : '0'},2,${pan},${acc.accountNo ?? ''},${demo(`March payout ${atm}`)}`)
      }
      const r = await call('finance', 'POST', `/payout/batches/${mar.batchId}/upload`, { fileName: 'DEMO_PAYOUT_MAR26.csv', fileType: 'CSV', csv: rows.join('\n') + '\n' })
      return `${mar.batchId}: ${r.accepted}/${r.rows} accepted, status ${r.status}, issues ${r.issues.map((i: any) => i.kind).join(',')}`
    })
    await step(`${MAR_NAME}: line ${MAR.F} put on manual hold (Finance) — left on hold`, async () => {
      mar = await findBatch(MAR_NAME)
      const l = (await batchLines(mar.batchId)).find((x) => x.atmId === MAR.F)
      check(l, `no line for ${MAR.F}`)
      if (l.manualHold) throw new Already(`${l.lineId} held: ${l.manualHold.reason}`)
      const r = await call('finance', 'POST', `/payout/batches/${mar.batchId}/lines/${l.lineId}/hold`, { reason: demo('franchise agreement renewal pending — hold until the addendum is signed') })
      return `${r.lineId} ${r.pay}`
    })
    await step(`${MAR_NAME}: submitted (Finance) and approved (Admin)`, async () => {
      mar = await findBatch(MAR_NAME)
      if (!['Validated', 'Uploaded', 'Pending Approval'].includes(mar.status)) throw new Already(`${mar.batchId} ${mar.status}`)
      if (mar.status !== 'Pending Approval') await call('finance', 'POST', `/payout/batches/${mar.batchId}/submit`)
      const b = await call('admin', 'POST', `/payout/batches/${mar.batchId}/approve`, { note: demo('March payout verified against the WLA statement') })
      return b.status
    })
    await step(`${MAR_NAME}: released by Super Admin (dev NEFT file)`, async () => {
      mar = await findBatch(MAR_NAME)
      if (mar.status !== 'Approved') throw new Already(`${mar.batchId} ${mar.status} (${mar.releases?.length ?? 0} release(s))`)
      const r = await call('sa', 'POST', `/payout/batches/${mar.batchId}/release`, { paymentMode: 'NEFT', debitAccount: 'Dexter Payout Account - 5012004471', valueDate: '2026-04-07' })
      return `${r.releaseId}: ${r.count} line(s), ${r.held} held`
    })
    await step('bank status entered manually: A/B/E credited (UTR), C and D failed (reason)', async () => {
      const lines = await batchLines(mar.batchId)
      const pending = lines.filter((l) => l.pay === 'Released' && l.utrStatus === 'Pending' && (l.attempt ?? 1) === 1)
      if (!pending.length) throw new Already('first release already answered')
      const results = pending.map((l) => (l.atmId === MAR.C ? { ref: l.lineId, status: 'Failed', reason: demo('beneficiary account dormant — returned by PNB (R03)') } : l.atmId === MAR.D ? { ref: l.lineId, status: 'Failed', reason: demo('IFSC changed after branch merger — returned (R17)') } : { ref: l.lineId, status: 'Credited', utr: utrFor(MONTH, l.atmId), at: '2026-04-08' }))
      const r = await call('sa', 'POST', `/payout/batches/${mar.batchId}/bank-status`, { results })
      return `${r.credited} credited, ${r.failed} failed → ${r.status}`
    })
    await step(`failure of ${MAR.C} confirmed by a second user (Admin) → re-released by Admin`, async () => {
      const l = (await batchLines(mar.batchId)).find((x) => x.atmId === MAR.C)
      if (!l) throw new Skip(`${MAR.C} has no line`)
      if ((l.attempt ?? 1) > 1) throw new Already(`${l.lineId} attempt ${l.attempt} (${l.pay}/${l.utrStatus})`)
      if (l.pay === 'Failed' && l.failSource === 'Manual') await call('admin', 'POST', `/payout/batches/${mar.batchId}/lines/${l.lineId}/failure/confirm`, { reason: demo('bank return advice R03 checked in the NEFT return file') })
      const r = await call('admin', 'POST', `/payout/batches/${mar.batchId}/release`, { paymentMode: 'NEFT', debitAccount: 'Dexter Payout Account - 5012004471', valueDate: '2026-04-14' })
      return `${r.releaseId}: ${r.count} line(s) re-sent`
    })
    await step(`re-released ${MAR.C} credited (UTR); ${MAR.D} stays Failed awaiting confirmation`, async () => {
      const lines = await batchLines(mar.batchId)
      const c = lines.find((x) => x.atmId === MAR.C)
      if (c.utrStatus === 'Reconciled') throw new Already(`${c.lineId} credited ${c.utr}`)
      const r = await call('sa', 'POST', `/payout/batches/${mar.batchId}/bank-status`, { results: [{ ref: c.lineId, status: 'Credited', utr: utrFor(MONTH, c.atmId, 2), at: '2026-04-15' }] })
      const d = lines.find((x) => x.atmId === MAR.D)
      return `${r.credited} credited; ${MAR.D}: ${d?.pay}/${d?.failSource} by ${d?.failMarkedBy}`
    })

    // ── February: manual batch rejected, corrected batch pending approval ──
    const FEB_REJ = 'DEMO-FEB26-MAN'
    const FEB_NEW = 'DEMO-FEB26-MAN-R2'
    const manualLines = async (batchId: string, atms: string[], factor: number, extraDed?: Record<string, number>) => {
      for (const [i, atm] of atms.entries()) await call('finance', 'PUT', `/payout/batches/${batchId}/lines`, { atmId: atm, txn: { cash: Math.round((1900 + i * 230) * factor), nonCash: 310 + i * 40, deposit: 70 }, ded: { fixedFee: 0, ...(extraDed ?? {}) }, taxPct: 2, remarks: demo(`manual entry from the WLA statement (${atm})`) })
    }
    await step(`${FEB_REJ}: manual batch submitted and rejected by Admin (reason)`, async () => {
      let b = await ensureBatch(FEB_REJ, '2026-02', 'Manual Payout', 'WLA ATM')
      if (b.status === 'Rejected') throw new Already(`${b.batchId} Rejected: ${b.rejectReason}`)
      if (['Draft', 'Validated'].includes(b.status) && !b.records) await manualLines(b.batchId, FEB, 1.6)
      if (['Draft', 'Validated'].includes(b.status)) b = await call('finance', 'POST', `/payout/batches/${b.batchId}/submit`)
      b = await call('admin', 'POST', `/payout/batches/${b.batchId}/reject`, { reason: demo('cash counts entered from the provisional WLA statement — use the final statement') })
      return `${b.batchId} ${b.status}`
    })
    await step(`${FEB_NEW}: corrected manual batch submitted — awaiting approval`, async () => {
      let b = await ensureBatch(FEB_NEW, '2026-02', 'Manual Payout', 'WLA ATM')
      if (b.status === 'Pending Approval') throw new Already(`${b.batchId} Pending Approval`)
      if (!b.records) await manualLines(b.batchId, FEB, 1)
      b = await call('finance', 'POST', `/payout/batches/${b.batchId}/submit`)
      return `${b.batchId} ${b.status}`
    })

    // ── January: manual approved + auto reconciliation with resolutions, reopened, on hold ──
    const JAN_MAN = 'DEMO-JAN26-MAN'
    const JAN_AUTO = 'DEMO-JAN26-AUTO'
    let man: any
    let auto: any
    await step(`${JAN_MAN} (manual) + ${JAN_AUTO} (auto reconciliation, siteCategory WLA ATM) created`, async () => {
      const existed = !!(await findBatch(JAN_MAN)) && !!(await findBatch(JAN_AUTO))
      man = await ensureBatch(JAN_MAN, '2026-01', 'Manual Payout', 'WLA ATM')
      if (!man.records) await manualLines(man.batchId, JAN, 1.2)
      auto = await ensureBatch(JAN_AUTO, '2026-01', 'Auto Reconciliation', 'WLA ATM')
      auto = await getBatch(auto.batchId)
      man = await getBatch(man.batchId)
      const msg = `${man.batchId} ${man.status} (${man.records} lines), ${auto.batchId} ${auto.status} (${auto.records} lines)`
      if (existed) throw new Already(msg)
      return msg
    })
    await step('manual figures revised after the auto run → variances; resolved (Manual / Custom); Custom resolution reopened', async () => {
      if ((auto.resolutions?.length ?? 0) >= 1 && (auto.reopenedResolutions?.length ?? 0) >= 1) throw new Already(`${auto.resolutions.length} resolution(s), ${auto.reopenedResolutions.length} reopened`)
      check(['Draft', 'Validated'].includes(auto.status), `auto batch is ${auto.status}`)
      if (['Draft', 'Validated'].includes(man.status)) {
        await call('finance', 'PUT', `/payout/batches/${man.batchId}/lines`, { atmId: JAN[0], txn: { cash: Math.round(1900 * 1.2), nonCash: 310, deposit: 70 }, ded: { fixedFee: 150_000 }, taxPct: 2, remarks: demo('CRA cost for January added from the CRA invoice') })
        await call('finance', 'PUT', `/payout/batches/${man.batchId}/lines`, { atmId: JAN[1], txn: { cash: Math.round(2130 * 1.2), nonCash: 350, deposit: 70 }, ded: { recovery: 80_000 }, taxPct: 2, remarks: demo('cash-shortage recovery of ₹800 (dispute DSP closed)') })
      }
      const rec = await call('finance', 'GET', `/payout/batches/${auto.batchId}/reconciliation`)
      const row = (atm: string) => rec.rows.find((r: any) => r.atmId === atm)
      await call('finance', 'POST', `/payout/batches/${auto.batchId}/resolutions`, { atmId: JAN[0], accepted: 'Manual', reason: demo('CRA invoice confirms the manual deduction') })
      const autoNet = row(JAN[1]!)?.auto ?? 0
      await call('finance', 'POST', `/payout/batches/${auto.batchId}/resolutions`, { atmId: JAN[1], accepted: 'Custom', amount: Math.max(0, autoNet - 40_000), reason: demo('half of the recovery agreed with the franchisee') })
      const r = await call('finance', 'POST', `/payout/batches/${auto.batchId}/resolutions/${JAN[1]}/reopen`, { reason: demo('franchisee disputes the split — recovery to be decided by the dispute committee') })
      return `summary ${JSON.stringify(rec.summary)} · ${r.resolutions.length} resolution(s), ${r.reopenedResolutions.length} reopened`
    })
    await step(`${JAN_AUTO} put on hold (Finance) — waiting for the dispute committee`, async () => {
      auto = await getBatch(auto.batchId)
      if (auto.status === 'On Hold') throw new Already(`${auto.batchId} On Hold (from ${auto.holdFrom})`)
      const b = await call('finance', 'POST', `/payout/batches/${auto.batchId}/hold`, { reason: demo('recovery dispute on DXKA72058 open — hold until the committee decides') })
      return `${b.batchId} ${b.status} (holdFrom ${b.holdFrom})`
    })
    await step(`${JAN_MAN} submitted (Finance) and approved (Admin)`, async () => {
      man = await getBatch(man.batchId)
      if (!['Draft', 'Validated', 'Pending Approval'].includes(man.status)) throw new Already(`${man.batchId} ${man.status}`)
      if (man.status !== 'Pending Approval') await call('finance', 'POST', `/payout/batches/${man.batchId}/submit`)
      const b = await call('admin', 'POST', `/payout/batches/${man.batchId}/approve`, { note: demo('January manual payout approved') })
      return b.status
    })
    const ADJ = [
      { atm: JAN[0]!, delta: -50_000, reason: demo('ATM downtime penalty (14 h on 18-Jan) recovered'), decision: 'Approved' as const, remark: demo('downtime log checked') },
      { atm: JAN[2]!, delta: 75_000, reason: demo('franchisee claims 150 missed deposit transactions'), decision: 'Rejected' as const, remark: demo('deposits not in the switch report — claim rejected') },
    ]
    for (const A of ADJ) {
      await step(`${JAN_MAN}: adjustment on ${A.atm} requested (Finance) → ${A.decision} (Admin)`, async () => {
        man = await getBatch(man.batchId)
        check(['Approved', 'Released'].includes(man.status), `${man.batchId} is ${man.status}, not Approved`)
        let l = (await batchLines(man.batchId)).find((x) => x.atmId === A.atm)
        check(l, `no line for ${A.atm}`)
        let adj = (l.adjustments ?? []).find((x: any) => x.reason === A.reason)
        if (adj && adj.status === A.decision) throw new Already(`${adj.adjId} ${adj.status}`)
        if (!adj) {
          const net = l.net + (l.adjTotal ?? 0)
          const r = await call('finance', 'POST', `/payout/batches/${man.batchId}/lines/${l.lineId}/adjustments`, { after: Math.max(0, net + A.delta), reason: A.reason, kind: 'Adjustment' }, 201)
          adj = r.adjustment
        }
        l = await call('admin', 'POST', `/payout/batches/${man.batchId}/lines/${l.lineId}/adjustments/${adj.adjId}/decision`, { decision: A.decision, remark: A.remark })
        return `${adj.adjId} ${A.decision} (line adjTotal ${l.adjTotal})`
      })
    }
  },

  /** TL rules (old rule with effectiveTo, current rules, one rejected) → March TL calculation → shares approved / paid / held. */
  'fin.tl': async () => {
    const step = flowRunner('fin.tl')
    const RULES = [
      { key: 'TL-106 5% (to Feb-26)', tlId: 'TL-106', sites: [MAR.A, MAR.B], type: 'Percentage', value: 5, effectiveFrom: '2025-04-01', effectiveTo: '2026-02-28', want: 'Approved' },
      { key: 'TL-106 7.5% (from Mar-26)', tlId: 'TL-106', sites: [MAR.A, MAR.B], type: 'Percentage', value: 7.5, effectiveFrom: '2026-03-01', effectiveTo: null, want: 'Approved' },
      { key: 'TL-108 fixed ₹2,500', tlId: 'TL-108', sites: [MAR.C, MAR.E], type: 'Fixed', value: 250_000, effectiveFrom: '2026-03-01', effectiveTo: null, want: 'Approved' },
      { key: 'TL-107 4%', tlId: 'TL-107', sites: [MAR.D], type: 'Percentage', value: 4, effectiveFrom: '2026-03-01', effectiveTo: null, want: 'Rejected' },
    ] as const
    for (const R of RULES) {
      await step(`TL rule ${R.key}: draft (Finance) → submitted (Sub-Admin) → ${R.want} (Admin)`, async () => {
        const list = await allPages('finance', `/payout/tl/rules?tlId=${R.tlId}`)
        let r = list.find((x) => x.effectiveFrom === R.effectiveFrom && [...x.siteAtmIds].sort().join() === [...R.sites].sort().join())
        if (r && r.status === R.want) throw new Already(`${r.ruleId} ${r.status}`)
        if (!r) r = await call('finance', 'POST', '/payout/tl/rules', { tlId: R.tlId, siteAtmIds: R.sites, type: R.type, value: R.value, effectiveFrom: R.effectiveFrom, effectiveTo: R.effectiveTo, reportingMf: 'Capital ATM Partners', draft: true }, 201)
        if (r.status === 'Draft') r = await call('crm', 'POST', `/payout/tl/rules/${r.ruleId}/submit`)
        if (r.status === 'Pending') r = R.want === 'Approved' ? await call('admin', 'POST', `/payout/tl/rules/${r.ruleId}/approve`, { note: demo('TL coverage confirmed with the regional manager') }) : await call('admin', 'POST', `/payout/tl/rules/${r.ruleId}/reject`, { reason: demo('site is already covered by the MF incentive — no TL share') })
        eq(r.status, R.want, `${r.ruleId} status`)
        return `${r.ruleId} ${r.status} (checker ${r.checker})`
      })
    }
    let mar: any
    await step('TL calculation for 2026-03 on DEMO-MAR26-FILE (Finance)', async () => {
      mar = await findBatch('DEMO-MAR26-FILE')
      check(mar && ['Approved', 'Released', 'Completed'].includes(mar.status), 'DEMO-MAR26-FILE is not approved — run fin.batches first')
      const shares = await allPages('finance', '/payout/tl/shares?month=2026-03')
      if (shares.length >= 2 && shares.every((s) => s.approval === 'Approved')) throw new Already(shares.map((s) => `${s.shareId} ${s.tlId}`).join(', '))
      const r = await call('finance', 'POST', '/payout/tl/calculation', { month: '2026-03', batchId: mar.batchId })
      return `${r.saved} saved, ${r.locked} locked · ${r.rows.map((x: any) => `${x.tlId}:${x.state}:${x.share}`).join(' ')}`
    })
    await step('TL-106 share approved (Admin) and paid with UTR (Finance); TL-108 share approved (Super Admin), payment on hold', async () => {
      const shares = await allPages('finance', '/payout/tl/shares?month=2026-03')
      const out: string[] = []
      const before = JSON.stringify(shares.map((s) => [s.approval, s.payment]))
      for (const s of shares) {
        let x = s
        if (x.approval === 'Pending') x = await call(x.tlId === 'TL-106' ? 'admin' : 'sa', 'POST', `/payout/tl/shares/${x.shareId}/approve`, { note: demo('TL share checked against the March payout lines') })
        if (x.tlId === 'TL-106' && x.payment !== 'Paid') x = await call('finance', 'POST', `/payout/tl/shares/${x.shareId}/payment`, { payment: 'Paid', utr: 'DEMOTL2603106', note: demo('paid with the April TL run') })
        if (x.tlId === 'TL-108' && x.payment === 'Pending') x = await call('finance', 'POST', `/payout/tl/shares/${x.shareId}/payment`, { payment: 'Hold', note: demo('TL bank account not yet verified') })
        out.push(`${x.shareId} ${x.tlId} ${x.share}p ${x.approval}/${x.payment}`)
      }
      check(out.length, 'no TL shares for 2026-03')
      if (before === JSON.stringify((await allPages('finance', '/payout/tl/shares?month=2026-03')).map((s) => [s.approval, s.payment]))) throw new Already(out.join(' · '))
      return out.join(' · ')
    })
  },

  /** BM: site mapping edit approved (new version, effectiveTo, agreement) + one left pending; expenses with bills; payouts with documents. */
  'fin.bm': async () => {
    const step = flowRunner('fin.bm')
    const site = async (code: string) => (await allPages('finance', `/payout/bm/sites?q=${code}`)).find((s) => s.code === code)
    await step(`${BM_APPROVED_EDIT}: agreement renewal edit (agreement file + effectiveTo) proposed by Finance, approved by Admin → v2`, async () => {
      let s = await site(BM_APPROVED_EDIT)
      check(s, `${BM_APPROVED_EDIT} not found`)
      if ((s.versions ?? []).some((v: any) => String(v.reason).includes('DEMO'))) throw new Already(`${s.code} v${s.version}`)
      if (!s.pendingChange) {
        const fid = await uploadDoc('finance', `demo-bm-agreement-${s.atmId}.pdf`, 'payout-file')
        s = await call('finance', 'PATCH', `/payout/bm/sites/${s.code}`, { agreementFileId: fid, effectiveTo: '2029-03-31', reason: demo('site agreement renewed for 3 years — renewal deed attached') })
      }
      s = await call('admin', 'POST', `/payout/bm/sites/${s.code}/changes/approve`, { note: demo('renewal deed checked') })
      return `${s.code} v${s.version} effectiveTo ${s.effectiveTo} agreement ${s.agreementFileId}`
    })
    await step(`${BM_PENDING_EDIT}: Super MF change proposed (Finance) — awaiting approval`, async () => {
      let s = await site(BM_PENDING_EDIT)
      check(s, `${BM_PENDING_EDIT} not found`)
      if (s.pendingChange) throw new Already(`${s.code} pendingChange by ${s.pendingChange.requestedByName}`)
      const fid = await uploadDoc('finance', `demo-bm-tripartite-${s.atmId}.pdf`, 'payout-file')
      s = await call('finance', 'PATCH', `/payout/bm/sites/${s.code}`, { superMfId: s.superMfId === 'FR-KA-00076' ? 'FR-TN-00142' : 'FR-KA-00076', agreementFileId: fid, reason: demo('Super MF takes over the site under the tripartite agreement') })
      return `${s.code} pendingChange ${JSON.stringify(s.pendingChange.changes)}`
    })
    const bmAtm = (await site(BM_APPROVED_EDIT))?.atmId as string
    const EXP = [
      { inv: 'DEMO-RENT-2610', head: 'Rent', amount: 3_500_000, vendor: 'Shree Ganesh Estates', want: 'paid' },
      { inv: 'DEMO-EB-2610', head: 'Electricity Bill', amount: 864_000, vendor: 'DGVCL', want: 'Rejected' },
      { inv: 'DEMO-HK-2610', head: 'Housekeeping', amount: 450_000, vendor: 'CleanPro Facility Services', want: 'Recorded' },
    ] as const
    for (const E of EXP) {
      await step(`BM expense ${E.head} (${bmAtm}, Oct-26) with bill → ${E.want}`, async () => {
        const list = await allPages('finance', `/payout/bm/expenses?atmId=${bmAtm}&month=2026-10`)
        let e = list.find((x) => x.invoiceNo === E.inv)
        if (!e) {
          const fid = await uploadDoc('finance', `demo-${E.inv.toLowerCase()}.pdf`, 'bm-expense-bill')
          e = await call('finance', 'POST', '/payout/bm/expenses', { month: '2026-10', atmId: bmAtm, head: E.head, amount: E.amount, billDate: '2026-10-28', dueDate: '2026-11-10', vendor: E.vendor, invoiceNo: E.inv, billFileId: fid, remarks: demo(`${E.head} for October — bill attached`) }, 201)
        } else if ((E.want === 'paid' && e.paid > 0) || e.status === E.want) throw new Already(`${e.expenseId} ${e.status}`)
        if (E.want === 'Rejected' && e.status === 'Recorded') e = await call('admin', 'POST', `/payout/bm/expenses/${e.expenseId}/reject`, { reason: demo('bill is for the previous meter number — get the updated bill') })
        if (E.want === 'paid' && e.status === 'Recorded') e = await call('admin', 'POST', `/payout/bm/expenses/${e.expenseId}/approve`, { note: demo('rent as per the lease deed') })
        if (E.want === 'paid' && e.status === 'Approved') e = await call('finance', 'POST', `/payout/bm/expenses/${e.expenseId}/payments`, { amount: 2_000_000, paymentDate: '2026-11-05', paymentMode: 'NEFT', note: demo('first part of the October rent') })
        return `${e.expenseId} ${e.status} paid ${e.paid}`
      })
    }
    await step('BM payouts received for Oct-26 with the WLA payout advice attached', async () => {
      const out: string[] = []
      for (const code of [BM_APPROVED_EDIT, BM_PENDING_EDIT]) {
        const s = await site(code)
        const ex = (await allPages('finance', `/payout/bm/payouts?atmId=${s.atmId}&month=2026-10`))[0]
        if (ex?.documentFileId) {
          out.push(`${ex.payoutId} exists`)
          continue
        }
        if (ex) {
          out.push(`${ex.payoutId} (not DEMO) left as is`)
          continue
        }
        const fid = await uploadDoc('finance', `demo-wla-advice-${s.atmId}-2610.pdf`, 'payout-file')
        const p = await call('finance', 'PUT', '/payout/bm/payouts', { month: '2026-10', atmId: s.atmId, gross: 9_250_000, rentDeductedAtSource: 0, otherSourceDeductions: 185_000, reference: `DEMO-WLA-2610-${s.atmId.slice(-5)}`, date: '2026-11-07', documentFileId: fid })
        out.push(`${p.payoutId} received ${p.received}`)
      }
      if (out.every((x) => x.endsWith('exists'))) throw new Already(out.join(', '))
      return out.join(', ')
    })
  },

  /** Every /finance register: one record rejected (rejectedBy / rejectReason), one approved → corrected → re-approved (versions). */
  'fin.registers': async () => {
    const step = flowRunner('fin.registers')
    for (const spec of REGS) {
      await step(`${spec.key}: rejected + approved → corrected → re-approved`, async () => {
        const a = await driveRegister(spec, 'rej')
        const b = await driveRegister(spec, 'cor')
        if (!a.acted && !b.acted) throw new Already(`${a.id} ${a.done}; ${b.id} ${b.done}`)
        return `${a.id} ${a.done}; ${b.id} ${b.done}`
      }, { soft: true })
    }
  },

  /** Franchisee self-service: GST invoice (approved), CLF (approved), A/C change request (rejected) — finance decides. */
  'fin.myFinance': async () => {
    const step = flowRunner('fin.myFinance')
    const KINDS = [
      {
        kind: 'gst-invoices', reg: 'gst-invoices', file: 'invoiceFileId', decide: 'approve' as const,
        is: (r: any) => r.data?.invoiceNumber === 'RP305/2610',
        body: (fid: string) => ({ atmId: 'DXUP70042', fYear: '2026-27', month: '2026-10', invoiceNumber: 'RP305/2610', invoiceDate: '2026-11-04', basicAmount: 1_250_000, gstRatePct: 18, interState: false, remark: demo('October payout invoice from the franchise portal'), invoiceFileId: fid }),
      },
      {
        kind: 'clf', reg: 'clf', file: 'receiptFileId', decide: 'approve' as const,
        is: (r: any) => r.data?.utr === 'DEMOFR305CLF1114',
        body: (fid: string) => ({ atmId: 'DXUP70042', clfStatus: '2nd', clfAmount: 590_000, paymentType: 'UPI', paymentDate: '2026-11-14', transactionDate: '2026-11-14', transferTime: '16:05', settlementBank: 'State Bank of India', utr: 'DEMOFR305CLF1114', senderName: 'Ranjeet Pal', receiptFileId: fid }),
      },
      {
        kind: 'ac-change-requests', reg: 'ac-change-requests', file: 'documentFileIds', decide: 'reject' as const,
        is: (r: any) => String(r.data?.note ?? '').includes('DEMO-FR'),
        body: (fid: string) => ({ atmId: 'DXUP70035', mobileNo: '8126817131', requestDate: '2026-11-20', hasSettlementChange: true, settlementNew: { nameAsPerBank: 'Ranjeet Pal', bankName: 'Bank of Baroda', accountNumber: '29870100012345', ifscCode: 'BARB0KANPUR', reasonForChange: 'Moving settlement to the Bank of Baroda current account' }, hasPayoutChange: false, documentFileIds: [fid], note: demo('DEMO-FR settlement account change from the franchise portal') }),
      },
    ]
    await step('franchisee site DXUP70042: WLA + payout accounts mapped (needed before a CLF)', async () => {
      await ensureAccounts('DXUP70042')
      return 'mapped'
    }, { soft: true })
    for (const K of KINDS) {
      await step(`franchisee submits ${K.kind} (own site) → Finance ${K.decide}s`, async () => {
        let rec = (await allPages('fr', `/my/finance/${K.kind}`)).find(K.is)
        if (rec && rec.status !== 'Submitted') throw new Already(`${rec.recordId} ${rec.status}`)
        if (!rec) {
          const fid = await upload('fr', `demo-fr-${K.kind}.pdf`, { purpose: 'ac-change-request' })
          const b = K.body(fid) as Record<string, unknown>
          if (K.file !== 'documentFileIds') b[K.file] = fid
          rec = await call('fr', 'POST', `/my/finance/${K.kind}`, b, 201)
        }
        const path = `/finance/${K.reg}/${rec.recordId}`
        const r = K.decide === 'approve' ? await decide(`/finance/${K.reg}`, rec.recordId, 'approve', { note: demo('checked against the franchise documents') }) : await call('finance', 'POST', `${path}/reject`, { reason: demo('cancelled cheque is not legible — upload a clear copy with the bank seal') })
        return `${r.recordId} ${r.status}${r.ext?.irnStatus ? ` (IRN ${r.ext.irnStatus})` : ''}`
      })
    }
    await step('franchisee sees the decisions on /my/finance/summary', async () => {
      const s = await call('fr', 'GET', '/my/finance/summary')
      return JSON.stringify(s.modules)
    }, { soft: true })
  },
}
