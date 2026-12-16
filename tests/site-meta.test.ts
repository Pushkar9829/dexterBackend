// /site-meta: Master Data custom fields + column prefs (org-wide), custom values per site, Task-department reminders
// and per-user drafts — the state the current app kept only in localStorage.
import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { Notification } from '../src/modules/workflow/model.js'
import { MasterDraft, MasterReminder } from '../src/modules/sitemeta/model.js'
import { User } from '../src/modules/users/model.js'
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let sa: string, admin: string, ph: string, fin: string, legal: string, ops: string, frUser: string
let siteId: string
beforeAll(async () => {
  ;[sa, admin, ph, fin, legal, ops, frUser] = (await Promise.all([EMAIL.superAdmin, EMAIL.admin, EMAIL.projectHead, EMAIL.finance, EMAIL.legal, EMAIL.ops, EMAIL.franchisee].map(async (e) => (await login(e)).token))) as [string, string, string, string, string, string, string]
  siteId = (await Site.findOne({}).lean())!.siteId
})
const S = `${P}/site-meta`

describe('site meta: columns (org-wide)', () => {
  it('starts empty; any Master Data part reads it; no-access roles, franchisees and anonymous callers are refused', async () => {
    const r = await api().get(S).set(auth(fin))
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ custom: [], hidden: [], stuckDays: 30, values: {} })
    expect((await api().get(S).set(auth(legal))).status).toBe(200)
    expect((await api().get(S).set(auth(ops))).status).toBe(403)
    expect((await api().get(S).set(auth(frUser))).status).toBe(403)
    expect((await api().get(S)).status).toBe(401)
  })

  it('Admin adds custom fields and hides columns; others cannot; duplicates and bad keys are refused; audited', async () => {
    const body = { custom: [{ key: 'cf_meter', label: 'Electricity meter no.' }, { key: 'cf_rent', label: 'Rent' }], hidden: ['plan', 'plan', 'pin'] }
    expect((await api().put(`${S}/columns`).set(auth(ph)).send(body)).status).toBe(403)
    expect((await api().put(`${S}/columns`).set(auth(fin)).send(body)).status).toBe(403)
    const r = await api().put(`${S}/columns`).set(auth(admin)).send(body)
    expect(r.status).toBe(200)
    expect(r.body.custom.map((c: any) => [c.key, c.label, c.createdBy])).toEqual([['cf_meter', 'Electricity meter no.', expect.any(String)], ['cf_rent', 'Rent', expect.any(String)]])
    expect(r.body.hidden).toEqual(['plan', 'pin'])
    const dup = await api().put(`${S}/columns`).set(auth(admin)).send({ custom: [{ key: 'cf_a', label: 'Rent' }, { key: 'cf_b', label: 'rent' }] })
    expect(dup.status).toBe(400)
    expect(dup.body.error.code).toBe('DUPLICATE_FIELD')
    expect((await api().put(`${S}/columns`).set(auth(admin)).send({ custom: [{ key: 'bad key', label: 'X' }] })).status).toBe(400)
    expect((await api().put(`${S}/columns`).set(auth(admin)).send({})).status).toBe(400)
    // hidden-only update keeps the fields (and their createdOn)
    const h = await api().put(`${S}/columns`).set(auth(sa)).send({ hidden: ['pin'] })
    expect(h.body.custom).toHaveLength(2)
    expect(h.body.custom[0].createdOn).toBe(r.body.custom[0].createdOn)
    expect((await api().get(S).set(auth(legal))).body.hidden).toEqual(['pin'])
    expect(await AuditLog.countDocuments({ entity: 'SiteMetaConfig', action: 'Site Master columns updated' })).toBe(2)
  })
})

