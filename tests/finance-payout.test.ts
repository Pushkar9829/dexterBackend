// Payout Management integration tests: rules, plans (maker-checker, versioning, resolution), mappings, beneficiaries,
// monthly batches (file / manual / auto with stubbed txnForMonth), reconciliation, approval, release, bank status,
// adjustments, TL sharing, Business Model P&L, RBAC.
import { beforeAll, describe, expect, it, vi } from 'vitest'

const txnStore = vi.hoisted(() => ({ rows: [] as { atmId: string; month: string; financial: number; nonFinancial: number; cashWithdrawalAmountPaise: number }[] }))
vi.mock('../src/modules/txndata/lookup.js', () => ({ txnForMonth: async (month: string) => txnStore.rows.filter((r) => r.month === month) }))

import { AuditLog } from '../src/modules/audit/model.js'
import { BeneficiaryAccount } from '../src/modules/payout/accounts/model.js'
import { PayoutBatch, PayoutLine } from '../src/modules/payout/monthly/model.js'
import { PayoutPlan } from '../src/modules/payout/plans/model.js'
import { Site } from '../src/modules/sites/model.js'
import { EmailLog } from '../src/modules/workflow/model.js'
import { DevBankPayout, setBankPayout } from '../src/providers/bankpayout.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let fin: string // Finance Team — maker
let adm: string // Admin — checker
let sub: string // Sub-Admin — maker, no approve
let mis: string // MIS — view only
let ops: string // Operations — no access
let frUser: string // Franchisee
let frId: string
const bank = new DevBankPayout()

beforeAll(async () => {
  setBankPayout(bank)
  ;[fin, adm, sub, mis, ops] = (await Promise.all([EMAIL.finance, EMAIL.admin, EMAIL.subAdmin, EMAIL.mis, EMAIL.ops].map(async (e) => (await login(e)).token))) as string[] as [string, string, string, string, string]
  const f = await login(EMAIL.franchisee)
  frUser = f.token
  frId = f.user.franchiseId
})

const planPayload = (over: Record<string, unknown> = {}) => ({
  name: 'Test Slab Plan', vertical: 'Franchise Model', siteCategory: 'WLA ATM', planType: 'Upfront Fee Model', modelType: 'ATM', applicableFor: 'Both', eligibility: 'Registered WLA franchisee',
  investment: { initial: 21000000, refundableDeposit: 6000000, upfrontFee: 15000000, gstRate: 18 }, planCategory: 'Slab Wise Per TXN',
  txnSlabs: [{ from: 1, to: 1000, fr: { cash: 300, nonCash: 50 }, mf: { cash: 100, nonCash: 10 }, tl: { cash: 20, nonCash: 5 } }, { from: 1001, to: null, fr: { cash: 600, nonCash: 50 }, mf: { cash: 150, nonCash: 10 }, tl: { cash: 30, nonCash: 5 } }],
  depositSlabs: [{ from: 1, to: null, fr: 1300, mf: 100, tl: 50 }], incentives: [], rentalMg: [], guaranteeType: 'None', noFixedMonthlyGuarantee: true, fixedFee: 0, tdsPct: 2, effectiveFrom: '2026-05-01', effectiveTo: null,
  ...over,
})

describe('seed + RBAC', () => {
  it('seeds plans, batches, rules with pending §21 decisions', async () => {
    const r = await api().get(`${P}/payout/rules`).set(auth(mis))
    expect(r.status).toBe(200)
    expect(r.body.pendingCount).toBe(15)
    expect(r.body.pendingDecisions[0].provisional).toBeTruthy()
    const plans = await api().get(`${P}/payout/plans`).set(auth(mis))
    expect(plans.body.items.map((p: any) => p.code)).toEqual(['PLN000836', 'PLN000721', 'PLN000658'])
    const ov = await api().get(`${P}/payout/overview`).set(auth(mis))
    expect(ov.status).toBe(200)
    expect(ov.body.pending.financeRuleDecisions).toBe(15)
  })
  it('MIS is view-only; Operations and Franchisee have no access; Sub-Admin cannot approve', async () => {
    expect((await api().post(`${P}/payout/plans`).set(auth(mis)).send(planPayload())).status).toBe(403)
    expect((await api().get(`${P}/payout/batches`).set(auth(ops))).status).toBe(403)
    expect((await api().get(`${P}/payout/batches`).set(auth(frUser))).status).toBe(403)
    expect((await api().post(`${P}/payout/plans/PLN000721/v/1/approve`).set(auth(sub)).send({})).status).toBe(403)
    expect((await api().patch(`${P}/payout/rules`).set(auth(sub)).send({ varianceTolerance: 100 })).status).toBe(403)
  })
})

