import { beforeAll, describe, expect, it } from 'vitest'
import { Employee } from '../src/modules/employees/model.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { addHrmsExpense } from '../src/modules/hrms/api.js'
import { HrmsExpenseClaim } from '../src/modules/hrms/model.js'
import { KycCase, OnboardingApplication } from '../src/modules/onboarding/model.js'
import { Task } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { UNIT_STEP1 } from './onboarding.fixtures.js'

useSeededDb()

let sub: string, ph: string, legal: string, admin: string, finance: string, ops: string, fr: string, sa: string
beforeAll(async () => {
  ;[sub, ph, legal, admin, finance, ops, fr, sa] = (await Promise.all([EMAIL.subAdmin, EMAIL.projectHead, EMAIL.legal, EMAIL.admin, EMAIL.finance, EMAIL.ops, EMAIL.franchisee, EMAIL.superAdmin].map(async (e) => (await login(e)).token))) as [string, string, string, string, string, string, string, string]
})

// client 09.12.2026: the Site Number is required on a Franchise registration (SITE_NUMBER_REQUIRED)
const FORM = { ...UNIT_STEP1, siteNumber: 'SITE-UP-AGR-T1', siteName: 'Agra Cash Point - Agra', state: 'Uttar Pradesh', city: 'Agra', franchiseName: 'Agra Cash Point', contactNumber: '9876543210', email: 'agra.cash@example.com', shopOwnerName: 'Ravi Gupta', panNumber: 'ABCDE1234F', aadhaar: '1234 5678 9012', accountNumber: '50200012349999', corrAddress: '12 Fatehabad Road, Agra' }

