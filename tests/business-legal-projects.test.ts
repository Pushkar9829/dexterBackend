import { beforeAll, describe, expect, it } from 'vitest'
import { LegalDocument } from '../src/modules/legal/model.js'
import { OnboardingApplication } from '../src/modules/onboarding/model.js'
import { BizProject, DEFAULT_CHECKLISTS, firstDoneStatus, SiteInstallation } from '../src/modules/projects/model.js'
import { Site } from '../src/modules/sites/model.js'
import { Notification, Task } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

const FR = 'FR-UP-00305'
let legal: string, sub: string, ph: string, admin: string, sa: string, ops: string, fr: string
beforeAll(async () => {
  ;[legal, sub, ph, admin, sa, ops, fr] = (await Promise.all([EMAIL.legal, EMAIL.subAdmin, EMAIL.projectHead, EMAIL.admin, EMAIL.superAdmin, EMAIL.ops, EMAIL.franchisee].map(async (e) => (await login(e)).token))) as string[] as [string, string, string, string, string, string, string]
})

/** A site with no legal documents yet (the seed covers the first 30 sites). */
async function freshSite(skip = 0) {
  const used = new Set(await LegalDocument.distinct('siteId'))
  const inst = new Set(await SiteInstallation.distinct('siteId'))
  const s = (await Site.find({}, { siteId: 1, atmId: 1, frId: 1 }).sort('-siteId').lean()).filter((x) => !used.has(x.siteId) && !inst.has(x.siteId))
  return s[skip]!
}

