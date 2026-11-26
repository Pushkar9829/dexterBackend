// Deterministic Payout Management demo data built from the seeded sites / franchises (frontend data/payout.ts seeds).
import { bumpCounter } from '../../db/counter.js'
import { buildNeftCsv } from '../../providers/bankpayout.js'
import { TEAM_LEADERS } from '../../seed/frontendData.js'
import { Franchise } from '../franchises/model.js'
import { Site } from '../sites/model.js'
import { BeneficiaryAccount, TlRule } from './accounts/model.js'
import { BmExpense, BmPayout, BmSite, EXPENSE_HEADS, SiteCategory, type ExpenseHead } from './business/model.js'
import { fyOf, parentsResolver, sumP } from './common.js'
import { PayoutBatch, PayoutLine, type PayoutLineDoc } from './monthly/model.js'
import { ZERO_DED, calcFranchise, type Deductions, type TxnData } from './plans/calc.js'
import { PayoutPlan, type PlanDoc, type TxnSlab } from './plans/model.js'
import { PayoutRules } from './rules/index.js'

export function rng(seed: number) {
  let s = seed
  return () => {
    s = (s * 9301 + 49297) % 233280
    return s / 233280
  }
}
const SEED_AT = new Date('2026-11-04T10:00:00.000Z')
const sys = { at: SEED_AT, by: 'SYSTEM', byName: 'System (seed)' }
export const fakePan = (r: () => number) => `${'ABCDEFGHJK'[Math.floor(r() * 10)]}${'PQRSTUVWXY'[Math.floor(r() * 10)]}GPS${String(1000 + Math.floor(r() * 8999))}${'ABCDEFGH'[Math.floor(r() * 8)]}`
const BANKS: [string, string][] = [['HDFC Bank', 'HDFC'], ['ICICI Bank', 'ICIC'], ['Axis Bank', 'UTIB'], ['State Bank of India', 'SBIN'], ['Kotak Mahindra Bank', 'KKBK'], ['Bank of Baroda', 'BARB'], ['Punjab National Bank', 'PUNB'], ['Yes Bank', 'YESB']]

const XLSX_SLABS: [number, number | null, number][] = [[1, 500, 0], [501, 700, 0], [701, 1000, 2], [1001, 1500, 5], [1501, 1800, 6], [1801, 2000, 8], [2001, 2500, 9], [2501, 3000, 10], [3001, 3500, 11], [3501, 4000, 11], [4001, null, 11]]
const slabs = (): TxnSlab[] => XLSX_SLABS.map(([from, to, c]) => ({ from, to, fr: { cash: c * 100, nonCash: 50 }, mf: { cash: c * 100, nonCash: 50 }, tl: { cash: c * 100, nonCash: 50 } }))
function plan(code: string, name: string, status: PlanDoc['status'], model: 'ATM' | 'CRM', initial: number, refund: number, upfront: number, from: string, to: string | null): Partial<PlanDoc> {
  return {
    code, version: 1, name, vertical: 'Franchise Model', siteCategory: model === 'CRM' ? 'WLA CRM' : 'WLA ATM', planType: 'Upfront Fee Model', modelType: model, applicableFor: 'Both',
    eligibility: 'Plan लागू होने के लिए आवेदक को WLA ATM नेटवर्क में पंजीकृत होना आवश्यक है और न्यूनतम व्यापार मानदंडों को पूरा करना होगा।',
    investment: { initial: initial * 100, refundableDeposit: refund * 100, upfrontFee: upfront * 100, gstRate: 18 }, planCategory: 'Slab Wise Per TXN', txnSlabs: slabs(),
    depositSlabs: [{ from: 1, to: 10000, fr: 1300, mf: 100, tl: 50 }, { from: 10001, to: 20000, fr: 1500, mf: 100, tl: 50 }, { from: 20001, to: null, fr: 1500, mf: 100, tl: 50 }],
    incentives: [
      { name: 'MF Site Incentive', type: 'One-Time', applicableTo: 'MF', basis: 'Per Site', txnType: 'Both', threshold: null, amount: 100000, frequency: 'One-Time' },
      { name: 'MF Transaction Incentive', type: 'Per Transaction', applicableTo: 'MF', basis: 'Per Transaction', txnType: 'Both', threshold: null, amount: 100, frequency: 'Monthly' },
      { name: 'Franchisee Achievement Incentive', type: 'Threshold-Based', applicableTo: 'Franchisee', basis: 'Successful Cash TXN', txnType: 'Cash', threshold: 1800, amount: 200000, frequency: 'Monthly' },
    ],
    gstApplicable: true,
    rentalMg: [
      { kind: 'Rental', from: 0, to: 1800, amount: 500000, applicableTo: 'Franchisee' }, { kind: 'Rental', from: 1801, to: 2100, amount: 300000, applicableTo: 'Franchisee' }, { kind: 'Rental Waiver', from: 2101, to: null, amount: 0, applicableTo: 'Franchisee' },
      { kind: 'MG', from: 0, to: 1800, amount: 650000, applicableTo: 'Franchisee' }, { kind: 'MG', from: 1801, to: 2100, amount: 450000, applicableTo: 'Franchisee' }, { kind: 'MG Waiver', from: 2101, to: null, amount: 0, applicableTo: 'Franchisee' },
    ],
    guaranteeType: 'Rental / MG Slab Based', noFixedMonthlyGuarantee: false, fixedFee: 0, tdsPct: 2, effectiveFrom: from, effectiveTo: to, status, wasActive: status !== 'Draft',
    createdBy: 'USR-005', createdByName: 'Priya Nair', approvedBy: status !== 'Draft' ? 'USR-001' : undefined, approvedByName: status !== 'Draft' ? 'Paras Dubey' : undefined,
    history: [{ ...sys, action: 'Plan created (seed)' }],
  }
}

