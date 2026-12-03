import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { BeneficiaryAccount } from '../src/modules/payout/accounts/model.js'
import { BmSite } from '../src/modules/payout/business/model.js'
import { PayoutBatch, PayoutLine } from '../src/modules/payout/monthly/model.js'
import { PayoutPlan } from '../src/modules/payout/plans/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let fin: string, adm: string, sub: string, mis: string, fr: string
beforeAll(async () => {
  ;[fin, adm, sub, mis, fr] = (await Promise.all([EMAIL.finance, EMAIL.admin, EMAIL.subAdmin, EMAIL.mis, EMAIL.franchisee].map(async (e) => (await login(e)).token))) as string[] as [string, string, string, string, string]
})

describe('seeded demo data', () => {
  it('FR-UP-00305 sees its paid July lines on /payout/self/payouts', async () => {
    const r = await api().get(`${P}/payout/self/payouts`).set(auth(fr))
    expect(r.status).toBe(200)
    expect(r.body.items.length).toBeGreaterThan(0)
    expect(r.body.items.every((x: any) => x.month === '2026-07' && x.utrStatus === 'Reconciled')).toBe(true)
    expect(r.body.totals.paid).toBeGreaterThan(0)
  })
})

describe('line-level hold before release', () => {
  it('held line is skipped by the release; only another checker lifts the hold; audited as PayoutLine', async () => {
    const src = await PayoutLine.find({ batchId: 'BAT-00001', pay: 'Released' }).sort({ atmId: 1 }).limit(2).lean()
    const b = await api().post(`${P}/payout/batches`).set(auth(sub)).send({ name: 'HOLD_TEST_NOV26', month: '2026-11', type: 'Manual Payout' })
    const id = b.body.batchId
    for (const l of src) await api().put(`${P}/payout/batches/${id}/lines`).set(auth(sub)).send({ atmId: l.atmId, txn: { cash: 1500, nonCash: 200 }, taxPct: 2 }).expect(200)
    const lines = await PayoutLine.find({ batchId: id }).sort({ atmId: 1 }).lean()
    const held = lines[0]!
    const h = await api().post(`${P}/payout/batches/${id}/lines/${held.lineId}/hold`).set(auth(fin)).send({ reason: 'PAN mismatch under review' })
    expect(h.status).toBe(200)
    expect(h.body).toMatchObject({ pay: 'On Hold', manualHold: { reason: 'PAN mismatch under review' } })
    expect((await api().post(`${P}/payout/batches/${id}/lines/${held.lineId}/hold`).set(auth(fin)).send({ reason: 'again again' })).body.error.code).toBe('INVALID_STATE')
    await api().post(`${P}/payout/batches/${id}/submit`).set(auth(sub)).expect(200)
    await api().post(`${P}/payout/batches/${id}/approve`).set(auth(adm)).send({}).expect(200)
    // the debit account must be a company bank account from Company settings
    const bad = await api().post(`${P}/payout/batches/${id}/release`).set(auth(adm)).send({ paymentMode: 'NEFT', debitAccount: 'Somebody Else - 9999999999' })
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('UNKNOWN_DEBIT_ACCOUNT')
    expect(await PayoutLine.countDocuments({ batchId: id, pay: 'Released' })).toBe(0)
    // the bare account number is accepted and recorded as the account's label
    const rel = await api().post(`${P}/payout/batches/${id}/release`).set(auth(adm)).send({ paymentMode: 'NEFT', debitAccount: '5012004471' })
    expect(rel.status).toBe(200)
    expect((await PayoutBatch.findOne({ batchId: id }).lean())!.releases.at(-1)!.debitAccount).toBe('Dexter Payout Account - 5012004471')
    expect(rel.body.count).toBe(1)
    expect(rel.body.held).toBe(1)
    expect((await PayoutLine.findOne({ lineId: held.lineId }).lean())!.pay).toBe('On Hold')
    expect((await api().post(`${P}/payout/batches/${id}/lines/${held.lineId}/unhold`).set(auth(fin)).send({})).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/payout/batches/${id}/lines/${held.lineId}/unhold`).set(auth(sub)).send({})).status).toBe(403) // Sub-Admin is a maker, not a checker
    const u = await api().post(`${P}/payout/batches/${id}/lines/${held.lineId}/unhold`).set(auth(adm)).send({ note: 'PAN verified' })
    expect(u.body).toMatchObject({ pay: 'Ready', manualHold: null })
    expect((await api().post(`${P}/payout/batches/${id}/lines/${lines[1]!.lineId}/hold`).set(auth(fin)).send({ reason: 'already with bank' })).body.error.code).toBe('LINE_IN_FLIGHT')
    const audit = await api().get(`${P}/payout/audit`).query({ ref: held.lineId }).set(auth(mis))
    expect(audit.body.items.map((a: any) => a.action)).toEqual(expect.arrayContaining(['Line put on hold', 'Line hold released']))
    expect(audit.body.items.every((a: any) => /^Payout/.test(a.entity))).toBe(true)
  })
})

describe('reconciliation: reopen a resolution', () => {
  it('Custom resolution sets the net; reopening removes it, keeps it in reopenedResolutions and recomputes the line', async () => {
    const line = (await PayoutLine.findOne({ batchId: 'BAT-00004' }).sort({ atmId: 1 }).lean())!
    const r = await api().post(`${P}/payout/batches/BAT-00004/resolutions`).set(auth(fin)).send({ atmId: line.atmId, accepted: 'Custom', amount: 12345, reason: 'Agreed with franchise' })
    expect(r.status).toBe(200)
    expect((await PayoutLine.findOne({ lineId: line.lineId }).lean())!.net).toBe(12345)
    expect((await api().post(`${P}/payout/batches/BAT-00004/resolutions/NOPE0001/reopen`).set(auth(fin)).send({ reason: 'not there' })).status).toBe(404)
    const o = await api().post(`${P}/payout/batches/BAT-00004/resolutions/${line.atmId}/reopen`).set(auth(fin)).send({ reason: 'Franchise disputes the amount' })
    expect(o.status).toBe(200)
    expect(o.body.recomputed).toBe(true)
    expect(o.body.resolutions.some((x: any) => x.atmId === line.atmId)).toBe(false)
    expect(o.body.reopenedResolutions.at(-1)).toMatchObject({ atmId: line.atmId, accepted: 'Custom', reopenReason: 'Franchise disputes the amount' })
    expect((await PayoutLine.findOne({ lineId: line.lineId }).lean())!.net).not.toBe(12345)
    expect(await AuditLog.countDocuments({ entity: 'PayoutBatch', ref: 'BAT-00004', action: 'Reconciliation resolution reopened' })).toBe(1)
    expect((await api().post(`${P}/payout/batches/BAT-00001/resolutions/${line.atmId}/reopen`).set(auth(fin)).send({ reason: 'locked batch' })).body.error.code).toBe('BATCH_LOCKED')
  })
})

describe('plan re-activation (maker-checker)', () => {
  it('Inactive version → request → checker re-activates; refused for Active / superseded versions', async () => {
    const inactive = (await PayoutPlan.findOne({ code: 'PLN000658' }).lean())!
    expect(inactive.status).toBe('Inactive')
    const base = `${P}/payout/plans/PLN000658/v/${inactive.version}`
    expect((await api().post(`${P}/payout/plans/PLN000721/v/1/reactivate`).set(auth(fin)).send({ reason: 'not inactive' })).body.error.code).toBe('INVALID_STATE')
    expect((await api().post(`${base}/reactivate`).set(auth(mis)).send({ reason: 'MIS cannot' })).status).toBe(403)
    await api().post(`${base}/reactivate`).set(auth(fin)).send({ reason: 'Legacy sites back on the standard plan' }).expect(200)
    expect((await api().post(`${base}/reactivate`).set(auth(fin)).send({ reason: 'twice' })).body.error.code).toBe('PENDING_EXISTS')
    expect((await api().post(`${base}/reactivate/approve`).set(auth(fin)).send({})).body.error.code).toBe('MAKER_CHECKER')
    const ok = await api().post(`${base}/reactivate/approve`).set(auth(adm)).send({ note: 'OK' })
    expect(ok.status).toBe(200)
    expect(ok.body.status).toBe('Active')
    const p = (await PayoutPlan.findOne({ code: 'PLN000658' }).lean())!
    expect(p).toMatchObject({ status: 'Active', effectiveTo: null, reactivation: null })
  })
})

describe('BM site mapping edit (versioned, maker-checker)', () => {
  it('proposed change → checker applies it as a new version, old mapping kept', async () => {
    const bm = (await BmSite.findOne({ approval: 'Approved' }).lean())!
    const url = `${P}/payout/bm/sites/${bm.code}`
    expect((await api().patch(url).set(auth(fin)).send({ effectiveTo: '2027-03-31' })).body.error.code).toBe('VALIDATION_ERROR') // reason required
    expect((await api().patch(url).set(auth(fin)).send({ effectiveTo: bm.effectiveTo, reason: 'no change' })).body.error.code).toBe('NO_CHANGE')
    const p = await api().patch(url).set(auth(fin)).send({ effectiveTo: '2027-03-31', reason: 'Agreement ends March 2027' })
    expect(p.status).toBe(200)
    expect(p.body.pendingChange.changes).toEqual({ effectiveTo: '2027-03-31' })
    expect((await BmSite.findOne({ code: bm.code }).lean())!.effectiveTo).toBe(bm.effectiveTo) // not applied yet
    expect((await api().post(`${url}/changes/approve`).set(auth(fin)).send({})).body.error.code).toBe('MAKER_CHECKER')
    const ok = await api().post(`${url}/changes/approve`).set(auth(adm)).send({ note: 'Checked agreement' })
    expect(ok.body).toMatchObject({ version: 2, effectiveTo: '2027-03-31', pendingChange: null })
    expect(ok.body.versions[0]).toMatchObject({ version: 1, reason: 'Agreement ends March 2027' })
    expect(ok.body.versions[0].snapshot.effectiveTo).toBe(bm.effectiveTo)
    await api().patch(url).set(auth(fin)).send({ mfId: null, superMfId: null, reason: 'remove owner' }).expect(400)
  })
})

describe('Draft state: beneficiary accounts and TL rules', () => {
  it('beneficiary: save draft → edit → submit → checker approves', async () => {
    const owner = (await BeneficiaryAccount.findOne({ status: 'Active', beneficiaryType: 'Franchisee' }).lean())!
    const body = { beneficiaryType: 'Franchisee', beneficiaryId: owner.beneficiaryId, pan: 'ABCDE1234F', bank: 'Axis Bank', holder: owner.holder, accountNo: '917020000123', ifsc: 'UTIB0000917', accountType: 'Current', effectiveFrom: '2026-12-01', draft: true }
    const d = await api().post(`${P}/payout/beneficiaries`).set(auth(sub)).send(body)
    expect(d.status).toBe(201)
    expect(d.body.status).toBe('Draft')
    expect((await api().post(`${P}/payout/beneficiaries/${d.body.accountId}/approve`).set(auth(adm)).send({})).body.error.code).toBe('INVALID_STATE')
    const e = await api().patch(`${P}/payout/beneficiaries/${d.body.accountId}`).set(auth(sub)).send({ bank: 'Axis Bank Ltd' })
    expect(e.body.bank).toBe('Axis Bank Ltd')
    const s = await api().post(`${P}/payout/beneficiaries/${d.body.accountId}/submit`).set(auth(fin))
    expect(s.body.status).toBe('Pending')
    expect((await api().post(`${P}/payout/beneficiaries/${d.body.accountId}/approve`).set(auth(fin)).send({})).body.error.code).toBe('MAKER_CHECKER') // submitter
    expect((await api().patch(`${P}/payout/beneficiaries/${d.body.accountId}`).set(auth(sub)).send({ bank: 'Late edit' })).body.error.code).toBe('INVALID_STATE')
    expect((await api().post(`${P}/payout/beneficiaries/${d.body.accountId}/approve`).set(auth(adm)).send({})).body.status).toBe('Active')
  })

  it('TL rule: draft stays draft when edited; submit → Pending → approve', async () => {
    const line = (await PayoutLine.findOne({ batchId: 'BAT-00001' }).sort({ atmId: -1 }).lean())!
    const d = await api().post(`${P}/payout/tl/rules`).set(auth(sub)).send({ tlId: 'TL-107', siteAtmIds: [line.atmId], type: 'Percentage', value: 5, effectiveFrom: '2027-04-01', draft: true })
    expect(d.status).toBe(201)
    expect(d.body.status).toBe('Draft')
    expect((await api().patch(`${P}/payout/tl/rules/${d.body.ruleId}`).set(auth(sub)).send({ value: 6 })).body).toMatchObject({ status: 'Draft', value: 6 })
    expect((await api().get(`${P}/payout/tl/rules`).query({ status: 'Draft' }).set(auth(mis))).body.items.some((x: any) => x.ruleId === d.body.ruleId)).toBe(true)
    expect((await api().post(`${P}/payout/tl/rules/${d.body.ruleId}/approve`).set(auth(adm)).send({})).body.error.code).toBe('INVALID_STATE')
    expect((await api().post(`${P}/payout/tl/rules/${d.body.ruleId}/submit`).set(auth(sub))).body.status).toBe('Pending')
    expect((await api().post(`${P}/payout/tl/rules/${d.body.ruleId}/approve`).set(auth(adm)).send({})).body.status).toBe('Approved')
  })
})

describe('/payout/audit', () => {
  it('lists the Payout* entries written by normal actions (newest first)', async () => {
    const r = await api().get(`${P}/payout/audit`).query({ limit: 100 }).set(auth(mis))
    expect(r.status).toBe(200)
    const entities = new Set(r.body.items.map((a: any) => a.entity))
    for (const e of ['PayoutBatch', 'PayoutLine', 'PayoutPlan', 'PayoutBmSite', 'PayoutBeneficiary', 'PayoutTlRule']) expect(entities.has(e)).toBe(true)
    expect(await PayoutBatch.exists({ batchId: 'BAT-FR305-JUL26', status: 'Completed' })).toBeTruthy()
  })
})
