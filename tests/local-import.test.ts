// One-time import of browser-only data (v2 /user/import-local). Only one new endpoint was needed:
// POST /complaints/:id/emails/import logs an email line the earlier app kept in the browser without sending it
// (POST …/emails would send it again, and the browser line has no recipients or body).
import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { Complaint } from '../src/modules/complaints/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let sa: string, mis: string, frUser: string, cid: string
beforeAll(async () => {
  const [a, m, f] = await Promise.all([EMAIL.superAdmin, EMAIL.mis, EMAIL.franchisee].map((x) => login(x)))
  ;[sa, mis, frUser] = [a!.token, m!.token, f!.token]
  cid = (await Complaint.findOne({ status: 'Open' }, { complaintId: 1 }).sort('complaintId').lean())!.complaintId
})

describe('POST /complaints/:id/emails/import', () => {
  const line = { importKey: 'EM-1048-1', subject: 'Docket registered for DX-001', at: '2026-10-05T10:30:00.000Z', status: 'Sent', route: 'Paras → FR', meta: 'DKT-77' }

  it('logs the line as Not sent with its original time, keeps the browser id, sends nothing; a repeat is skipped', async () => {
    const r = await api().post(`${P}/complaints/${cid}/emails/import`).set(auth(sa)).send(line)
    expect(r.status).toBe(201)
    expect(r.body.imported).toBe(true)
    expect(r.body.email).toMatchObject({ subject: line.subject, status: 'Not sent', provider: 'browser-import', importKey: 'EM-1048-1', to: [] })
    expect(r.body.email.message).toMatch(/never sent by the server/)
    expect(r.body.email.message).toContain('original status "Sent"')
    expect(new Date(r.body.email.at).toISOString()).toBe(line.at)
    const state = await api().get(`${P}/complaints/${cid}/record-state`).set(auth(sa))
    expect(state.body.emails.filter((e: any) => e.importKey === 'EM-1048-1')).toHaveLength(1)
    // importing does not change the record's last action
    expect(state.body.lastAction?.text ?? '').not.toMatch(/Docket registered/)

    const again = await api().post(`${P}/complaints/${cid}/emails/import`).set(auth(sa)).send(line)
    expect(again.status).toBe(200)
    expect(again.body).toMatchObject({ imported: false, reason: 'Already imported' })
    expect((await api().get(`${P}/complaints/${cid}/record-state`).set(auth(sa))).body.emails.filter((e: any) => e.importKey === 'EM-1048-1')).toHaveLength(1)
    expect(await AuditLog.countDocuments({ ref: cid, action: 'Complaint email imported from browser' })).toBe(1)
  })

  it('needs Complaints Edit; franchise users, bad bodies and unknown complaints are refused', async () => {
    expect((await api().post(`${P}/complaints/${cid}/emails/import`).set(auth(mis)).send({ ...line, importKey: 'EM-x' })).status).toBe(403)
    expect((await api().post(`${P}/complaints/${cid}/emails/import`).set(auth(frUser)).send({ ...line, importKey: 'EM-x' })).status).toBe(403)
    expect((await api().post(`${P}/complaints/${cid}/emails/import`).set(auth(sa)).send({ ...line, at: 'yesterday' })).status).toBe(400)
    expect((await api().post(`${P}/complaints/${cid}/emails/import`).set(auth(sa)).send({ ...line, to: ['x@y.z'] })).status).toBe(400)
    expect((await api().post(`${P}/complaints/CMP-NOPE/emails/import`).set(auth(sa)).send(line)).status).toBe(404)
  })
})
