// Masters registry — section 'finance' (dropdown inventory §6: Finance registers, other finance screens, payouts).
// Seeds are today's code consts (BE spelling first, FE values unioned in, order kept). Class C lists are codesLocked.
// Shared keys referenced but NOT defined here: banks, states, departments, plans, payeeAccounts, machineTypes (see §14.1).
import type { MasterDef } from '../types.js'

const C_NOTE = 'Codes are fixed (the system branches on them); labels can be renamed.'

/** Finance register collections (financeModel(key) → `finance_${key with - → _}`, engine.ts:150). */
const FIN = {
  sd: 'finance_security_deposits',
  clf: 'finance_clf',
  gstInv: 'finance_gst_invoices',
  gstMap: 'finance_gst_mappings',
  setMap: 'finance_settlement_mappings',
  setBank: 'finance_settlement_banks',
  acChange: 'finance_ac_change_requests',
  opening: 'finance_account_openings',
  payoutAcc: 'finance_payout_accounts',
  tds: 'finance_tds_compliance',
  salary: 'finance_salaries',
  staffExp: 'finance_staff_expenses',
  overage: 'finance_overage_payments',
  iciciSr: 'finance_icici_sr',
} as const

// ─────────────────────────────────────────────────────────────────────────────
// Class B (editable lists)
// ─────────────────────────────────────────────────────────────────────────────

const bankAccountTypes: MasterDef = {
  key: 'bankAccountTypes',
  title: 'Bank account types',
  section: 'finance',
  module: 'Payouts',
  description: 'Savings / current / salary account type of a beneficiary, franchise applicant or employee bank account.',
  // BE: finance/accounts/index.ts:132 [Savings, Current]; payout/accounts/routes.ts:27 [Current, Savings]
  // FE: @/data/applications.ts:380 [Current, Savings, Other]; franchise/EmployeeForm.tsx:67 [Savings, Current, Salary]
  seed: ['Savings', 'Current', 'Other', 'Salary'],
  usage: [
    { collection: FIN.payoutAcc, field: 'data.accountType', label: 'Finance payout account' },
    { collection: 'payout_beneficiaries', field: 'accountType', label: 'Payout beneficiary account' },
    { collection: 'onboarding_applications', field: 'form.accountType', label: 'Franchise application (bank)' },
    { collection: 'onboarding_employees', field: 'profile.accountStatus', label: 'Employee bank (stored under accountStatus)' },
  ],
  fields: [
    'finance/registers.tsx:1279 Payout account › Account type',
    'payouts/AccountRecord.tsx:422 Beneficiary › Account type',
    'franchise/wizard/masterSteps.tsx:233 Application › Account type',
    'franchise/EmployeeForm.tsx:771 Employee bank › Account type',
  ],
}

const chequeFacility: MasterDef = {
  key: 'chequeFacility',
  title: 'Cheque facility',
  section: 'finance',
  module: 'Payouts',
  description: 'Whether the bank account has a cheque book facility.',
  // FE: @/data/applications.ts:381; franchise/EmployeeForm.tsx:780 (label 'Not available'). No BE const.
  seed: ['Available', 'Not Available'],
  usage: [
    { collection: 'onboarding_applications', field: 'form.chequeFacility', label: 'Franchise application (bank)' },
    { collection: 'onboarding_employees', field: 'profile.chequeFacility', label: 'Employee bank' },
  ],
  fields: ['franchise/wizard/masterSteps.tsx:237 Application › Cheque facility', 'franchise/EmployeeForm.tsx:776 Employee bank › Cheque facility'],
}

const paymentModes: MasterDef = {
  key: 'paymentModes',
  title: 'Payment modes',
  section: 'finance',
  module: 'Payouts',
  description:
    'How a payment was made (CLF, HRMS claims, BM expenses, applications, employee salary payout). NEFT and UPI are reserved: the mobile CLF form and the HRMS claim API default to them. SD / overage / FNF / release modes are separate fixed lists.',
  lockedCodes: ['NEFT', 'UPI'],
  // BE: finance/clf/index.ts:13; hrms/model.ts:55; payout/business/routes.ts:89
  // FE: @/data/applications.ts:389; franchise/EmployeeForm.tsx:68; operations/business/SiteExpenses.tsx:25; mobile ClfForm.tsx:144
  seed: ['NEFT', 'RTGS', 'IMPS', 'UPI', 'Axis Indent', 'ICICI SR', 'Cash', 'Card', 'Net Banking', 'Bank Transfer', 'Cheque', 'NEFT / RTGS', 'Demand Draft', 'Other', 'Bank Transfer (NEFT/RTGS)', 'Direct Payroll UPI'],
  usage: [
    { collection: FIN.clf, field: 'data.paymentType', label: 'CLF payment' },
    { collection: 'hrms_expense_claims', field: 'items.paymentMode', label: 'HRMS claim line' },
    { collection: 'payout_bm_expenses', field: 'paymentMode', label: 'BM expense payment' },
    { collection: 'onboarding_applications', field: 'form.paymentMode', label: 'Franchise application fee' },
    { collection: 'onboarding_employees', field: 'profile.salaryPayoutMode', label: 'Employee salary payout mode' },
  ],
  fields: [
    'finance/registers.tsx:528 CLF › Payment type',
    'mobile/screens/accounts/ClfForm.tsx:143 CLF (app) › Payment type',
    'people/hrms/ExpenseForm.tsx:353 Claim line › Payment mode',
    'operations/business/SiteExpenses.tsx:363 BM site expense › Payment mode',
    'franchise/wizard/masterSteps.tsx:339 Application › Payment mode',
    'franchise/EmployeeForm.tsx:787 Employee bank › Salary payout mode',
  ],
}