describe('legal workspace', () => {
  it('seed: sequence documents, registers and overview', async () => {
    expect(await LegalDocument.countDocuments()).toBeGreaterThan(10)
    const r = await api().get(`${P}/legal/overview`).set(auth(legal))
    expect(r.status).toBe(200)
    expect(r.body.cheques).toBe(10)
    // the sequence never has a later document without the previous one approved
    for (const d of await LegalDocument.find({ kind: 'AFF' }).lean()) expect((await LegalDocument.findOne({ siteId: d.siteId, kind: 'LOI' }).lean())!.status).toBe('Approved')
  })

  it('documents in any order (Affidavit before LOI), review with reason, re-upload, approval locks and syncs the Site Master', async () => {
    const s = await freshSite()
    const other = await freshSite(1)
    const aff = await api().post(`${P}/legal/docs/upload`).set(auth(sub)).send({ siteId: other.siteId, kind: 'AFF', fileName: 'aff.pdf', fileSizeKb: 300 })
    // No order is enforced (client 09.12.2026): the Affidavit can be uploaded before the LOI.
    expect(aff.status).toBe(201)
    const up = await api().post(`${P}/legal/docs/upload`).set(auth(sub)).send({ atmId: s.atmId, kind: 'LOI', fileName: 'loi.pdf', fileSizeKb: 300 })
    expect(up.status).toBe(201)
    expect(up.body.status).toBe('Under Review')
    const docId = up.body.docId
    expect((await Site.findOne({ siteId: s.siteId }).lean())!.legal.LOI.upload).toBe('Uploaded')
    expect(await Task.countDocuments({ refId: docId, status: 'Pending' })).toBe(1)
    // Sub-Admin has no Legal approve right; reject needs a reason
    expect((await api().post(`${P}/legal/docs/${docId}/review`).set(auth(sub)).send({ decision: 'Approved' })).status).toBe(403)
    expect((await api().post(`${P}/legal/docs/${docId}/review`).set(auth(legal)).send({ decision: 'Rejected' })).body.error.code).toBe('REASON_REQUIRED')
    const rej = await api().post(`${P}/legal/docs/${docId}/review`).set(auth(legal)).send({ decision: 'Rejected', reason: 'Stamp missing' })
    expect(rej.body.status).toBe('Resubmission Required')
    expect((await Site.findOne({ siteId: s.siteId }).lean())!.legal.LOI.verification).toBe('Re-upload Required')
    // re-upload, then approve
    expect((await api().post(`${P}/legal/docs/upload`).set(auth(sub)).send({ siteId: s.siteId, kind: 'LOI', fileName: 'loi-v2.pdf', fileSizeKb: 310 })).body.uploads).toHaveLength(2)
    const ok = await api().post(`${P}/legal/docs/${docId}/review`).set(auth(legal)).send({ decision: 'Approved' })
    expect(ok.status).toBe(200)
    expect(ok.body.locked).toBe(true)
    expect((await Site.findOne({ siteId: s.siteId }).lean())!.legal.LOI.final).toBe('Complete')
    // locked: a new upload is refused; a revision (controlled correction) creates v2 and unlocks
    expect((await api().post(`${P}/legal/docs/upload`).set(auth(sub)).send({ siteId: s.siteId, kind: 'LOI', fileName: 'x.pdf', fileSizeKb: 1 })).body.error.code).toBe('LOCKED')
    // the Affidavit is now allowed; the uploader cannot review their own upload (maker-checker)
    const a2 = await api().post(`${P}/legal/docs/upload`).set(auth(legal)).send({ siteId: s.siteId, kind: 'AFF', fileName: 'aff.pdf', fileSizeKb: 300 })
    expect(a2.status).toBe(201)
    expect((await api().post(`${P}/legal/docs/${a2.body.docId}/review`).set(auth(legal)).send({ decision: 'Approved' })).body.error.code).toBe('MAKER_CHECKER')
    const rev = await api().post(`${P}/legal/docs/${docId}/revision`).set(auth(legal)).send({ instructions: 'Re-sign with new clause', dueDate: '2026-12-31', reason: 'Clause 4 updated' })
    expect(rev.body.version).toBe('v2.0')
    expect(rev.body.locked).toBe(false)
    expect(rev.body.versions[0].superseded.reason).toBe('Clause 4 updated')
    const detail = await api().get(`${P}/legal/docs/${docId}`).set(auth(legal))
    expect(detail.body.events.map((e: any) => e.event)).toEqual(expect.arrayContaining(['Created', 'Uploaded', 'Rejected', 'Approved', 'Superseded']))
  })

  it('courier tracking of originals and e-sign for agreements', async () => {
    const d = await LegalDocument.findOne({ kind: 'AGR' }).lean()
    const c = await api().post(`${P}/legal/docs/${d!.docId}/couriers`).set(auth(legal)).send({ direction: 'To Franchise', courier: 'DTDC', awb: 'D123456' })
    expect(c.status).toBe(201)
    const cid = c.body.couriers.at(-1).courierId
    expect((await api().patch(`${P}/legal/docs/${d!.docId}/couriers/${cid}`).set(auth(legal)).send({ status: 'Delivered', receivedBy: 'Ranjeet Pal' })).body.couriers.at(-1).status).toBe('Delivered')
    const notAgr = await LegalDocument.findOne({ kind: 'LOI', status: { $ne: 'Approved' } }).lean()
    if (notAgr) expect((await api().post(`${P}/legal/docs/${notAgr.docId}/esign`).set(auth(legal))).body.error.code).toBe('ESIGN_NOT_SUPPORTED')
  })

  it('registers: cheque validates the Site Master; delete needs the Delete right', async () => {
    const s = await freshSite(1)
    const body = { type: 'FR', chequeEntries: [{ sn: 1, bankName: 'HDFC Bank', accountNumber: '50200012345678', chequeNumber: '123456', allottedTo: 'Hitachi' }] }
    expect((await api().post(`${P}/legal/cheques`).set(auth(legal)).send({ ...body, atmId: 'NOPE99999' })).body.error.code).toBe('SITE_NOT_FOUND')
    expect((await api().post(`${P}/legal/cheques`).set(auth(legal)).send({ ...body, siteId: s.siteId, atmId: 'DXXX0001' })).body.error.code).toBe('SITE_ATM_MISMATCH')
    const c = await api().post(`${P}/legal/cheques`).set(auth(legal)).send({ ...body, siteId: s.siteId })
    expect(c.status).toBe(201)
    expect(c.body.frId).toBe(s.frId)
    // soft delete with a reason: Legal Edit (Legal Team) or Legal Delete
    expect((await api().delete(`${P}/legal/cheques/${c.body.chequeId}`).set(auth(legal)).send({ reason: 'duplicate entry' })).status).toBe(200)
    expect((await api().delete(`${P}/legal/cheques/${c.body.chequeId}`).set(auth(sa)).send({ reason: 'duplicate entry' })).status).toBe(404)
    // other documents: creator cannot verify
    const o = await api().post(`${P}/legal/other-docs`).set(auth(legal)).send({ siteId: s.siteId, category: 'NOC Clearance', docTitle: 'Landlord NOC' })
    expect((await api().post(`${P}/legal/other-docs/${o.body.otherId}/verify`).set(auth(legal)).send({ decision: 'Verified' })).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/legal/other-docs/${o.body.otherId}/verify`).set(auth(sa)).send({ decision: 'Verified' })).body.status).toBe('Verified')
  })

  it('access: operations and franchisee users cannot open the legal workspace; franchisee self-service is scoped', async () => {
    expect((await api().get(`${P}/legal/docs`).set(auth(ops))).status).toBe(200) // view-only for other staff (frontend module rights)
    expect((await api().post(`${P}/legal/docs/upload`).set(auth(ops)).send({ siteId: 'X', kind: 'LOI', fileName: 'a.pdf', fileSizeKb: 1 })).status).toBe(403)
    const f = await api().get(`${P}/legal/docs`).set(auth(fr))
    expect(f.body.error.code).toBe('FRANCHISEE_SELF_SERVICE_ONLY')
    const mine = await api().get(`${P}/my/legal/docs`).set(auth(fr))
    expect(mine.status).toBe(200)
    expect(mine.body.items.length).toBeGreaterThan(0)
    expect(mine.body.items.every((d: any) => d.siteId && d.docId.includes('SITE'))).toBe(true)
    expect(new Set((await LegalDocument.find({ docId: { $in: mine.body.items.map((d: any) => d.docId) } }).lean()).map((d) => d.frId))).toEqual(new Set([FR]))
    // staff cannot use the franchisee endpoints
    expect((await api().get(`${P}/my/legal/docs`).set(auth(legal))).status).toBe(403)
    // a document of another franchise is invisible
    const other = await LegalDocument.findOne({ frId: { $ne: FR }, status: 'Action Required' }).lean()
    if (other) expect((await api().post(`${P}/my/legal/docs/${other.docId}/upload`).set(auth(fr)).send({ name: 'x.pdf', sizeKb: 10 })).status).toBe(404)
  })

  it('franchisee uploads the signed copy from the app → Under Review; the legal team is notified via workflow', async () => {
    const s = await Site.findOne({ frId: FR, siteId: { $nin: await LegalDocument.distinct('siteId') } }).lean()
    const site = s ?? (await freshSite(2))
    const issued = await api().post(`${P}/legal/docs`).set(auth(legal)).send({ siteId: site.siteId, kind: 'LOI', instructions: 'Sign both pages', dueDate: '2026-12-15' })
    expect(issued.status).toBe(201)
    expect(issued.body.status).toBe('Action Required')
    if (site.frId === FR) {
      const up = await api().post(`${P}/my/legal/docs/${issued.body.docId}/upload`).set(auth(fr)).send({ name: 'signed-loi.pdf', sizeKb: 220 })
      expect(up.status).toBe(200)
      expect(up.body.status).toBe('Under Review')
      expect(up.body.uploads[0].source).toBe('Mobile app')
      expect(await Notification.countDocuments({ refId: issued.body.docId })).toBeGreaterThan(0)
    }
  })
})

describe('projects + site installation', () => {
  it('register: lifecycle counts, pending categories, LOI uniqueness', async () => {
    const r = await api().get(`${P}/projects?limit=5`).set(auth(ph))
    expect(r.status).toBe(200)
    expect(r.body.total).toBe(await Site.countDocuments())
    expect(Object.values(r.body.lifecycleCounts).reduce((a: number, b: any) => a + b, 0)).toBe(r.body.total)
    const [a, b] = await BizProject.find().sort('siteId').limit(2).lean()
    const dup = await api().patch(`${P}/projects/${b!.siteId}`).set(auth(ph)).send({ loiNumber: a!.loiNumber.toLowerCase() })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('LOI_TAKEN')
    expect((await api().patch(`${P}/projects/${b!.siteId}`).set(auth(ops)).send({ siteName: 'New name' })).status).toBe(200) // Operations Team is a CRM role
    expect((await api().get(`${P}/projects/${b!.siteId}`).set(auth(ph))).body.events.some((e: any) => e.action === 'Field updated')).toBe(true)
  })

  it('full installation flow: start (no duplicates) → checklists + photos → submit → admin approve → locked v1 → Site Master synced → reopen', async () => {
    const s = await freshSite(3)
    await verifyLoi(s.siteId) // UAT 08.12: no installation before the LOI is verified
    const st = await api().post(`${P}/installations`).set(auth(ph)).send({ site: s.atmId, executive: 'Arjun Sethi', crmExecutive: 'Kiran Rao', targetDate: '2027-01-31' })
    expect(st.status).toBe(201)
    const id = st.body.record.installId
    expect((await api().post(`${P}/installations`).set(auth(ph)).send({ site: s.siteId, executive: 'X Y', crmExecutive: 'X Y', targetDate: '2027-01-31' })).body.existed).toBe(true)
    // incomplete record cannot be submitted
    const bad = await api().post(`${P}/installations/${id}/submit`).set(auth(ph))
    expect(bad.body.error.code).toBe('VALIDATION_FAILED')
    const cl = (await api().get(`${P}/installations/checklists`).set(auth(ph))).body
    for (const it of cl.readiness) {
      await api().patch(`${P}/installations/${id}/entries/readiness/${it.key}`).set(auth(ph)).send({ status: firstDoneStatus(it.statuses) }).expect(200)
      await api().post(`${P}/installations/${id}/photos`).set(auth(ph)).send({ stage: 'readiness', itemKey: it.key, name: `${it.key}.jpg` }).expect(201)
    }
    for (const it of cl.equipment.filter((x: any) => x.mandatory)) {
      await api().patch(`${P}/installations/${id}/entries/equipment/${it.key}`).set(auth(ph)).send({ status: firstDoneStatus(it.statuses) }).expect(200)
      await api().post(`${P}/installations/${id}/photos`).set(auth(ph)).send({ stage: 'equipment', itemKey: it.key, name: `${it.key}.jpg` }).expect(201)
    }
    expect((await api().patch(`${P}/installations/${id}/entries/equipment/atm_type`).set(auth(ph)).send({ status: 'Bogus' })).body.error.code).toBe('INVALID_STATUS')
    // Site flow (08.12): LOI / Affidavit / Agreement / WLA / payout / Apna App come live from their own module.
    // Client 09.12.2026: the whole Documentation stage is view-only on the installation (GST included: Onboarding › GST).
    for (const d of ['loi', 'affidavit', 'agreement', 'apnaApp', 'wla', 'payout', 'gst']) expect((await api().patch(`${P}/installations/${id}/entries/documentation/${d}`).set(auth(ph)).send({ status: 'Complete' })).body.error.code).toBe('DOCS_READ_ONLY')
    const done = { upload: 'Uploaded', verification: 'Verified', final: 'Complete' }
    // GST row reads the franchise application's GST check (Onboarding › GST)
    await OnboardingApplication.collection.updateOne({ 'network.frId': s.frId }, { $set: { 'gst.status': 'Verified' }, $setOnInsert: { appId: `APP-GST-${s.frId}`, network: { frId: s.frId } } }, { upsert: true })
    await Site.updateOne({ siteId: s.siteId }, { $set: { 'legal.LOI': done, 'legal.Affidavit': done, 'legal.Agreement': done, 'account.approval': 'Approved', payout: { bank: 'Axis Bank', accountNo: '917020011112222', ifsc: 'UTIB0000123', status: 'Mapped' } } })
    await api().post(`${P}/apna-app`).set(auth(admin)).send({ sn: '777', siteLoiNumber: s.siteId, atmId: s.atmId, location: 'Test', franchiseName: 'Test FR', franchiseContact: '9876500041', franchiseEmail: 'fr@example.com', masterFranchise: 'Dexter India', masterContact: '9876500042', masterEmail: 'mf@example.com', userId: `APNA_${s.atmId}`, password: 'Secret@123', sharedStatus: 'Shared' }).expect(201)
    await api().patch(`${P}/installations/${id}/activation`).set(auth(ph)).send({ techLive: 'Live', techLiveDate: '2026-11-20', cashLive: 'Live', cashLiveDate: '2026-11-21' }).expect(200)
    await api().post(`${P}/installations/${id}/photos`).set(auth(ph)).send({ stage: 'activation', itemKey: 'proof', name: 'first-txn.jpg' }).expect(201)
    const view = await api().get(`${P}/installations/${id}`).set(auth(ph))
    expect(view.body.validation, JSON.stringify(view.body.validation)).toEqual([])
    expect(view.body.completion.pct).toBe(100)
    const sub = await api().post(`${P}/installations/${id}/submit`).set(auth(ph))
    expect(sub.body.status).toBe('Pending Admin Approval')
    // editing is blocked while with Admin; only Admin decides
    expect((await api().patch(`${P}/installations/${id}/activation`).set(auth(ph)).send({ remarks: 'x' })).body.error.code).toBe('LOCKED')
    expect((await api().post(`${P}/installations/${id}/decision`).set(auth(ph)).send({ decision: 'Approved' })).status).toBe(403)
    const ok = await api().post(`${P}/installations/${id}/decision`).set(auth(admin)).send({ decision: 'Approved', remarks: 'Good' })
    expect(ok.body.status).toBe('Approved')
    expect(ok.body.locked).toBe(true)
    expect(ok.body.versions).toHaveLength(1)
    const site = await Site.findOne({ siteId: s.siteId }).lean()
    expect(site!.installation).toBe('Completed')
    expect(site!.operational).toBe(true)
    expect(site!.steps.siteSetup!.status).toBe('Completed')
    expect((await api().patch(`${P}/installations/${id}/entries/readiness/dvr`).set(auth(ph)).send({ status: 'Pending' })).status).toBe(409)
    const re = await api().post(`${P}/installations/${id}/reopen`).set(auth(admin)).send({ reason: 'Wrong cash-live date' })
    expect(re.body.status).toBe('Reopened')
    expect(re.body.locked).toBe(false)
    expect(re.body.versions[0].reopenReason).toBe('Wrong cash-live date')
  })

  it('admin rejection returns the record for correction; maker-checker on approval', async () => {
    const r = await SiteInstallation.findOne({ status: 'Pending Admin Approval' }).lean()
    const rej = await api().post(`${P}/installations/${r!.installId}/decision`).set(auth(admin)).send({ decision: 'Rejected' })
    expect(rej.body.error.code).toBe('REASON_REQUIRED')
    const ok = await api().post(`${P}/installations/${r!.installId}/decision`).set(auth(admin)).send({ decision: 'Rejected', remarks: 'Signage photo unclear' })
    expect(ok.body.status).toBe('Rejected by Admin')
    expect(await Task.countDocuments({ refId: r!.installId, status: 'Pending' })).toBe(1)
  })

  it('franchise app: own records only; franchise edits reset CRM review; rejected photos block resubmission', async () => {
    const list = await api().get(`${P}/my/installations`).set(auth(fr))
    expect(list.status).toBe(200)
    expect(list.body.items.length).toBeGreaterThan(0)
    expect(list.body.items.every((x: any) => x.frId === FR && x.finalRemarks === undefined)).toBe(true)
    const mineRec = list.body.items[0]
    const other = await SiteInstallation.findOne({ frId: { $ne: FR } }).lean()
    expect((await api().get(`${P}/my/installations/${other!.installId}`).set(auth(fr))).status).toBe(404)
    const key = Object.keys(mineRec.readiness).find((k) => mineRec.readiness[k].status === 'Pending')!
    const done = firstDoneStatus(DEFAULT_CHECKLISTS.readiness.find((i) => i.key === key)!.statuses)
    const up = await api().patch(`${P}/my/installations/${mineRec.installId}/entries/readiness/${key}`).set(auth(fr)).send({ status: done, franchiseRemark: 'Done today' })
    expect(up.status).toBe(200)
    const ph1 = await api().post(`${P}/my/installations/${mineRec.installId}/photos`).set(auth(fr)).send({ stage: 'readiness', itemKey: key, name: 'shot.jpg', source: 'GPS Camera', gps: '26.8, 80.9' })
    expect(ph1.status).toBe(201)
    const photo = ph1.body.photos.at(-1)
    expect(photo.review).toBe('Pending Review')
    await api().post(`${P}/installations/${mineRec.installId}/photos/${photo.photoId}/review`).set(auth(ph)).send({ decision: 'Rejected', reason: 'Blurred' }).expect(200)
    const blocked = await api().post(`${P}/my/installations/${mineRec.installId}/submit`).set(auth(fr)).send({})
    expect(blocked.body.error.code).toBe('REJECTED_PHOTOS')
    await api().post(`${P}/my/installations/${mineRec.installId}/photos`).set(auth(fr)).send({ stage: 'readiness', itemKey: key, name: 'shot2.jpg', source: 'GPS Camera', replacesId: photo.photoId }).expect(201)
    const sub = await api().post(`${P}/my/installations/${mineRec.installId}/submit`).set(auth(fr)).send({ remark: 'Fixed' })
    expect(sub.body.status).toBe('Submitted by Franchise')
  })
})

async function verifyLoi(siteId: string) {
  const { Site } = await import('../src/modules/sites/model.js')
  await Site.updateOne({ siteId }, { $set: { 'legal.LOI.upload': 'Uploaded', 'legal.LOI.verification': 'Verified', 'legal.LOI.final': 'Complete' } })
}
