// Client UAT 16.12.2026 "Log complaint": Save → View → Submit → Email → Database. The web form saves a draft
// (POST /complaints { draft: true }) — no level-1 e-mail, CRM-check task, franchise alert, ticket alert or SLA escalation —
// then POST /complaints/:id/submit sends the level-1 e-mail. Re-Open from the ATM's complaint history uses /:id/reopen.
import { beforeAll, describe, expect, it } from 'vitest'
import { Complaint } from '../src/modules/complaints/model.js'
import { runComplaintSla, ticketOverdueJob } from '../src/modules/complaints/service.js'
import { Site } from '../src/modules/sites/model.js'
import { EmailLog, Notification, Task } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let crm: string, fr: string
let site: { siteId: string; atmId: string; frId: string }
beforeAll(async () => {
  ;[crm, fr] = (await Promise.all([EMAIL.subAdmin, EMAIL.franchisee].map(async (e) => (await login(e)).token))) as [string, string]
  site = (await Site.findOne({ frId: 'FR-UP-00305' }, { siteId: 1, atmId: 1, frId: 1 }).lean())!
})
const submitMails = (id: string) => EmailLog.find({ refId: id, templateCode: 'COMPLAINT_SUBMIT' }).lean()

describe('complaint UAT 16.12.2026 — Save → View → Submit', () => {
  it('Save: a staff draft is stored (database) with no e-mail, task or franchise alert; Submit then sends the level-1 e-mail', async () => {
    const saved = await api().post(`${P}/complaints`).set(auth(crm)).send({ atmOrSite: site.atmId, category: 'Network', subcategory: 'Network Issue', details: 'ATM offline since 9 am', reportingAuthority: 'CRM Executive (by CRM)', flm: 'Not Done', draft: true })
    expect(saved.status).toBe(201)
    const id = saved.body.complaintId
    expect(saved.body).toMatchObject({ draft: true, crmCheck: 'Pending', status: 'Open', reportingAuthority: 'CRM Executive (by CRM)' })
    expect(saved.body.history.at(-1).text).toMatch(/saved as draft/)
    expect(await submitMails(id)).toHaveLength(0)
    expect(await Task.exists({ refId: id, title: /Check and submit complaint/ })).toBeFalsy()
    expect(await Notification.exists({ refId: id, module: 'Complaint' })).toBeFalsy()
    // listed in the database (CRM-check queue) until submitted
    const q = await api().get(`${P}/complaints`).query({ crmCheck: 'Pending' }).set(auth(crm))
    expect(q.body.items.find((x: any) => x.complaintId === id)).toMatchObject({ draft: true })

    // the jobs leave a draft alone: no "no ticket" alert, no SLA escalation
    await ticketOverdueJob(Date.now() + 30 * 24 * 3_600_000)
    await runComplaintSla(Date.now() + 30 * 24 * 3_600_000)
    const still = (await Complaint.findOne({ complaintId: id }).lean())!
    expect(still.ticketAlertAt ?? null).toBeNull()
    expect(still.escalationLevel).toBe(1)

    // Submit (after the View step; changes made on Back-to-edit travel with the submit)
    const sub = await api().post(`${P}/complaints/${id}/submit`).set(auth(crm)).send({ details: 'ATM offline since 9 am, router reset tried' })
    expect(sub.status).toBe(200)
    expect(sub.body).toMatchObject({ crmCheck: 'Submitted', details: 'ATM offline since 9 am, router reset tried' })
    expect(sub.body.draft).toBeUndefined()
    expect(await submitMails(id)).toHaveLength(1)
    expect(await Notification.exists({ refId: id, module: 'Complaint', text: /has been registered/ })).toBeTruthy()
    // submitted once only
    expect((await api().post(`${P}/complaints/${id}/submit`).set(auth(crm)).send({})).status).toBe(409)
  })

  it('draft is staff only: a franchise raise with draft:true is the normal app raise (CRM-check task)', async () => {
    const r = await api().post(`${P}/complaints`).set(auth(fr)).send({ atmOrSite: site.atmId, category: 'Network', subcategory: 'Router Issue', details: 'Router lights off', flm: 'Done', draft: true })
    expect(r.status).toBe(201)
    expect(r.body.draft).toBeUndefined()
    expect(r.body.crmCheck).toBe('Pending')
    expect(await Task.exists({ refId: r.body.complaintId, title: /Check and submit complaint/ })).toBeTruthy()
  })

  it('draft must be a boolean', async () => {
    expect((await api().post(`${P}/complaints`).set(auth(crm)).send({ atmOrSite: site.atmId, category: 'Network', subcategory: 'Network Issue', draft: 'yes' })).status).toBe(400)
  })

  it('Re-Open from the ATM history: closed complaints are listed on the asset view and reopen with a reason', async () => {
    const c = await api().post(`${P}/complaints`).set(auth(crm)).send({ atmOrSite: site.atmId, category: 'UPS', subcategory: 'UPS Issue', details: 'UPS beeping', submit: true })
    expect(c.status).toBe(201)
    const id = c.body.complaintId
    await Complaint.updateOne({ complaintId: id }, { $set: { status: 'Closed', closedAt: new Date(), subStatus: 'Resolved' } })
    const hist = await api().get(`${P}/complaints/assets/${site.atmId}`).set(auth(crm))
    expect(hist.status).toBe(200)
    expect(hist.body.complaints.find((x: any) => x.complaintId === id)).toMatchObject({ status: 'Closed' })
    expect((await api().post(`${P}/complaints/${id}/reopen`).set(auth(crm)).send({ reason: 'x' })).status).toBe(400)
    const ro = await api().post(`${P}/complaints/${id}/reopen`).set(auth(crm)).send({ reason: 'Issue came back' })
    expect(ro.status).toBe(200)
    expect(ro.body.status).toBe('Open')
    expect(ro.body.reopens.length).toBe(1)
  })
})
