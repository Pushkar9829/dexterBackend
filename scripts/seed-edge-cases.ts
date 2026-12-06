// Edge-case network data: franchises (every tier / status / KYC / entity / parent kind, empty + full profiles, odd
// names), their sites (every completion-step state, legal / account / payout / settlement / engineer / TIS case,
// data inconsistencies the UI must survive) and the project overlay (every lifecycle, overdue, closed, archived,
// unassigned) plus audit-log entries with varied IP / device so the Audit trail PDF has real rows.
//
//   npm run seed:edge              → (re)create the edge set in the database named in MONGO_URI
//   npm run seed:edge -- --remove  → only remove it
//
// Additive and re-runnable: every franchise / site / project carries the marker below and is deleted + recreated on
// each run; nothing else in the database is touched (existing CBR / EOD / complaint records keep their sites). The audit
// log is append-only (the model refuses deletes), so its edge entries are written once and kept. Refuses production.
import mongoose from 'mongoose'
import { env, isProd } from '../src/config/env.js'
import { connectDb, disconnectDb } from '../src/db/connection.js'
import { AuditLog } from '../src/modules/audit/model.js'
import { COMPANY, Franchise, type ParentRef } from '../src/modules/franchises/model.js'
import { BizProject } from '../src/modules/projects/model.js'
import { COMPLETION_STEPS, Site, type StepStatus } from '../src/modules/sites/model.js'
import { ENGINEERS, MANAGERS, TEAM_LEADERS } from '../src/seed/frontendData.js'

const MARK = 'EDGE-SEED'
if (isProd && !process.argv.includes('--force')) {
  console.error('Refusing to run with NODE_ENV=production.')
  process.exit(1)
}

const D = 86_400_000
const NOW = Date.now()
const ago = (days: number) => new Date(NOW - days * D)
const day = (days: number) => ago(days).toISOString().slice(0, 10)

// ───────────────────────── Franchises ─────────────────────────
type Fr = {
  frId: string; name: string; tier: 'Super Master' | 'Master' | 'Franchise'; state: string; city: string; status: string; kyc: string; entity: string;
  parent: ParentRef; extra?: Record<string, unknown>; atms?: number; note: string
}
const TIER_CODE = { 'Super Master': 'SMF', Master: 'MF', Franchise: 'FR' } as const
const P = (f: Fr, kind: 'SMF' | 'MF'): ParentRef => ({ kind, id: f.frId, name: f.name })
const TL = TEAM_LEADERS[0]!

const smf: Fr = { frId: 'FR-MH-80001', name: 'EC Apex Holdings Pvt Ltd', tier: 'Super Master', state: 'Maharashtra', city: 'Mumbai', status: 'Active', kyc: 'Verified', entity: 'Private Limited', parent: COMPANY, note: 'SMF with full profile, MFs and direct FRs under it',
  extra: { pan: 'AAACE1234F', gstin: '27AAACE1234F1Z5', registeredAddress: '12th Floor, Nariman Point, Mumbai', pin: '400021', contactEmail: 'apex.holdings@example.com', contactMobile: '9820000001', bank: { name: 'HDFC Bank', ifsc: 'HDFC0000060', accountNo: '50100012345678' }, agreementNo: 'AGR/SMF/2025/001', agreementDate: '2025-01-15', agreementValidTill: '2030-01-14', reportingManager: 'Meera Iyer', assignedTeam: 'West Zone' } }
const smfBare: Fr = { frId: 'FR-KA-80002', name: 'EC Southern Super Master (no MFs yet)', tier: 'Super Master', state: 'Karnataka', city: 'Bengaluru', status: 'Pending Approval', kyc: 'Pending', entity: 'Firm', parent: COMPANY, note: 'SMF awaiting approval, nothing under it, no profile' }
const mf1: Fr = { frId: 'FR-MH-80003', name: 'EC Western Master Franchise', tier: 'Master', state: 'Maharashtra', city: 'Pune', status: 'Active', kyc: 'Verified', entity: 'Partnership', parent: P(smf, 'SMF'), note: 'MF under SMF' }
const mfDirect: Fr = { frId: 'FR-GJ-80004', name: 'EC Gujarat Direct Master', tier: 'Master', state: 'Gujarat', city: 'Ahmedabad', status: 'Hold', kyc: 'In review', entity: 'Individual', parent: COMPANY, note: 'MF directly under the company, on hold', extra: { nocPending: true } }
const mfSusp: Fr = { frId: 'FR-UP-80005', name: 'EC Suspended Master', tier: 'Master', state: 'Uttar Pradesh', city: 'Lucknow', status: 'Suspended', kyc: 'Verified', entity: 'Firm', parent: P(smf, 'SMF'), note: 'Suspended MF whose FRs are still active' }