const financeDocTypes: MasterDef = {
  key: 'financeDocTypes',
  title: 'Finance document types',
  section: 'finance',
  module: 'Registers',
  description:
    'Document type picked when uploading finance documents (stored as the file purpose) and on the vendor KYC table. meta.lists = the form lists that offered the value today. PAN Card and Aadhaar No. are reserved: the vendor KYC table pre-fills them.',
  lockedCodes: ['PAN Card', 'Aadhaar No.'],
  tags: {
    field: 'lists',
    title: 'Offered on',
    options: [
      { value: 'vendorKyc', label: 'Settlement mapping › Vendor KYC' },
      { value: 'settlementWla', label: 'Settlement mapping › Documents (WLA)' },
      { value: 'settlementAxisIcici', label: 'Settlement mapping › Documents (Axis Indent / ICICI)' },
      { value: 'acChange', label: 'A/C change request › Documents' },
      { value: 'accountOpening', label: 'Account opening › Documents' },
      { value: 'payoutAccount', label: 'Payout account mapping › Documents' },
      { value: 'beneficiary', label: 'Payout beneficiary › Document type' },
    ],
  },
  // FE only (no BE const): RecordForm.tsx:457/478 KYC; registers.tsx:974, :975, :1084, :1164, :1286; @/pages/payout/accounts/model.ts:26
  seed: [
    { value: 'PAN Card', meta: { lists: ['vendorKyc', 'settlementWla', 'accountOpening', 'payoutAccount'] } },
    { value: 'Aadhaar No.', meta: { lists: ['vendorKyc'] } },
    { value: 'Voter ID', meta: { lists: ['vendorKyc'] } },
    { value: 'Passport', meta: { lists: ['vendorKyc'] } },
    { value: 'Cancelled Cheque', meta: { lists: ['settlementWla', 'acChange', 'accountOpening', 'beneficiary'] } },
    { value: 'Bank Statement', meta: { lists: ['settlementWla', 'acChange', 'payoutAccount', 'beneficiary'] } },
    { value: 'Aadhaar Card', meta: { lists: ['settlementWla', 'accountOpening'] } },
    { value: 'Manager Verification Letter', meta: { lists: ['settlementWla'] } },
    { value: 'Cancelled Cheque Copy', meta: { lists: ['settlementAxisIcici'] } },
    { value: 'Bank Statement Copy', meta: { lists: ['settlementAxisIcici'] } },
    { value: 'PAN Card Copy', meta: { lists: ['settlementAxisIcici', 'acChange'] } },
    { value: 'Passbook Copy', meta: { lists: ['acChange'] } },
    { value: 'Branch NOC Letter', meta: { lists: ['acChange'] } },
    { value: 'Application Form', meta: { lists: ['accountOpening'] } },
    { value: 'KYC Documents', meta: { lists: ['accountOpening'] } },
    { value: 'Firm Registration', meta: { lists: ['accountOpening'] } },
    { value: 'Other', meta: { lists: ['accountOpening'] } },
    { value: 'Cancel Cheque', meta: { lists: ['payoutAccount'] } },
    { value: 'Passbook', meta: { lists: ['payoutAccount'] } },
    { value: 'Email Confirmation PDF', meta: { lists: ['payoutAccount'] } },
  ],
  usage: [
    { collection: FIN.setMap, field: 'data.vendorKyc.docType', label: 'Settlement mapping vendor KYC' },
    { collection: 'files', field: 'purpose', label: 'Uploaded finance document (purpose = doc type; field shared with other purposes)' },
  ],
  fields: [
    'finance/RecordForm.tsx:457 Settlement mapping › Vendor KYC document type',
    'finance/registers.tsx:974 Settlement docs (WLA) › Document type',
    'finance/registers.tsx:975 Settlement docs (Axis/ICICI) › Document type',
    'finance/registers.tsx:1084 A/C change › Document type',
    'finance/registers.tsx:1164 Account opening › Document type',
    'finance/registers.tsx:1286 Payout account › Document type',
    'payouts/AccountRecord.tsx:431 Beneficiary › Document type',
  ],
}

const depositCategories: MasterDef = {
  key: 'depositCategories',
  title: 'Deposit categories',
  section: 'finance',
  module: 'Security deposit',
  description: 'Type of a security deposit. Security Deposit is reserved: the mobile SD form sends it and the register defaults to it.',
  lockedCodes: ['Security Deposit'],
  // BE sd/index.ts:42 = FE registers.tsx:210
  seed: ['Security Deposit', 'Refundable Deposit', 'Additional Deposit', 'Top-up Deposit'],
  usage: [{ collection: FIN.sd, field: 'data.depositCategory' }],
  fields: ['finance/registers.tsx:414 SD › Deposit category', 'mobile/screens/accounts/SdForm.tsx:45 SD (app) › depositCategory (fixed)'],
}

const settlementChannels: MasterDef = {
  key: 'settlementChannels',
  title: 'Settlement channels',
  section: 'finance',
  module: 'CLF',
  description: 'Channel a CLF was settled through. The bank names that shared this list move to `banks`.',
  // FE @/data/financeClf.ts:57 CLF_SETTLEMENT_BANKS (channel part); no BE const
  seed: ['Axis Indent', 'WLA Account', 'ICICI SR'],
  usage: [{ collection: FIN.clf, field: 'data.settlementBank' }],
  fields: ['finance/registers.tsx:531 CLF › Settlement bank'],
}

const settlementAccountTypes: MasterDef = {
  key: 'settlementAccountTypes',
  title: 'Settlement account types',
  section: 'finance',
  module: 'Company settings',
  description: 'Type of a company settlement bank account.',
  // BE settlement/index.ts:15 = FE registers.tsx:223
  seed: ['Nodal', 'Escrow', 'Current', 'Virtual'],
  usage: [{ collection: FIN.setBank, field: 'data.accountType' }],
  fields: ['finance/registers.tsx:1206 Settlement bank › Account type'],
}

const settlementCycles: MasterDef = {
  key: 'settlementCycles',
  title: 'Settlement cycles',
  section: 'finance',
  module: 'Company settings',
  description: 'Settlement cycle of a company settlement bank account.',
  // BE settlement/index.ts:19 = FE registers.tsx:224
  seed: ['T+0 (Instant)', 'T+1 (End of Day)', 'T+2 (Batch)'],
  usage: [{ collection: FIN.setBank, field: 'data.settlementCycle' }],
  fields: ['finance/registers.tsx:1208 Settlement bank › Settlement cycle'],
}

const gstFilingFrequencies: MasterDef = {
  key: 'gstFilingFrequencies',
  title: 'GST filing frequencies',
  section: 'finance',
  module: 'GST',
  description: 'GST return filing frequency of a franchise / invoice recipient.',
  // BE gst/index.ts:31,66 = FE registers.tsx:220
  seed: ['Monthly (GSTR-1 & 3B)', 'Quarterly (QRMP Scheme)'],
  usage: [
    { collection: FIN.gstMap, field: 'data.filingFrequency', label: 'GST mapping' },
    { collection: FIN.gstMap, field: 'data.recipient.filingFrequency', label: 'GST mapping recipient' },
  ],
  fields: ['finance/registers.tsx:818 GST mapping › Filing frequency', 'finance/registers.tsx:838 GST recipient › Filing frequency'],
}

const accountOpeningTypes: MasterDef = {
  key: 'accountOpeningTypes',
  title: 'Account opening types',
  section: 'finance',
  module: 'Registers',
  description: 'Current account type of an account opening request.',
  // FE registers.tsx:226 (BE accountType is free zText(40), accounts/index.ts:17)
  seed: ['Individual', 'Firm Name'],
  usage: [{ collection: FIN.opening, field: 'data.accountType' }],
  fields: ['finance/registers.tsx:1138 Account opening › Current account type'],
}

