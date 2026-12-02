// Franchise uploads (mobile Upload Center + Legal › KYC): franchise submits with a real file, CRM / Operations verify.
import { beforeAll, describe, expect, it } from 'vitest'
import { Notification, Task } from '../src/modules/workflow/model.js'
import { P, api, auth, useSeededDb } from './helpers.js'
import { FR, loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
let otherSite = ''
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
  otherSite = s.otherFfm
})

describe('franchise uploads', () => {
  let uploadId = ''
  let fileId = ''

  it('franchise submits an Upload Center file for its own site → Pending Verification + CRM task', async () => {
    fileId = await uploadPdf(t.fr, 'readiness.pdf')
        const r = await api().post(`${P}/franchise-uploads`).set(auth(t.fr)).send({ siteId: s.ffmSite, category: 'ATM Readiness', title: 'Shutter + signage', remarks: 'Before install', fileId })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ kind: 'Upload', frId: FR, siteId: s.ffmSite, status: 'Pending Verification', file: { fileId } })
    uploadId = r.body.uploadId
    expect(uploadId).toMatch(/^UPL-\d{6}$/)
    const task = await Task.findOne({ refId: uploadId }).lean()
    expect(task).toMatchObject({ module: 'Operations', status: 'Pending' })
  })

  it('validation + scope: another franchise site → 403, file of another user → 400, KYC needs docType, staff cannot submit', async () => {
    const f2 = await uploadPdf(t.fr)
    expect((await api().post(`${P}/franchise-uploads`).set(auth(t.fr)).send({ siteId: otherSite, category: 'Other Uploads', fileId: f2 })).status).toBe(403)
    const staffFile = await uploadPdf(t.crm)
    expect((await api().post(`${P}/franchise-uploads`).set(auth(t.fr)).send({ siteId: s.ffm, category: 'Other Uploads', fileId: staffFile })).status).toBe(400)
    expect((await api().post(`${P}/franchise-uploads`).set(auth(t.fr)).send({ category: 'Other Uploads', fileId: f2 })).status).toBe(400) // site required
    expect((await api().post(`${P}/franchise-uploads`).set(auth(t.fr)).send({ kind: 'KYC', category: 'KYC', fileId: f2 })).status).toBe(400) // docType required
    expect((await api().post(`${P}/franchise-uploads`).set(auth(t.crm)).send({ siteId: s.ffm, category: 'Other Uploads', fileId: staffFile })).status).toBe(403)
  })

  it('KYC upload without a site', async () => {
    const f = await uploadPdf(t.fr, 'pan.pdf')
    const r = await api().post(`${P}/franchise-uploads`).set(auth(t.fr)).send({ kind: 'KYC', category: 'KYC', docType: 'PAN Card', docNumber: 'ABCDE1234F', fileId: f })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ kind: 'KYC', frId: FR, siteId: '', docType: 'PAN Card' })
  })

  it('listing: franchise sees only its own; CRM / Ops see all; Finance / MIS forbidden', async () => {
    const own = await api().get(`${P}/franchise-uploads`).set(auth(t.fr))
    expect(own.status).toBe(200)
    expect(own.body.items.length).toBeGreaterThanOrEqual(2)
    expect(own.body.items.every((u: any) => u.frId === FR)).toBe(true)
    expect((await api().get(`${P}/franchise-uploads?status=Pending%20Verification`).set(auth(t.crm))).body.items.some((u: any) => u.uploadId === uploadId)).toBe(true)
    expect((await api().get(`${P}/franchise-uploads`).set(auth(t.ops))).status).toBe(200)
    expect((await api().get(`${P}/franchise-uploads`).set(auth(t.finance))).status).toBe(403)
    expect((await api().get(`${P}/franchise-uploads`).set(auth(t.mis))).status).toBe(403)
  })

  it('Operations opens the file; CRM sees it but the role has no Download right (global ceiling); Finance cannot', async () => {
    expect((await api().get(`${P}/files/${fileId}/download`).set(auth(t.ops))).status).toBe(200)
    expect((await api().get(`${P}/files/${fileId}`).set(auth(t.crm))).status).toBe(200)
    expect((await api().get(`${P}/files/${fileId}/download`).set(auth(t.crm))).status).toBe(403)
    expect((await api().get(`${P}/files/${fileId}/download`).set(auth(t.fr))).status).toBe(200)
    expect([403, 404]).toContain((await api().get(`${P}/files/${fileId}/download`).set(auth(t.finance))).status)
  })

  it('review: franchise cannot; reject needs a reason; approve closes the task and notifies the franchise; no second review', async () => {
    expect((await api().post(`${P}/franchise-uploads/${uploadId}/review`).set(auth(t.fr)).send({ decision: 'Approved' })).status).toBe(403)
    expect((await api().post(`${P}/franchise-uploads/${uploadId}/review`).set(auth(t.crm)).send({ decision: 'Rejected' })).status).toBe(400)
    const r = await api().post(`${P}/franchise-uploads/${uploadId}/review`).set(auth(t.crm)).send({ decision: 'Approved', remark: 'Looks good' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ status: 'Approved', reviewRemark: 'Looks good' })
    expect((await Task.findOne({ refId: uploadId }).lean())!.status).toBe('Completed')
    expect(await Notification.countDocuments({ refId: uploadId, module: 'Uploads' })).toBeGreaterThanOrEqual(1)
    expect((await api().post(`${P}/franchise-uploads/${uploadId}/review`).set(auth(t.ops)).send({ decision: 'Rejected', remark: 'late' })).status).toBe(409)
  })
})