export async function seedPayout(): Promise<Record<string, number>> {
  if (await PayoutPlan.exists({})) return {}
  await PayoutRules.updateOne({ _id: 'default' }, { $setOnInsert: { tdsRates: [0, 1, 2, 5, 10, 18], updatedAt: SEED_AT, updatedBy: 'System', history: [] } }, { upsert: true })
  // categories
  const cats = [
    { code: 'FRC-01', vertical: 'Franchise Model', name: 'WLA ATM', description: 'Franchise WLA ATM site', expenseRules: [], effectiveFrom: '2026-04-01', status: 'Active', createdBy: 'System' },
    { code: 'FRC-02', vertical: 'Franchise Model', name: 'WLA CRM', description: 'Franchise cash recycler site', expenseRules: [], effectiveFrom: '2026-04-01', status: 'Active', createdBy: 'System' },
    { code: 'BMC-01', vertical: 'Business Model', name: 'BM Urban Site', businessModel: 'Owned & Operated', description: 'Urban BM ATM sites', applicablePayout: true, expenseRules: [...EXPENSE_HEADS], partnerShareRule: 'As per agreement', effectiveFrom: '2026-04-01', status: 'Active', createdBy: 'System' },
    { code: 'BMC-02', vertical: 'Business Model', name: 'BM Rural Site', businessModel: 'Owned & Operated', description: 'Rural / semi-urban BM ATM sites', applicablePayout: true, expenseRules: ['Rent', 'Electricity Bill', 'Housekeeping', 'Staff Expenses', 'Other Expenses'], partnerShareRule: 'None', effectiveFrom: '2026-04-01', status: 'Active', createdBy: 'System' },
    { code: 'BMC-03', vertical: 'Business Model', name: 'BM Partner Site', businessModel: 'Partner Operated', description: 'Partner-operated BM sites with revenue share', applicablePayout: true, expenseRules: [...EXPENSE_HEADS], partnerShareRule: 'Percentage of post-expense profit (pending §21-08)', effectiveFrom: '2026-04-01', status: 'Active', createdBy: 'System' },
  ]
  await SiteCategory.insertMany(cats)
  // plans
  const plans = [
    plan('PLN000658', 'Standard ATM Plan', 'Inactive', 'ATM', 130000, 40000, 100000, '2025-04-01', '2026-03-31'),
    plan('PLN000721', 'Premium ATM Plan', 'Active', 'ATM', 170000, 50000, 120000, '2026-04-01', null),
    plan('PLN000836', 'WLA Palladium – ATM Model', 'Draft', 'ATM', 210000, 60000, 150000, '2026-12-01', null),
  ]
  await PayoutPlan.insertMany(plans)
  const active = plans[1] as PlanDoc

  // franchise-model sites with payout data
  const sites = await Site.find({ operational: true, siteType: { $ne: 'BM' } }, { _id: 0, siteId: 1, atmId: 1, frId: 1, district: 1, state: 1, machineType: 1 }).sort({ siteId: 1 }).limit(60).lean()
  const parents = parentsResolver()
  // beneficiary accounts for the owners of those sites
  const r = rng(91)
  const owners = [...new Set(sites.map((s) => s.frId))]
  const frs = await Franchise.find({ frId: { $in: owners } }, { frId: 1, name: 1 }).lean()
  const bens = frs.map((f, i) => {
    const [bank, code] = BANKS[i % BANKS.length]!
    const pending = i % 11 === 3
    return {
      accountId: `BEN-${1001 + i}`, beneficiaryType: 'Franchisee', beneficiaryId: f.frId, name: f.name, vertical: 'Franchise Model', pan: fakePan(r), bank, holder: f.name,
      accountNo: String(Math.floor(r() * 9e11) + 1e11), ifsc: `${code}0${String(Math.floor(r() * 900000) + 100000)}`, accountType: 'Current', effectiveFrom: '2026-04-01',
      status: pending ? 'Pending' : 'Active', kycVerified: !pending, maker: 'USR-005', makerName: 'Priya Nair', checker: pending ? undefined : 'USR-001', checkerName: pending ? undefined : 'Paras Dubey', history: [{ ...sys, action: 'Account added (seed)' }],
    }
  })
  await BeneficiaryAccount.insertMany(bens)
  const benByFr = new Map(bens.map((b) => [b.beneficiaryId, b]))

  // monthly batches
  const batches: any[] = []
  const lines: Partial<PayoutLineDoc>[] = []
  let lineNo = 0
  const mk = async (batchId: string, source: PayoutLineDoc['source'], month: string, jitter: number, released: boolean) => {
    const out: Partial<PayoutLineDoc>[] = []
    for (let i = 0; i < sites.length; i++) {
      const s = sites[i]!
      const rr = rng(i + 11 + (month === '2026-08' ? 500 : 0))
      const txn: TxnData = { cash: Math.floor(rr() * 2600) + 200, nonCash: Math.floor(rr() * 360) + 40, postCash: rr() < 0.2 ? Math.floor(rr() * 250) : 0, postNonCash: rr() < 0.2 ? Math.floor(rr() * 200) : 0, deposit: rr() < 0.3 ? Math.floor(rr() * 220) : 0 }
      const ded: Deductions = { ...ZERO_DED, alf: rr() < 0.15 ? 309000 : 0, negativeFixedFee: rr() < 0.06 ? 470900 : 0 }
      if (source !== 'Auto' && i % 9 === 0) ded.ntPenalty = jitter * 100
      const c = calcFranchise(active, txn, ded, 2)
      const p = await parents(s.frId)
      const ben = benByFr.get(s.frId)
      lineNo++
      out.push({
        lineId: `PL-${String(lineNo).padStart(7, '0')}`, batchId, source, month, vertical: 'Franchise Model', atmId: s.atmId, siteId: s.siteId, frId: s.frId, frName: p.frName, mfName: p.mfName, smfName: p.smfName, city: s.district, state: s.state, model: s.machineType,
        planCode: active.code, planVersion: 1, planSource: `Active plan ${active.code} v1 (no site-wise mapping)`, txn, ded, taxPct: 2, gross: c.gross, mfRevenue: c.mfRevenue, tlBase: c.tlBase, netFranchisee: c.netFranchisee, withoutTds: c.withoutTds, taxAmt: c.taxAmt, net: c.net,
        flags: [], adjustments: [], adjTotal: 0,
        ...(released && ben && ben.status === 'Active' && c.net > 0
          ? { pay: 'Released' as const, utrStatus: 'Reconciled' as const, utr: `UTR${String(26100500 + i * 37)}`, paidDate: '2026-09-05', payAccount: { holder: ben.holder, bank: ben.bank, accountNo: ben.accountNo, ifsc: ben.ifsc, source: `Beneficiary ${ben.accountId}` } }
          : released ? { pay: 'On Hold' as const, utrStatus: 'Pending' as const, holdReason: 'Beneficiary account not verified' } : { pay: 'Ready' as const, utrStatus: 'Pending' as const }),
      })
    }
    return out
  }
  const add = async (batchId: string, name: string, type: string, source: PayoutLineDoc['source'], month: string, jitter: number, status: string, file?: string) => {
    const ls = await mk(batchId, source, month, jitter, status === 'Released')
    lines.push(...ls)
    const paidLines = ls.filter((l) => l.pay === 'Released')
    const b: any = {
      batchId, name, fy: fyOf(month), month, type, vertical: 'Franchise Model', records: ls.length, gross: sumP(ls.map((l) => l.gross!)), tds: sumP(ls.map((l) => l.taxAmt!)), net: sumP(ls.map((l) => l.net!)), adjustments: 0, status,
      maker: 'USR-007', makerName: 'Arjun Sethi', submittedBy: status === 'Draft' || status === 'Validated' ? undefined : 'USR-007', checker: status === 'Released' ? 'USR-005' : undefined, checkerName: status === 'Released' ? 'Priya Nair' : undefined,
      resolutions: [], releases: [], trail: [{ ...sys, action: 'Created (seed)', note: type }], createdAt: new Date(`${month}-28T10:00:00.000Z`),
      file: file ? { fileName: file, fileType: 'Excel (.xlsx)', sizeBytes: 2_400_000, sha256: `seed-${batchId}`, rows: ls.length, accepted: ls.length, issues: [], uploadedAt: SEED_AT, uploadedBy: 'USR-007' } : undefined,
    }
    if (status === 'Released') {
      const req = { batchRef: name, debitAccount: 'Dexter Payout Account - 5012004471', paymentMode: 'NEFT' as const, valueDate: '2026-09-05', items: paidLines.map((l) => ({ ref: l.lineId!, beneficiaryName: l.payAccount!.holder, accountNo: l.payAccount!.accountNo, ifsc: l.payAccount!.ifsc, amountPaise: l.net!, narration: `${name} ${l.atmId}` })) }
      b.releases = [{ releaseId: 'REL-00001', paymentMode: 'NEFT', debitAccount: req.debitAccount, valueDate: req.valueDate, provider: 'dev-bank', providerRef: 'DEVBANK-SEED-AUG26', fileName: `${name}_NEFT_2026-09-05.csv`, sha256: 'seed', content: buildNeftCsv(req), count: req.items.length, totalPaise: sumP(req.items.map((x) => x.amountPaise)), lineIds: req.items.map((x) => x.ref), heldLines: ls.length - paidLines.length, releasedAt: new Date('2026-09-05T10:00:00.000Z'), releasedBy: 'USR-005', releasedByName: 'Priya Nair' }]
      b.approvedAt = new Date('2026-09-04T10:00:00.000Z')
    }
    batches.push(b)
  }
  await add('BAT-00001', 'PAYOUT_AUG26_001', 'Auto Reconciliation', 'Auto', '2026-08', 0, 'Released')
  await add('BAT-00002', 'PAYOUT_SEP26_001', 'File-Based Payout', 'File-Based', '2026-09', 0, 'Pending Approval', 'Monthly_Payout_Sep26.xlsx')
  await add('BAT-00003', 'PAYOUT_SEP26_MAN', 'Manual Payout', 'Manual', '2026-09', 180, 'Draft')
  await add('BAT-00004', 'PAYOUT_SEP26_AUTO', 'Auto Reconciliation', 'Auto', '2026-09', 0, 'Validated')
  await PayoutBatch.insertMany(batches)
  await PayoutLine.insertMany(lines)

  // TL rules (share value awaiting Finance §21-02)
  const tlRules = TEAM_LEADERS.slice(0, 5).map((t, i) => ({ ruleId: `TLR-${101 + i}`, tlId: t.id, tlName: t.name, reportingMf: '—', siteAtmIds: sites.slice(i * 6, i * 6 + 6).map((s) => s.atmId), type: 'Percentage', value: 0, effectiveFrom: '2026-04-01', effectiveTo: null, status: 'Pending', maker: 'SYSTEM', makerName: 'System (seed)', history: [{ ...sys, action: 'Rule seeded — share value awaiting Finance' }] }))
  await TlRule.insertMany(tlRules)

  // Business Model vertical
  const bmSitesRaw = await Site.find({ siteType: 'BM' }, { _id: 0, siteId: 1, atmId: 1, district: 1, state: 1 }).sort({ siteId: 1 }).limit(24).lean()
  const mfs = await Franchise.find({ tier: 'Master' }, { frId: 1, name: 1, parent: 1 }).sort({ frId: 1 }).limit(20).lean()
  const bmSites = bmSitesRaw.map((s, i) => {
    const mf = mfs[i % Math.max(1, mfs.length)]
    const cat = cats[2 + (i % 3)]!
    return {
      code: `BMS-${201 + i}`, atmId: s.atmId, siteId: s.siteId, category: cat.code, mfId: mf?.frId, mfName: mf?.name ?? '—', superMfId: mf?.parent.kind === 'SMF' ? mf.parent.id : undefined, superMfName: mf?.parent.kind === 'SMF' ? mf.parent.name : '—',
      businessModel: cat.businessModel, effectiveFrom: '2026-04-01', effectiveTo: null, approval: i % 7 === 5 ? 'Pending' : 'Approved', status: 'Active', city: s.district, state: s.state, maker: 'USR-005', checker: i % 7 === 5 ? undefined : 'USR-001', history: [{ ...sys, action: 'BM site added (seed)' }],
    }
  })
  await BmSite.insertMany(bmSites)
  const rb = rng(55)
  const bmPayouts: any[] = []
  const expenses: any[] = []
  let px = 0
  let ex = 0
  for (const [mi, m] of ['2026-08', '2026-09'].entries()) {
    for (const [i, b] of bmSites.entries()) {
      const gross = (30000 + Math.floor(rb() * 40000)) * 100
      bmPayouts.push({ payoutId: `BMP-${String(++px).padStart(5, '0')}`, fy: fyOf(m), month: m, atmId: b.atmId, gross, rentDeductedAtSource: 0, otherSourceDeductions: 0, received: gross, reference: `WLA/${m}/${b.atmId}`, date: `${m}-28`, createdBy: 'SYSTEM' })
      const addEx = (head: ExpenseHead, rupees: number, st: string) => {
        const amount = rupees * 100
        expenses.push({ expenseId: `BMX-${String(++ex).padStart(5, '0')}`, fy: fyOf(m), month: m, atmId: b.atmId, head, amount, paid: st === 'Paid' ? amount : st === 'Partially Paid' ? Math.round(amount / 2) : 0, billDate: `${m}-08`, dueDate: `${m}-20`, paymentDate: st === 'Paid' ? `${m}-18` : undefined, paymentMode: 'Bank Transfer', vendor: head === 'Rent' ? 'Site landlord' : undefined, invoiceNo: `${head.slice(0, 3).toUpperCase()}/${m}/${i}`, status: st, maker: 'USR-005', checker: st === 'Recorded' ? undefined : 'USR-001', history: [{ ...sys, action: 'Expense recorded (seed)' }] })
      }
      addEx('Rent', 8000 + Math.floor(rb() * 12000), 'Paid')
      addEx('Electricity Bill', 2500 + Math.floor(rb() * (i % 6 === 0 && mi === 1 ? 9000 : 3500)), mi === 1 && i % 4 === 0 ? 'Approved' : 'Paid')
      if (i % 5 !== 2) addEx('Housekeeping', 1500 + Math.floor(rb() * 1500), 'Paid')
      addEx('Staff Expenses', 4000 + Math.floor(rb() * 4000), mi === 1 && i % 3 === 0 ? 'Partially Paid' : 'Paid')
      if (b.category === 'BMC-03') addEx('Partner Share', 6000 + Math.floor(rb() * 6000), 'Approved')
      addEx('Other Expenses', 1 + Math.floor(rb() * 2500), 'Recorded')
    }
  }
  await BmPayout.insertMany(bmPayouts)
  await BmExpense.insertMany(expenses)

  await Promise.all([
    bumpCounter('PLN', 836), bumpCounter('BAT', 4), bumpCounter('PL', lineNo), bumpCounter('BEN', 1000 + bens.length), bumpCounter('TLR', 105), bumpCounter('BMS', 200 + bmSites.length),
    bumpCounter('BMP', px), bumpCounter('BMX', ex), bumpCounter('REL', 1), bumpCounter('FRC', 2), bumpCounter('BMC', 3),
  ])
  return { payoutPlans: plans.length, payoutBatches: batches.length, payoutLines: lines.length, payoutBeneficiaries: bens.length, payoutTlRules: tlRules.length, bmSites: bmSites.length, bmPayouts: bmPayouts.length, bmExpenses: expenses.length }
}