const tdsSections: MasterDef = {
  key: 'tdsSections',
  title: 'TDS sections',
  section: 'finance',
  module: 'TDS',
  description: 'Income-tax section of a TDS compliance record (statutory; no calculation reads it).',
  // BE tdscompliance/index.ts:11 = FE registers.tsx:232
  seed: ['194N', '194C', '194J', '194H'],
  usage: [{ collection: FIN.tds, field: 'data.sectionCode' }],
  fields: ['finance/registers.tsx:1334 TDS compliance › Section'],
}

const staffExpenseCategories: MasterDef = {
  key: 'staffExpenseCategories',
  title: 'Staff expense categories',
  section: 'finance',
  module: 'Registers',
  description: 'Category of a finance staff expense (could later merge with the HRMS expense heads).',
  // BE staffexpense/index.ts:8 = FE registers.tsx:230
  seed: ['Travel & Conveyance', 'Food & Meals', 'Lodging & Hotel', 'Fuel & Mileage', 'Office Supplies', 'Client Entertainment', 'Mobile & Internet', 'Miscellaneous'],
  usage: [{ collection: FIN.staffExp, field: 'data.category' }],
  fields: ['finance/registers.tsx:1501 Staff expense › Expense category'],
}

const overagePaymentTypes: MasterDef = {
  key: 'overagePaymentTypes',
  title: 'Overage payment types',
  section: 'finance',
  module: 'Registers',
  description: 'Payment type of an overage / shortage payment (users may also type a new one).',
  allowInlineAdd: true,
  // BE overage/index.ts:25 = FE registers.tsx:206
  seed: ['ALF', 'Overage', 'Shortage', 'Difference Amount', 'CMT Amount'],
  usage: [{ collection: FIN.overage, field: 'data.paymentType' }],
  fields: ['finance/registers.tsx:1587 Overage › Payment type'],
}

const bmBusinessModels: MasterDef = {
  key: 'bmBusinessModels',
  title: 'BM business models',
  section: 'finance',
  module: 'BM payouts',
  description: 'Business model of a BM site category / BM site.',
  // FE BmCategories.tsx:234 datalist + BmSiteForm.tsx:74; BE free string
  seed: ['Owned & Operated', 'Partner Operated'],
  usage: [
    { collection: 'payout_site_categories', field: 'businessModel', label: 'BM category' },
    { collection: 'payout_bm_sites', field: 'businessModel', label: 'BM site' },
  ],
  fields: ['payouts/BmCategories.tsx:231 BM category › Business model', 'payouts/BmSiteForm.tsx:241 BM site › Business model'],
}

const bmShareRules: MasterDef = {
  key: 'bmShareRules',
  title: 'BM partner share rules',
  section: 'finance',
  module: 'BM payouts',
  description: 'Partner share rule of a BM category. None is reserved: the site check (SiteDetail.tsx:70) compares against it.',
  lockedCodes: ['None'],
  // FE BmCategories.tsx:19; BE free string
  seed: ['None', 'As per agreement', 'Fixed amount per month', 'Percentage of gross payout', 'Percentage of post-rent payout', 'Percentage of post-expense profit'],
  usage: [{ collection: 'payout_site_categories', field: 'partnerShareRule' }],
  fields: ['payouts/BmCategories.tsx:238 BM category › Partner share rule'],
}

const payoutPlanTypes: MasterDef = {
  key: 'payoutPlanTypes',
  title: 'Payout plan types',
  section: 'finance',
  module: 'Payouts',
  description: 'Commercial type of a payout plan.',
  // BE payout/plans/model.ts:6 = FE @/pages/payout/plans/model.ts:19
  seed: ['Upfront Fee Model', 'Revenue Share Model', 'Fixed Rental Model'],
  usage: [{ collection: 'payout_plans', field: 'planType' }],
  fields: ['payouts/planWizardParts.tsx:283 Plan › Plan type'],
}

const incentiveBases: MasterDef = {
  key: 'incentiveBases',
  title: 'Incentive calculation bases',
  section: 'finance',
  module: 'Payouts',
  description: 'Calculation basis of a payout plan incentive.',
  // FE @/pages/payout/plans/model.ts:26; BE free max(60) (payout/plans/routes.ts:18)
  seed: ['Per Site', 'Per Transaction', 'Successful Cash TXN', 'Successful Non Cash TXN', 'Total TXN'],
  usage: [{ collection: 'payout_plans', field: 'incentives.basis' }],
  fields: ['payouts/planWizardParts.tsx:487 Plan incentive › Calculation basis'],
}

const incentiveTxnTypes: MasterDef = {
  key: 'incentiveTxnTypes',
  title: 'Incentive transaction types',
  section: 'finance',
  module: 'Payouts',
  description: 'Transaction type a payout plan incentive counts.',
  // BE payout/plans/model.ts:12 = FE @/pages/payout/plans/model.ts:27
  seed: ['Cash', 'Non Cash', 'Both'],
  usage: [{ collection: 'payout_plans', field: 'incentives.txnType' }],
  fields: ['payouts/planWizardParts.tsx:488 Plan incentive › Transaction type'],
}

// ─────────────────────────────────────────────────────────────────────────────
// Class C (codesLocked: labels renamable, codes fixed)
// ─────────────────────────────────────────────────────────────────────────────

const ALL_FIN = Object.values(FIN)

const financeRecordStatuses: MasterDef = {
  key: 'financeRecordStatuses',
  title: 'Finance record approval statuses',
  section: 'finance',
  module: 'Registers',
  description: `Maker-checker status of every finance register record. ${C_NOTE}`,
  codesLocked: true,
  // BE engine.ts:32; FE lib.ts:51 labels (two-stage registers show Submitted as 'Pending at Finance')
  seed: [
    'Draft',
    { value: 'Submitted', label: 'Waiting for approval' },
    { value: 'Verified', label: 'Pending at Admin' },
    'Approved',
    'Rejected',
  ],
  usage: ALL_FIN.map((collection) => ({ collection, field: 'status' })),
  fields: ['finance/RegisterList.tsx:415 Register list › Status filter'],
}

const sdPaymentTypes: MasterDef = {
  key: 'sdPaymentTypes',
  title: 'SD payment types',
  section: 'finance',
  module: 'Security deposit',
  description: `Payment type of a security deposit; Cash has a limit and needs no proof (sd/index.ts:104,106). ${C_NOTE}`,
  codesLocked: true,
  // BE sd/index.ts:41 (has 'Other'); FE registers.tsx:209
  seed: ['NEFT', 'RTGS', 'IMPS', 'Cheque', 'UPI', 'Direct Transfer', 'Cash', 'Other'],
  usage: [{ collection: FIN.sd, field: 'data.paymentType' }],
  fields: ['finance/registers.tsx:411 SD › Payment type'],
}

