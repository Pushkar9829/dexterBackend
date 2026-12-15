// Client UAT 15.12.2026 "Complaint – Operation": no Admin approval — CRM-raised complaints are submitted at once,
// app-raised ones land with the CRM Executive (check / edit / submit); on submit the level-1 e-mail is queued
// automatically (COMPLAINT_SUBMIT). New reporting authorities, FLM status, auto e-mail subject
// (Site || ATM || Issue || dd.mm.yyyy), priority "as per issue", project HPY-WLA / HPY-BM, Re-Open.
import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { Complaint } from '../src/modules/complaints/model.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { Site } from '../src/modules/sites/model.js'
import { EmailLog, Task } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let crm: string, admin: string, fr: string, eng: string
let site: { siteId: string; atmId: string; frId: string; siteType?: string }
const SUBJECT = /^(\S+) \|\| (\S+) \|\| (.+) \|\| \d{2}\.\d{2}\.\d{4}$/
beforeAll(async () => {
  ;[crm, admin, fr, eng] = (await Promise.all([EMAIL.subAdmin, EMAIL.admin, EMAIL.franchisee, EMAIL.engineer].map(async (e) => (await login(e)).token))) as [string, string, string, string]
  site = (await Site.findOne({ frId: 'FR-UP-00305' }, { siteId: 1, atmId: 1, frId: 1, siteType: 1 }).lean())!
})
const submitMails = (id: string) => EmailLog.find({ refId: id, templateCode: 'COMPLAINT_SUBMIT' }).lean()

