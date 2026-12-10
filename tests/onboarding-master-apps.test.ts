import { beforeAll, describe, expect, it } from 'vitest'
import { Franchise } from '../src/modules/franchises/model.js'
import { OnboardingApplication } from '../src/modules/onboarding/model.js'
import { submitErrors } from '../src/modules/onboarding/service.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { MASTER_FORM } from './onboarding.fixtures.js'

useSeededDb()

let sub: string, ph: string, legal: string
beforeAll(async () => {
  ;[sub, ph, legal] = (await Promise.all([EMAIL.subAdmin, EMAIL.projectHead, EMAIL.legal].map(async (e) => (await login(e)).token))) as [string, string, string]
})

describe('onboarding: master / super-master applications (category-aware submit validation)', () => {
  it('submitErrors: unit needs the site step (Sumit STEP1_REQUIRED + photo) and franchise name / contact / email; master checks the master form fields', () => {
    expect(Object.keys(submitErrors('Franchise', {})).sort()).toEqual(
      ['applicantPhoto', 'businessType', 'circle', 'city', 'contactNumber', 'district', 'email', 'franchiseName', 'landmark', 'latitude', 'longitude', 'nearbyAtmAvailable', 'pinCode', 'plan', 'projectType', 'rbiCategory', 'siteAddress', 'siteName', 'siteType', 'state', 'tisType'],
    )
    expect(submitErrors('Master Franchise', MASTER_FORM)).toEqual({})
    expect(submitErrors('Super Master Franchise', { ...MASTER_FORM, franchiseCategory: 'Super Master Franchise' })).toEqual({})
    const e = submitErrors('Master Franchise', {})
    expect(e).not.toHaveProperty('siteName')
    expect(e).not.toHaveProperty('contactNumber')
    expect(e).not.toHaveProperty('email')
    for (const k of ['franchiseName', 'territoryType', 'state', 'district', 'proposedOperationalTerritory', 'applicationSource', 'applicantType', 'businessTypeNature', 'businessEmail', 'businessMobile', 'applicantAuthorizedPersonName', 'personalMobile', 'registeredPermanentAddress', 'cityDistrict', 'addressState', 'pinCode', 'officeOwnership', 'officeAddress', 'investmentCapacity', 'existingBusinessOccupation', 'bankName', 'branchName', 'beneficiaryName', 'bankAccountNumber', 'confirmBankAccountNumber', 'ifscCode', 'accountType', 'declarationInfoAccuracy', 'declarationKycConsent', 'agreementTermsAccepted', 'declarationPlace', 'declarationDate', 'signatoryName'])
      expect(e, k).toHaveProperty(k)
    // conditional rules and formats (as the wizard's validateMasterSection)
    expect(submitErrors('Master Franchise', { ...MASTER_FORM, applicationSource: 'Referral', referredBy: '' })).toHaveProperty('referredBy')
    expect(submitErrors('Master Franchise', { ...MASTER_FORM, applicantType: 'Individual', legalBusinessName: '' })).toEqual({})
    expect(submitErrors('Master Franchise', { ...MASTER_FORM, commSameAsPermanent: 'No', communicationAddress: '' })).toHaveProperty('communicationAddress')
    expect(submitErrors('Master Franchise', { ...MASTER_FORM, confirmBankAccountNumber: '50100012345679' }).confirmBankAccountNumber).toMatch(/do not match/)
    expect(submitErrors('Master Franchise', { ...MASTER_FORM, ifscCode: 'HDFC1234' })).toHaveProperty('ifscCode')
    expect(submitErrors('Master Franchise', { ...MASTER_FORM, pinCode: '2500' })).toHaveProperty('pinCode')
    expect(submitErrors('Master Franchise', { ...MASTER_FORM, businessMobile: '12345' })).toHaveProperty('businessMobile')
    expect(submitErrors('Master Franchise', { ...MASTER_FORM, businessEmail: 'nope' })).toHaveProperty('businessEmail')
    expect(submitErrors('Master Franchise', { ...MASTER_FORM, pan: 'BAD' })).toHaveProperty('pan')
  })

  it('a complete master application submits (no siteName / contactNumber / email needed)', async () => {
    const r = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ applicantName: MASTER_FORM.franchiseName, applicantEmail: MASTER_FORM.businessEmail, type: 'Master Franchise', form: MASTER_FORM, submit: true })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(r.body.status).toBe('Under review')
    expect(r.body.type).toBe('Master Franchise')
    expect(r.body.city).toBe('Meerut') // from cityDistrict
    expect(r.body.applicantEmail).toBe(MASTER_FORM.businessEmail)
  })

  it('a super-master draft saved first, then submitted by PUT, also passes', async () => {
    const form = { ...MASTER_FORM, franchiseCategory: 'Super Master Franchise', franchiseName: 'Western UP Super Network' }
    const d = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ type: 'Super Master Franchise', form: { ...form, signatoryName: '' } })
    expect(d.status).toBe(201)
    expect(d.body.status).toBe('Draft')
    // missing master field -> refused with the master field listed (not the unit fields)
    const bad = await api().put(`${P}/onboarding/applications/${d.body.appId}`).set(auth(sub)).send({ type: 'Super Master Franchise', form: { ...form, signatoryName: '' }, submit: true })
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('INCOMPLETE_APPLICATION')
    expect(bad.body.error.details.missing).toEqual(['signatoryName'])
    expect(bad.body.error.details.category).toBe('master')
    const ok = await api().put(`${P}/onboarding/applications/${d.body.appId}`).set(auth(sub)).send({ type: 'Super Master Franchise', form, submit: true })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body.status).toBe('Under review')
    // the type stays on later edits that do not send it
    expect((await OnboardingApplication.findOne({ appId: d.body.appId }).lean())!.type).toBe('Super Master Franchise')
  })

  it('an incomplete master application is refused with the master fields, never the unit ones', async () => {
    const r = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ type: 'Master Franchise', form: { franchiseName: 'Half done' }, submit: true })
    expect(r.status).toBe(400)
    expect(r.body.error.code).toBe('INCOMPLETE_APPLICATION')
    const missing: string[] = r.body.error.details.missing
    expect(missing).toContain('territoryType')
    expect(missing).toContain('businessEmail')
    expect(missing).not.toContain('siteName')
    expect(missing).not.toContain('contactNumber')
    expect(missing).not.toContain('email')
    expect(r.body.error.details.errors.businessEmail).toBe('Business Email is required')
  })

  it('unit (franchise) applications require the site step fields, applicant photo, contact number and email', async () => {
    const r = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ type: 'Franchise', form: { franchiseName: 'Unit', state: 'Uttar Pradesh', city: 'Agra' }, submit: true })
    expect(r.status).toBe(400)
    const missing: string[] = r.body.error.details.missing
    for (const k of ['contactNumber', 'email', 'siteName', 'circle', 'district', 'pinCode', 'landmark', 'rbiCategory', 'siteAddress', 'latitude', 'longitude', 'siteType', 'tisType', 'projectType', 'businessType', 'plan', 'applicantPhoto']) expect(missing).toContain(k)
    expect(missing).not.toContain('state')
    expect(missing).not.toContain('franchiseName')
    expect(r.body.error.details.category).toBe('unit')
    // a master form sent as a unit application does not pass the unit check
    const u = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ form: MASTER_FORM, submit: true })
    expect(u.body.error.code).toBe('INCOMPLETE_APPLICATION')
    expect(u.body.error.details.missing).toContain('siteName')
  })

  it('an approved master application provisions a Master franchise (state + city from the master form)', async () => {
    const form = { ...MASTER_FORM, franchiseName: 'Ganga Doab Masters' }
    const c = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ type: 'Master Franchise', form, submit: true })
    expect(c.status).toBe(201)
    const id = c.body.appId
    const k = await api().post(`${P}/onboarding/applications/${id}/status`).set(auth(ph)).send({ status: 'KYC pending' })
    expect(k.status).toBe(200)
    const caseId = k.body.kycCaseId
    for (const type of ['PAN Card', 'Aadhaar', 'Rent Agreement', 'EB Bill']) await api().post(`${P}/onboarding/kyc/${caseId}/documents`).set(auth(sub)).send({ type, name: `${type}.pdf` }).expect(200)
    await api().post(`${P}/onboarding/kyc/${caseId}/verify`).set(auth(legal)).expect(200)
    for (const type of ['Aadhaar', 'Rent Agreement', 'EB Bill']) await api().post(`${P}/onboarding/kyc/${caseId}/document-review`).set(auth(legal)).send({ type, status: 'Verified' }).expect(200)
    const kyc = await api().post(`${P}/onboarding/kyc/${caseId}/decision`).set(auth(legal)).send({ approve: true })
    expect(kyc.body.status, JSON.stringify(kyc.body)).toBe('Approved')
    const a = await api().post(`${P}/onboarding/applications/${id}/decision`).set(auth(ph)).send({ decision: 'Approved' })
    expect(a.status, JSON.stringify(a.body)).toBe(200)
    const fr = await Franchise.findOne({ frId: a.body.network.frId }).lean()
    expect(fr!.tier).toBe('Master')
    expect(fr!.city).toBe('Meerut')
    expect(fr!.contactEmail).toBe(MASTER_FORM.businessEmail)
    expect(fr!.contactMobile).toBe(MASTER_FORM.businessMobile)
    // UAT 06.12 §20: Master Data shows the application's GST status (record and list)
    const rec = await api().get(`${P}/franchises/${fr!.frId}`).set(auth(ph))
    expect(rec.body.appGst).toMatchObject({ appId: id, status: 'Pending' })
    const list = await api().get(`${P}/franchises`).set(auth(ph)).query({ q: fr!.frId })
    expect(list.body.items.find((x: { frId: string }) => x.frId === fr!.frId).appGst.status).toBe('Pending')
  })
})
