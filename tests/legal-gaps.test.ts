import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { LegalDocument, LegalOtherDoc } from '../src/modules/legal/model.js'
import { expireOtherDocs } from '../src/modules/legal/service.js'
import { SiteInstallation } from '../src/modules/projects/model.js'
import { Site } from '../src/modules/sites/model.js'
import { Task } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let legal: string, sub: string, ph: string, admin: string, sa: string
beforeAll(async () => {
  ;[legal, sub, ph, admin, sa] = (await Promise.all([EMAIL.legal, EMAIL.subAdmin, EMAIL.projectHead, EMAIL.admin, EMAIL.superAdmin].map(async (e) => (await login(e)).token))) as [string, string, string, string, string]
})

/** Sites with no legal documents / installation yet (the seed covers the first sites). */
async function freshSites() {
  const used = new Set(await LegalDocument.distinct('siteId'))
  const inst = new Set(await SiteInstallation.distinct('siteId'))
  return (await Site.find({}, { siteId: 1, atmId: 1, frId: 1, district: 1, createdAt: 1 }).sort('-siteId').lean()).filter((x) => !used.has(x.siteId) && !inst.has(x.siteId))
}

describe('ATM mapped on (Site Master atmMappedAt / atmMappedBy)', () => {
  it('backfills old sites lazily from createdAt, or from the latest audited ATM ID change', async () => {
    const [a, b] = await freshSites()
    expect((await Site.findOne({ siteId: a!.siteId }).lean())!.atmMappedAt).toBeUndefined()
    const r = await api().get(`${P}/legal/sites/${a!.siteId}`).set(auth(legal))
    expect(r.status).toBe(200)
    expect(new Date(r.body.site.atmMappedAt).getTime()).toBe(new Date(a!.createdAt).getTime())
    expect(r.body.site.atmMappedBy).toBe('System (site created)')
    expect((await Site.findOne({ siteId: a!.siteId }).lean())!.atmMappedAt).toBeDefined() // persisted once
    // an audited ATM ID change wins over createdAt
    const at = new Date('2026-06-15T10:00:00Z')
    await AuditLog.create({ at, category: 'data', actor: { userId: 'U-X', name: 'Old Mapper', role: 'Admin' }, outcome: 'success', entity: 'Site', ref: b!.siteId, action: 'Site details updated', diff: [{ path: 'atmId', before: 'OLD1', after: b!.atmId }] })
    // Legal Team reads the Site Master legal part (GET /sites/:id) and gets it too
    const s = await api().get(`${P}/sites/${b!.siteId}`).set(auth(legal))
    expect(s.status).toBe(200)
    expect(s.body.access).toBe('legal')
    expect(new Date(s.body.site.atmMappedAt).toISOString()).toBe(at.toISOString())
    expect(s.body.site.atmMappedBy).toBe('Old Mapper')
  })

  it('is set when the ATM ID is changed through the sites service', async () => {
    const [, , c] = await freshSites()
    const newAtm = `TST${Date.now().toString().slice(-7)}`
    const u = await api().patch(`${P}/sites/${c!.siteId}`).set(auth(admin)).send({ atmId: newAtm })
    expect(u.status).toBe(200)
    expect(u.body.atmId).toBe(newAtm)
    const mapped = new Date(u.body.atmMappedAt).getTime()
    expect(Date.now() - mapped).toBeLessThan(60_000)
    expect(u.body.atmMappedBy).toBeTruthy()
    // other edits do not move it
    const u2 = await api().patch(`${P}/sites/${c!.siteId}`).set(auth(admin)).send({ location: 'Moved kiosk' })
    expect(new Date(u2.body.atmMappedAt).getTime()).toBe(mapped)
    expect(new Date((await api().get(`${P}/legal/sites/${newAtm}`).set(auth(legal))).body.site.atmMappedAt).getTime()).toBe(mapped)
  })
})