describe('site meta: custom field values', () => {
  it('project part saves values for a site; unknown fields and missing sites are refused; finance/legal cannot write or read values', async () => {
    const r = await api().put(`${S}/values/${siteId}`).set(auth(ph)).send({ values: { cf_meter: ' MTR-001 ', cf_rent: '12000' } })
    expect(r.status).toBe(200)
    expect(r.body.values).toEqual({ cf_meter: 'MTR-001', cf_rent: '12000' })
    // an empty string clears one value; the others stay
    const c = await api().put(`${S}/values/${siteId}`).set(auth(admin)).send({ values: { cf_rent: '' } })
    expect(c.body.values).toEqual({ cf_meter: 'MTR-001' })
    const unknown = await api().put(`${S}/values/${siteId}`).set(auth(ph)).send({ values: { cf_nope: 'x' } })
    expect(unknown.status).toBe(400)
    expect(unknown.body.error.code).toBe('UNKNOWN_FIELD')
    expect((await api().put(`${S}/values/NO-SUCH-SITE`).set(auth(ph)).send({ values: { cf_meter: 'x' } })).status).toBe(404)
    expect((await api().put(`${S}/values/${siteId}`).set(auth(fin)).send({ values: { cf_meter: 'x' } })).status).toBe(403)
    expect((await api().get(S).set(auth(ph))).body.values[siteId]).toEqual({ cf_meter: 'MTR-001' })
    expect((await api().get(S).set(auth(fin))).body.values).toEqual({})
    expect(await AuditLog.countDocuments({ entity: 'Site', ref: siteId, action: 'Custom fields updated' })).toBe(2)
  })
})

describe('site meta: reminders + stuck days', () => {
  it('full Master Data access sends and lists reminders; others are refused; bad items are refused', async () => {
    const items = [{ to: 'Rahul (Project)', siteId, dept: 'Project', work: 'Site setup', pendingDays: 12 }, { to: 'Kavita (Legal)', siteId, dept: 'Legal', work: 'LOI verification', pendingDays: 40 }]
    expect((await api().post(`${S}/reminders`).set(auth(fin)).send({ items })).status).toBe(403)
    const r = await api().post(`${S}/reminders`).set(auth(ph)).send({ items })
    expect(r.status).toBe(201)
    expect(r.body.count).toBe(2)
    expect(r.body.items[0]).toMatchObject({ from: 'Task Department', siteId, dept: 'Project', reminderId: expect.stringMatching(/^REM-/) })
    expect(r.body.items[0].sentById).toBeUndefined()
    expect((await api().post(`${S}/reminders`).set(auth(ph)).send({ items: [{ ...items[0], dept: 'Nope' }] })).status).toBe(400)
    expect((await api().post(`${S}/reminders`).set(auth(ph)).send({ items: [] })).status).toBe(400)
    const list = await api().get(`${S}/reminders`).set(auth(admin))
    expect(list.body.items).toHaveLength(2)
    expect(list.body.items[0]._id).toBeUndefined()
    expect((await api().get(`${S}/reminders`).query({ siteId: 'NONE' }).set(auth(admin))).body.items).toHaveLength(0)
    expect((await api().get(`${S}/reminders`).set(auth(legal))).status).toBe(403)
  })

  it('stuck-day threshold is stored org-wide (full access, 1-365)', async () => {
    expect((await api().put(`${S}/stuck-days`).set(auth(ph)).send({ days: 45 })).body).toEqual({ stuckDays: 45 })
    expect((await api().get(S).set(auth(fin))).body.stuckDays).toBe(45)
    expect((await api().put(`${S}/stuck-days`).set(auth(ph)).send({ days: 0 })).status).toBe(400)
    expect((await api().put(`${S}/stuck-days`).set(auth(fin)).send({ days: 10 })).status).toBe(403)
  })
})

