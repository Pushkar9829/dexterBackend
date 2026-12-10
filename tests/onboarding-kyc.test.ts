import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { KycCase, OnboardingApplication } from '../src/modules/onboarding/model.js'
import { regionKey } from '../src/modules/onboarding/service.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let sub: string, legal: string, ops: string, sa: string
beforeAll(async () => {
  ;[sub, legal, ops, sa] = (await Promise.all([EMAIL.subAdmin, EMAIL.legal, EMAIL.ops, EMAIL.superAdmin].map(async (e) => (await login(e)).token))) as [string, string, string, string]
})

const FIELDS = { pan: 'PQRSX6789L', entityType: 'Proprietorship', nameOnPan: 'Test Owner', dob: '1980-01-01', aadhaarLast4: '4321', address: 'Main Road, Pune' }

async function openCase() {
  const f = await Franchise.findOne({ tier: 'Franchise', frId: { $nin: await KycCase.distinct('franchiseId') } }).lean()
  const c = await api().post(`${P}/onboarding/kyc`).set(auth(sub)).send({ franchiseId: f!.frId, fields: FIELDS })
  expect(c.status).toBe(201)
  return c.body.caseId as string
}

describe('KYC case details edit (PATCH /onboarding/kyc/:id fields)', () => {
  it('saves details for Edit / Approve rights, validates formats, audits before/after', async () => {
    const id = await openCase()
    const r = await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(sub)).send({ fields: { entityType: 'Partnership', fatherName: ' Ram Lal ', address: '12 MG Road, Pune' } })
    expect(r.status).toBe(200)
    expect(r.body.fields).toMatchObject({ ...FIELDS, entityType: 'Partnership', fatherName: 'Ram Lal', address: '12 MG Road, Pune' })
    expect(r.body.history.at(-1)).toMatchObject({ action: 'KYC details updated', detail: 'entityType, fatherName, address' })
    const a = await AuditLog.findOne({ ref: id, action: 'KYC details updated' }).lean()
    expect(a!.before).toMatchObject({ fields: { entityType: 'Proprietorship', fatherName: null, address: 'Main Road, Pune' } })
    expect(a!.after).toMatchObject({ fields: { entityType: 'Partnership', fatherName: 'Ram Lal', address: '12 MG Road, Pune' } })
    // Approve-only reviewer (Legal: Onboarding View + Approve) may edit too
    expect((await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(legal)).send({ fields: { nameOnPan: 'Test Owner Two' } })).body.fields.nameOnPan).toBe('Test Owner Two')
    // View-only role cannot
    expect((await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(ops)).send({ fields: { address: 'Elsewhere' } })).status).toBe(403)
    // formats
    const bad = async (fields: Record<string, unknown>) => (await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(sub)).send({ fields })).status
    expect(await bad({ pan: 'ABC123' })).toBe(400)
    expect(await bad({ aadhaarLast4: '123456789012' })).toBe(400)
    expect(await bad({ aadhaar: '123456789012' })).toBe(400) // unknown key (full Aadhaar never accepted)
    expect(await bad({ dob: '01/01/1980' })).toBe(400)
    expect(await bad({ dob: '2999-01-01' })).toBe(400)
    expect(await bad({ nameOnPan: 'X' })).toBe(400)
    // unchanged values are not recorded as a change
    const same = await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(sub)).send({ fields: { pan: 'pqrsx6789l' } })
    expect(same.body.history.filter((h: { action: string }) => h.action === 'KYC details updated')).toHaveLength(2)
  })

  it('changing PAN (or name / DOB) resets the PAN check; approval then needs the check again', async () => {
    const id = await openCase()
    for (const type of ['PAN Card', 'Aadhaar', 'Rent Agreement', 'EB Bill']) await api().post(`${P}/onboarding/kyc/${id}/documents`).set(auth(sub)).send({ type, name: `${type}.pdf` }).expect(200)
    const v = await api().post(`${P}/onboarding/kyc/${id}/verify`).set(auth(legal))
    expect(v.body.api).toBeTruthy()
    expect(v.body.checklist.panActive).toBe(true)
    for (const type of ['Aadhaar', 'Rent Agreement', 'EB Bill']) await api().post(`${P}/onboarding/kyc/${id}/document-review`).set(auth(legal)).send({ type, status: 'Verified' }).expect(200)
    // address only: check result kept
    const addr = await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(sub)).send({ fields: { address: 'New address, Pune' } })
    expect(addr.body.api).toBeTruthy()
    expect(addr.body.checklist.panActive).toBe(true)
    // PAN change: check cleared
    const r = await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(sub)).send({ fields: { pan: 'abcde1234f' } })
    expect(r.status).toBe(200)
    expect(r.body.fields.pan).toBe('ABCDE1234F')
    expect(r.body.api ?? null).toBeNull()
    expect(r.body.checklist.panActive).toBe(false)
    expect(r.body.history.at(-1).detail).toContain('PAN check reset')
    const a = await AuditLog.findOne({ ref: id, action: 'KYC details updated', detail: /PAN check reset/ }).lean()
    expect(a!.before).toMatchObject({ fields: { pan: 'PQRSX6789L' }, panActive: true })
    expect(a!.after).toMatchObject({ fields: { pan: 'ABCDE1234F' }, api: null, panActive: false })
    // cannot approve until the PAN check is run again
    expect((await api().post(`${P}/onboarding/kyc/${id}/decision`).set(auth(legal)).send({ approve: true })).body.error.code).toBe('KYC_DOCS_UNVERIFIED')
    expect((await api().post(`${P}/onboarding/kyc/${id}/verify`).set(auth(legal))).body.checklist.panActive).toBe(true)
    // DOB change resets as well
    expect((await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(sub)).send({ fields: { dob: '1981-02-03' } })).body.checklist.panActive).toBe(false)
    await api().post(`${P}/onboarding/kyc/${id}/verify`).set(auth(legal)).expect(200)
    expect((await api().post(`${P}/onboarding/kyc/${id}/decision`).set(auth(legal)).send({ approve: true })).body.status).toBe('Approved')
    // approved case is locked
    expect((await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(sa)).send({ fields: { address: 'Late change' } })).body.error.code).toBe('LOCKED')
  })

  it('application approval still requires the KYC case to be approved', async () => {
    const app = await OnboardingApplication.findOne({ status: 'Under review' }).lean()
    const k = await api().post(`${P}/onboarding/applications/${app!.appId}/status`).set(auth(legal)).send({ status: 'KYC pending' })
    await api().patch(`${P}/onboarding/kyc/${k.body.kycCaseId}`).set(auth(sub)).send({ fields: { pan: 'ZZZZZ9999Z', nameOnPan: 'Edited Name' } }).expect(200)
    expect((await api().post(`${P}/onboarding/applications/${app!.appId}/decision`).set(auth(legal)).send({ decision: 'Approved' })).body.error.code).toBe('KYC_NOT_APPROVED')
  })
})