const sdDepositStatuses: MasterDef = {
  key: 'sdDepositStatuses',
  title: 'SD deposit statuses',
  section: 'finance',
  module: 'Security deposit',
  description: `Server-set deposit status (verified on approval, refunded / disputed by controlled changes). ${C_NOTE}`,
  codesLocked: true,
  // BE sd/index.ts:73 = FE registers.tsx:211
  seed: ['Pending Verification', 'Under Review', 'Verified', 'Refunded', 'Disputed'],
  usage: [{ collection: FIN.sd, field: 'data.sdStatus' }],
  fields: ['finance/registers.tsx:313 SD › Deposit status filter'],
}

const clfCounts: MasterDef = {
  key: 'clfCounts',
  title: 'CLF instalment counts',
  section: 'finance',
  module: 'CLF',
  description: `Ordinal of a CLF instalment. ${C_NOTE}`,
  codesLocked: true,
  // BE clf/index.ts:12 = FE registers.tsx:212
  seed: ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th', '10th'],
  usage: [{ collection: FIN.clf, field: 'data.clfStatus' }],
  fields: ['finance/registers.tsx:526 CLF › CLF count', 'mobile/screens/accounts/ClfForm.tsx:154 CLF (app) › CLF count'],
}

const gstRates: MasterDef = {
  key: 'gstRates',
  title: 'GST rates (%)',
  section: 'finance',
  module: 'GST',
  description: `GST / IGST rate used in tax maths. Records store numbers, so usage counts are not wired. ${C_NOTE}`,
  codesLocked: true,
  // BE gst/index.ts:45,140 literals; FE registers.tsx:215; @/pages/payout/plans/model.ts:22
  seed: ['0', '5', '12', '18', '28'],
  fields: [
    'finance/registers.tsx:695 GST invoice › GST rate',
    'finance/registers.tsx:822 GST mapping › IGST rate',
    'finance/registers.tsx:841 GST recipient › IGST rate',
    'payouts/planWizardParts.tsx:339 Plan › GST rate',
  ],
}

const gstSplitRates: MasterDef = {
  key: 'gstSplitRates',
  title: 'CGST / SGST rates (%)',
  section: 'finance',
  module: 'GST',
  description: `CGST / SGST half-rates used in tax maths. Records store numbers, so usage counts are not wired. ${C_NOTE}`,
  codesLocked: true,
  // FE registers.tsx:216 (BE number 0-28)
  seed: ['0', '2.5', '6', '9', '14'],
  fields: ['finance/registers.tsx:819 GST mapping › CGST rate', 'finance/registers.tsx:821 GST mapping › SGST rate', 'finance/registers.tsx:839-840 GST recipient › CGST / SGST rate'],
}

const gstInvoiceStatuses: MasterDef = {
  key: 'gstInvoiceStatuses',
  title: 'GST invoice statuses',
  section: 'finance',
  module: 'GST',
  description: `Where a GST invoice waits; Reconciled is set when fully paid. ${C_NOTE}`,
  codesLocked: true,
  // BE gst/index.ts:123 = FE registers.tsx:214
  seed: ['Pending at Franchise', 'Pending at Team', 'Approved', 'Reconciled'],
  usage: [{ collection: FIN.gstInv, field: 'data.invoiceStatus' }],
  fields: ['finance/registers.tsx:716 GST invoice › Status'],
}

const gstPaymentStatuses: MasterDef = {
  key: 'gstPaymentStatuses',
  title: 'GST invoice payment statuses',
  section: 'finance',
  module: 'GST',
  description: `Payment state of a GST invoice (computed from payments). ${C_NOTE}`,
  codesLocked: true,
  // BE gst/index.ts:153 (has 'Pending') + gst/payments.ts:18; FE registers.tsx:592, GstEngine.tsx:430
  seed: ['Pending', 'Unpaid', 'Partially paid', 'Paid'],
  usage: [{ collection: FIN.gstInv, field: 'data.paymentStatus' }],
  fields: ['finance/registers.tsx:592 GST invoice › Payment filter'],
}

const gstApplicability: MasterDef = {
  key: 'gstApplicability',
  title: 'GST applicability',
  section: 'finance',
  module: 'GST',
  description: `Whether GST applies to a franchise (Not Applicable drops the GST fields). ${C_NOTE}`,
  codesLocked: true,
  // BE gst/index.ts:20 = FE registers.tsx:796
  seed: ['Applicable', 'Not Applicable'],
  usage: [{ collection: FIN.gstMap, field: 'data.gstStatus' }],
  fields: ['finance/registers.tsx:796 GST mapping › GST status'],
}

const gstRegistrationTypes: MasterDef = {
  key: 'gstRegistrationTypes',
  title: 'GST registration types',
  section: 'finance',
  module: 'GST',
  description: `GST registration type; Consumer / Unregistered skips GSTIN checks and tax (gst/index.ts:97, monthly.ts:172). ${C_NOTE}`,
  codesLocked: true,
  // BE gst/index.ts:17 = FE registers.tsx:219
  seed: ['Regular Taxpayer', 'Composition Scheme', 'SEZ Unit / Developer', 'Consumer / Unregistered'],
  usage: [
    { collection: FIN.gstMap, field: 'data.registrationType', label: 'GST mapping' },
    { collection: FIN.gstMap, field: 'data.recipient.registrationType', label: 'GST mapping recipient' },
  ],
  fields: ['finance/registers.tsx:817 GST mapping › Registration type', 'finance/registers.tsx:837 GST recipient › Registration type'],
}

const gstVerificationStatuses: MasterDef = {
  key: 'gstVerificationStatuses',
  title: 'GST verification statuses',
  section: 'finance',
  module: 'GST',
  description: `Verification of a GST certificate; Verified is required before approval. ${C_NOTE}`,
  codesLocked: true,
  // BE gst/index.ts:40 = FE registers.tsx:221
  seed: ['Verified', 'Pending Verification', 'Discrepancy', 'Suspended'],
  usage: [{ collection: FIN.gstMap, field: 'data.verificationStatus' }],
  fields: ['finance/registers.tsx:860 GST mapping › Verification status'],
}

const settlementMappingTypes: MasterDef = {
  key: 'settlementMappingTypes',
  title: 'Settlement mapping types',
  section: 'finance',
  module: 'Registers',
  description: `Settlement mapping tab; maps to the Site Master settlementTypes codes WLA / AXIS / ICICI (settlement/index.ts:37). ${C_NOTE}`,
  codesLocked: true,
  // BE settlement/index.ts:35 = FE registers.tsx:222
  seed: ['WLA', 'Axis Indent', 'ICICI'],
  usage: [{ collection: FIN.setMap, field: 'data.mappingType' }],
  fields: ['finance/registers.tsx:924 Settlement mapping › Account type (tabs)'],
}