describe('site meta: drafts (per user)', () => {
  it('save / read / list / clear own drafts; other users do not see them; account numbers are never stored', async () => {
    const put = await api().put(`${S}/drafts/account-mapping`).set(auth(fin)).send({ data: { atm: 'DX1', bank: 'HDFC Bank', accountNo: '123456789012', confirmNo: '123456789012' } })
    expect(put.status).toBe(200)
    expect(put.body.draft.data).toEqual({ atm: 'DX1', bank: 'HDFC Bank' })
    expect((await MasterDraft.findOne({ key: 'account-mapping' }).lean())!.data).toEqual({ atm: 'DX1', bank: 'HDFC Bank' })
    expect((await api().get(`${S}/drafts/account-mapping`).set(auth(fin))).body.draft.data.bank).toBe('HDFC Bank')
    expect((await api().get(`${S}/drafts/account-mapping`).set(auth(admin))).body.draft).toBeNull()
    await api().put(`${S}/drafts/site-create`).set(auth(admin)).send({ data: { siteId: 'SITE-NEW-1' } })
    expect((await api().get(`${S}/drafts`).set(auth(fin))).body.items.map((d: any) => d.key)).toEqual(['account-mapping'])
    expect((await api().put(`${S}/drafts/bad key!`).set(auth(fin)).send({ data: {} })).status).toBe(400)
    expect((await api().put(`${S}/drafts/x`).set(auth(fin)).send({ data: { a: 1 } })).status).toBe(400)
    expect((await api().get(`${S}/drafts/x`).set(auth(ops))).status).toBe(403)
    expect((await api().delete(`${S}/drafts/account-mapping`).set(auth(fin))).body).toEqual({ deleted: true })
    expect((await api().get(`${S}/drafts/account-mapping`).set(auth(fin))).body.draft).toBeNull()
    expect((await api().get(`${S}/drafts/site-create`).set(auth(admin))).body.draft.data).toEqual({ siteId: 'SITE-NEW-1' })
  })
})

// client 09.12.2026: no separate Master Data approval of the site account — the mapping is checked once in Finance
// (settlement mapping / A/C change request maker-checker) and is in force as soon as it lands on the site, so the old
// approve / reject step (and its reject remark) is gone.
describe('account mapping is in force at once (no Master Data approve / reject)', () => {
  it('PUT /sites/:id/account → Approved + Active, audited; POST /sites/:id/account/decision no longer exists', async () => {
    const site = (await Site.findOne({ siteId: { $ne: siteId } }).lean())!.siteId
    const put = await api().put(`${P}/sites/${site}/account`).set(auth(fin)).send({ type: 'WLA', bank: 'HDFC Bank', holder: 'Test Holder', accountNo: '123456789012', ifsc: 'HDFC0001234', branch: 'Main' })
    expect(put.status).toBe(200)
    expect((await Site.findOne({ siteId: site }).lean())!.account).toMatchObject({ accountNo: '123456789012', approval: 'Approved', settlement: 'Active' })
    expect(await AuditLog.exists({ ref: site, action: 'Account mapping changed' })).toBeTruthy()
    expect((await api().post(`${P}/sites/${site}/account/decision`).set(auth(admin)).send({ decision: 'Rejected', remark: 'x' })).status).toBe(404)
  })
})

describe('reminders notify in-app only when the name matches exactly one active user', () => {
  it('a matching name gets a notification (case-insensitive); an unknown name is recorded only', async () => {
    const r = await api().post(`${S}/reminders`).set(auth(admin)).send({ items: [
      { to: 'rohit verma', siteId, dept: 'Project', work: 'TIS photos', pendingDays: 9 },
      { to: 'Somebody Unknown', siteId, dept: 'Legal', work: 'KYC', pendingDays: 3 },
    ] })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ count: 2, notified: 1 })
    expect(r.body.items.map((i: any) => i.notified)).toEqual([true, false])
    const n = await Notification.findOne({ userId: 'USR-006', module: 'Master Data', refId: siteId }).lean()
    expect(n!.text).toContain('TIS photos')
    // the project head sees it in their own notifications
    const mine = await api().get(`${P}/notifications`).set(auth(ph))
    expect(mine.body.items.some((x: any) => x.notificationId === n!.notificationId)).toBe(true)
    const list = await api().get(`${S}/reminders`).set(auth(admin))
    expect(list.body.items.find((x: any) => x.to === 'Somebody Unknown').notified).toBe(false)
    expect(list.body.items[0].sentById).toBeUndefined()
    expect((await AuditLog.findOne({ entity: 'MasterReminder' }).sort({ at: -1 }).lean())!.detail).toMatch(/^1 of 2 notified in-app/)
  })
})