describe('KYC queue region filter and distinct regions', () => {
  it('regionKey takes the part after the last comma', () => {
    expect(regionKey('Pune, Maharashtra')).toBe('Maharashtra')
    expect(regionKey('West Region')).toBe('West Region')
    expect(regionKey('')).toBe('')
  })

  it('GET /onboarding/kyc/regions lists distinct regions with counts; ?region= filters server-side', async () => {
    await KycCase.create([
      { caseId: 'FR-APP-T001', applicant: 'A', loi: 'L1', region: 'Nashik, Testland', status: 'Under Verification', docs: [], fields: FIELDS, note: '', checklist: {}, submittedAt: new Date(), history: [] },
      { caseId: 'FR-APP-T002', applicant: 'B', loi: 'L2', region: 'Akola, testland', status: 'Approved', docs: [], fields: FIELDS, note: '', checklist: {}, submittedAt: new Date(), history: [] },
      { caseId: 'FR-APP-T003', applicant: 'C', loi: 'L3', region: 'Testland North, Elsewhere', status: 'Under Verification', docs: [], fields: FIELDS, note: '', checklist: {}, submittedAt: new Date(), history: [] },
    ])
    const r = await api().get(`${P}/onboarding/kyc/regions`).set(auth(ops))
    expect(r.status).toBe(200)
    const all = await KycCase.find({}, { region: 1 }).lean()
    const expected = [...new Set(all.map((c) => regionKey(c.region)).filter(Boolean))].sort((a, b) => a.localeCompare(b))
    expect(r.body.regions).toEqual(expected)
    expect(r.body.items.find((x: { region: string }) => x.region === 'Testland')?.count).toBe(1)
    expect(r.body.items.reduce((n: number, x: { count: number }) => n + x.count, 0)).toBe(all.filter((c) => regionKey(c.region)).length)

    const list = await api().get(`${P}/onboarding/kyc`).set(auth(ops)).query({ region: 'Testland', limit: 50 })
    expect(list.body.items.map((c: { caseId: string }) => c.caseId).sort()).toEqual(['FR-APP-T001', 'FR-APP-T002']) // case-insensitive, not "Testland North"
    const open = await api().get(`${P}/onboarding/kyc`).set(auth(ops)).query({ region: 'Testland', status: 'Under Verification' })
    expect(open.body.total).toBe(1)
    expect((await api().get(`${P}/onboarding/kyc`).set(auth(ops)).query({ region: 'Test.*' })).body.total).toBe(0) // regex-escaped
    expect((await api().get(`${P}/onboarding/kyc/regions`).set(auth((await login(EMAIL.franchisee)).token))).status).toBe(403)
  })
})

describe('applications by franchise (dossier)', () => {
  it('GET /onboarding/applications?frId= returns the application that created the franchise', async () => {
    const any = await OnboardingApplication.findOne().lean()
    await OnboardingApplication.updateOne({ appId: any!.appId }, { $set: { network: { frId: 'FR-TEST-DOSSIER', siteIds: [], skipped: [], at: new Date(), by: 'test' }, 'form.accountNumber': '50200012345678' } })
    const r = await api().get(`${P}/onboarding/applications`).set(auth(sub)).query({ frId: 'FR-TEST-DOSSIER' })
    expect(r.status).toBe(200)
    expect(r.body.total).toBe(1)
    expect(r.body.items[0].network.frId).toBe('FR-TEST-DOSSIER')
    expect(r.body.items[0].form.accountNumber).toBe('XXXXXXXXXX5678') // masked in the list too
    expect((await api().get(`${P}/onboarding/applications`).set(auth(sub)).query({ frId: 'FR-NONE' })).body.total).toBe(0)
  })
})