const accountOpeningStatuses: MasterDef = {
  key: 'accountOpeningStatuses',
  title: 'Account opening statuses',
  section: 'finance',
  module: 'Registers',
  description: `Status of an account opening; approval sets Active. ${C_NOTE}`,
  codesLocked: true,
  // BE accounts/index.ts:34 = FE registers.tsx:227
  seed: ['Active', 'In Process', 'On Hold'],
  usage: [{ collection: FIN.opening, field: 'data.accountStatus' }],
  fields: ['finance/registers.tsx:1159 Account opening › Status'],
}

const settlementBankStatuses: MasterDef = {
  key: 'settlementBankStatuses',
  title: 'Settlement bank statuses',
  section: 'finance',
  module: 'Company settings',
  description: `Status of a company settlement bank account. ${C_NOTE}`,
  codesLocked: true,
  // BE settlement/index.ts:20 = FE registers.tsx:225
  seed: ['Active', 'Primary Nodal', 'Standby', 'Under Audit'],
  usage: [{ collection: FIN.setBank, field: 'data.bankStatus' }],
  fields: ['finance/registers.tsx:1209 Settlement bank › Bank status'],
}

const payoutAccountStatuses: MasterDef = {
  key: 'payoutAccountStatuses',
  title: 'Payout account statuses',
  section: 'finance',
  module: 'Registers',
  description: `Status of a finance payout account mapping. ${C_NOTE}`,
  codesLocked: true,
  // BE accounts/index.ts:141 = FE registers.tsx:146
  seed: ['Active', 'Pending verification', 'Inactive'],
  usage: [{ collection: FIN.payoutAcc, field: 'data.payoutStatus' }],
  fields: ['finance/registers.tsx:1227 Payout account › Payout status filter'],
}

const tdsRates: MasterDef = {
  key: 'tdsRates',
  title: 'TDS rates (%)',
  section: 'finance',
  module: 'TDS',
  description: `TDS rate used to calculate the deducted amount. Records store numbers, so usage counts are not wired. ${C_NOTE}`,
  codesLocked: true,
  // FE registers.tsx:1343 inline (label `${o}%`); BE number ≤ 30
  seed: [
    { value: '1', label: '1%' },
    { value: '2', label: '2%' },
    { value: '5', label: '5%' },
    { value: '10', label: '10%' },
  ],
  fields: ['finance/registers.tsx:1343 TDS compliance › TDS rate'],
}

const tdsForm15GStatuses: MasterDef = {
  key: 'tdsForm15GStatuses',
  title: 'Form 15G / 15H statuses',
  section: 'finance',
  module: 'TDS',
  description: `Form 15G / 15H status of a TDS compliance record. ${C_NOTE}`,
  codesLocked: true,
  // BE tdscompliance/index.ts:16 = FE registers.tsx:233
  seed: ['Filed & Verified', 'Not Submitted', 'Exempted', 'Expired'],
  usage: [{ collection: FIN.tds, field: 'data.form15GStatus' }],
  fields: ['finance/registers.tsx:1346 TDS compliance › Form 15G/15H'],
}

const tdsComplianceStatuses: MasterDef = {
  key: 'tdsComplianceStatuses',
  title: 'TDS compliance statuses',
  section: 'finance',
  module: 'TDS',
  description: `Compliance status of a TDS record. ${C_NOTE}`,
  codesLocked: true,
  // BE tdscompliance/index.ts:17 = FE registers.tsx:234
  seed: ['Compliant', 'Certificate Pending', 'Threshold Warning', 'Audit Required'],
  usage: [{ collection: FIN.tds, field: 'data.complianceStatus' }],
  fields: ['finance/registers.tsx:1347 TDS compliance › Compliance status'],
}

const salaryMonths: MasterDef = {
  key: 'salaryMonths',
  title: 'Salary months',
  section: 'finance',
  module: 'Registers',
  description: `Calendar month of a salary record. ${C_NOTE}`,
  codesLocked: true,
  // BE salary/index.ts:8 = FE registers.tsx:228
  seed: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  usage: [{ collection: FIN.salary, field: 'data.month' }],
  fields: ['finance/registers.tsx:1411 Salary › Month'],
}

const salaryPaymentStatuses: MasterDef = {
  key: 'salaryPaymentStatuses',
  title: 'Salary payment statuses',
  section: 'finance',
  module: 'Registers',
  description: `Payment status of a salary record. ${C_NOTE}`,
  codesLocked: true,
  // BE salary/index.ts:30 = FE registers.tsx:229
  seed: ['Pending', 'Paid', 'On Hold'],
  usage: [{ collection: FIN.salary, field: 'data.paymentStatus' }],
  fields: ['finance/registers.tsx:1445 Salary › Payment status', 'finance/RegisterList.tsx:568 Salary › Payment status'],
}

const staffExpensePaymentStatuses: MasterDef = {
  key: 'staffExpensePaymentStatuses',
  title: 'Staff expense payment statuses',
  section: 'finance',
  module: 'Registers',
  description: `Payment status of a staff expense. ${C_NOTE}`,
  codesLocked: true,
  // BE staffexpense/index.ts:26 = FE registers.tsx:231
  seed: ['Pending', 'Approved', 'Paid', 'Rejected'],
  usage: [{ collection: FIN.staffExp, field: 'data.paymentStatus' }],
  fields: ['finance/registers.tsx:1526 Staff expense › Payment status'],
}

const overagePaymentModes: MasterDef = {
  key: 'overagePaymentModes',
  title: 'Overage payment modes',
  section: 'finance',
  module: 'Registers',
  description: `Payment mode of an overage payment; Cash needs no UTR / paid-to account (overage/index.ts:85). ${C_NOTE}`,
  codesLocked: true,
  // BE overage/index.ts:26 = FE registers.tsx:207
  seed: ['UPI', 'NEFT', 'RTGS', 'IMPS', 'Net Banking', 'Cheque', 'Cash', 'Other'],
  usage: [{ collection: FIN.overage, field: 'data.paymentMode' }],
  fields: ['finance/registers.tsx:1611 Overage › Payment mode'],
}

const iciciSrStatuses: MasterDef = {
  key: 'iciciSrStatuses',
  title: 'ICICI SR statuses',
  section: 'finance',
  module: 'Registers',
  description: `Status of an ICICI service request. ${C_NOTE}`,
  codesLocked: true,
  // BE iciciSr/index.ts:25 = FE registers.tsx:208
  seed: ['Raised', 'Credited', 'Rejected'],
  usage: [{ collection: FIN.iciciSr, field: 'data.srStatus' }],
  fields: ['finance/registers.tsx:1681 ICICI SR › Status'],
}