describe('complaint UAT 15.12.2026', () => {
  it('meta: the three reporting authorities (old ones listed as legacy) and a priority per issue type', async () => {
    const m = (await api().get(`${P}/complaints/meta`).set(auth(crm))).body
    expect(m.reportingAuthorities).toEqual(['Franchise (by App)', 'CRM Executive (by CRM)', 'Field Officer (by App)'])
    expect(m.legacyReportingAuthorities).toContain('Internal monitoring (NOC)')
    expect(m.types.find((t: any) => t.category === 'Network' && t.type === 'Network Issue').priority).toBe('High')
    expect(m.types.find((t: any) => t.category === 'Branding').priority).toBe('Low')
  })

  it('site context: FR contact from the franchise mapping, project HPY-WLA / HPY-BM, RH / SSM / RM / engineer slots', async () => {
    const r = await api().get(`${P}/complaints/site-context/${site.atmId}`).set(auth(crm))
    expect(r.status).toBe(200)
    const f = (await Franchise.findOne({ frId: site.frId }, { contactMobile: 1, contactEmail: 1, name: 1 }).lean())!
    expect(r.body).toMatchObject({ siteId: site.siteId, atmId: site.atmId, frName: f.name, project: site.siteType === 'BM' ? 'HPY-BM' : 'HPY-WLA' })
    expect(r.body.frMobile).toBe(f.contactMobile || undefined)
    expect(Array.isArray(r.body.missing)).toBe(true)
    // franchise users: own sites only
    const other = (await Site.findOne({ frId: { $ne: site.frId }, atmId: { $nin: [null, ''] } }, { atmId: 1 }).lean())!
    expect((await api().get(`${P}/complaints/site-context/${other.atmId}`).set(auth(fr))).status).toBe(404)
  })

  it('CRM-raised: submitted at once (no Admin approval), FLM + auto subject + priority as per issue, level-1 e-mail queued', async () => {
    const r = await api().post(`${P}/complaints`).set(auth(crm)).send({ atmOrSite: site.atmId, category: 'Network', subcategory: 'Network Issue', details: 'ATM offline since 9 am', reportingAuthority: 'CRM Executive (by CRM)', flm: 'Not Done', submit: true })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ crmCheck: 'Submitted', reportingAuthority: 'CRM Executive (by CRM)', channel: 'CRM', priority: 'High', flm: 'Not Done', status: 'Open', subStatus: 'New', details: 'ATM offline since 9 am' })
    expect(r.body.title).toMatch(SUBJECT)
    expect(r.body.title.split(' || ').slice(0, 3)).toEqual([site.siteId, site.atmId, 'Network Issue'])
    expect(r.body.project).toMatch(/^HPY-(WLA|BM)$/)
    expect(r.body.submittedByName).toBeTruthy()
    const mails = await submitMails(r.body.complaintId)
    expect(mails).toHaveLength(1)
    expect(mails[0]!.subject).toBe(r.body.title)
    expect(mails[0]!.to.length).toBeGreaterThan(0)
    // the stored record keeps the FLM status and subject
    expect(await Complaint.findOne({ complaintId: r.body.complaintId }, { _id: 0, flm: 1, title: 1 }).lean()).toMatchObject({ flm: 'Not Done', title: r.body.title })
  })

  it('old reporting-authority values from older clients are still accepted (mapped)', async () => {
    const r = await api().post(`${P}/complaints`).set(auth(crm)).send({ atmOrSite: site.atmId, category: 'UPS', subcategory: 'UPS Issue', priority: 'Critical', title: 'UPS beeping', reportingAuthority: 'Internal monitoring (NOC)' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ reportingAuthority: 'CRM Executive (by CRM)', crmCheck: 'Submitted', priority: 'Critical', title: 'UPS beeping' })
    expect((await api().post(`${P}/complaints`).set(auth(crm)).send({ atmOrSite: site.atmId, category: 'UPS', subcategory: 'UPS Issue', reportingAuthority: 'Somebody' })).status).toBe(400)
  })

  it('app-raised → with the CRM Executive (no e-mail yet) → CRM edits and submits → level-1 e-mail', async () => {
    const raised = await api().post(`${P}/complaints`).set(auth(fr)).send({ atmOrSite: site.atmId, category: 'Network', subcategory: 'Router Issue', details: 'Router lights off', flm: 'Done' })
    expect(raised.status).toBe(201)
    const id = raised.body.complaintId
    expect(raised.body).toMatchObject({ reportingAuthority: 'Franchise (by App)', channel: 'Mobile App', crmCheck: 'Pending', subStatus: 'Pending CRM check', flm: 'Done' })
    expect(raised.body.title).toBe(`${site.siteId} || ${site.atmId} || Router Issue || ${raised.body.title.slice(-10)}`)
    expect(await submitMails(id)).toHaveLength(0)
    expect(await Task.exists({ refId: id, status: 'Pending', title: /Check and submit complaint/ })).toBeTruthy()
    // list filter for the CRM queue
    const q = await api().get(`${P}/complaints`).query({ crmCheck: 'Pending' }).set(auth(crm))
    expect(q.body.items.map((x: any) => x.complaintId)).toContain(id)
    // franchise users cannot submit; CRM changes the issue category + FLM and submits
    expect((await api().post(`${P}/complaints/${id}/submit`).set(auth(fr)).send({})).status).toBe(403)
    const s = await api().post(`${P}/complaints/${id}/submit`).set(auth(crm)).send({ subcategory: 'Network Issue', flm: 'Not Done', details: 'Router lights off; network down', note: 'Checked with FR on call' })
    expect(s.status).toBe(200)
    expect(s.body).toMatchObject({ crmCheck: 'Submitted', subcategory: 'Network Issue', flm: 'Not Done', details: 'Router lights off; network down', subStatus: 'New' })
    expect(s.body.title).toBe(`${site.siteId} || ${site.atmId} || Network Issue || ${raised.body.title.slice(-10)}`) // auto subject follows the category
    expect(s.body.history.map((h: any) => h.text).join(' | ')).toMatch(/CRM check: changed .*subcategory/)
    const mails = await submitMails(id)
    expect(mails).toHaveLength(1)
    expect(mails[0]!.subject).toBe(s.body.title)
    expect(await Task.exists({ refId: id, status: 'Pending', title: /Check and submit complaint/ })).toBeFalsy() // CRM check task closed
    expect((await api().post(`${P}/complaints/${id}/submit`).set(auth(crm)).send({})).body.error.code).toBe('ALREADY_SUBMITTED')
    expect(await AuditLog.exists({ entity: 'Complaint', ref: id, action: 'Complaint submitted (level-1 e-mail)' })).toBeTruthy()
  })

  it('assigning an app-raised complaint still in CRM check submits it (one level-1 e-mail)', async () => {
    const id = (await api().post(`${P}/complaints`).set(auth(fr)).send({ atmOrSite: site.atmId, category: 'ATM', subcategory: 'Printer Issue', details: 'Receipt printer not printing' })).body.complaintId
    const a = await api().post(`${P}/complaints/${id}/assign`).set(auth(crm)).send({ employeeId: 'EMP-014' })
    expect(a.body).toMatchObject({ crmCheck: 'Submitted', ownerName: 'Ajay Chauhan', subStatus: 'Assigned' })
    expect(await submitMails(id)).toHaveLength(1)
  })

  it('Re-Open: closed → Open / Reopened with the reason, history and audit; the SLA restarts', async () => {
    const id = (await api().post(`${P}/complaints`).set(auth(crm)).send({ atmOrSite: site.atmId, category: 'Network', subcategory: 'V-SAT Issue', submit: true })).body.complaintId
    await api().post(`${P}/complaints/${id}/assign`).set(auth(crm)).send({ employeeId: 'EMP-014' })
    expect((await api().post(`${P}/complaints/${id}/resolve`).set(auth(eng)).send({ outcome: 'Resolved', note: 'V-SAT realigned' })).body.status).toBe('Resolved')
    expect((await api().post(`${P}/complaints/${id}/close`).set(auth(admin)).send({ hdValidation: true })).body.status).toBe('Closed')
    expect((await api().post(`${P}/complaints/${id}/reopen`).set(auth(admin)).send({ reason: 'x' })).status).toBe(400) // reason mandatory
    expect((await api().post(`${P}/complaints/${id}/reopen`).set(auth(eng)).send({ reason: 'Down again' })).status).toBe(403) // like close: Verify right
    const before = Date.now()
    const ro = await api().post(`${P}/complaints/${id}/reopen`).set(auth(admin)).send({ reason: 'Network down again after closure' })
    expect(ro.status).toBe(200)
    expect(ro.body).toMatchObject({ status: 'Open', subStatus: 'Reopened', hdValidation: false })
    expect(ro.body.closedAt).toBeUndefined()
    expect(ro.body.reopens.at(-1)).toMatchObject({ reason: 'Network down again after closure' })
    expect(new Date(ro.body.slaStartAt).getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(ro.body.history.at(-1).text).toMatch(/Reopened: Network down again/)
    expect(await AuditLog.exists({ entity: 'Complaint', ref: id, action: 'Complaint reopened' })).toBeTruthy()
    expect((await api().post(`${P}/complaints/${id}/reopen`).set(auth(admin)).send({ reason: 'again please' })).body.error.code).toBe('INVALID_STATE')
  })

  it('older complaints without the new fields still read', async () => {
    const old = (await Complaint.findOne({ crmCheck: { $exists: false } }, { complaintId: 1 }).lean())!
    const r = await api().get(`${P}/complaints/${old.complaintId}`).set(auth(crm))
    expect(r.status).toBe(200)
    expect(r.body.crmCheck).toBeUndefined()
  })
})