describe('reminders to a picked user (toUserId)', () => {
  it('toUserId wins over the name: that user is notified and stored as the recipient', async () => {
    const r = await api().post(`${S}/reminders`).set(auth(admin)).send({ items: [{ to: 'Typed name that matches nobody', toUserId: 'USR-006', siteId, dept: 'Project', work: 'Picked-user reminder', pendingDays: 4 }] })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ count: 1, notified: 1, skipped: [] })
    expect(r.body.items[0]).toMatchObject({ toUserId: 'USR-006', notified: true })
    const u = await User.findOne({ userId: 'USR-006' }).lean()
    expect(r.body.items[0].to).toBe(u!.name)
    const n = await Notification.findOne({ userId: 'USR-006', text: /Picked-user reminder/ }).lean()
    expect(n).toBeTruthy()
    expect((await MasterReminder.findOne({ reminderId: r.body.items[0].reminderId }).lean())!.toUserId).toBe('USR-006')
  })

  it('an unknown or inactive toUserId is refused with 400 and nothing is recorded', async () => {
    const before = await MasterReminder.countDocuments()
    const unknown = await api().post(`${S}/reminders`).set(auth(admin)).send({ items: [{ to: 'X', toUserId: 'USR-NOPE', siteId, dept: 'Project', work: 'W', pendingDays: 1 }] })
    expect(unknown.status).toBe(400)
    expect(unknown.body.error.code).toBe('RECIPIENT_NOT_FOUND')
    const target = (await User.findOne({ email: EMAIL.mis }).lean())! // not signed in by this file
    await User.updateOne({ userId: target.userId }, { $set: { status: 'Disabled' } })
    try {
      const inactive = await api().post(`${S}/reminders`).set(auth(admin)).send({ items: [
        { to: 'ok', toUserId: 'USR-006', siteId, dept: 'Project', work: 'W', pendingDays: 1 },
        { to: target.name, toUserId: target.userId, siteId, dept: 'Legal', work: 'W', pendingDays: 1 },
      ] })
      expect(inactive.status).toBe(400)
      expect(inactive.body.error.code).toBe('RECIPIENT_INACTIVE')
    } finally {
      await User.updateOne({ userId: target.userId }, { $set: { status: 'Active' } })
    }
    expect(await MasterReminder.countDocuments()).toBe(before)
  })

  it('without toUserId the exact-name fallback still applies (older reminders / roles that cannot list users)', async () => {
    const r = await api().post(`${S}/reminders`).set(auth(admin)).send({ items: [{ to: 'ROHIT VERMA', siteId, dept: 'Project', work: 'Fallback', pendingDays: 2 }] })
    expect(r.body.items[0]).toMatchObject({ toUserId: 'USR-006', notified: true })
  })
})

describe('one-time import of browser-only reminders (importKey)', () => {
  it('keeps the original time, never notifies, and skips a key already imported', async () => {
    const notesBefore = await Notification.countDocuments({ module: 'Master Data' })
    const item = { to: 'Rohit Verma', siteId, dept: 'Project', work: 'Old local reminder', pendingDays: 30, importKey: 'REM-local-abc1', at: '2026-11-01T10:00:00.000Z' }
    const r = await api().post(`${S}/reminders`).set(auth(ph)).send({ items: [item] })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ count: 1, notified: 0, skipped: [] })
    expect(r.body.items[0].at).toBe('2026-11-01T10:00:00.000Z')
    expect(await Notification.countDocuments({ module: 'Master Data' })).toBe(notesBefore)
    const again = await api().post(`${S}/reminders`).set(auth(ph)).send({ items: [item, { ...item, importKey: 'REM-local-abc2' }] })
    expect(again.body).toMatchObject({ count: 1, skipped: ['REM-local-abc1'] })
    expect(await MasterReminder.countDocuments({ importKey: /^REM-local-abc/ })).toBe(2)
    // "at" alone (without importKey) is refused; other roles are refused as before
    expect((await api().post(`${S}/reminders`).set(auth(ph)).send({ items: [{ ...item, importKey: undefined }] })).status).toBe(400)
    expect((await api().post(`${S}/reminders`).set(auth(fin)).send({ items: [{ ...item, importKey: 'REM-local-x' }] })).status).toBe(403)
    expect((await AuditLog.findOne({ entity: 'MasterReminder', action: /imported from browser/ }).lean())).toBeTruthy()
  })
})

