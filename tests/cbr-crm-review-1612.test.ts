// UAT 16.12.2026: CBR / Cash Loading CRM review flow.
// Franchise submits (acknowledgement) → Pending Verification → CRM may correct it (new version, logged) → review page →
// "Submit for approval" (= CRM verification) → Pending Approval → Admin approves → locked (no CRM edits).
// A CRM-entered record: Save → review → Submit for approval → straight to Pending Approval (another user approves).
import { beforeAll, describe, expect, it } from 'vitest'
import { P, api, auth, useSeededDb } from './helpers.js'
import { ACK, daysAgo, loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

describe.each([
  ['cbr', 'ffm'],
  ['cash-loading', 'sf'],
] as const)('%s CRM review flow', (base, siteKey) => {
  it('franchise submit → CRM edits → submit for approval → Pending Approval → admin approve → locked', async () => {
    const atmId = s[siteKey]
    const frFile = await uploadPdf(t.fr, 'fr-slip.pdf')
    const d = await api().post(`${P}/my/${base}/records`).set(auth(t.fr)).send({ atmId, date: daysAgo(12), amountPaise: 1_000_000, fileIds: [frFile] })
    expect(d.status).toBe(201)
    const id = d.body.recordId as string

    // a franchise draft cannot be pushed to approval by the CRM (franchise acknowledges first)
    expect((await api().post(`${P}/${base}/records/${id}/submit-for-approval`).set(auth(t.crm)).send({})).body.error?.code).toBe('FRANCHISE_DRAFT')

    const sub = await api().post(`${P}/my/${base}/records/${id}/submit`).set(auth(t.fr)).send(ACK)
    expect(sub.status).toBe(200)
    expect(sub.body.status).toBe('Pending Verification')

    // the franchise can no longer edit it; the CRM checker can (version + modification log)
    expect((await api().patch(`${P}/my/${base}/records/${id}`).set(auth(t.fr)).send({ remarks: 'late change' })).status).toBe(409)
    expect((await api().patch(`${P}/${base}/records/${id}`).set(auth(t.mis)).send({ remarks: 'x' })).status).toBe(403)
    const e = await api().patch(`${P}/${base}/records/${id}`).set(auth(t.crm)).send({ amountPaise: 1_200_000, craName: 'FR', remarks: 'Corrected by CRM' })
    expect(e.status).toBe(200)
    expect(e.body).toMatchObject({ status: 'Pending Verification', amountPaise: 1_200_000, craName: 'FR', version: 2 })
    expect(e.body.modifications.map((m: { field: string }) => m.field)).toEqual(expect.arrayContaining(['amountPaise', 'craName', 'remarks']))
    expect(e.body.modifications.find((m: { field: string }) => m.field === 'amountPaise')).toMatchObject({ oldValue: '1000000', newValue: '1200000', version: 2 })
    expect(e.body.versions.at(-1).version).toBe(2)

    // view-only users cannot submit for approval
    expect((await api().post(`${P}/${base}/records/${id}/submit-for-approval`).set(auth(t.mis)).send({})).status).toBe(403)
    const fa = await api().post(`${P}/${base}/records/${id}/submit-for-approval`).set(auth(t.crm)).send({ remark: 'Checked on the review page' })
    expect(fa.status).toBe(200)
    expect(fa.body.status).toBe('Pending Approval')
    expect(fa.body.trail.verifiedBy).toBeTruthy()

    // Pending Approval: no more CRM edits, no second submit
    expect((await api().patch(`${P}/${base}/records/${id}`).set(auth(t.crm)).send({ remarks: 'again' })).status).toBe(409)
    expect((await api().post(`${P}/${base}/records/${id}/submit-for-approval`).set(auth(t.crm)).send({})).status).toBe(409)
    // the CRM cannot approve
    expect((await api().post(`${P}/${base}/records/${id}/approve`).set(auth(t.crm)).send({})).status).toBe(403)

    const ap = await api().post(`${P}/${base}/records/${id}/approve`).set(auth(t.admin)).send({})
    expect(ap.status).toBe(200)
    expect(ap.body).toMatchObject({ status: 'Approved', locked: true })

    // locked: the CRM has no right to modify it
    const locked = await api().patch(`${P}/${base}/records/${id}`).set(auth(t.crm)).send({ remarks: 'after approval' })
    expect(locked.status).toBe(409)
    expect(locked.body.error.code).toBe('NOT_EDITABLE')
    expect((await api().post(`${P}/${base}/records/${id}/submit-for-approval`).set(auth(t.crm)).send({})).status).toBe(409)
    const g = await api().get(`${P}/${base}/records/${id}`).set(auth(t.crm))
    expect(g.body).toMatchObject({ status: 'Approved', locked: true, remarks: 'Corrected by CRM' })
  })

  it('CRM-entered record → submit for approval → Pending Approval (approver must be another user)', async () => {
    const atmId = s[siteKey]
    const file = await uploadPdf(t.crm, 'crm-slip.pdf')
    const d = await api().post(`${P}/${base}/records`).set(auth(t.crm)).send({ atmId, date: daysAgo(13), amountPaise: 900_000 })
    expect(d.status).toBe(201)
    const id = d.body.recordId as string
    // documents are required before the final submit
    expect((await api().post(`${P}/${base}/records/${id}/submit-for-approval`).set(auth(t.crm)).send({})).body.error?.code).toBe('DOCUMENT_REQUIRED')
    expect((await api().patch(`${P}/${base}/records/${id}`).set(auth(t.crm)).send({ fileIds: [file] })).status).toBe(200)

    const fa = await api().post(`${P}/${base}/records/${id}/submit-for-approval`).set(auth(t.crm)).send({})
    expect(fa.status).toBe(200)
    expect(fa.body.status).toBe('Pending Approval')
    expect(fa.body.trail.submittedBy).toBeTruthy()
    expect(fa.body.trail.verifiedBy).toBe(fa.body.trail.submittedBy)
    expect(fa.body.statusLog.map((x: { status: string }) => x.status)).toEqual(expect.arrayContaining(['Submitted', 'Pending Approval']))

    const ap = await api().post(`${P}/${base}/records/${id}/approve`).set(auth(t.admin)).send({ remark: 'ok' })
    expect(ap.status).toBe(200)
    expect(ap.body).toMatchObject({ status: 'Approved', locked: true })
    expect((await api().patch(`${P}/${base}/records/${id}`).set(auth(t.crm)).send({ remarks: 'x' })).status).toBe(409)
  })
})