const companyAccountPurposes: MasterDef = {
  key: 'companyAccountPurposes',
  title: 'Company bank account purposes',
  section: 'finance',
  module: 'Company settings',
  description: `Purpose of a company bank account; Payout source is read by code (settings). ${C_NOTE}`,
  codesLocked: true,
  // BE settings/model.ts:7 = FE finance/company.ts:9
  seed: ['Payout source', 'Operations', 'Collections', 'Settlement', 'Other'],
  usage: [{ collection: 'company_settings', field: 'bankAccounts.purpose' }],
  fields: ['finance/CompanySettings.tsx:355 Company settings › Account purpose'],
}

const financePanGroupStatuses: MasterDef = {
  key: 'financePanGroupStatuses',
  title: 'PAN group statuses',
  section: 'finance',
  module: 'Registers',
  description: `Verification status of a franchise PAN group (decision = Verified / Rejected). ${C_NOTE}`,
  codesLocked: true,
  // BE finance/groups.ts:19 (+ decision enum :165); FE FinanceOverview.tsx:218 / :312
  seed: ['Pending verification', 'Verified', 'Rejected'],
  fields: ['finance/FinanceOverview.tsx:312 PAN group › Decision'],
}

const gstRunSources: MasterDef = {
  key: 'gstRunSources',
  title: 'GST run data sources',
  section: 'finance',
  module: 'GST',
  description: `Where the monthly GST run reads payout data from. ${C_NOTE}`,
  codesLocked: true,
  // BE gst/routes.ts:92 + gst/monthly.ts:68; FE GstEngine.tsx:167-168 labels
  seed: [
    { value: 'payout', label: 'Fetch from Payout Management' },
    { value: 'upload', label: 'Upload the payout file (CSV)' },
  ],
  fields: ['finance/GstEngine.tsx:166 GST run › Data source'],
}

const payoutBeneficiaryTypes: MasterDef = {
  key: 'payoutBeneficiaryTypes',
  title: 'Payout beneficiary types',
  section: 'finance',
  module: 'Payouts',
  description: `Type of a payout beneficiary (drives the tier). ${C_NOTE}`,
  codesLocked: true,
  // BE payout/accounts/model.ts:6 = FE @/pages/payout/accounts/model.ts:24
  seed: ['Franchisee', 'MF', 'Super MF', 'Team Leader', 'Other'],
  usage: [{ collection: 'payout_beneficiaries', field: 'beneficiaryType' }],
  fields: ['payouts/AccountRecord.tsx:368 Beneficiary › Beneficiary type'],
}

const payoutVerticals: MasterDef = {
  key: 'payoutVerticals',
  title: 'Payout verticals',
  section: 'finance',
  module: 'Payouts',
  description: `Franchise vs Business Model vertical of plans, mappings, categories and batches. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/plans/model.ts:4 = FE @/data/payout.ts:30
  seed: ['Franchise Model', 'Business Model'],
  usage: [
    { collection: 'payout_plans', field: 'vertical' },
    { collection: 'payout_plan_mappings', field: 'vertical' },
    { collection: 'payout_site_categories', field: 'vertical' },
    { collection: 'payout_batches', field: 'vertical' },
    { collection: 'payout_beneficiaries', field: 'vertical' },
  ],
  fields: ['payouts/AccountRecord.tsx:372 Beneficiary › Business vertical', 'payouts/PlanMapping.tsx:140 Plan mapping › Vertical', 'payouts/planWizardParts.tsx:291 Plan › Vertical'],
}

const payoutActiveStatuses: MasterDef = {
  key: 'payoutActiveStatuses',
  title: 'BM category / site statuses',
  section: 'finance',
  module: 'BM payouts',
  description: `Active / Inactive status of a BM category or BM site. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/business/model.ts:34,84; FE BmCategories.tsx:240, BmSiteForm.tsx:242
  seed: ['Active', 'Inactive'],
  usage: [
    { collection: 'payout_site_categories', field: 'status' },
    { collection: 'payout_bm_sites', field: 'status' },
  ],
  fields: ['payouts/BmCategories.tsx:240 BM category › Status', 'payouts/BmSiteForm.tsx:242 BM site › Site status'],
}

const bmExpenseHeads: MasterDef = {
  key: 'bmExpenseHeads',
  title: 'BM expense heads',
  section: 'finance',
  module: 'BM payouts',
  description: `BM site expense heads; MANDATORY_HEADS and Rent / Partner Share are read by the P&L. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/business/model.ts:4 = FE @/data/payout.ts:44
  seed: ['Rent', 'Electricity Bill', 'Housekeeping', 'Staff Expenses', 'Partner Share', 'Other Expenses'],
  usage: [
    { collection: 'payout_site_categories', field: 'expenseRules' },
    { collection: 'payout_bm_expenses', field: 'head' },
  ],
  fields: ['payouts/BmCategories.tsx:246 BM category › Expense heads', 'operations/business/SiteExpenses.tsx:354 BM site expense › Expense category'],
}

const bmSiteMapTo: MasterDef = {
  key: 'bmSiteMapTo',
  title: 'BM site map-to levels',
  section: 'finance',
  module: 'BM payouts',
  description: `Network level a BM site is mapped to (UI choice; decides mfId / superMfId). ${C_NOTE}`,
  codesLocked: true,
  // FE BmSiteForm.tsx:246 inline
  seed: [
    { value: 'MF', label: 'Master franchise' },
    { value: 'SMF', label: 'Super master franchise (direct)' },
    { value: 'Franchisee', label: 'Franchisee' },
  ],
  fields: ['payouts/BmSiteForm.tsx:245 BM site › Map to'],
}

const payoutMappingBeneficiaries: MasterDef = {
  key: 'payoutMappingBeneficiaries',
  title: 'Plan mapping beneficiaries',
  section: 'finance',
  module: 'Payouts',
  description: `Beneficiary a plan mapping applies to (plans/service.ts:359). ${C_NOTE}`,
  codesLocked: true,
  // BE payout/plans/model.ts:115; FE @/pages/payout/plans/model.ts:257 (MF, Super MF, Franchisee)
  seed: ['Franchisee', 'MF', 'Super MF'],
  usage: [{ collection: 'payout_plan_mappings', field: 'beneficiaryType' }],
  fields: ['payouts/PlanMapping.tsx:170 Plan mapping › Applicable beneficiary'],
}

const payoutPlanModelTypes: MasterDef = {
  key: 'payoutPlanModelTypes',
  title: 'Plan model types',
  section: 'finance',
  module: 'Payouts',
  description: `ATM vs CRM class of a payout plan (machine class, not machine make). ${C_NOTE}`,
  codesLocked: true,
  // BE payout/plans/model.ts:7 = FE @/pages/payout/plans/model.ts:20
  seed: ['ATM', 'CRM'],
  usage: [{ collection: 'payout_plans', field: 'modelType' }],
  fields: ['payouts/planWizardParts.tsx:278 Plan › Model type'],
}

const payoutApplicableFor: MasterDef = {
  key: 'payoutApplicableFor',
  title: 'Plan applicable for',
  section: 'finance',
  module: 'Payouts',
  description: `Who a payout plan pays. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/plans/model.ts:8 = FE @/pages/payout/plans/model.ts:21
  seed: ['Franchisee', 'MF', 'Both'],
  usage: [{ collection: 'payout_plans', field: 'applicableFor' }],
  fields: ['payouts/planWizardParts.tsx:310 Plan › Applicable for'],
}