const FRS: Fr[] = [
  smf, smfBare, mf1, mfDirect, mfSusp,
  { frId: 'FR-MH-80101', name: 'EC Multi ATM Partners', tier: 'Franchise', state: 'Maharashtra', city: 'Pune', status: 'Active', kyc: 'Verified', entity: 'Partnership', parent: P(mf1, 'MF'), note: '6 ATMs in every stage (multi-row on the franchise list)',
    extra: { contactEmail: 'multi.atm@example.com', contactMobile: '9820000101', pan: 'AABFM1234K', bank: { name: 'Axis Bank', ifsc: 'UTIB0000123', accountNo: '918020012345678' }, agreementNo: 'AGR/FR/2025/101', agreementDate: '2025-03-01', agreementValidTill: '2028-02-28' } },
  { frId: 'FR-MH-80102', name: 'EC Direct SMF Franchise', tier: 'Franchise', state: 'Maharashtra', city: 'Nashik', status: 'Active', kyc: 'Verified', entity: 'Individual', parent: P(smf, 'SMF'), note: 'FR directly under an SMF (no MF)' },
  { frId: 'FR-DL-80103', name: 'EC Company Direct Franchise', tier: 'Franchise', state: 'Delhi', city: 'New Delhi', status: 'Active', kyc: 'Verified', entity: 'Private Limited', parent: COMPANY, note: 'FR directly under the company' },
  { frId: 'FR-RJ-80104', name: 'EC Team Leader Franchise', tier: 'Franchise', state: 'Rajasthan', city: 'Jaipur', status: 'Active', kyc: 'In review', entity: 'Individual', parent: { kind: 'Team Leader', id: TL.id, name: TL.name }, note: 'FR mapped to a Team Leader' },
  { frId: 'FR-TN-80105', name: 'EC Draft Franchise', tier: 'Franchise', state: 'Tamil Nadu', city: 'Chennai', status: 'Draft', kyc: 'Pending', entity: 'Individual', parent: P(mf1, 'MF'), atms: 0, note: 'Draft, no sites, no profile' },
  { frId: 'FR-WB-80106', name: 'EC Awaiting Approval', tier: 'Franchise', state: 'West Bengal', city: 'Kolkata', status: 'Pending Approval', kyc: 'Pending', entity: 'Firm', parent: P(mf1, 'MF'), atms: 0, note: 'Pending approval, KYC pending, no sites' },
  { frId: 'FR-MP-80107', name: 'EC Inactive Franchise', tier: 'Franchise', state: 'Madhya Pradesh', city: 'Indore', status: 'Inactive', kyc: 'Verified', entity: 'Individual', parent: P(mfSusp, 'MF'), note: 'Inactive with a non-operational site' },
  { frId: 'FR-GJ-80108', name: 'EC Hold + NOC Pending', tier: 'Franchise', state: 'Gujarat', city: 'Surat', status: 'Hold', kyc: 'In review', entity: 'Partnership', parent: P(mfDirect, 'MF'), note: 'On hold, NOC pending', extra: { nocPending: true } },
  { frId: 'FR-UP-80109', name: 'EC Suspended Franchise', tier: 'Franchise', state: 'Uttar Pradesh', city: 'Kanpur', status: 'Suspended', kyc: 'Verified', entity: 'Individual', parent: P(mfSusp, 'MF'), note: 'Suspended, live ATM with settlement stopped' },
  { frId: 'FR-TS-80110', name: 'EC Exited Franchise', tier: 'Franchise', state: 'Telangana', city: 'Hyderabad', status: 'Exited', kyc: 'Verified', entity: 'Firm', parent: P(mf1, 'MF'), atms: 0, note: 'Exited, its site was transferred to FR-TS-80111',
    extra: { statusHistory: [{ at: ago(20), from: 'Active', to: 'Exited', by: 'Paras Dubey', reason: 'Closing business (edge seed)' }] } },
  { frId: 'FR-TS-80111', name: 'EC Transfer Receiver', tier: 'Franchise', state: 'Telangana', city: 'Hyderabad', status: 'Active', kyc: 'Verified', entity: 'Individual', parent: P(mf1, 'MF'), note: 'Received a site from the exited franchise',
    extra: { mappingHistory: [{ id: 'MAP-EC-1', from: P(smfBare, 'SMF'), to: P(mf1, 'MF'), at: ago(60), by: 'Rohit Verma', approvedBy: 'Paras Dubey', reason: 'Territory realignment (edge seed)' }] } },
  { frId: 'FR-KA-80112', name: `EC ${'Very Long Franchise Name '.repeat(4).trim()} & Sons (Regd.)`, tier: 'Franchise', state: 'Karnataka', city: 'Mysuru', status: 'Active', kyc: 'Verified', entity: 'Firm', parent: P(mf1, 'MF'), note: 'Very long name with & ( ) .' },
  { frId: 'FR-UP-80113', name: "EC श्री गणेश ATM Seva Kendra — O'Brien's", tier: 'Franchise', state: 'Uttar Pradesh', city: 'Varanasi', status: 'Active', kyc: 'Verified', entity: 'Individual', parent: P(mfSusp, 'MF'), note: 'Hindi script, apostrophes, em dash' },
  { frId: 'FR-DL-80114', name: 'EC Duplicate Name Traders', tier: 'Franchise', state: 'Delhi', city: 'Dwarka', status: 'Active', kyc: 'Verified', entity: 'Individual', parent: COMPANY, note: 'Same name as FR-RJ-80115 (different city)' },
  { frId: 'FR-RJ-80115', name: 'EC Duplicate Name Traders', tier: 'Franchise', state: 'Rajasthan', city: 'Udaipur', status: 'Active', kyc: 'Pending', entity: 'Individual', parent: COMPANY, note: 'Same name as FR-DL-80114' },
  { frId: 'FR-MH-80116', name: 'EC Agreement Expired', tier: 'Franchise', state: 'Maharashtra', city: 'Nagpur', status: 'Active', kyc: 'Verified', entity: 'Individual', parent: P(mf1, 'MF'), note: 'Agreement validity in the past', extra: { agreementNo: 'AGR/FR/2021/116', agreementDate: '2021-04-01', agreementValidTill: day(30) } },
  { frId: 'FR-MH-80117', name: 'EC Agreement Expiring Soon', tier: 'Franchise', state: 'Maharashtra', city: 'Thane', status: 'Active', kyc: 'Verified', entity: 'Individual', parent: P(mf1, 'MF'), note: 'Agreement ends in 10 days', extra: { agreementNo: 'AGR/FR/2023/117', agreementDate: '2023-06-01', agreementValidTill: day(-10) } },
  { frId: 'FR-GJ-80118', name: 'EC ATM Count Mismatch', tier: 'Franchise', state: 'Gujarat', city: 'Vadodara', status: 'Active', kyc: 'Verified', entity: 'Individual', parent: P(mfDirect, 'MF'), atms: 5, note: 'Says 5 ATMs, only 2 site records' },
  { frId: 'FR-DL-80119', name: 'EC Minimal', tier: 'Franchise', state: 'Delhi', city: 'Rohini', status: 'Active', kyc: 'Pending', entity: 'Individual', parent: COMPANY, note: 'Only required fields (no contact, bank, agreement, dossier)' },
  { frId: 'FR-MP-80120', name: 'EC Full Dossier Franchise', tier: 'Franchise', state: 'Madhya Pradesh', city: 'Bhopal', status: 'Active', kyc: 'Verified', entity: 'Private Limited', parent: P(mfSusp, 'MF'), note: 'Every dossier text field filled',
    extra: {
      contactEmail: 'full.dossier@example.com', contactMobile: '9820000120', pan: 'AAACF1234Q', gstin: '23AAACF1234Q1Z2', registeredAddress: 'Plot 7, MP Nagar Zone 1, Bhopal', pin: '462011', bank: { name: 'State Bank of India', ifsc: 'SBIN0001308', accountNo: '30012345678' },
      dossier: { siteName: 'Bhopal MP Nagar', district: 'Bhopal', pinCode: '462011', landmark: 'Near DB Mall', rbiCategory: 'Metro', siteAddress: 'Shop 4, Zone 1, MP Nagar', latitude: '23.2332', longitude: '77.4343', siteType: 'Full Shop', tisType: 'Standard', projectType: 'WLA', businessType: 'ATM', plan: 'Gold', existingAtmId: '', nameOnCheque: 'EC Full Dossier Franchise', alternateNumber: '9820000121', branchName: 'MP Nagar', shopStatus: 'Owned', totalArea: '220', offeredArea: '80', carpetArea: '70', depth: '12', width: '8', height: '10', totalFrontage: '14', frontageOffered: '8', signageWidth: '8', signageHeight: '3', lSignage: 'Yes', vsat: 'Yes', acOdu: 'Yes', shutter: 'Yes', powerAvailable: 'Yes', powerHours: '24', craCoverage: 'Yes', craAgency: 'CMS Info Systems', proposedBranch: 'MP Nagar', branchManager: 'R. Sharma', branchManagerNumber: '9820000122', solIfsc: 'SBIN0001308', branchDistance: '0.8 km', siteState: 'Madhya Pradesh', siteCity: 'Bhopal', circle: 'Central', corrAddress: 'Plot 7, MP Nagar', corrLandmark: 'DB Mall', corrDistrict: 'Bhopal', corrState: 'Madhya Pradesh', corrPin: '462011', shopOwnerName: 'K. Verma', shopOwnerNumber: '9820000123', meterType: 'Commercial', permanentMeter: 'Yes', meterDetail: 'MTR-77881', sourcedBy: 'SSE Arun', siteNumber: 'SITE-MP-9201', siteSourcedBy: 'Field team', sourcingCode: 'SRC-120', dexterErpUserId: 'DXT-MP-FR0120' },
    } },
]