describe('legal document file names are kept on the site (PATCH /sites/:id/legal/:doc { fileId })', () => {
  it('stores the stored file id + original name; an unknown fileId is refused', async () => {
    const PDF = Buffer.from('%PDF-1.4\n% test document\n')
    const up = await api().post(`${P}/files`).set(auth(legal)).field('purpose', 'legal').field('entity', 'Site').field('ref', siteId).attach('file', PDF, 'LOI-signed.pdf')
    expect(up.status).toBe(201)
    const r = await api().patch(`${P}/sites/${siteId}/legal/LOI`).set(auth(legal)).send({ upload: 'Uploaded', verification: 'Pending', final: 'Pending', fileId: up.body.fileId })
    expect(r.status).toBe(200)
    expect(r.body.legal.LOI).toMatchObject({ upload: 'Uploaded', fileId: up.body.fileId, fileName: 'LOI-signed.pdf' })
    // a later status-only change keeps the file
    const v = await api().patch(`${P}/sites/${siteId}/legal/LOI`).set(auth(admin)).send({ verification: 'Re-upload Required' })
    expect(v.body.legal.LOI.fileName).toBe('LOI-signed.pdf')
    const bad = await api().patch(`${P}/sites/${siteId}/legal/LOI`).set(auth(legal)).send({ upload: 'Uploaded', fileId: 'FILE-NOPE' })
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('FILE_NOT_FOUND')
  })
})

describe('staff remap requests (server, maker-checker)', () => {
  it('the requester cannot approve their own request; another admin approves, the remap applies, all audited', async () => {
    const frs = await Franchise.find({ tier: 'Franchise', status: 'Active', 'parent.kind': 'MF' }).lean()
    let pair: { f: (typeof frs)[number]; other: { frId: string } } | undefined
    for (const f of frs) {
      const other = await Franchise.findOne({ tier: 'Master', status: 'Active', frId: { $ne: f.parent.id } }).lean()
      if (other) { pair = { f, other }; break }
    }
    const { f, other } = pair!
    const raised = await api().post(`${P}/franchises/${f.frId}/requests`).set(auth(admin)).send({ type: 'staff-remap', parent: { kind: 'MF', id: other.frId }, reason: 'Team realignment', effectiveDate: '2026-12-05' })
    expect(raised.status).toBe(201)
    const id = raised.body.requestId
    const own = await api().post(`${P}/franchises/change-requests/${id}/approve`).set(auth(admin)).send({})
    expect(own.status).toBe(403)
    expect((await Franchise.findOne({ frId: f.frId }).lean())!.parent.id).toBe(f.parent.id)
    const ok = await api().post(`${P}/franchises/change-requests/${id}/approve`).set(auth(sa)).send({ remark: 'Checked' })
    expect(ok.status).toBe(200)
    expect((await Franchise.findOne({ frId: f.frId }).lean())!.parent.id).toBe(other.frId)
    const actions = (await AuditLog.find({ ref: f.frId }).lean()).map((a) => a.action)
    expect(actions).toEqual(expect.arrayContaining([expect.stringMatching(/Staff \/ team mapping change (requested|raised)/), expect.stringMatching(/approved/)]))
  })
})