describe('authorised signatory per franchise site', () => {
  it('falls back to the derived text, then stores the recorded signatory (Legal Edit, audited, searchable)', async () => {
    const d = await LegalDocument.findOne({ kind: 'LOI' }).lean()
    const before = await api().get(`${P}/legal/sites/${d!.siteId}`).set(auth(legal))
    expect(before.body.site.signatorySource).toBe('Derived')
    expect(before.body.site.signatory).toMatch(/\(authorised signatory\)$/)
    expect(before.body.site.signatoryDetails).toBeNull()
    const body = { name: 'Sunita Verghese', designation: 'Proprietor', mobile: '9876501234', email: 'Sunita@Example.com' }
    // Project Head has Legal Approve but not Edit
    expect((await api().put(`${P}/legal/sites/${d!.siteId}/signatory`).set(auth(ph)).send(body)).status).toBe(403)
    expect((await api().put(`${P}/legal/sites/${d!.siteId}/signatory`).set(auth(legal)).send({ ...body, mobile: '123' })).status).toBe(400)
    const put = await api().put(`${P}/legal/sites/${d!.siteId}/signatory`).set(auth(legal)).send(body)
    expect(put.status).toBe(200)
    expect(put.body.signatorySource).toBe('Recorded')
    const after = await api().get(`${P}/legal/sites/${d!.siteId}`).set(auth(legal))
    expect(after.body.site.signatory).toBe('Sunita Verghese')
    expect(after.body.site.signatoryDetails).toMatchObject({ name: 'Sunita Verghese', designation: 'Proprietor', mobile: '9876501234', email: 'sunita@example.com' })
    expect(await AuditLog.countDocuments({ entity: 'LegalSiteProfile', ref: d!.siteId })).toBe(1)
    // change is audited with the previous value
    await api().put(`${P}/legal/sites/${d!.siteId}/signatory`).set(auth(legal)).send({ ...body, designation: 'Partner' }).expect(200)
    const last = await AuditLog.findOne({ entity: 'LegalSiteProfile', ref: d!.siteId }).sort('-at').lean()
    expect(last!.action).toBe('Authorised signatory changed')
    // the documents list search finds the site's documents by signatory
    const s = await api().get(`${P}/legal/docs?q=verghese&limit=50`).set(auth(legal))
    expect(s.status).toBe(200)
    expect(s.body.total).toBeGreaterThan(0)
    expect(s.body.items.every((x: any) => x.siteId === d!.siteId)).toBe(true)
  })

  it('GET /legal/docs rows carry the franchise name and signatory (batched), and export.csv has the same columns', async () => {
    const r = await api().get(`${P}/legal/docs?limit=200`).set(auth(legal))
    expect(r.status).toBe(200)
    const frs = new Map((await Franchise.find({}, { frId: 1, name: 1 }).lean()).map((f) => [f.frId, f.name]))
    for (const x of r.body.items) {
      expect(x.franchiseName).toBe(frs.get(x.frId) ?? null)
      if (x.signatorySource === 'Derived') expect(x.signatory).toBe(`${x.franchiseName} (authorised signatory)`)
    }
    // the site whose signatory was recorded above
    const d = await LegalDocument.findOne({ kind: 'LOI' }).lean()
    const rec = await api().get(`${P}/legal/docs?siteId=${d!.siteId}`).set(auth(legal))
    expect(rec.body.items.length).toBeGreaterThan(0)
    for (const x of rec.body.items) expect(x).toMatchObject({ signatory: 'Sunita Verghese', signatorySource: 'Recorded', franchiseName: frs.get(d!.frId) })
    const ex = await api().get(`${P}/legal/docs/export.csv?siteId=${d!.siteId}`).set(auth(legal))
    const [head, first] = ex.text.trim().split(/\r?\n/)
    expect(head).toContain('Franchise name')
    expect(head).toContain('Signatory')
    expect(first).toContain('Sunita Verghese')
    expect(first).toContain(String(frs.get(d!.frId)))
  })
})

