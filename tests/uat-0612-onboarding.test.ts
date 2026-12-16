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
  siteNumber: 'SITE-UP-BRL-T1', // client 09.12.2026: required on a Franchise registration (SITE_NUMBER_REQUIRED)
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

describe('site installation in parallel with KYC (07.12)', () => {
  it('starts only after admin approval, needs Site ID + ATM ID, creates the site now; final approval does not create it again', async () => {
    const { Site } = await import('../src/modules/sites/model.js')
    const c = await submit({ ...FORM, pinCode: '243001', panNumber: 'ABCDE1234F', dob: '1985-04-12', aadhaar: '123456789012', applicantName: 'Ravi Kumar' })
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    const id = c.body.appId
    const STAFF = { executive: 'Arjun Sethi', crmExecutive: 'Kiran Rao', targetDate: '2027-01-31' }
    const start = (body: Record<string, unknown>) => api().post(`${P}/onboarding/applications/${id}/start-installation`).set(auth(sub)).send({ ...STAFF, ...body })
    // not before the admin approval
    expect((await start({ siteId: 'SIT-BRL-01', atmId: 'BRL00001' })).body.error.code).toBe('INVALID_STATE')
    await api().post(`${P}/onboarding/applications/${id}/status`).set(auth(ph)).send({ status: 'KYC pending' }).expect(200)
    // the Site ID and the installation staff are required; client 09.12.2026: the ATM ID is optional here (entered at Tech live)
    expect((await start({ atmId: 'BRL00001' })).status).toBe(400)
    expect((await start({ siteId: 'SIT-BRL-01', atmId: 'BRL-1' })).status).toBe(400)
    expect((await start({ siteId: 'SIT-BRL-01', atmId: 'BRL00001', executive: '' })).status).toBe(400)
    const ok = await start({ siteId: 'SIT-BRL-01', atmId: 'brl00001' })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body.status).toBe('KYC pending')
    expect(ok.body.network.siteIds).toEqual(['SIT-BRL-01'])
    expect(ok.body.network.installation).toMatchObject({ siteId: 'SIT-BRL-01', atmId: 'BRL00001' })
    // UAT 08.12 LOI gate: the installation is held until Legal verifies the LOI, then opens by itself
    const { SiteInstallation } = await import('../src/modules/projects/model.js')
    expect(await SiteInstallation.findOne({ siteId: 'SIT-BRL-01' }).lean()).toBeNull()
    expect(ok.body.network.installation.pending).toMatchObject({ executive: 'Arjun Sethi', crmExecutive: 'Kiran Rao', targetDate: '2027-01-31' })
    await Site.updateOne({ siteId: 'SIT-BRL-01' }, { $set: { 'legal.LOI.upload': 'Uploaded', 'legal.LOI.verification': 'Verified', 'legal.LOI.final': 'Complete' } })
    await (await import('../src/modules/sites/lifecycle.js')).afterLegalChange('SIT-BRL-01')
    const opened = (await OnboardingApplication.findOne({ appId: id }).lean())!.network!.installation!
    const ins = await SiteInstallation.findOne({ siteId: 'SIT-BRL-01' }).lean()
    expect(ins).toMatchObject({ installId: opened.installId, status: 'In Progress', executive: 'Arjun Sethi', crmExecutive: 'Kiran Rao', targetDate: '2027-01-31' })
    // the application's KYC case is linked to the new franchise, which shows KYC In review
    const { Franchise } = await import('../src/modules/franchises/model.js')
    const linked = await KycCase.findOne({ caseId: (await OnboardingApplication.findOne({ appId: id }).lean())!.kycCaseId }).lean()
    expect(linked!.franchiseId).toBe(ok.body.network.frId)
    expect((await Franchise.findOne({ frId: ok.body.network.frId }).lean())!.kyc).toBe('In review')
    const site = await Site.findOne({ siteId: 'SIT-BRL-01' }).lean()
    expect(site!.frId).toBe(ok.body.network.frId)
    expect(site!.atmId).toBe('BRL00001')
    // site master lists it
    const list = await api().get(`${P}/sites`).set(auth(admin)).query({ q: 'SIT-BRL-01' })
    expect(list.body.items.map((x: { siteId: string }) => x.siteId)).toContain('SIT-BRL-01')
    // twice → refused
    expect((await start({ siteId: 'SIT-BRL-02', atmId: 'BRL00002' })).body.error.code).toBe('ALREADY_STARTED')
    // KYC carries on; final approval keeps the same franchise / site
    const app = await OnboardingApplication.findOne({ appId: id }).lean()
    const caseId = app!.kycCaseId!
    for (const type of ['PAN Card', 'Aadhaar', 'Rent Agreement', 'EB Bill']) await api().post(`${P}/onboarding/kyc/${caseId}/documents`).set(auth(sub)).send({ type, name: `${type}.pdf` }).expect(200)
    await api().post(`${P}/onboarding/kyc/${caseId}/verify`).set(auth(legal)).expect(200)
    for (const type of ['Aadhaar', 'Rent Agreement', 'EB Bill']) await api().post(`${P}/onboarding/kyc/${caseId}/document-review`).set(auth(legal)).send({ type, status: 'Verified' }).expect(200)
    expect((await api().post(`${P}/onboarding/kyc/${caseId}/decision`).set(auth(legal)).send({ approve: true })).body.status).toBe('Approved')
    // the KYC decision reaches the franchise created at installation
    expect((await Franchise.findOne({ frId: ok.body.network.frId }).lean())!.kyc).toBe('Verified')
    const fin = await api().post(`${P}/onboarding/applications/${id}/decision`).set(auth(ph)).send({ decision: 'Approved' })
    expect(fin.status, JSON.stringify(fin.body)).toBe(200)
    expect(fin.body.network.frId).toBe(ok.body.network.frId)
    expect(await Site.countDocuments({ frId: ok.body.network.frId })).toBe(1)
  })
})