const payoutPlanCategories: MasterDef = {
  key: 'payoutPlanCategories',
  title: 'Plan categories',
  section: 'finance',
  module: 'Payouts',
  description: `Flat vs slab per-transaction maths of a payout plan. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/plans/model.ts:9 = FE @/pages/payout/plans/model.ts:23
  seed: ['Flat rate per TXN', 'Slab Wise Per TXN'],
  usage: [{ collection: 'payout_plans', field: 'planCategory' }],
  fields: ['payouts/planWizardParts.tsx:425 Plan › Plan category'],
}

const payoutIncentiveTypes: MasterDef = {
  key: 'payoutIncentiveTypes',
  title: 'Incentive types',
  section: 'finance',
  module: 'Payouts',
  description: `Type of a plan incentive (threshold / frequency logic). ${C_NOTE}`,
  codesLocked: true,
  // BE payout/plans/model.ts:10 = FE @/pages/payout/plans/model.ts:24
  seed: ['One-Time', 'Per Transaction', 'Threshold-Based'],
  usage: [{ collection: 'payout_plans', field: 'incentives.type' }],
  fields: ['payouts/planWizardParts.tsx:484 Plan incentive › Incentive type'],
}

const payoutIncentiveTo: MasterDef = {
  key: 'payoutIncentiveTo',
  title: 'Incentive applicable to',
  section: 'finance',
  module: 'Payouts',
  description: `Who a plan incentive pays. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/plans/model.ts:11 = FE @/pages/payout/plans/model.ts:25
  seed: ['MF', 'Franchisee', 'Team Leader'],
  usage: [{ collection: 'payout_plans', field: 'incentives.applicableTo' }],
  fields: ['payouts/planWizardParts.tsx:486 Plan incentive › Applicable to'],
}

const payoutIncentiveFrequencies: MasterDef = {
  key: 'payoutIncentiveFrequencies',
  title: 'Incentive payment frequencies',
  section: 'finance',
  module: 'Payouts',
  description: `How often a plan incentive is paid. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/plans/model.ts:13 = FE @/pages/payout/plans/model.ts:28
  seed: ['One-Time', 'Monthly', 'Quarterly'],
  usage: [{ collection: 'payout_plans', field: 'incentives.frequency' }],
  fields: ['payouts/planWizardParts.tsx:491 Plan incentive › Payment frequency'],
}

const payoutRentalKinds: MasterDef = {
  key: 'payoutRentalKinds',
  title: 'Rental / MG configuration types',
  section: 'finance',
  module: 'Payouts',
  description: `Rental / MG row kind; *Waiver kinds zero the amount (plans/service.ts:74-81). ${C_NOTE}`,
  codesLocked: true,
  // BE payout/plans/model.ts:14 = FE @/pages/payout/plans/model.ts:29
  seed: ['Rental', 'Rental Waiver', 'MG', 'MG Waiver'],
  usage: [{ collection: 'payout_plans', field: 'rentalMg.kind' }],
  fields: ['payouts/planWizardParts.tsx:496 Plan rental › Configuration type'],
}

const payoutRentalTo: MasterDef = {
  key: 'payoutRentalTo',
  title: 'Rental / MG applicable to',
  section: 'finance',
  module: 'Payouts',
  description: `Who a rental / MG row applies to. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/plans/routes.ts:19 = FE @/pages/payout/plans/model.ts:30
  seed: ['Franchisee', 'MF'],
  usage: [{ collection: 'payout_plans', field: 'rentalMg.applicableTo' }],
  fields: ['payouts/planWizardParts.tsx:501 Plan rental › Applicable to'],
}

const payoutGuaranteeTypes: MasterDef = {
  key: 'payoutGuaranteeTypes',
  title: 'Guarantee types',
  section: 'finance',
  module: 'Payouts',
  description: `Monthly guarantee type of a plan; None is checked (plans/service.ts:74). ${C_NOTE}`,
  codesLocked: true,
  // BE payout/plans/model.ts:15 = FE @/pages/payout/plans/model.ts:31
  seed: ['Rental / MG Slab Based', 'Fixed Rental', 'Fixed MG', 'None'],
  usage: [{ collection: 'payout_plans', field: 'guaranteeType' }],
  fields: ['payouts/planWizardParts.tsx:553 Plan › Guarantee type'],
}