describe('other legal documents: status by update', () => {
  it('Edit / Approve users set the status; reasons for Returned / Archived; Verified keeps maker-checker; sweep skips Archived', async () => {
    const [, , , s] = await freshSites()
    const o = await api().post(`${P}/legal/other-docs`).set(auth(legal)).send({ siteId: s!.siteId, category: 'NOC Clearance', docTitle: 'Landlord NOC', expiryDate: '2020-01-01' })
    expect(o.status).toBe(201)
    const id = o.body.otherId
    // Project Head: Approve only → status yes, details no
    expect((await api().patch(`${P}/legal/other-docs/${id}`).set(auth(ph)).send({ docTitle: 'Xy title' })).status).toBe(403)
    expect((await api().patch(`${P}/legal/other-docs/${id}`).set(auth(ph)).send({ status: 'Action Required' })).body.error.code).toBe('REASON_REQUIRED')
    const ret = await api().patch(`${P}/legal/other-docs/${id}`).set(auth(ph)).send({ status: 'Action Required', statusReason: 'Stamp paper missing' })
    expect(ret.status).toBe(200)
    expect(ret.body.status).toBe('Action Required')
    expect(ret.body.statusReason).toBe('Stamp paper missing')
    // Sub-Admin: Edit, no Approve → cannot verify
    expect((await api().patch(`${P}/legal/other-docs/${id}`).set(auth(sub)).send({ status: 'Verified' })).status).toBe(403)
    // creator cannot verify (maker-checker), another approver can
    expect((await api().patch(`${P}/legal/other-docs/${id}`).set(auth(legal)).send({ status: 'Verified' })).body.error.code).toBe('MAKER_CHECKER')
    const ver = await api().patch(`${P}/legal/other-docs/${id}`).set(auth(sa)).send({ status: 'Verified' })
    expect(ver.body.status).toBe('Verified')
    expect(ver.body.verificationDate).toBeTruthy()
    // verified = details locked, but the status can still be changed (archive with a reason)
    expect((await api().patch(`${P}/legal/other-docs/${id}`).set(auth(legal)).send({ docTitle: 'New' })).body.error.code).toBe('LOCKED')
    expect((await api().patch(`${P}/legal/other-docs/${id}`).set(auth(legal)).send({ status: 'Archived' })).body.error.code).toBe('REASON_REQUIRED')
    const arc = await api().patch(`${P}/legal/other-docs/${id}`).set(auth(legal)).send({ status: 'Archived', statusReason: 'Replaced by new NOC' })
    expect(arc.body.status).toBe('Archived')
    const ev = await api().get(`${P}/legal/other-docs/${id}`).set(auth(legal))
    expect(ev.body.events.filter((e: any) => e.event === 'Status changed').map((e: any) => e.outcome)).toEqual(expect.arrayContaining(['Action Required', 'Verified', 'Archived']))
    expect(await AuditLog.countDocuments({ entity: 'LegalOtherDoc', ref: id, action: /^Document status set to/ })).toBe(3)
    // the overnight Expired sweep still runs but leaves Archived alone
    await expireOtherDocs()
    expect((await LegalOtherDoc.findOne({ otherId: id }).lean())!.status).toBe('Archived')
    const o2 = await api().post(`${P}/legal/other-docs`).set(auth(legal)).send({ siteId: s!.siteId, category: 'Other', docTitle: 'Old bond', expiryDate: '2020-01-01' })
    await expireOtherDocs()
    expect((await LegalOtherDoc.findOne({ otherId: o2.body.otherId }).lean())!.status).toBe('Expired')
    // a plain edit of a Returned record still sends it back for review
    const o3 = await api().post(`${P}/legal/other-docs`).set(auth(legal)).send({ siteId: s!.siteId, category: 'Other', docTitle: 'Bond' })
    await api().patch(`${P}/legal/other-docs/${o3.body.otherId}`).set(auth(ph)).send({ status: 'Action Required', statusReason: 'Wrong ref' }).expect(200)
    expect((await api().patch(`${P}/legal/other-docs/${o3.body.otherId}`).set(auth(legal)).send({ docRefNumber: 'REF-9' })).body.status).toBe('Pending Review')
  })
})