describe('onboarding: applications → KYC → approval', () => {
  it('seed and list with status counts', async () => {
    const r = await api().get(`${P}/onboarding/applications`).set(auth(sub))
    expect(r.status).toBe(200)
    expect(r.body.total).toBe(16)
    expect(r.body.counts['Under review']).toBeGreaterThan(0)
    expect((await api().get(`${P}/onboarding/applications`).set(auth(fr))).status).toBe(403)
  })

  it('full flow with mandatory fields, Aadhaar minimisation, KYC gate and maker-checker', async () => {
    const missing = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ form: { siteName: 'X' }, submit: true })
    expect(missing.body.error.code).toBe('INCOMPLETE_APPLICATION')
    const c = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ form: FORM, submit: true, source: 'Referral' })
    expect(c.status).toBe(201)
    expect(c.body.status).toBe('Under review')
    const id = c.body.appId
    const stored = await OnboardingApplication.findOne({ appId: id }).lean()
    expect(stored!.form.aadhaar).toBe('XXXX-XXXX-9012')
    expect((await api().get(`${P}/onboarding/applications/${id}`).set(auth(sub))).body.form.accountNumber).toBe('XXXXXXXXXX9999')
    expect(await Task.countDocuments({ refId: id, status: 'Pending' })).toBe(1)
    // invalid transition
    expect((await api().post(`${P}/onboarding/applications/${id}/decision`).set(auth(ph)).send({ decision: 'Approved' })).body.error.code).toBe('INVALID_STATE')
    const k = await api().post(`${P}/onboarding/applications/${id}/status`).set(auth(ph)).send({ status: 'KYC pending' })
    expect(k.body.status).toBe('KYC pending')
    const caseId = k.body.kycCaseId
    expect((await KycCase.findOne({ caseId }).lean())!.fields.aadhaarLast4).toBe('9012')
    expect((await api().post(`${P}/onboarding/applications/${id}/decision`).set(auth(ph)).send({ decision: 'Approved' })).body.error.code).toBe('KYC_NOT_APPROVED')
    // KYC: Sub-Admin (opened the case) has no approve right; legal approves once documents + checklist are complete
    expect((await api().post(`${P}/onboarding/kyc/${caseId}/decision`).set(auth(sub)).send({ approve: true })).status).toBe(403)
    expect((await api().post(`${P}/onboarding/kyc/${caseId}/decision`).set(auth(legal)).send({ approve: true })).body.error.code).toBe('KYC_INCOMPLETE')
    for (const type of ['PAN Card', 'Aadhaar', 'Rent Agreement', 'EB Bill']) await api().post(`${P}/onboarding/kyc/${caseId}/documents`).set(auth(sub)).send({ type, name: `${type}.pdf` }).expect(200)
    const v = await api().post(`${P}/onboarding/kyc/${caseId}/verify`).set(auth(legal))
    expect(v.body.api.panStatus).toBe('Active')
    expect(v.body.api.nameMatch).toBeGreaterThanOrEqual(80)
    expect((await api().post(`${P}/onboarding/kyc/${caseId}/decision`).set(auth(legal)).send({ approve: true })).body.error.code).toBe('KYC_DOCS_UNVERIFIED')
    for (const type of ['Aadhaar', 'Rent Agreement', 'EB Bill']) await api().post(`${P}/onboarding/kyc/${caseId}/document-review`).set(auth(legal)).send({ type, status: 'Verified' }).expect(200)
    const ok = await api().post(`${P}/onboarding/kyc/${caseId}/decision`).set(auth(legal)).send({ approve: true })
    expect(ok.body.status).toBe('Approved')
    expect((await api().post(`${P}/onboarding/kyc/${caseId}/documents`).set(auth(sub)).send({ type: 'Aadhaar', name: 'late.pdf' })).body.error.code).toBe('LOCKED')
    // client 09.12.2026: approving the KYC approves the application too — the decision is the KYC approver's (Legal),
    // and a later Approved decision is a no-op
    const app = await api().post(`${P}/onboarding/applications/${id}/decision`).set(auth(ph)).send({ decision: 'Approved' })
    expect(app.body.status).toBe('Approved')
    expect(app.body.decision).toMatchObject({ by: 'Kavita Rao', reason: `KYC ${caseId} approved` })
  })

  it('franchise KYC case drives the franchise KYC status; resubmission needs a reason', async () => {
    const f = await Franchise.findOne({ tier: 'Franchise', kyc: { $ne: 'Verified' }, frId: { $nin: await KycCase.distinct('franchiseId') } }).lean()
    const c = await api().post(`${P}/onboarding/kyc`).set(auth(sub)).send({ franchiseId: f!.frId, fields: { pan: 'PQRSX6789L', entityType: 'Proprietorship', nameOnPan: 'Test Owner', dob: '1980-01-01', aadhaarLast4: '4321', address: 'Main Road' } })
    expect(c.status).toBe(201)
    expect((await Franchise.findOne({ frId: f!.frId }).lean())!.kyc).toBe('In review')
    expect((await api().post(`${P}/onboarding/kyc`).set(auth(sub)).send({ franchiseId: f!.frId, fields: { pan: 'PQRSX6789L', entityType: 'P', nameOnPan: 'T O', dob: '1980-01-01', aadhaarLast4: '4321', address: 'M' } })).body.error.code).toBe('DUPLICATE')
    expect((await api().post(`${P}/onboarding/kyc/${c.body.caseId}/decision`).set(auth(legal)).send({ approve: false })).body.error.code).toBe('REASON_REQUIRED')
    const r = await api().post(`${P}/onboarding/kyc/${c.body.caseId}/decision`).set(auth(legal)).send({ approve: false, reason: 'PAN copy unreadable' })
    expect(r.body.status).toBe('Resubmission requested')
    expect((await Franchise.findOne({ frId: f!.frId }).lean())!.kyc).toBe('Pending')
    // full Aadhaar numbers are refused
    expect((await api().post(`${P}/onboarding/kyc`).set(auth(sub)).send({ franchiseId: f!.frId, fields: { pan: 'PQRSX6789L', entityType: 'P', nameOnPan: 'T O', dob: '1980', aadhaarLast4: '123456789012', address: 'M' } })).status).toBe(400)
  })

  it('employee onboarding: codes, masking, activation creates the hierarchy employee', async () => {
    const e = await api().post(`${P}/onboarding/employees`).set(auth(sub)).send({ fullName: 'Nisha Verma', email: 'nisha.verma@dexterindia.in', mobile: '9811111111', department: 'Finance', designation: 'Accounts Executive', reportingManager: 'Priya Nair', profile: { accountNumber: '123456789012', aadhaar: '123412341234' } })
    expect(e.status).toBe(201)
    expect(e.body.employeeCode).toMatch(/^DITMP\d+$/)
    expect(e.body.profile.aadhaar).toBe('XXXX-XXXX-1234')
    expect((await api().get(`${P}/onboarding/employees/${e.body.onboardingId}`).set(auth(sub))).body.profile.accountNumber).toBe('XXXXXXXX9012')
    expect((await api().post(`${P}/onboarding/employees/${e.body.onboardingId}/status`).set(auth(ops)).send({ status: 'Active' })).status).toBe(403) // Operations Team: Onboarding view only (Sub-Admin may approve since the ceiling change)
    const act = await api().post(`${P}/onboarding/employees/${e.body.onboardingId}/status`).set(auth(ph)).send({ status: 'Active' })
    expect(act.body.status).toBe('Active')
    const emp = await Employee.findOne({ employeeId: act.body.employeeId }).lean()
    expect(emp!.name).toBe('Nisha Verma')
    expect(emp!.reportsTo).toBe('EMP-007')
  })
})