describe('§21 rules document', () => {
  it('Finance signs off a rule; history kept; pending count drops', async () => {
    const r = await api().patch(`${P}/payout/rules`).set(auth(fin)).send({ varianceTolerance: 100, note: 'Finance memo 12' })
    expect(r.status).toBe(200)
    expect(r.body.rules.varianceTolerance).toBe(100)
    expect(r.body.pendingCount).toBe(14)
    expect(r.body.rules.history.at(-1).changes.varianceTolerance).toEqual({ from: null, to: 100 })
    expect((await api().patch(`${P}/payout/rules`).set(auth(fin)).send({ tdsRates: [2.555] })).status).toBe(400)
  })
})

describe('plans', () => {
  it('rejects all-zero franchise rates and overlapping slabs with step-wise issues', async () => {
    const zero = planPayload({ txnSlabs: [{ from: 1, to: null, fr: { cash: 0, nonCash: 0 }, mf: { cash: 100, nonCash: 0 }, tl: { cash: 0, nonCash: 0 } }] })
    const r1 = await api().post(`${P}/payout/plans`).set(auth(fin)).send(zero)
    expect(r1.status).toBe(400)
    expect(r1.body.error.code).toBe('PLAN_INVALID')
    expect(r1.body.error.details.some((i: any) => i.step === 2 && /non-zero Franchise rate/.test(i.message))).toBe(true)
    const overlap = planPayload({ txnSlabs: [{ from: 1, to: 1000, fr: { cash: 300, nonCash: 0 }, mf: { cash: 0, nonCash: 0 }, tl: { cash: 0, nonCash: 0 } }, { from: 900, to: null, fr: { cash: 300, nonCash: 0 }, mf: { cash: 0, nonCash: 0 }, tl: { cash: 0, nonCash: 0 } }] })
    const r2 = await api().post(`${P}/payout/plans`).set(auth(fin)).send(overlap)
    expect(r2.status).toBe(400)
    expect(r2.body.error.details.some((i: any) => /overlaps row 1/.test(i.message))).toBe(true)
    const v = await api().post(`${P}/payout/plans/validate`).set(auth(fin)).send(planPayload({ siteCategory: 'BM Urban Site' }))
    expect(v.body.ok).toBe(false)
    expect(v.body.issues[0].step).toBe(1)
  })

  it('draft → submit → maker cannot approve → checker activates; new version supersedes the old one', async () => {
    const c = await api().post(`${P}/payout/plans`).set(auth(fin)).send(planPayload())
    expect(c.status).toBe(201)
    const code = c.body.code
    expect(code).toMatch(/^PLN\d{6}$/)
    expect(c.body.totals).toEqual({ gst: 2700000, total: 23700000, consistent: true })
    expect((await api().patch(`${P}/payout/plans/${code}/v/1`).set(auth(fin)).send({ name: 'Test Slab Plan A' })).status).toBe(200)
    expect((await api().post(`${P}/payout/plans/${code}/v/1/submit`).set(auth(fin))).status).toBe(200)
    expect((await api().patch(`${P}/payout/plans/${code}/v/1`).set(auth(fin)).send({ name: 'X' })).body.error.code).toBe('PLAN_LOCKED')
    const self = await api().post(`${P}/payout/plans/${code}/v/1/approve`).set(auth(fin)).send({})
    expect(self.status).toBe(403)
    expect(self.body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/payout/plans/${code}/v/1/approve`).set(auth(adm)).send({})).body.status).toBe('Active')
    // v2 must start after v1
    const bad = await api().post(`${P}/payout/plans/${code}/versions`).set(auth(fin)).send({ effectiveFrom: '2026-05-01' })
    expect(bad.status).toBe(400)
    const v2 = await api().post(`${P}/payout/plans/${code}/versions`).set(auth(fin)).send({ effectiveFrom: '2026-10-01', tdsPct: 1 })
    expect(v2.status).toBe(201)
    expect(v2.body.version).toBe(2)
    await api().post(`${P}/payout/plans/${code}/v/2/submit`).set(auth(fin))
    await api().post(`${P}/payout/plans/${code}/v/2/approve`).set(auth(adm)).send({})
    const all = await api().get(`${P}/payout/plans/${code}`).set(auth(mis))
    const [n2, n1] = all.body.versions
    expect(n2.status).toBe('Active')
    expect(n1.status).toBe('Inactive')
    expect(n1.effectiveTo).toBe('2026-09-30')
    expect(n1.supersededBy).toBe(2)
  })

  it('plan resolution: site mapping first, else earliest-effective active Franchise plan then code', async () => {
    const site = (await Site.findOne({ operational: true, siteType: { $ne: 'BM' }, machineType: { $ne: 'CRM' } }).lean())!
    const r1 = await api().get(`${P}/payout/plans/resolve`).query({ atmId: site.atmId, month: '2026-09' }).set(auth(mis))
    expect(r1.body.source).toBe('Fallback')
    expect(r1.body.plan.code).toBe('PLN000721') // since 2026-04-01, older than the test plan (2026-05-01)
    const r0 = await api().get(`${P}/payout/plans/resolve`).query({ atmId: site.atmId, month: '2026-01' }).set(auth(mis))
    expect(r0.body.plan.code).toBe('PLN000658') // superseded-by-date plan still resolves for history
    const testPlan = (await PayoutPlan.findOne({ name: 'Test Slab Plan A', status: 'Active' }).lean())!
    const m = await api().post(`${P}/payout/plan-mappings`).set(auth(fin)).send({ vertical: 'Franchise Model', siteCategory: 'WLA ATM', planCode: testPlan.code, beneficiaryType: 'Franchisee', effectiveFrom: '2026-10-01', atmIds: [site.atmId, 'NOPE999', site.atmId] })
    expect(m.status).toBe(201)
    expect(m.body.created).toHaveLength(1)
    expect(m.body.skipped.map((s: any) => s.reason)).toEqual(['ATM ID is not in the Site Master', 'Duplicate ATM ID in this run'])
    const id = m.body.created[0].mappingId
    expect((await api().post(`${P}/payout/plan-mappings/${id}/approve`).set(auth(fin)).send({})).status).toBe(403)
    expect((await api().post(`${P}/payout/plan-mappings/${id}/approve`).set(auth(adm)).send({})).body.status).toBe('Active')
    const r2 = await api().get(`${P}/payout/plans/resolve`).query({ atmId: site.atmId, month: '2026-10' }).set(auth(mis))
    expect(r2.body.source).toBe('Plan Mapping')
    expect(r2.body.plan).toMatchObject({ code: testPlan.code, version: 2 })
    // overlap is refused
    const dup = await api().post(`${P}/payout/plan-mappings`).set(auth(fin)).send({ vertical: 'Franchise Model', siteCategory: 'WLA ATM', planCode: testPlan.code, beneficiaryType: 'Franchisee', effectiveFrom: '2026-11-01', atmIds: [site.atmId] })
    expect(dup.body.skipped[0].reason).toMatch(/Only one plan per site/)
  })
})

describe('beneficiary accounts', () => {
  it('validates the beneficiary, blocks duplicates, maker-checker approval supersedes the old account', async () => {
    const owner = (await BeneficiaryAccount.findOne({ status: 'Active' }).lean())!
    expect((await api().post(`${P}/payout/beneficiaries`).set(auth(fin)).send({ beneficiaryType: 'Franchisee', beneficiaryId: 'FR-NOPE', pan: 'ABCDE1234F', bank: 'HDFC Bank', holder: 'Nobody', accountNo: '123456789012', ifsc: 'HDFC0001234', accountType: 'Current', effectiveFrom: '2026-10-01' })).body.error.code).toBe('UNKNOWN_FRANCHISE')
    const dup = await api().post(`${P}/payout/beneficiaries`).set(auth(fin)).send({ beneficiaryType: 'Franchisee', beneficiaryId: (await BeneficiaryAccount.findOne({ beneficiaryId: { $ne: owner.beneficiaryId } }).lean())!.beneficiaryId, pan: 'ABCDE1234F', bank: owner.bank, holder: 'Someone', accountNo: owner.accountNo, ifsc: owner.ifsc, accountType: 'Current', effectiveFrom: '2026-10-01' })
    expect(dup.body.error.code).toBe('DUPLICATE_ACCOUNT')
    const n = await api().post(`${P}/payout/beneficiaries`).set(auth(fin)).send({ beneficiaryType: 'Franchisee', beneficiaryId: owner.beneficiaryId, pan: 'ABCDE1234F', bank: 'Axis Bank', holder: owner.holder, accountNo: '998877665544', ifsc: 'UTIB0001234', accountType: 'Current', effectiveFrom: '2026-10-01' })
    expect(n.status).toBe(201)
    expect((await api().post(`${P}/payout/beneficiaries/${n.body.accountId}/approve`).set(auth(fin)).send({})).status).toBe(403)
    expect((await api().post(`${P}/payout/beneficiaries/${n.body.accountId}/approve`).set(auth(adm)).send({ kycVerified: true })).body.status).toBe('Active')
    expect((await BeneficiaryAccount.findOne({ accountId: owner.accountId }).lean())!.status).toBe('Superseded')
  })
})

describe('monthly payout', () => {
  let fileBatch: string
  let manualBatch: string
  let autoBatch: string
  let sites: { atmId: string; frId: string }[]
  beforeAll(async () => {
    sites = (await PayoutLine.find({ batchId: 'BAT-00001' }, { atmId: 1, frId: 1 }).sort({ atmId: 1 }).limit(6).lean()).map((l) => ({ atmId: l.atmId, frId: l.frId }))
  })

  it('file upload: unmapped site and duplicate rows are reported; duplicate file refused', async () => {
    const b = await api().post(`${P}/payout/batches`).set(auth(fin)).send({ name: 'PAYOUT_OCT26_FILE', month: '2026-10', type: 'File-Based Payout' })
    expect(b.status).toBe(201)
    fileBatch = b.body.batchId
    const csv = ['ATM ID,Cash,Non Cash,Post Cash,Post Non Cash,Deposit,NT Penalty,TDS/GST %,Acc No', `${sites[0]!.atmId},1200,100,0,0,0,"1,000.50",2,`, `${sites[1]!.atmId},800,50,0,0,0,0,2,`, 'ZZZ00000,10,1,0,0,0,0,2,', `${sites[0]!.atmId},5,5,0,0,0,0,2,`, `${sites[2]!.atmId},,,0,0,0,0,2,`].join('\n')
    const u = await api().post(`${P}/payout/batches/${fileBatch}/upload`).set(auth(fin)).send({ fileName: 'oct.csv', csv })
    expect(u.status).toBe(200)
    expect(u.body.accepted).toBe(3)
    expect(u.body.issues.map((i: any) => i.kind).sort()).toEqual(['Data Pending', 'Duplicate', 'Unmapped Site'])
    expect(u.body.status).toBe('Uploaded')
    const line = (await PayoutLine.findOne({ batchId: fileBatch, atmId: sites[0]!.atmId }).lean())!
    expect(line.ded.ntPenalty).toBe(100050)
    expect(line.flags).toContain('Duplicate')
    expect(line.gross).toBe(1200 * 500 + 100 * 50) // seeded PLN000721 slab 1001-1500 → ₹5 cash, ₹0.50 non-cash
    // approval blocked while rows were rejected
    await api().post(`${P}/payout/batches/${fileBatch}/submit`).set(auth(fin))
    expect((await api().post(`${P}/payout/batches/${fileBatch}/approve`).set(auth(adm)).send({})).body.error.code).toBe('FILE_ISSUES')
    // the same file can't go to another batch
    const b2 = await api().post(`${P}/payout/batches`).set(auth(fin)).send({ name: 'PAYOUT_OCT26_FILE2', month: '2026-10', type: 'File-Based Payout' })
    expect((await api().post(`${P}/payout/batches/${b2.body.batchId}/upload`).set(auth(fin)).send({ fileName: 'oct.csv', csv })).body.error.code).toBe('DUPLICATE_FILE')
    await api().post(`${P}/payout/batches/${b2.body.batchId}/reject`).set(auth(adm)).send({ reason: 'duplicate test batch' })
  })

  it('file batch re-upload (clean) validates; manual entry rejects unmapped sites and unapproved tax rates', async () => {
    await api().post(`${P}/payout/batches/${fileBatch}/reject`).set(auth(adm)).send({ reason: 'fix file' }) // pending approval → rejected
    const b = await api().post(`${P}/payout/batches`).set(auth(fin)).send({ name: 'PAYOUT_OCT26_FILE_V2', month: '2026-10', type: 'File-Based Payout' })
    fileBatch = b.body.batchId
    const csv = ['ATM ID,Cash,Non Cash,Post Cash,Post Non Cash,Deposit,NT Penalty,TDS/GST %', ...sites.slice(0, 4).map((s, i) => `${s.atmId},${1000 + i * 100},100,0,0,0,${i === 1 ? '50' : '0'},2`)].join('\n')
    const u = await api().post(`${P}/payout/batches/${fileBatch}/upload`).set(auth(fin)).send({ fileName: 'oct_v2.csv', csv })
    expect(u.body.status).toBe('Validated')
    const m = await api().post(`${P}/payout/batches`).set(auth(fin)).send({ name: 'PAYOUT_OCT26_MAN', month: '2026-10', type: 'Manual Payout' })
    manualBatch = m.body.batchId
    expect((await api().put(`${P}/payout/batches/${manualBatch}/lines`).set(auth(fin)).send({ atmId: 'ZZZ00000', txn: { cash: 1 }, taxPct: 2 })).body.error.code).toBe('UNMAPPED_SITE')
    expect((await api().put(`${P}/payout/batches/${manualBatch}/lines`).set(auth(fin)).send({ atmId: sites[0]!.atmId, txn: { cash: 1 }, taxPct: 3 })).body.error.code).toBe('INVALID_TAX_RATE')
    for (const [i, s] of sites.slice(0, 4).entries()) {
      const r = await api().put(`${P}/payout/batches/${manualBatch}/lines`).set(auth(fin)).send({ atmId: s.atmId, txn: { cash: 1000 + i * 100, nonCash: 100 }, ded: { ntPenalty: i === 1 ? 5000 : 0 }, taxPct: 2 })
      expect(r.status).toBe(200)
    }
  })

  it('auto reconciliation pulls txnForMonth, flags variances beyond the tolerance, blocks approval until resolved', async () => {
    txnStore.rows = sites.slice(0, 4).map((s, i) => ({ atmId: s.atmId, month: '2026-10', financial: 1000 + i * 100, nonFinancial: 100, cashWithdrawalAmountPaise: 0 }))
    const a = await api().post(`${P}/payout/batches`).set(auth(fin)).send({ name: 'PAYOUT_OCT26_AUTO', month: '2026-10', type: 'Auto Reconciliation' })
    autoBatch = a.body.batchId
    expect(a.body.records).toBe(4)
    const rec = await api().get(`${P}/payout/batches/${autoBatch}/reconciliation`).set(auth(mis))
    expect(rec.status).toBe(200)
    expect(rec.body.tolerancePaise).toBe(100)
    const row1 = rec.body.rows.find((r: any) => r.atmId === sites[1]!.atmId)
    // auto took the file's deductions (₹50 NT penalty); manual says ₹50.00 too → within tolerance
    expect(row1.mVsF).toBe(0)
    const statuses = rec.body.rows.map((r: any) => r.status)
    expect(statuses.every((s: string) => ['Matched', 'Account Pending'].includes(s))).toBe(true)
    await api().post(`${P}/payout/batches/${autoBatch}/submit`).set(auth(fin))
    if (rec.body.unresolved) {
      const blocked = await api().post(`${P}/payout/batches/${autoBatch}/approve`).set(auth(adm)).send({})
      expect(blocked.body.error.code).toBe('UNRESOLVED_MISMATCH')
    }
    // make a real variance: change the manual line for site 0 by ₹5 (> ₹1 tolerance)
    await api().post(`${P}/payout/batches/${autoBatch}/hold`).set(auth(fin)).send({ reason: 'checking manual' })
    expect((await api().post(`${P}/payout/batches/${autoBatch}/approve`).set(auth(adm)).send({})).body.error.code).toBe('BATCH_ON_HOLD')
    await api().put(`${P}/payout/batches/${manualBatch}/lines`).set(auth(fin)).send({ atmId: sites[0]!.atmId, txn: { cash: 1000, nonCash: 100 }, ded: { recovery: 500 }, taxPct: 2 })
    await api().post(`${P}/payout/batches/${autoBatch}/unhold`).set(auth(adm))
    const rec2 = await api().get(`${P}/payout/batches/${autoBatch}/reconciliation`).set(auth(mis))
    const row0 = rec2.body.rows.find((r: any) => r.atmId === sites[0]!.atmId)
    expect(row0.issues).toContain('Variance Found')
    expect(row0.critical).toBe(true)
    expect((await api().post(`${P}/payout/batches/${autoBatch}/approve`).set(auth(adm)).send({})).body.error.code).toBe('UNRESOLVED_MISMATCH')
    // resolve everything critical, accepting auto
    for (const r of rec2.body.rows.filter((x: any) => x.critical)) {
      const res = await api().post(`${P}/payout/batches/${autoBatch}/resolutions`).set(auth(fin)).send({ atmId: r.atmId, accepted: 'Auto', reason: 'Auto engine verified against switch data' })
      expect(res.status).toBe(200)
    }
    expect((await api().post(`${P}/payout/batches/${autoBatch}/approve`).set(auth(fin)).send({})).body.error.code).toBe('MAKER_CHECKER')
    const ok = await api().post(`${P}/payout/batches/${autoBatch}/approve`).set(auth(adm)).send({ note: 'ok' })
    expect(ok.status).toBe(200)
    expect(ok.body.status).toBe('Approved')
    // locked
    expect((await api().post(`${P}/payout/batches/${autoBatch}/recalculate`).set(auth(fin))).body.error.code).toBe('BATCH_LOCKED')
    // workflow event + audit
    expect(await EmailLog.countDocuments({ refId: autoBatch })).toBeGreaterThanOrEqual(2)
    expect(await AuditLog.countDocuments({ entity: 'PayoutBatch', ref: autoBatch })).toBeGreaterThan(3)
  })

  it('adjustment after approval; release via bank provider (NEFT file); bank status → Completed / Failed → re-release', async () => {
    const lines = (await PayoutLine.find({ batchId: autoBatch }).sort({ atmId: 1 }).lean())
    // make every line payable: verified accounts for all owners
    for (const l of lines) {
      const has = await BeneficiaryAccount.findOne({ beneficiaryId: l.frId, status: 'Active', kycVerified: true }).lean()
      if (!has) await BeneficiaryAccount.updateMany({ beneficiaryId: l.frId }, { status: 'Active', kycVerified: true })
      if (!(await BeneficiaryAccount.exists({ beneficiaryId: l.frId }))) await Site.updateOne({ atmId: l.atmId }, { payout: { bank: 'HDFC Bank', accountNo: '111122223333', ifsc: 'HDFC0000001', status: 'Mapped' } })
    }
    const target = lines[0]!
    // adjustment: requested (Pending, not counted) → approved by a different checker
    const adj = await api().post(`${P}/payout/batches/${autoBatch}/lines/${target.lineId}/adjustments`).set(auth(fin)).send({ after: target.net - 10000, reason: 'ICICI SR recovery missed' })
    expect(adj.status).toBe(201)
    expect(adj.body.adjustment.status).toBe('Pending')
    const dec = await api().post(`${P}/payout/batches/${autoBatch}/lines/${target.lineId}/adjustments/${adj.body.adjustment.adjId}/decision`).set(auth(adm)).send({ decision: 'Approved' })
    expect(dec.body.adjTotal).toBe(-10000)
    bank.failRefs.add(lines[1]!.lineId)
    const rel = await api().post(`${P}/payout/batches/${autoBatch}/release`).set(auth(adm)).send({ paymentMode: 'NEFT', debitAccount: 'Dexter Payout Account - 5012004471', valueDate: '2026-11-05' })
    expect(rel.status).toBe(200)
    expect(rel.body.count).toBe(4)
    expect(rel.body.totalPaise).toBe(lines.reduce((a, l) => a + l.net, 0) - 10000)
    const file = await api().get(`${P}/payout/batches/${autoBatch}/releases/${rel.body.releaseId}/file`).set(auth(mis))
    expect(file.headers['content-type']).toMatch(/text\/csv/)
    expect(file.text.split('\n')[0]).toMatch(/^Txn Type,Beneficiary Account No/)
    expect(file.text).toContain(((target.net - 10000) / 100).toFixed(2))
    // adjusting a line that is with the bank is refused
    expect((await api().post(`${P}/payout/batches/${autoBatch}/lines/${target.lineId}/adjustments`).set(auth(adm)).send({ after: 1, reason: 'too late now' })).body.error.code).toBe('LINE_IN_FLIGHT')
    const s1 = await api().post(`${P}/payout/batches/${autoBatch}/bank-status/sync`).set(auth(fin))
    expect(s1.body).toMatchObject({ credited: 3, failed: 1, status: 'Released' })
    const failed = (await PayoutLine.findOne({ lineId: lines[1]!.lineId }).lean())!
    expect(failed.pay).toBe('Failed')
    bank.failRefs.clear()
    const rel2 = await api().post(`${P}/payout/batches/${autoBatch}/release`).set(auth(adm)).send({ paymentMode: 'NEFT', debitAccount: 'Dexter Payout Account - 5012004471' })
    expect(rel2.body.count).toBe(1)
    const s2 = await api().post(`${P}/payout/batches/${autoBatch}/bank-status/sync`).set(auth(fin))
    expect(s2.body.status).toBe('Completed')
    const paid = await PayoutLine.find({ batchId: autoBatch }).lean()
    expect(paid.every((l) => l.utrStatus === 'Reconciled' && /^DEVN/.test(l.utr!))).toBe(true)
    const b = (await PayoutBatch.findOne({ batchId: autoBatch }).lean())!
    expect(b.releases).toHaveLength(2)
  })

  it('history + CSV export + Franchisee self-service sees only own paid lines', async () => {
    const h = await api().get(`${P}/payout/history`).query({ atmId: sites[0]!.atmId }).set(auth(mis))
    expect(h.body.items.length).toBeGreaterThanOrEqual(2)
    const csv = await api().get(`${P}/payout/batches/${autoBatch}/export.csv`).set(auth(mis))
    expect(csv.text.split('\n')[0]).toContain('Net after Adjustments')
    const me = await api().get(`${P}/payout/self/payouts`).set(auth(frUser))
    expect(me.status).toBe(200)
    const own = await PayoutLine.find({ frId }).lean()
    expect(me.body.items.length).toBeLessThanOrEqual(own.length)
    expect((await api().get(`${P}/payout/self/payouts`).set(auth(fin))).status).toBe(403)
  })
})

describe('Team Leader sharing', () => {
  it('rule maker-checker; zero-value rules stay pending Finance; §21-02 default % applies once decided', async () => {
    const pre = await api().get(`${P}/payout/tl/calculation`).query({ month: '2026-08' }).set(auth(mis))
    expect(pre.status).toBe(200)
    expect(pre.body.provisional).toBe(true)
    expect(pre.body.rows).toHaveLength(0) // seeded rules are still Pending
    await api().post(`${P}/payout/tl/rules/TLR-101/approve`).set(auth(adm)).send({})
    const p1 = await api().get(`${P}/payout/tl/calculation`).query({ month: '2026-08' }).set(auth(mis))
    expect(p1.body.rows[0].state).toBe('Rule pending Finance approval')
    await api().patch(`${P}/payout/rules`).set(auth(fin)).send({ tlShareType: 'Percentage', tlSharePct: 10 })
    const p2 = await api().get(`${P}/payout/tl/calculation`).query({ month: '2026-08' }).set(auth(mis))
    const row = p2.body.rows[0]
    expect(row.state).toBe('Computed')
    expect(row.share).toBe(Math.round(row.eligible / 10))
    expect(row.valueSource).toBe('§21-02 default %')
    const calc = await api().post(`${P}/payout/tl/calculation`).set(auth(fin)).send({ month: '2026-08' })
    expect(calc.body.saved).toBe(1)
    const share = (await api().get(`${P}/payout/tl/shares`).query({ month: '2026-08' }).set(auth(mis))).body.items[0]
    expect((await api().post(`${P}/payout/tl/shares/${share.shareId}/approve`).set(auth(fin)).send({})).status).toBe(403)
    await api().post(`${P}/payout/tl/shares/${share.shareId}/approve`).set(auth(adm)).send({})
    expect((await api().post(`${P}/payout/tl/shares/${share.shareId}/payment`).set(auth(fin)).send({ payment: 'Paid' })).body.error.code).toBe('UTR_REQUIRED')
    expect((await api().post(`${P}/payout/tl/shares/${share.shareId}/payment`).set(auth(fin)).send({ payment: 'Paid', utr: 'UTRTL00012345' })).body.payment).toBe('Paid')
    // a rule overlapping an approved rule's sites can't be approved; BM sites are refused
    const r = await api().post(`${P}/payout/tl/rules`).set(auth(fin)).send({ tlId: 'TL-108', siteAtmIds: [row.sites[0].atmId], type: 'Percentage', value: 5, effectiveFrom: '2026-04-01' })
    expect((await api().post(`${P}/payout/tl/rules/${r.body.ruleId}/approve`).set(auth(adm)).send({})).body.error.code).toBe('DUPLICATE_SITE_MAPPING')
    const bm = (await Site.findOne({ siteType: 'BM' }).lean())!
    expect((await api().post(`${P}/payout/tl/rules`).set(auth(fin)).send({ tlId: 'TL-108', siteAtmIds: [bm.atmId], type: 'Fixed', value: 100000, effectiveFrom: '2026-04-01' })).body.error.code).toBe('BM_SITE')
  })
})

describe('Business Model vertical', () => {
  it('BM site master refuses franchise sites / franchisee owners; P&L = received − expenses; expense with bill workflow', async () => {
    const pnl = await api().get(`${P}/payout/bm/pnl`).query({ month: '2026-08' }).set(auth(mis))
    expect(pnl.status).toBe(200)
    const row = pnl.body.rows[0]
    expect(row.net).toBe(row.received - row.total)
    expect(row.notes.join(' ')).toMatch(/§21-07 pending/)
    const frSite = (await Site.findOne({ siteType: { $ne: 'BM' } }).lean())!
    expect((await api().post(`${P}/payout/bm/sites`).set(auth(fin)).send({ atmId: frSite.atmId, category: 'BMC-01', mfId: 'X', effectiveFrom: '2026-04-01' })).body.error.code).toBe('NOT_BM_SITE')
    // expense: unknown bill file is refused; within-site record then checker approval and payments
    expect((await api().post(`${P}/payout/bm/expenses`).set(auth(fin)).send({ month: '2026-08', atmId: row.atmId, head: 'Other Expenses', amount: 50000, billDate: '2026-08-10', billFileId: 'FILE-NOPE' })).body.error.code).toBe('UNKNOWN_FILE')
    const e = await api().post(`${P}/payout/bm/expenses`).set(auth(fin)).send({ month: '2026-08', atmId: row.atmId, head: 'Other Expenses', amount: 50000, billDate: '2026-08-10', invoiceNo: 'OTH/T/1' })
    expect(e.status).toBe(201)
    expect(e.body.status).toBe('Recorded')
    const after = (await api().get(`${P}/payout/bm/pnl`).query({ month: '2026-08', atmId: row.atmId }).set(auth(mis))).body.rows[0]
    expect(after.heads['Other Expenses']).toBe(row.heads['Other Expenses'] + 50000)
    expect(after.net).toBe(row.net - 50000)
    expect((await api().post(`${P}/payout/bm/expenses/${e.body.expenseId}/approve`).set(auth(fin)).send({})).status).toBe(403)
    await api().post(`${P}/payout/bm/expenses/${e.body.expenseId}/approve`).set(auth(adm)).send({})
    expect((await api().post(`${P}/payout/bm/expenses/${e.body.expenseId}/payments`).set(auth(fin)).send({ amount: 60000, paymentDate: '2026-08-20', paymentMode: 'NEFT' })).body.error.code).toBe('OVERPAYMENT')
    expect((await api().post(`${P}/payout/bm/expenses/${e.body.expenseId}/payments`).set(auth(fin)).send({ amount: 50000, paymentDate: '2026-08-20', paymentMode: 'NEFT' })).body.status).toBe('Paid')
    // §21-07 decided: rent already deducted → rent never deducted again
    await api().patch(`${P}/payout/rules`).set(auth(fin)).send({ rentAlreadyDeducted: true })
    const r2 = (await api().get(`${P}/payout/bm/pnl`).query({ month: '2026-08', atmId: row.atmId }).set(auth(mis))).body.rows[0]
    expect(r2.heads.Rent).toBe(0)
    expect(r2.net).toBe(after.net + after.heads.Rent)
    // a BM payout batch uses the P&L engine
    const b = await api().post(`${P}/payout/batches`).set(auth(fin)).send({ name: 'BM_AUG26_AUTO', month: '2026-08', type: 'Auto Reconciliation', vertical: 'Business Model' })
    expect(b.status).toBe(201)
    const bl = await PayoutLine.findOne({ batchId: b.body.batchId, atmId: row.atmId }).lean()
    expect(bl!.net).toBe(r2.net)
  })
})