describe('share a revision while the signed copy is under review', () => {
  it('supersedes the pending upload, cancels its review task and starts the new version (Legal Edit only)', async () => {
    const [, , , , , s] = await freshSites()
    const up = await api().post(`${P}/legal/docs/upload`).set(auth(sub)).send({ siteId: s!.siteId, kind: 'LOI', fileName: 'loi.pdf', fileSizeKb: 200 })
    expect(up.body.status).toBe('Under Review')
    const docId = up.body.docId
    expect(await Task.countDocuments({ refId: docId, status: 'Pending' })).toBe(1)
    const body = { instructions: 'Sign the corrected LOI', dueDate: '2026-12-31', reason: 'Wrong franchise address' }
    expect((await api().post(`${P}/legal/docs/${docId}/revision`).set(auth(ph)).send(body)).status).toBe(403)
    const rev = await api().post(`${P}/legal/docs/${docId}/revision`).set(auth(legal)).send(body)
    expect(rev.status).toBe(200)
    expect(rev.body.version).toBe('v2.0')
    expect(rev.body.status).toBe('Action Required')
    expect(rev.body.uploads[0]).toMatchObject({ decision: 'Superseded', reason: 'Wrong franchise address' })
    expect(rev.body.versions[0].superseded.reason).toBe('Wrong franchise address')
    expect(await Task.countDocuments({ refId: docId, status: 'Pending' })).toBe(0)
    expect(await Task.countDocuments({ refId: docId, status: 'Cancelled' })).toBe(1)
    expect((await Site.findOne({ siteId: s!.siteId }).lean())!.legal.LOI.upload).toBe('Pending')
    const detail = await api().get(`${P}/legal/docs/${docId}`).set(auth(legal))
    expect(detail.body.events.filter((e: any) => e.event === 'Superseded')).toHaveLength(2)
    expect(await AuditLog.countDocuments({ entity: 'LegalDocument', ref: docId, action: /superseded while under review/ })).toBe(1)
    // no upload is left awaiting review; the franchise flow continues on v2.0
    expect((await api().post(`${P}/legal/docs/${docId}/review`).set(auth(legal)).send({ decision: 'Approved' })).body.error.code).toBe('INVALID_STATE')
    const up2 = await api().post(`${P}/legal/docs/upload`).set(auth(sub)).send({ siteId: s!.siteId, kind: 'LOI', fileName: 'loi-v2.pdf', fileSizeKb: 200 })
    expect(up2.body.status).toBe('Under Review')
    expect(up2.body.uploads.at(-1).version).toBe('v2.0')
    expect((await api().post(`${P}/legal/docs/${docId}/review`).set(auth(legal)).send({ decision: 'Approved' })).body.status).toBe('Approved')
  })
})

describe('server-side search on /legal/docs', () => {
  it('matches franchise name, site district / state and ids, with server paging', async () => {
    const d = await LegalDocument.findOne({ kind: 'LOI' }).lean()
    const fr = await Franchise.findOne({ frId: d!.frId }).lean()
    const word = fr!.name.split(/\s+/).find((w) => w.length > 3)!
    const byName = await api().get(`${P}/legal/docs?q=${encodeURIComponent(word)}&limit=5`).set(auth(legal))
    expect(byName.status).toBe(200)
    expect(byName.body.items.length).toBeLessThanOrEqual(5)
    const frIds = (await Franchise.find({ name: new RegExp(word, 'i') }, { frId: 1 }).lean()).map((f) => f.frId)
    expect(byName.body.total).toBe(await LegalDocument.countDocuments({ frId: { $in: frIds } }))
    const site = await Site.findOne({ siteId: d!.siteId }).lean()
    const byDistrict = await api().get(`${P}/legal/docs?q=${encodeURIComponent(site!.district)}&limit=100`).set(auth(legal))
    expect(byDistrict.body.items.some((x: any) => x.siteId === d!.siteId)).toBe(true)
    const byId = await api().get(`${P}/legal/docs?q=${encodeURIComponent(d!.docId)}`).set(auth(legal))
    expect(byId.body.items.map((x: any) => x.docId)).toContain(d!.docId)
    expect((await api().get(`${P}/legal/docs?q=zzzz-no-such-thing`).set(auth(legal))).body.total).toBe(0)
    // combines with the other filters
    const combo = await api().get(`${P}/legal/docs?q=${encodeURIComponent(site!.district)}&kind=LOI&limit=100`).set(auth(legal))
    expect(combo.body.items.every((x: any) => x.kind === 'LOI')).toBe(true)
  })

  it('needsAction = action required or resubmission; overdue narrows the status filter instead of replacing it', async () => {
    const pendingStatuses = ['Action Required', 'Resubmission Required']
    const n = await api().get(`${P}/legal/docs?needsAction=true&limit=200`).set(auth(legal))
    expect(n.body.total).toBe(await LegalDocument.countDocuments({ status: { $in: pendingStatuses } }))
    const today = new Date().toISOString().slice(0, 10)
    const od = await api().get(`${P}/legal/docs?overdue=true&status=Resubmission%20Required&limit=200`).set(auth(legal))
    expect(od.body.total).toBe(await LegalDocument.countDocuments({ status: 'Resubmission Required', dueDate: { $lt: today } }))
    expect((await api().get(`${P}/legal/docs?overdue=true&status=Approved`).set(auth(legal))).body.total).toBe(0)
    const ex = await api().get(`${P}/legal/docs/export.csv?needsAction=true`).set(auth(legal))
    expect(ex.status).toBe(200)
    expect(ex.text.trim().split(/\r?\n/).length - 1).toBe(n.body.total)
  })
})