const payoutReleaseModes: MasterDef = {
  key: 'payoutReleaseModes',
  title: 'Payout release modes',
  section: 'finance',
  module: 'Payouts',
  description: `Bank-file payment mode of a payout release. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/monthly/routes.ts:128 = FE @/pages/payout/monthly/lib.ts:21 / Release.tsx:467
  seed: ['NEFT', 'RTGS', 'IMPS'],
  fields: ['payouts/Release.tsx:467 Release › Payment mode'],
}

const RULES_NOTE = 'Payout policy decision (Finance › Payout rules).'
const payoutRuleTlShareTypes: MasterDef = {
  key: 'payoutRuleTlShareTypes',
  title: 'Rule: TL share type',
  section: 'finance',
  module: 'Payouts',
  description: `${RULES_NOTE} ${C_NOTE}`,
  codesLocked: true,
  // BE payout/rules/index.ts:111 = FE Rules.tsx:20
  seed: ['Percentage', 'Fixed', 'Both'],
  usage: [{ collection: 'payout_rules', field: 'tlShareType' }],
  fields: ['payouts/Rules.tsx:20 Payout rules › TL share type'],
}
const payoutRuleTlAllocations: MasterDef = {
  key: 'payoutRuleTlAllocations',
  title: 'Rule: TL allocation',
  section: 'finance',
  module: 'Payouts',
  description: `${RULES_NOTE} ${C_NOTE}`,
  codesLocked: true,
  // BE payout/rules/index.ts:114 = FE Rules.tsx:23
  seed: ['Site-wise', 'Consolidated'],
  usage: [{ collection: 'payout_rules', field: 'tlAllocation' }],
  fields: ['payouts/Rules.tsx:23 Payout rules › TL allocation'],
}
const payoutRuleBmOwnership: MasterDef = {
  key: 'payoutRuleBmOwnership',
  title: 'Rule: BM ownership',
  section: 'finance',
  module: 'Payouts',
  description: `${RULES_NOTE} ${C_NOTE}`,
  codesLocked: true,
  // BE payout/rules/index.ts:116 = FE Rules.tsx:25
  seed: ['Direct MF', 'Super MF with MF operating'],
  usage: [{ collection: 'payout_rules', field: 'bmOwnership' }],
  fields: ['payouts/Rules.tsx:25 Payout rules › BM ownership'],
}
const payoutRulePartnerShareBases: MasterDef = {
  key: 'payoutRulePartnerShareBases',
  title: 'Rule: partner share basis',
  section: 'finance',
  module: 'Payouts',
  description: `${RULES_NOTE} ${C_NOTE}`,
  codesLocked: true,
  // BE payout/rules/index.ts:119 = FE Rules.tsx:28
  seed: ['Gross payout', 'Post-rent payout', 'Post-expense profit'],
  usage: [{ collection: 'payout_rules', field: 'partnerShareBasis' }],
  fields: ['payouts/Rules.tsx:28 Payout rules › Partner share basis'],
}
const payoutRuleStaffExpenseModes: MasterDef = {
  key: 'payoutRuleStaffExpenseModes',
  title: 'Rule: staff expense mode',
  section: 'finance',
  module: 'Payouts',
  description: `${RULES_NOTE} ${C_NOTE}`,
  codesLocked: true,
  // BE payout/rules/index.ts:120 = FE Rules.tsx:29
  seed: ['Direct site entry', 'Allocation across sites'],
  usage: [{ collection: 'payout_rules', field: 'staffExpenseMode' }],
  fields: ['payouts/Rules.tsx:29 Payout rules › Staff expense mode'],
}
const payoutRuleExpenseAccounting: MasterDef = {
  key: 'payoutRuleExpenseAccounting',
  title: 'Rule: expense accounting',
  section: 'finance',
  module: 'Payouts',
  description: `${RULES_NOTE} ${C_NOTE}`,
  codesLocked: true,
  // BE payout/rules/index.ts:121 = FE Rules.tsx:30
  seed: ['Accrual', 'Cash', 'Both'],
  usage: [{ collection: 'payout_rules', field: 'expenseAccounting' }],
  fields: ['payouts/Rules.tsx:30 Payout rules › Expense accounting'],
}
const payoutRuleNegativeProfitTreatments: MasterDef = {
  key: 'payoutRuleNegativeProfitTreatments',
  title: 'Rule: negative profit treatment',
  section: 'finance',
  module: 'Payouts',
  description: `${RULES_NOTE} FE shows free text today (Rules.tsx:31) but the BE enforces this list. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/rules/index.ts:123 (FE has no list)
  seed: ['Carry forward', 'Recover next month', 'Write off', 'Hold'],
  usage: [{ collection: 'payout_rules', field: 'negativeProfitTreatment' }],
  fields: ['payouts/Rules.tsx:31 Payout rules › Negative profit treatment'],
}

const payoutAdjustmentKinds: MasterDef = {
  key: 'payoutAdjustmentKinds',
  title: 'Payout line entry types',
  section: 'finance',
  module: 'Payouts',
  description: `Adjustment vs reversal on a payout run line. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/monthly/routes.ts:119; FE RunRecord.tsx:570
  seed: ['Adjustment', 'Reversal'],
  fields: ['payouts/RunRecord.tsx:570 Run line › Entry type'],
}

const tlProfitShareTypes: MasterDef = {
  key: 'tlProfitShareTypes',
  title: 'TL profit sharing types',
  section: 'finance',
  module: 'Payouts',
  description: `Percentage vs fixed Team Leader share rule. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/accounts/model.ts:93 + routes.ts:64; FE TeamLeader.tsx:465
  seed: ['Percentage', 'Fixed'],
  usage: [{ collection: 'payout_tl_rules', field: 'type' }],
  fields: ['payouts/TeamLeader.tsx:465 TL rule › Profit sharing type'],
}

const tlPaymentStatuses: MasterDef = {
  key: 'tlPaymentStatuses',
  title: 'TL share payment statuses',
  section: 'finance',
  module: 'Payouts',
  description: `Payment status of a Team Leader share. ${C_NOTE}`,
  codesLocked: true,
  // BE payout/accounts/model.ts:141 + routes.ts:108; FE TlCalculation.tsx:407
  seed: ['Pending', 'Paid', 'Hold'],
  usage: [{ collection: 'payout_tl_shares', field: 'payment' }],
  fields: ['payouts/TlCalculation.tsx:407 TL share › Payment status'],
}

export const FINANCE_DEFS: MasterDef[] = [
  // B — editable
  bankAccountTypes,
  chequeFacility,
  paymentModes,
  financeDocTypes,
  depositCategories,
  settlementChannels,
  settlementAccountTypes,
  settlementCycles,
  gstFilingFrequencies,
  accountOpeningTypes,
  tdsSections,
  staffExpenseCategories,
  overagePaymentTypes,
  bmBusinessModels,
  bmShareRules,
  payoutPlanTypes,
  incentiveBases,
  incentiveTxnTypes,
  // C — codesLocked
  financeRecordStatuses,
  sdPaymentTypes,
  sdDepositStatuses,
  clfCounts,
  gstRates,
  gstSplitRates,
  gstInvoiceStatuses,
  gstPaymentStatuses,
  gstApplicability,
  gstRegistrationTypes,
  gstVerificationStatuses,
  settlementMappingTypes,
  accountOpeningStatuses,
  settlementBankStatuses,
  payoutAccountStatuses,
  tdsRates,
  tdsForm15GStatuses,
  tdsComplianceStatuses,
  salaryMonths,
  salaryPaymentStatuses,
  staffExpensePaymentStatuses,
  overagePaymentModes,
  iciciSrStatuses,
  companyAccountPurposes,
  financePanGroupStatuses,
  gstRunSources,
  payoutBeneficiaryTypes,
  payoutVerticals,
  payoutActiveStatuses,
  bmExpenseHeads,
  bmSiteMapTo,
  payoutMappingBeneficiaries,
  payoutPlanModelTypes,
  payoutApplicableFor,
  payoutPlanCategories,
  payoutIncentiveTypes,
  payoutIncentiveTo,
  payoutIncentiveFrequencies,
  payoutRentalKinds,
  payoutRentalTo,
  payoutGuaranteeTypes,
  payoutReleaseModes,
  payoutRuleTlShareTypes,
  payoutRuleTlAllocations,
  payoutRuleBmOwnership,
  payoutRulePartnerShareBases,
  payoutRuleStaffExpenseModes,
  payoutRuleExpenseAccounting,
  payoutRuleNegativeProfitTreatments,
  payoutAdjustmentKinds,
  tlProfitShareTypes,
  tlPaymentStatuses,
]
