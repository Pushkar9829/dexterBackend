// UAT 06.12.2026: admin approval before KYC, return for correction, nearby-ATM confirmation, GST later upload +
// verify, consolidated documents, and the onboarding masters (auto codes, vendors, bulk upload).
import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { KycCase, OnboardingApplication } from '../src/modules/onboarding/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { UNIT_STEP1 } from './onboarding.fixtures.js'

useSeededDb()

let admin: string, sub: string, ph: string, legal: string
beforeAll(async () => {
  ;[admin, sub, ph, legal] = (await Promise.all([EMAIL.admin, EMAIL.subAdmin, EMAIL.projectHead, EMAIL.legal].map(async (e) => (await login(e)).token))) as [string, string, string, string]
})

const FORM = {
  ...UNIT_STEP1,
  siteName: 'Bareilly Cash Point',
  state: 'Uttar Pradesh',
  city: 'Bareilly',
  district: 'Bareilly',
  franchiseName: 'Bareilly Cash Point',
  contactNumber: '9876500011',
  email: 'bareilly.cash@example.com',
  documents: [{ file: { name: 'ppt.pdf', size: 1000 } }, { file: { name: 'pan.pdf', size: 1000 } }],
}
const submit = async (form: Record<string, unknown>) => api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ form, submit: true })

describe('UAT 06.12 onboarding', () => {
  it('nearby ATM: Yes needs a row, No needs the confirmation', async () => {
    const yes = await submit({ ...FORM, nearbyAtmAvailable: 'Yes', noNearbyAtmConfirmed: undefined })
    expect(yes.body.error.details.errors.nearbyAtmAvailable).toMatch(/at least one/)
    const no = await submit({ ...FORM, nearbyAtmAvailable: 'No', noNearbyAtmConfirmed: false })
    expect(no.body.error.details.errors).toHaveProperty('noNearbyAtmConfirmed')
  })

  it('submit opens a KYC case awaiting admin approval; KYC is blocked until the admin approves (maker-checker)', async () => {
    const c = await submit(FORM)
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    const id = c.body.appId
    const app = await OnboardingApplication.findOne({ appId: id }).lean()
    expect(app!.gst?.status).toBe('Pending')
    const k = await KycCase.findOne({ caseId: app!.kycCaseId }).lean()
    expect(k!.status).toBe('Awaiting admin approval')
    expect((await api().post(`${P}/onboarding/kyc/${k!.caseId}/verify`).set(auth(legal))).body.error.code).toBe('ADMIN_APPROVAL_PENDING')
    // maker cannot approve their own application
    expect((await api().post(`${P}/onboarding/applications/${id}/status`).set(auth(sub)).send({ status: 'KYC pending' })).status).toBeGreaterThanOrEqual(403)
    // return for correction needs a note, then the maker resubmits
    expect((await api().post(`${P}/onboarding/applications/${id}/status`).set(auth(ph)).send({ status: 'Draft' })).status).toBe(400)
    const back = await api().post(`${P}/onboarding/applications/${id}/status`).set(auth(ph)).send({ status: 'Draft', note: 'PAN copy unreadable' })
    expect(back.body.status).toBe('Draft')
    await api().put(`${P}/onboarding/applications/${id}`).set(auth(sub)).send({ form: FORM, submit: true }).expect(200)
    const ok = await api().post(`${P}/onboarding/applications/${id}/status`).set(auth(ph)).send({ status: 'KYC pending' })
    expect(ok.body.status).toBe('KYC pending')
    expect(ok.body.adminApproval.by).toBe('Rohit Verma')
    expect((await KycCase.findOne({ caseId: app!.kycCaseId }).lean())!.status).toBe('Under Verification')
    expect(await AuditLog.countDocuments({ ref: id })).toBeGreaterThanOrEqual(3)
  })

  it('GST later: upload → Uploaded, verify by another user → Verified; documents list includes it', async () => {
    const c = await submit(FORM)
    const id = c.body.appId
    expect((await api().post(`${P}/onboarding/applications/${id}/gst`).set(auth(sub)).send({ name: 'gst.pdf', gstin: 'bad' })).body.error.code).toBe('GSTIN_INVALID')
    const up = await api().post(`${P}/onboarding/applications/${id}/gst`).set(auth(sub)).send({ name: 'gst.pdf', gstin: '09ABCDE1234F1Z5' })
    expect(up.body.gst.status).toBe('Uploaded')
    expect((await api().post(`${P}/onboarding/applications/${id}/gst/verify`).set(auth(ph)).send({ approve: false })).body.error.code).toBe('REASON_REQUIRED')
    const v = await api().post(`${P}/onboarding/applications/${id}/gst/verify`).set(auth(ph)).send({ approve: true })
    expect(v.body.gst.status).toBe('Verified')
    // §20: the status also shows on the KYC record
    const caseId = (await OnboardingApplication.findOne({ appId: id }).lean())!.kycCaseId
    const kyc = await api().get(`${P}/onboarding/kyc/${caseId}`).set(auth(sub))
    expect(kyc.body.appGst.status).toBe('Verified')
    expect(kyc.body.appGst.gstin).toBe('09ABCDE1234F1Z5')
    const docs = await api().get(`${P}/onboarding/applications/${id}/documents`).set(auth(sub))
    const types = docs.body.items.map((d: { type: string }) => d.type)
    expect(types).toEqual(expect.arrayContaining(['PPT', 'PAN Card', 'GST Certificate']))
  })
})

describe('UAT 06.12 masters', () => {
  it('vendors get a unique generated code; branches are mapped to a bank; bulk upload skips existing rows', async () => {
    const v1 = await api().post(`${P}/categories/vendors`).set(auth(admin)).send({ name: 'Shree Vendors', mobile: '9876500012' })
    const v2 = await api().post(`${P}/categories/vendors`).set(auth(admin)).send({ name: 'Om Vendors', code: 'HACK' })
    expect(v1.body.code).toMatch(/^VEN-\d{4}$/)
    expect(v2.body.code).toMatch(/^VEN-\d{4}$/)
    expect(v2.body.code).not.toBe(v1.body.code)
    const br = await api().post(`${P}/categories/bankBranches`).set(auth(admin)).send({ name: 'Civil Lines', category: 'State Bank of India' })
    expect(br.body.code).toMatch(/^BR-/)
    const bulk = await api().post(`${P}/categories/districts/bulk`).set(auth(admin)).send({ rows: [{ name: 'Bareilly', category: 'Uttar Pradesh' }, { name: 'Agra', category: 'Uttar Pradesh' }] })
    expect(bulk.body).toEqual({ added: 2, skipped: 0 })
    const again = await api().post(`${P}/categories/districts/bulk`).set(auth(admin)).send({ rows: [{ name: 'bareilly', category: 'uttar pradesh' }, { name: 'Pune', category: 'Maharashtra' }] })
    expect(again.body).toEqual({ added: 1, skipped: 1 })
    const all = await api().get(`${P}/categories`).set(auth(sub))
    expect(all.body.districts).toHaveLength(3)
  })
})