/**
 * Demo franchise payouts (additive + idempotent): the persona franchise FR-UP-00305 (Ranjeet Pal) gets an Active, KYC'd
 * beneficiary account and a completed July 2026 manual batch (a month no other batch uses, so it never feeds another month's reconciliation) with one paid line per site, so the franchise
 * self-service statement (/payout/self/payouts) has data.
 */
export async function seedDemoFranchisePayout(frId = 'FR-UP-00305'): Promise<Record<string, number>> {
  const batchId = 'BAT-FR305-JUL26'
  if (await PayoutBatch.exists({ batchId })) return {}
  const plan = await PayoutPlan.findOne({ status: 'Active', vertical: 'Franchise Model' }).sort({ version: -1 }).lean<PlanDoc>()
  const fr = await Franchise.findOne({ frId }, { frId: 1, name: 1 }).lean()
  const sites = await Site.find({ frId, siteType: { $ne: 'BM' } }, { _id: 0, siteId: 1, atmId: 1, frId: 1, district: 1, state: 1, machineType: 1 }).sort({ siteId: 1 }).lean()
  if (!plan || !fr || !sites.length) return {}
  let ben: { accountId: string; holder: string; bank: string; accountNo: string; ifsc: string } | null = await BeneficiaryAccount.findOne({ beneficiaryType: 'Franchisee', beneficiaryId: frId, status: 'Active' }).lean()
  let bens = 0
  if (!ben) {
    ben = (await BeneficiaryAccount.insertMany([{ accountId: 'BEN-0305', beneficiaryType: 'Franchisee', beneficiaryId: frId, name: fr.name, vertical: 'Franchise Model', pan: 'BQPPP3051K', bank: 'HDFC Bank', holder: fr.name, accountNo: '50100305000305', ifsc: 'HDFC0000305', accountType: 'Current', effectiveFrom: '2026-04-01', status: 'Active', kycVerified: true, maker: 'USR-005', makerName: 'Priya Nair', checker: 'USR-001', checkerName: 'Paras Dubey', history: [{ ...sys, action: 'Account added (demo seed)' }] }]))[0]!.toObject()
    bens = 1
  }
  const parents = parentsResolver()
  const month = '2026-07'
  const lines: Partial<PayoutLineDoc>[] = []
  for (const [i, s] of sites.entries()) {
    const rr = rng(305 + i)
    const txn: TxnData = { cash: 1400 + Math.floor(rr() * 1200), nonCash: 120 + Math.floor(rr() * 200), postCash: 0, postNonCash: 0, deposit: i === 0 ? 85 : 0 }
    const ded: Deductions = { ...ZERO_DED, alf: i === 1 ? 309000 : 0 }
    const c = calcFranchise(plan, txn, ded, 2)
    const p = await parents(s.frId)
    lines.push({
      lineId: `PL-FR305-JUL26-${i + 1}`, batchId, source: 'Manual', month, vertical: 'Franchise Model', atmId: s.atmId, siteId: s.siteId, frId: s.frId, frName: p.frName, mfName: p.mfName, smfName: p.smfName, city: s.district, state: s.state, model: s.machineType,
      planCode: plan.code, planVersion: plan.version, planSource: `Active plan ${plan.code} v${plan.version} (demo)`, txn, ded, taxPct: 2, gross: c.gross, mfRevenue: c.mfRevenue, tlBase: c.tlBase, netFranchisee: c.netFranchisee, withoutTds: c.withoutTds, taxAmt: c.taxAmt, net: c.net,
      flags: [], adjustments: [], adjTotal: 0, pay: 'Released', utrStatus: 'Reconciled', utr: `HDFCN2608${String(5000 + i * 17)}`, paidDate: '2026-08-07',
      payAccount: { holder: ben!.holder, bank: ben!.bank, accountNo: ben!.accountNo, ifsc: ben!.ifsc, source: `Beneficiary ${ben!.accountId}` },
    })
  }
  const name = 'PAYOUT_JUL26_FR305'
  const req = { batchRef: name, debitAccount: 'Dexter Payout Account - 5012004471', paymentMode: 'NEFT' as const, valueDate: '2026-08-06', items: lines.map((l) => ({ ref: l.lineId!, beneficiaryName: l.payAccount!.holder, accountNo: l.payAccount!.accountNo, ifsc: l.payAccount!.ifsc, amountPaise: l.net!, narration: `${name} ${l.atmId}` })) }
  await PayoutBatch.insertMany([{
    batchId, name, fy: fyOf(month), month, type: 'Manual Payout', vertical: 'Franchise Model', records: lines.length, gross: sumP(lines.map((l) => l.gross!)), tds: sumP(lines.map((l) => l.taxAmt!)), net: sumP(lines.map((l) => l.net!)), adjustments: 0, status: 'Completed',
    maker: 'USR-007', makerName: 'Arjun Sethi', submittedBy: 'USR-007', checker: 'USR-005', checkerName: 'Priya Nair', approvedAt: new Date('2026-08-05T10:00:00.000Z'), resolutions: [], reopenedResolutions: [],
    releases: [{ releaseId: 'REL-FR305-JUL26', paymentMode: 'NEFT', debitAccount: req.debitAccount, valueDate: req.valueDate, provider: 'dev-bank', providerRef: 'DEVBANK-DEMO-JUL26-FR305', fileName: `${name}_NEFT_2026-08-06.csv`, sha256: 'demo-seed', content: buildNeftCsv(req), count: req.items.length, totalPaise: sumP(req.items.map((x) => x.amountPaise)), lineIds: req.items.map((x) => x.ref), heldLines: 0, releasedAt: new Date('2026-08-06T10:00:00.000Z'), releasedBy: 'USR-005', releasedByName: 'Priya Nair' }],
    trail: [{ ...sys, action: 'Created (demo seed)', note: 'Manual Payout' }, { ...sys, action: 'All UTRs reconciled (demo seed)' }], createdAt: new Date('2026-08-04T10:00:00.000Z'),
  }])
  await PayoutLine.insertMany(lines)
  return { demoPayoutBatches: 1, demoPayoutLines: lines.length, demoBeneficiaries: bens }
}
