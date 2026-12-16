// Client 08.12.2026: KYC is reviewed document by document — PAN, Aadhaar, GST, MSME, Rent agreement, EB bill — each
// verified (by hand, or PAN by the API check) or rejected with a reason; approval needs every uploaded document verified.
import { beforeAll, describe, expect, it } from 'vitest'
import { Franchise } from '../src/modules/franchises/model.js'
import { KYC_DOCS, KycCase } from '../src/modules/onboarding/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let sub: string, legal: string
beforeAll(async () => {
  ;[sub, legal] = (await Promise.all([EMAIL.subAdmin, EMAIL.legal].map(async (e) => (await login(e)).token))) as [string, string]
})

const FIELDS = { pan: 'PQRSX6789L', entityType: 'Proprietorship', nameOnPan: 'Test Owner', dob: '1980-01-01', aadhaarLast4: '4321', address: 'Main Road, Pune' }
async function openCase() {
  const f = await Franchise.findOne({ tier: 'Franchise', frId: { $nin: await KycCase.distinct('franchiseId') } }).lean()
  const c = await api().post(`${P}/onboarding/kyc`).set(auth(sub)).send({ franchiseId: f!.frId, fields: FIELDS })
  expect(c.status).toBe(201)
  return { id: c.body.caseId as string, frId: f!.frId }
}
const upload = (id: string, type: string, name = `${type}.pdf`) => api().post(`${P}/onboarding/kyc/${id}/documents`).set(auth(sub)).send({ type, name })
const review = (id: string, type: string, status: 'Verified' | 'Rejected', reason?: string, who = legal) => api().post(`${P}/onboarding/kyc/${id}/document-review`).set(auth(who)).send({ type, status, ...(reason ? { reason } : {}) })
const approve = (id: string) => api().post(`${P}/onboarding/kyc/${id}/decision`).set(auth(legal)).send({ approve: true })
const doc = (body: { docs: { type: string; review?: { status: string; reason?: string; method?: string } }[] }, type: string) => body.docs.find((d) => d.type === type)!

describe('KYC per-document review (client 08.12.2026)', () => {
  it('a case lists the six documents', async () => {
    const { id } = await openCase()
    const k = await api().get(`${P}/onboarding/kyc/${id}`).set(auth(legal))
    expect(k.body.docs.map((d: { type: string }) => d.type)).toEqual([...KYC_DOCS])
  })

  it('verify / reject one by one; reject needs a reason and sends the case back; a new version is reviewed again', async () => {
    const { id, frId } = await openCase()
    expect((await review(id, 'Aadhaar', 'Verified')).body.error.code).toBe('KYC_DOC_MISSING')
    for (const t of ['PAN Card', 'Aadhaar', 'Rent Agreement', 'EB Bill']) await upload(id, t).expect(200)
    // whoever opened the case cannot review it
    expect((await review(id, 'Aadhaar', 'Verified', undefined, sub)).status).toBe(403)
    expect((await review(id, 'EB Bill', 'Rejected')).body.error.code).toBe('REASON_REQUIRED')
    const v = await review(id, 'Aadhaar', 'Verified')
    expect(v.status).toBe(200)
    expect(doc(v.body, 'Aadhaar').review).toMatchObject({ status: 'Verified', method: 'Manual' })
    const r = await review(id, 'EB Bill', 'Rejected', 'Bill older than 3 months')
    expect(r.body.status).toBe('Resubmission requested')
    expect(doc(r.body, 'EB Bill').review).toMatchObject({ status: 'Rejected', reason: 'Bill older than 3 months' })
    expect((await Franchise.findOne({ frId }).lean())!.kyc).toBe('Pending')
    // other documents can still be reviewed while waiting for the re-upload
    expect((await review(id, 'Rent Agreement', 'Verified')).status).toBe(200)
    const up = await upload(id, 'EB Bill', 'eb-new.pdf')
    expect(up.body.status).toBe('Under Verification')
    expect(doc(up.body, 'EB Bill').review ?? null).toBeNull()
    expect(doc(up.body, 'Aadhaar').review?.status).toBe('Verified')
    // PAN not verified yet → approval refused, naming it
    const no = await approve(id)
    expect(no.body.error.code).toBe('KYC_DOCS_UNVERIFIED')
    expect(no.body.error.message).toContain('PAN Card')
    await review(id, 'EB Bill', 'Verified').expect(200)
    // PAN through the API (Active) verifies the document, method API
    const api1 = await api().post(`${P}/onboarding/kyc/${id}/verify`).set(auth(legal))
    expect(doc(api1.body, 'PAN Card').review).toMatchObject({ status: 'Verified', method: 'API' })
    expect((await approve(id)).body.status).toBe('Approved')
    expect((await review(id, 'Aadhaar', 'Rejected', 'late')).body.error.code).toBe('LOCKED')
  })

  // client 09.12.2026: optional documents (GST, MSME) never block the KYC approval — only the required ones are verified
  // (the GST certificate is checked once, on the application's GST step)
  it('GST / MSME are optional and never block the approval, even when uploaded; a PAN change un-verifies the PAN document', async () => {
    const { id } = await openCase()
    for (const t of ['PAN Card', 'Aadhaar', 'Rent Agreement', 'EB Bill', 'GST']) await upload(id, t).expect(200)
    for (const t of ['PAN Card', 'Aadhaar', 'Rent Agreement', 'EB Bill']) await review(id, t, 'Verified').expect(200)
    const r = await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(sub)).send({ fields: { pan: 'ABCDE1234F' } })
    expect(doc(r.body, 'PAN Card').review ?? null).toBeNull()
    const no = await approve(id)
    expect(no.body.error.code).toBe('KYC_DOCS_UNVERIFIED')
    expect(no.body.error.message).toContain('PAN Card')
    expect(no.body.error.message).not.toContain('GST')
    await review(id, 'PAN Card', 'Verified').expect(200) // by hand this time
    expect((await approve(id)).body.status).toBe('Approved') // GST uploaded but never reviewed
  })
})