// ───────────────────────── Sites ─────────────────────────
type StepPlan = Partial<Record<string, StepStatus>> | 'all' | 'none' | number
type SiteCase = {
  siteId: string; atmId: string; frId: string; note: string; steps: StepPlan; siteType?: string; machineType?: string; modelNo?: string; operational?: boolean; monthlyTxns?: number; investment?: number
  legal?: 'all' | 'none' | 'rejected' | 'reupload' | 'mixed'; account?: 'approved' | 'pending' | 'rejected' | 'stopped' | 'none' | 'changed'; settlementRequest?: boolean; payout?: 'mapped' | 'pending' | 'request'
  engineer?: 'yes' | 'no' | 'changed'; tis?: 'verified' | 'pending' | 'rejected' | 'none'; city?: string | null; address?: string; pin?: string; franchiseHistory?: boolean; atmChanged?: boolean
  project?: { lifecycle?: 'closed' | 'archived'; overdue?: boolean; loi?: string; start?: boolean; exec?: 'none' | 'yes' | 'changed'; category?: string }
}
const S = (n: number, sc: string) => `SITE-${sc}-${9000 + n}`
const A = (n: number, sc: string) => `DX${sc}9${String(n).padStart(4, '0')}`
const SITES: SiteCase[] = [
  // FR-MH-80101: one franchise, six ATMs in different stages
  { siteId: S(1, 'MH'), atmId: A(1, 'MH'), frId: 'FR-MH-80101', note: 'All 11 steps done, live, high volume', steps: 'all', operational: true, monthlyTxns: 9850, legal: 'all', account: 'approved', payout: 'mapped', engineer: 'yes', tis: 'verified', siteType: 'FFM', machineType: 'NCR', modelNo: 'NCR-6622-EC1', project: { start: true, exec: 'yes', loi: 'LOI/MH/2025/EC01', category: 'Metro' } },
  { siteId: S(2, 'MH'), atmId: A(2, 'MH'), frId: 'FR-MH-80101', note: 'Nothing started (fresh site, pipeline project)', steps: 'none', legal: 'none', account: 'none', payout: 'pending', engineer: 'no', tis: 'none', siteType: 'SF', machineType: 'Perto', project: { exec: 'none', loi: '' } },
  { siteId: S(3, 'MH'), atmId: A(3, 'MH'), frId: 'FR-MH-80101', note: 'Half way, a step On Hold, legal rejected (blocked)', steps: { onboarding: 'Completed', projectMapping: 'Completed', tis: 'Completed', siteSetup: 'On Hold', assetsDelivery: 'Pending' }, legal: 'rejected', account: 'pending', payout: 'request', engineer: 'no', tis: 'verified', siteType: 'CRA', machineType: 'CRM', project: { start: true, exec: 'yes', overdue: true, category: 'Urban' } },
  { siteId: S(4, 'MH'), atmId: A(4, 'MH'), frId: 'FR-MH-80101', note: 'Email submitted step, legal re-upload, TIS rejected', steps: { onboarding: 'Completed', projectMapping: 'Completed', tis: 'Email Submitted' }, legal: 'reupload', account: 'rejected', payout: 'pending', engineer: 'no', tis: 'rejected', siteType: 'BM', machineType: 'Hyosung', project: { start: true, exec: 'changed', category: 'Semi-Urban' } },
  { siteId: S(5, 'MH'), atmId: A(5, 'MH'), frId: 'FR-MH-80101', note: 'Everything done except the final step (Incomplete)', steps: 10, operational: true, monthlyTxns: 1200, legal: 'all', account: 'approved', payout: 'mapped', engineer: 'changed', tis: 'verified', siteType: 'FFM', machineType: 'NCR', project: { start: true, exec: 'yes', category: 'Rural' } },
  { siteId: S(6, 'MH'), atmId: A(6, 'MH'), frId: 'FR-MH-80101', note: 'Project closed (site dropped)', steps: 3, legal: 'mixed', account: 'pending', payout: 'pending', engineer: 'no', tis: 'pending', siteType: 'SF', machineType: 'Perto', project: { lifecycle: 'closed', start: true, exec: 'yes' } },
  // other franchises
  { siteId: S(7, 'MH'), atmId: A(7, 'MH'), frId: 'FR-MH-80102', note: 'Archived project', steps: 2, legal: 'none', account: 'none', payout: 'pending', engineer: 'no', tis: 'pending', project: { lifecycle: 'archived', exec: 'none' } },
  { siteId: S(8, 'DL'), atmId: A(8, 'DL'), frId: 'FR-DL-80103', note: 'Live but settlement Stopped + pending settlement change', steps: 'all', operational: true, monthlyTxns: 3100, legal: 'all', account: 'stopped', settlementRequest: true, payout: 'mapped', engineer: 'yes', tis: 'verified', project: { start: true, exec: 'yes', category: 'Metro' } },
  { siteId: S(9, 'RJ'), atmId: A(9, 'RJ'), frId: 'FR-RJ-80104', note: 'Bank account changed (history) and ATM ID re-mapped', steps: 6, legal: 'mixed', account: 'changed', payout: 'mapped', engineer: 'yes', tis: 'verified', atmChanged: true, project: { start: true, exec: 'yes' } },
  { siteId: S(10, 'MP'), atmId: A(10, 'MP'), frId: 'FR-MP-80107', note: 'Inactive franchise, non-operational site, zero investment', steps: 4, operational: false, investment: 0, legal: 'mixed', account: 'pending', payout: 'pending', engineer: 'no', tis: 'pending', project: { start: true, overdue: true, exec: 'yes' } },
  { siteId: S(11, 'GJ'), atmId: A(11, 'GJ'), frId: 'FR-GJ-80108', note: 'Franchise on hold, site steps On Hold', steps: { onboarding: 'Completed', projectMapping: 'On Hold' }, legal: 'none', account: 'none', payout: 'pending', engineer: 'no', tis: 'none', project: { exec: 'yes' } },
  { siteId: S(12, 'UP'), atmId: A(12, 'UP'), frId: 'FR-UP-80109', note: 'Suspended franchise, live ATM, settlement Stopped', steps: 'all', operational: true, monthlyTxns: 450, legal: 'all', account: 'stopped', payout: 'mapped', engineer: 'yes', tis: 'verified', project: { start: true, exec: 'yes' } },
  { siteId: S(13, 'TS'), atmId: A(13, 'TS'), frId: 'FR-TS-80111', note: 'Transferred from the exited franchise (franchise history)', steps: 'all', operational: true, monthlyTxns: 2200, legal: 'all', account: 'approved', payout: 'mapped', engineer: 'yes', tis: 'verified', franchiseHistory: true, project: { start: true, exec: 'yes' } },
  { siteId: S(14, 'KA'), atmId: A(14, 'KA'), frId: 'FR-KA-80112', note: 'Very long address, no city (older record), 9-digit-ish values', steps: 5, legal: 'mixed', account: 'pending', payout: 'pending', engineer: 'no', tis: 'pending', city: null, investment: 99_999_999, address: `Shop No. 1/2A, ${'Ground Floor, Near Old Bus Stand, Opposite Government Hospital, '.repeat(3)}Mysuru`, project: { start: true, exec: 'yes' } },
  { siteId: S(15, 'UP'), atmId: '12345678', frId: 'FR-UP-80113', note: 'All-digit ATM ID, Hindi franchise name', steps: 7, legal: 'mixed', account: 'approved', payout: 'mapped', engineer: 'yes', tis: 'verified', project: { start: true, exec: 'yes' } },
  { siteId: S(16, 'DL'), atmId: A(16, 'DL'), frId: 'FR-DL-80114', note: 'Duplicate-name franchise (Delhi)', steps: 8, legal: 'all', account: 'approved', payout: 'mapped', engineer: 'yes', tis: 'verified', project: { start: true, exec: 'yes' } },
  { siteId: S(17, 'RJ'), atmId: A(17, 'RJ'), frId: 'FR-RJ-80115', note: 'Duplicate-name franchise (Rajasthan)', steps: 1, legal: 'none', account: 'none', payout: 'pending', engineer: 'no', tis: 'none', project: { exec: 'none' } },
  { siteId: S(18, 'MH'), atmId: A(18, 'MH'), frId: 'FR-MH-80116', note: 'Operational flag on but 1st transaction step not done (inconsistent)', steps: 5, operational: true, monthlyTxns: 0, legal: 'mixed', account: 'pending', payout: 'pending', engineer: 'no', tis: 'verified', project: { start: true, exec: 'yes' } },
  { siteId: S(19, 'MH'), atmId: A(19, 'MH'), frId: 'FR-MH-80117', note: 'Live with zero transactions this month', steps: 'all', operational: true, monthlyTxns: 0, legal: 'all', account: 'approved', payout: 'mapped', engineer: 'yes', tis: 'verified', project: { start: true, exec: 'yes' } },
  { siteId: S(20, 'GJ'), atmId: A(20, 'GJ'), frId: 'FR-GJ-80118', note: 'Count mismatch franchise, site 1 of 2', steps: 3, legal: 'none', account: 'none', payout: 'pending', engineer: 'no', tis: 'pending', project: { exec: 'yes' } },
  { siteId: S(21, 'GJ'), atmId: A(21, 'GJ'), frId: 'FR-GJ-80118', note: 'Count mismatch franchise, site 2 of 2', steps: 9, legal: 'all', account: 'approved', payout: 'mapped', engineer: 'yes', tis: 'verified', project: { start: true, exec: 'yes' } },
  { siteId: S(22, 'MP'), atmId: A(22, 'MP'), frId: 'FR-MP-80120', note: 'Site Number from the full dossier', steps: 4, legal: 'mixed', account: 'pending', payout: 'request', engineer: 'no', tis: 'pending', pin: '462011', project: { start: true, exec: 'yes' } },
]