describe('hrms', () => {
  it('attendance: punch in/out once a day; staff without HRMS Edit only see their own rows; HR marks leave', async () => {
    const pin = await api().post(`${P}/hrms/attendance/punch-in`).set(auth(ops)).send({ location: 'Noida HO' })
    expect(pin.status).toBe(201)
    expect(['Present', 'Late']).toContain(pin.body.status)
    expect((await api().post(`${P}/hrms/attendance/punch-in`).set(auth(ops)).send({})).body.error.code).toBe('ALREADY_PUNCHED_IN')
    const out = await api().post(`${P}/hrms/attendance/punch-out`).set(auth(ops))
    expect(out.status).toBe(200)
    expect((await api().post(`${P}/hrms/attendance/punch-out`).set(auth(ops))).body.error.code).toBe('ALREADY_PUNCHED_OUT')
    const own = await api().get(`${P}/hrms/attendance?limit=200`).set(auth(ops))
    expect(own.body.items.every((r: any) => r.employeeId === 'EMP-003')).toBe(true)
    const all = await api().get(`${P}/hrms/attendance?limit=200`).set(auth(sub))
    expect(new Set(all.body.items.map((r: any) => r.employeeId)).size).toBeGreaterThan(5)
    expect(all.body.stats.total).toBeGreaterThan(20)
    expect((await api().post(`${P}/hrms/attendance/mark`).set(auth(ops)).send({ employeeId: 'EMP-006', date: '2026-11-25', status: 'On Leave', remark: 'Sick leave' })).status).toBe(403)
    const m = await api().post(`${P}/hrms/attendance/mark`).set(auth(sub)).send({ employeeId: 'EMP-006', date: '2026-11-25', status: 'On Leave', remark: 'Sick leave' })
    expect(m.body.status).toBe('On Leave')
    expect(m.body.history.at(-1).action).toBe('Marked by HR')
  })

  it('expense claim: paise only, stage-wise approval Senior → HR → Admin → Finance with maker-checker', async () => {
    expect((await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Field', items: [{ date: '2026-11-24', category: 'Field Visit Conveyance', purpose: 'Site visit', amountPaise: 123.5 }] })).status).toBe(400)
    const c = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Field', items: [{ date: '2026-11-24', category: 'Field Visit Conveyance', purpose: 'Site visit Agra', amountPaise: 45_000, route: 'Noida → Agra', km: 230 }, { date: '2026-11-24', category: 'Field Refreshments', purpose: 'Lunch', amountPaise: 25_050 }] })
    expect(c.status).toBe(201)
    expect(c.body.amountPaise).toBe(70_050)
    expect(c.body.status).toBe('Pending')
    const no = c.body.claimNo
    expect((await api().post(`${P}/hrms/expenses/${no}/decision`).set(auth(ops)).send({ decision: 'Approved' })).status).toBe(403) // no HRMS approve right
    expect((await api().post(`${P}/hrms/expenses/${no}/decision`).set(auth(ph)).send({ decision: 'Approved' })).body.stage).toBe('HR')
    expect((await api().post(`${P}/hrms/expenses/${no}/decision`).set(auth(ph)).send({ decision: 'Approved' })).body.error.code).toBe('MAKER_CHECKER') // same person twice
    expect((await api().post(`${P}/hrms/expenses/${no}/decision`).set(auth(legal)).send({ decision: 'Approved' })).status).toBe(403) // Legal Team has no HRMS Approve right
    expect((await api().post(`${P}/hrms/expenses/${no}/decision`).set(auth(sa)).send({ decision: 'Approved' })).body.stage).toBe('Admin')
    expect((await api().post(`${P}/hrms/expenses/${no}/decision`).set(auth(finance)).send({ decision: 'Approved' })).body.error.code).toBe('ROLE_REQUIRED')
    expect((await api().post(`${P}/hrms/expenses/${no}/decision`).set(auth(admin)).send({ decision: 'Approved' })).body.stage).toBe('Finance')
    const fin = await api().post(`${P}/hrms/expenses/${no}/decision`).set(auth(finance)).send({ decision: 'Approved' })
    expect(fin.body.status).toBe('Approved')
    expect(fin.body.approvals).toHaveLength(4)
    // the claimant sees only their own claims; approvers see all
    const mine = await api().get(`${P}/hrms/expenses?limit=200`).set(auth(ops))
    expect(mine.body.items.every((x: any) => x.claimantUserId === 'USR-003')).toBe(true)
    expect((await api().get(`${P}/hrms/expenses?limit=200`).set(auth(finance))).body.total).toBeGreaterThan(mine.body.total)
    const sum = await api().get(`${P}/hrms/expenses/summary`).set(auth(finance))
    expect(Number.isInteger(sum.body.totalPaise)).toBe(true)
    // rejected claims can be edited and resubmitted by the claimant
    const c2 = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [{ date: '2026-11-24', category: 'Office Stationery', purpose: 'Files', amountPaise: 9_900 }] })
    await api().post(`${P}/hrms/expenses/${c2.body.claimNo}/decision`).set(auth(ph)).send({ decision: 'Rejected', remark: 'Attach bill' }).expect(200)
    const re = await api().patch(`${P}/hrms/expenses/${c2.body.claimNo}`).set(auth(ops)).send({ items: [{ date: '2026-11-24', category: 'Office Stationery', purpose: 'Files + bill', amountPaise: 9_900, receiptName: 'bill.pdf' }], submit: true })
    expect(re.body.status).toBe('Pending')
    expect(re.body.stage).toBe('Senior')
  })

  it('addHrmsExpense contract: one claim per (source, refId); invalid input → null', async () => {
    const a = await addHrmsExpense({ source: 'Courier', refId: 'DSP-TEST-1', amountPaise: 12_500, description: 'Blue Dart outward dispatch', department: 'Administration', claimant: 'Neha Sharma' })
    const b = await addHrmsExpense({ source: 'Courier', refId: 'DSP-TEST-1', amountPaise: 99_999, description: 'again' })
    expect(a).toMatch(/^CLM-[A-Z]{3}-\d{5}$/)
    expect(b).toBe(a)
    expect(await HrmsExpenseClaim.countDocuments({ source: 'Courier', refId: 'DSP-TEST-1' })).toBe(1)
    const c = await HrmsExpenseClaim.findOne({ claimNo: a! }).lean()
    expect(c!.amountPaise).toBe(12_500)
    expect(c!.employeeId).toBe('EMP-012')
    expect(c!.items[0]!.category).toBe('Courier & Postage')
    expect(await Task.countDocuments({ refId: a!, module: 'HRMS' })).toBe(1)
    expect(await addHrmsExpense({ source: 'Field', refId: 'X-1', amountPaise: 10.5, description: 'bad' })).toBeNull()
    expect(await addHrmsExpense({ source: 'Field', refId: '', amountPaise: 100, description: 'bad' })).toBeNull()
    // same refId from another source is a different claim
    expect(await addHrmsExpense({ source: 'Other', refId: 'DSP-TEST-1', amountPaise: 100, description: 'other' })).not.toBe(a)

  })
})