const STEP_ORDER = COMPLETION_STEPS.map((s) => s.key)
function stepsOf(plan: StepPlan) {
  const done = plan === 'all' ? STEP_ORDER.length : plan === 'none' ? 0 : typeof plan === 'number' ? plan : -1
  const out: Record<string, { status: StepStatus; assignedTo: string; since: Date; remark?: string; updatedAt?: Date; updatedBy?: string }> = {}
  STEP_ORDER.forEach((k, i) => {
    let status: StepStatus = 'Not Started'
    if (done >= 0) status = i < done ? 'Completed' : i === done ? 'Pending' : 'Not Started'
    else status = (plan as Record<string, StepStatus>)[k] ?? 'Not Started'
    out[k] = { status, assignedTo: ['Rohit Verma', 'Arjun Sethi', 'Priya Nair', 'Kavita Rao', 'Manoj Kumar'][i % 5]!, since: ago(40 - i), ...(status === 'On Hold' ? { remark: 'Waiting for landlord NOC (edge seed)' } : {}), ...(status === 'Completed' ? { updatedAt: ago(30 - i), updatedBy: 'Rohit Verma' } : {}) }
  })
  return out
}
const LEGAL_KEYS = ['LOI', 'Affidavit', 'Agreement', 'KYC', 'PVC'] as const
function legalOf(kind: SiteCase['legal'] = 'none') {
  const done = { upload: 'Uploaded', verification: 'Verified', final: 'Complete', uploadedBy: 'Kavita Rao', verifiedBy: 'Kavita Rao', updatedAt: ago(15) }
  const none = { upload: 'Pending', verification: 'Pending', final: 'Pending' }
  return Object.fromEntries(LEGAL_KEYS.map((k, i) => [k,
    kind === 'all' ? done
      : kind === 'rejected' ? (k === 'Agreement' ? { upload: 'Uploaded', verification: 'Rejected', final: 'Pending', remark: 'Signature missing on page 3', uploadedBy: 'Kavita Rao', updatedAt: ago(5) } : done)
      : kind === 'reupload' ? (k === 'KYC' ? { upload: 'Uploaded', verification: 'Re-upload Required', final: 'Pending', remark: 'Blurred PAN copy', uploadedBy: 'Kavita Rao', updatedAt: ago(3) } : i < 2 ? done : none)
      : kind === 'mixed' ? [done, { upload: 'Uploaded', verification: 'Pending', final: 'Pending', uploadedBy: 'Kavita Rao', updatedAt: ago(2) }, none][i % 3]
      : none]))
}

async function main() {
  await connectDb(env.MONGO_URI)
  const where = `${mongoose.connection.host}:${mongoose.connection.port}/${mongoose.connection.name}`
  const frIds = FRS.map((f) => f.frId)
  const siteIds = SITES.map((s) => s.siteId)
  // Remove the previous edge set (marker only).
  const removed = {
    franchises: (await Franchise.deleteMany({ createdBy: MARK })).deletedCount,
    sites: (await Site.deleteMany({ createdBy: MARK })).deletedCount,
    projects: (await BizProject.deleteMany({ createdBy: MARK })).deletedCount,
  }
  console.log(`[${where}] removed previous edge set:`, removed)
  if (process.argv.includes('--remove')) return

  // Refuse to overwrite real records that happen to use one of these ids.
  const clash = [
    ...(await Franchise.find({ frId: { $in: frIds } }, { frId: 1 }).lean()).map((f) => f.frId),
    ...(await Site.find({ $or: [{ siteId: { $in: siteIds } }, { atmId: { $in: SITES.map((s) => s.atmId) } }] }, { siteId: 1 }).lean()).map((s) => s.siteId),
  ]
  if (clash.length) throw new Error(`These ids already exist outside the edge set: ${clash.join(', ')}`)

  const siteCount = (frId: string) => SITES.filter((s) => s.frId === frId).length
  await Franchise.insertMany(FRS.map((f, i) => ({
    frId: f.frId, name: f.name, tier: f.tier, code: `${TIER_CODE[f.tier]}-EC${String(i + 1).padStart(3, '0')}`, partnerCode: `PC-EC-${String(i + 1).padStart(3, '0')}`, state: f.state, city: f.city,
    atms: f.atms ?? siteCount(f.frId), kyc: f.kyc, status: f.status, owner: 'Edge Seed', entity: f.entity, parent: f.parent, nocPending: false,
    dossier: { dexterErpUserId: `DXT-EC-${String(i + 1).padStart(4, '0')}` }, mappingHistory: [], entityHistory: [], statusHistory: [],
    ...f.extra, createdBy: MARK, createdAt: ago(200 - i * 5), updatedAt: ago(10 - (i % 10)),
  })), { timestamps: false } as never)

  const eng = ENGINEERS[0]!, eng2 = ENGINEERS[1]!, mgr = MANAGERS[0]!
  const fr = new Map(FRS.map((f) => [f.frId, f]))
  const acct = (holder: string, bank = 'HDFC Bank', ifsc = 'HDFC0001234', no = '50100099990001') => ({ type: 'WLA', bank, holder, accountNo: no, ifsc, branch: 'Main', mappedOn: day(90), mappedBy: 'Sanjay Gupta' })
  await Site.insertMany(SITES.map((c, i) => {
    const f = fr.get(c.frId)!
    const steps = stepsOf(c.steps)
    const a = c.account ?? 'none'
    return {
      siteId: c.siteId, atmId: c.atmId, atmMappedAt: c.atmChanged ? ago(4) : ago(120), atmMappedBy: c.atmChanged ? 'Rohit Verma' : 'System',
      projectId: `PRJ-EC-${String(i + 1).padStart(4, '0')}`, frId: c.frId, projectType: 'WLA', plan: ['Silver', 'Gold', 'Platinum'][i % 3], siteType: c.siteType ?? ['FFM', 'SF', 'CRA', 'BM'][i % 4], machineType: c.machineType ?? ['NCR', 'Perto', 'CRM'][i % 3],
      ...(c.modelNo ? { modelNo: c.modelNo } : {}),
      location: `${c.note.split(' ').slice(0, 3).join(' ')} · ${f.city}`, address: c.address ?? `Shop ${i + 1}, Main Road, ${f.city}`, state: f.state, district: f.city, ...(c.city === null ? {} : { city: c.city ?? f.city }), pin: c.pin ?? String(400001 + i),
      investment: c.investment ?? 500000 + i * 25000, operational: c.operational ?? steps.firstTxn!.status === 'Completed', monthlyTxns: c.monthlyTxns ?? 0,
      ...(a === 'none' ? {} : { account: { ...acct(f.name), approval: a === 'approved' || a === 'stopped' || a === 'changed' ? 'Approved' : a === 'rejected' ? 'Rejected' : 'Pending', settlement: a === 'stopped' ? 'Stopped' : a === 'approved' || a === 'changed' ? 'Active' : 'Pending', decidedBy: a === 'pending' ? undefined : 'Priya Nair' } }),
      accountHistory: a === 'changed' ? [{ ...acct(f.name, 'ICICI Bank', 'ICIC0000456', '000401234567'), approval: 'Approved', settlement: 'Active', replacedOn: ago(25), replacedBy: 'Priya Nair' }] : [],
      ...(c.settlementRequest ? { settlementRequest: { to: 'Active', reason: 'Dispute resolved, restart settlement (edge seed)', requestedBy: 'USR-004', requestedByName: 'Priya Nair', requestedAt: ago(1) } } : {}),
      settlementHistory: a === 'stopped' ? [{ from: 'Active', to: 'Stopped', reason: 'Charge-back dispute (edge seed)', requestedBy: 'USR-004', requestedByName: 'Priya Nair', requestedAt: ago(12), decision: 'Approved', decidedBy: 'USR-001', decidedByName: 'Paras Dubey', decidedAt: ago(11) }] : [],
      payout: c.payout === 'mapped' ? { bank: 'HDFC Bank', accountNo: '50100099990002', ifsc: 'HDFC0001234', status: 'Mapped', approvedBy: 'Priya Nair', approvedAt: ago(60) } : { bank: '', accountNo: '', ifsc: '', status: 'Pending' },
      ...(c.payout === 'request' ? { payoutRequest: { bank: 'Kotak Mahindra Bank', accountNo: '7711223344', ifsc: 'KKBK0000811', status: 'Pending', requestedBy: 'USR-008', requestedByName: 'Sanjay Gupta', requestedAt: ago(2) } } : {}),
      payoutHistory: [],
      ...(c.engineer === 'yes' || c.engineer === 'changed' ? { engineer: { engineerId: eng.id, name: eng.name, mobile: eng.mobile, type: 'ATM', assignedOn: day(50), assignedBy: 'Manoj Kumar' } } : {}),
      engineerHistory: c.engineer === 'changed' ? [{ engineerId: eng2.id, name: eng2.name, mobile: eng2.mobile, type: 'ATM', assignedOn: day(200), assignedBy: 'Manoj Kumar', removedOn: ago(50), removedBy: 'Manoj Kumar' }] : [],
      manager: { managerId: mgr.id, name: mgr.name, empCode: mgr.empCode ?? '', mobile: mgr.mobile, email: mgr.email, department: mgr.department ?? '', reportingManager: mgr.reportingManager ?? '', mappedOn: day(150) },
      managerHistory: [],
      franchiseHistory: c.franchiseHistory ? [{ from: 'FR-TS-80110', to: c.frId, at: ago(20), by: 'Paras Dubey', reason: 'Previous franchise exited (edge seed)' }] : [],
      ...(c.tis && c.tis !== 'none' ? { tis: { createdBy: 'Hitachi', responsible: f.name, createdOn: day(100), photos: c.tis === 'rejected' ? 1 : 6, verification: c.tis === 'verified' ? 'Verified' : c.tis === 'rejected' ? 'Rejected' : 'Pending', ...(c.tis === 'verified' ? { verifiedBy: 'Rohit Verma' } : {}), ...(c.tis === 'rejected' ? { remarks: 'Photos do not show the shutter (edge seed)' } : {}) } } : {}),
      steps, legal: legalOf(c.legal), installation: steps.siteSetup!.status,
      createdBy: MARK, createdAt: ago(180 - i * 4), updatedAt: ago(i % 9),
    }
  }), { timestamps: false } as never)

  await BizProject.insertMany(SITES.map((c, i) => {
    const p = c.project ?? {}
    const created = ago(170 - i * 4)
    return {
      projectId: `PRJ-EC-${String(i + 1).padStart(4, '0')}`, siteId: c.siteId, loiNumber: p.loi ?? (p.start ? `LOI/EC/2026/${String(i + 1).padStart(4, '0')}` : ''), siteName: c.note.slice(0, 60), siteCategory: p.category ?? '',
      siteOwner: p.exec === 'none' ? '' : ['Ramesh Kumar', 'Sunita Devi', 'Mahesh Patel'][i % 3], executive: p.exec === 'none' ? 'Unassigned' : 'Arjun Sethi', ...(p.exec === 'none' ? {} : { executiveId: 'EMP-010' }),
      createdBy: MARK, ...(p.start ? { startDate: new Date(created.getTime() + 7 * D).toISOString().slice(0, 10) } : {}), targetDate: p.overdue ? day(15) : day(-(60 + i * 5)),
      ...(p.lifecycle ? { closure: { status: p.lifecycle === 'closed' ? 'Closed' : 'Archived', at: ago(8), by: 'Paras Dubey', reason: p.lifecycle === 'closed' ? 'Site dropped: landlord withdrew consent (edge seed)' : 'Archived after closure review (edge seed)' } } : {}),
      ownership: p.exec === 'changed' ? [{ at: ago(30), by: 'Rohit Verma', field: 'Project Executive', from: 'Rohit Verma', to: 'Arjun Sethi', reason: 'Workload balancing (edge seed)' }] : [],
      updatedBy: 'Rohit Verma', createdAt: created, updatedAt: ago(i % 7),
    }
  }), { timestamps: false } as never)

  // Audit entries (varied people, IPs and devices) so the Audit trail PDF has real rows; one failed action too.
  const UA = {
    win: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    androidWv: 'Mozilla/5.0 (Linux; Android 13; SM-M346B; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0 Mobile Safari/537.36',
    iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  }
  const actors = [
    { userId: 'USR-006', name: 'Rohit Verma', role: 'Project Head', ip: '14.140.53.206', ua: UA.win },
    { userId: 'USR-005', name: 'Kavita Rao', role: 'Legal Team', ip: '122.184.87.58', ua: UA.mac },
    { userId: 'USR-004', name: 'Priya Nair', role: 'Finance Team', ip: '103.21.58.12', ua: UA.win },
    { userId: 'USR-009', name: 'Ranjeet Pal', role: 'Franchisee', ip: '157.48.10.77', ua: UA.androidWv },
    { userId: 'USR-002', name: 'Meera Iyer', role: 'Admin', ip: '49.36.112.5', ua: UA.iphone },
  ]
  const logs: Record<string, unknown>[] = []
  SITES.forEach((c, i) => {
    const steps = stepsOf(c.steps)
    const flow = ['Site created', 'Project mapping saved', 'TIS uploaded', 'Legal Agreement uploaded', 'Account mapping changed', 'Engineer assigned', 'First transaction confirmed']
    const n = Object.values(steps).filter((s) => s.status === 'Completed').length
    for (let k = 0; k < Math.min(flow.length, 1 + Math.ceil(n / 2)); k++) {
      const a = actors[(i + k) % actors.length]!
      logs.push({ at: ago(150 - i * 4 - k * 9), category: 'data', actor: { userId: a.userId, name: a.name, role: a.role }, ip: a.ip, userAgent: a.ua, requestId: MARK, outcome: 'success', entity: 'Site', ref: c.siteId, action: flow[k], detail: `${c.note} (edge seed)` })
    }
    if (c.legal === 'rejected' || c.legal === 'reupload') logs.push({ at: ago(4), category: 'data', actor: { userId: 'USR-005', name: 'Kavita Rao', role: 'Legal Team' }, ip: '122.184.87.58', userAgent: UA.mac, requestId: MARK, outcome: 'success', entity: 'Site', ref: c.siteId, action: c.legal === 'rejected' ? 'Legal Agreement rejected' : 'Legal KYC re-upload requested', detail: 'Edge seed' })
    if (i === 2) logs.push({ at: ago(3), category: 'data', actor: { userId: 'USR-009', name: 'Ranjeet Pal', role: 'Franchisee' }, ip: '157.48.10.77', userAgent: UA.androidWv, requestId: MARK, outcome: 'failure', entity: 'Site', ref: c.siteId, action: 'Site details update refused', detail: 'Franchisee has no edit right (edge seed)' })
  })
  FRS.forEach((f, i) => logs.push({ at: ago(200 - i * 5), category: 'data', actor: { userId: 'USR-006', name: 'Rohit Verma', role: 'Project Head' }, ip: '14.140.53.206', userAgent: UA.win, requestId: MARK, outcome: 'success', entity: 'Franchise', ref: f.frId, action: 'Franchise created', detail: `${f.note} (edge seed)` }))
  const hadAudit = await AuditLog.exists({ requestId: MARK })
  if (!hadAudit) await AuditLog.insertMany(logs)

  console.log(`[${where}] edge set created: ${FRS.length} franchises, ${SITES.length} sites, ${SITES.length} projects, ${hadAudit ? 'audit entries kept from the first run' : `${logs.length} audit entries`}`)
  console.table(FRS.map((f) => ({ frId: f.frId, tier: f.tier, status: f.status, kyc: f.kyc, sites: siteCount(f.frId), case: f.note })))
  console.table(SITES.map((s) => ({ siteId: s.siteId, atmId: s.atmId, frId: s.frId, case: s.note })))
}

try {
  await main()
} finally {
  await disconnectDb()
}
