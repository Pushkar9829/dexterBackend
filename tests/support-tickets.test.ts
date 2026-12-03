// Support tickets (/support): any signed-in user raises and sees only their own tickets; the desk (Super Admin / Admin /
// Sub-Admin) sees all, writes internal notes, assigns, changes status and exports. Requester close / reopen rules,
// notifications, audit and attachments.
import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { SupportTicket } from '../src/modules/support/model.js'
import { Notification } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb({ withNetwork: false })

type U = { token: string; userId: string }
let sa: U, admin: U, sub: U, ops: U, mis: U, fr: U
beforeAll(async () => {
  const go = async (e: string): Promise<U> => {
    const l = await login(e)
    return { token: l.token, userId: l.user.userId }
  }
  ;[sa, admin, sub, ops, mis, fr] = (await Promise.all([EMAIL.superAdmin, EMAIL.admin, EMAIL.subAdmin, EMAIL.ops, EMAIL.mis, EMAIL.franchisee].map(go))) as [U, U, U, U, U, U]
})

const T = (u: U) => auth(u.token)
const raise = (u: U, over: Record<string, unknown> = {}) =>
  api()
    .post(`${P}/support/tickets`)
    .set(T(u))
    .send({ subject: 'CBR EOD mismatch on ATM-MH-1024', category: 'Operations & CBR', priority: 'High', description: 'Variance with switch counter', ...over })
async function upload(u: U, name = 'proof.pdf') {
  const r = await api().post(`${P}/files`).set(T(u)).attach('file', Buffer.from('%PDF-1.4\n% ticket proof\n'), name)
  expect(r.status).toBe(201)
  return r.body.fileId as string
}

describe('raise and see own tickets', () => {
  let opsNo = ''
  let frNo = ''
  it('creates a ticket with a sequential TKT-YYYY-NNNN number, SLA due time, history and audit; notifies the desk', async () => {
    const r = await raise(ops)
    expect(r.status).toBe(201)
    expect(r.body.ticketNo).toMatch(/^TKT-\d{4}-\d{4}$/)
    expect(r.body.status).toBe('Open')
    expect(r.body.raisedBy.userId).toBe(ops.userId)
    expect(r.body.contactName).toBeTruthy()
    expect(new Date(r.body.dueAt).getTime() - new Date(r.body.createdAt).getTime()).toBeCloseTo(4 * 3600_000, -4)
    expect(r.body.history[0].action).toBe('Ticket raised')
    opsNo = r.body.ticketNo
    const r2 = await raise(fr, { subject: 'Settlement payout query', category: 'Settlement & Payout', priority: 'Low' })
    expect(r2.status).toBe(201)
    frNo = r2.body.ticketNo
    const n1 = Number(opsNo.slice(-4))
    expect(Number(frNo.slice(-4))).toBe(n1 + 1)
    expect(await AuditLog.countDocuments({ entity: 'SupportTicket', ref: opsNo, action: 'Ticket raised' })).toBe(1)
    const notes = await Notification.find({ refId: opsNo, module: 'Support' }).lean()
    expect(notes.map((n) => n.userId).sort()).toEqual(expect.arrayContaining([sa.userId, admin.userId, sub.userId]))
    expect(notes.some((n) => n.userId === ops.userId)).toBe(false)
  })

  it('validates the body', async () => {
    expect((await raise(ops, { subject: 'x' })).status).toBe(400)
    expect((await raise(ops, { category: 'Nope' })).status).toBe(400)
    expect((await raise(ops, { priority: 'Urgent' })).status).toBe(400)
    expect((await raise(ops, { status: 'Closed' })).status).toBe(400)
  })

  it('normal users and franchisees list and open only their own tickets', async () => {
    const mine = await api().get(`${P}/support/tickets`).set(T(fr))
    expect(mine.status).toBe(200)
    expect(mine.body.items.map((t: any) => t.ticketNo)).toEqual([frNo])
    expect(mine.body.counts.Open).toBe(1)
    expect((await api().get(`${P}/support/tickets/${opsNo}`).set(T(fr))).status).toBe(404)
    expect((await api().get(`${P}/support/tickets/${frNo}`).set(T(ops))).status).toBe(404)
    expect((await api().get(`${P}/support/tickets/${frNo}`).set(T(mis))).status).toBe(404)
    const own = await api().get(`${P}/support/tickets/${frNo}`).set(T(fr))
    expect(own.status).toBe(200)
    expect(own.body.can).toMatchObject({ assign: false, changeStatus: false, close: true, internalNote: false })
    const misList = await api().get(`${P}/support/tickets`).set(T(mis))
    expect(misList.body.total).toBe(0)
  })

  it('the desk lists every ticket with filters, search, paging and sort', async () => {
    for (const u of [sa, admin, sub]) {
      const r = await api().get(`${P}/support/tickets`).set(T(u))
      expect(r.status).toBe(200)
      expect(r.body.total).toBe(2)
    }
    expect((await api().get(`${P}/support/tickets`).query({ priority: 'Low' }).set(T(admin))).body.items.map((t: any) => t.ticketNo)).toEqual([frNo])
    expect((await api().get(`${P}/support/tickets`).query({ category: 'Operations & CBR' }).set(T(admin))).body.items.map((t: any) => t.ticketNo)).toEqual([opsNo])
    expect((await api().get(`${P}/support/tickets`).query({ q: 'payout' }).set(T(admin))).body.items.map((t: any) => t.ticketNo)).toEqual([frNo])
    expect((await api().get(`${P}/support/tickets`).query({ q: frNo }).set(T(admin))).body.total).toBe(1)
    expect((await api().get(`${P}/support/tickets`).query({ assigned: 'none' }).set(T(admin))).body.total).toBe(2)
    const paged = await api().get(`${P}/support/tickets`).query({ limit: 1, page: 2, sort: 'createdAt' }).set(T(admin))
    expect(paged.body.items.map((t: any) => t.ticketNo)).toEqual([frNo])
    expect(paged.body.pages).toBe(2)
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)
    expect((await api().get(`${P}/support/tickets`).query({ from: today, to: today }).set(T(admin))).body.total).toBe(2)
    expect((await api().get(`${P}/support/tickets`).query({ to: '2020-01-01' }).set(T(admin))).body.total).toBe(0)
    expect((await api().get(`${P}/support/tickets`).query({ sort: 'subject' }).set(T(admin))).status).toBe(400)
    expect((await api().get(`${P}/support/tickets`).query({ mine: 'true' }).set(T(admin))).body.total).toBe(0)
  })

  it('meta gives options; the assignee list only to the desk', async () => {
    const d = await api().get(`${P}/support/meta`).set(T(sub))
    expect(d.body.isDesk).toBe(true)
    expect(d.body.agents.length).toBeGreaterThanOrEqual(3)
    expect(d.body.statuses).toEqual(['Open', 'In Progress', 'Waiting on user', 'Resolved', 'Closed'])
    const f = await api().get(`${P}/support/meta`).set(T(fr))
    expect(f.body.isDesk).toBe(false)
    expect(f.body.agents).toEqual([])
  })
})

describe('desk flow: assign, reply, internal notes, status', () => {
  let no = ''
  beforeAll(async () => {
    no = (await raise(fr, { subject: 'Aadhaar biometric API timeout', category: 'KYC & Verification', priority: 'Medium' })).body.ticketNo
  })

  it('assign is desk-only and limited to active desk users; notifies the assignee', async () => {
    expect((await api().post(`${P}/support/tickets/${no}/assign`).set(T(ops)).send({ userId: sub.userId })).status).toBe(403)
    expect((await api().post(`${P}/support/tickets/${no}/assign`).set(T(fr)).send({ userId: sub.userId })).status).toBe(403)
    expect((await api().post(`${P}/support/tickets/${no}/assign`).set(T(admin)).send({ userId: ops.userId })).status).toBe(400)
    const r = await api().post(`${P}/support/tickets/${no}/assign`).set(T(admin)).send({ userId: sub.userId })
    expect(r.status).toBe(200)
    expect(r.body.assignedTo.userId).toBe(sub.userId)
    expect(await Notification.countDocuments({ refId: no, userId: sub.userId, text: /assigned to you/ })).toBe(1)
    expect((await api().post(`${P}/support/tickets/${no}/assign`).set(T(admin)).send({ userId: sub.userId })).status).toBe(400)
    expect((await api().get(`${P}/support/tickets`).query({ assigned: sub.userId }).set(T(admin))).body.items.map((t: any) => t.ticketNo)).toEqual([no])
    expect((await api().get(`${P}/support/tickets`).query({ assigned: 'me' }).set(T(sub))).body.total).toBe(1)
  })

  it('internal notes are desk-only and hidden from the requester (with their attachments)', async () => {
    expect((await api().post(`${P}/support/tickets/${no}/comments`).set(T(fr)).send({ text: 'secret?', internal: true })).status).toBe(403)
    const file = await upload(sub, 'internal.pdf')
    const r = await api().post(`${P}/support/tickets/${no}/comments`).set(T(sub)).send({ text: 'Check UIDAI gateway logs', internal: true, attachments: [file] })
    expect(r.status).toBe(201)
    expect(r.body.status).toBe('Open') // internal note does not move the status
    const seen = await api().get(`${P}/support/tickets/${no}`).set(T(fr))
    expect(seen.body.comments).toHaveLength(0)
    expect(seen.body.attachments).toHaveLength(0)
    expect(seen.body.history.some((h: any) => h.action === 'Internal note added')).toBe(false)
    expect((await api().get(`${P}/support/tickets/${no}/attachments/${file}`).set(T(fr))).status).toBe(404)
    const dl = await api().get(`${P}/support/tickets/${no}/attachments/${file}`).set(T(admin))
    expect(dl.status).toBe(200)
    expect(await Notification.countDocuments({ refId: no, userId: fr.userId })).toBe(0)
  })

  it('a desk reply moves Open → In Progress, records the first response and notifies the requester', async () => {
    const r = await api().post(`${P}/support/tickets/${no}/comments`).set(T(sub)).send({ text: 'We are looking into it' })
    expect(r.status).toBe(201)
    expect(r.body.status).toBe('In Progress')
    expect(r.body.firstResponseAt).toBeTruthy()
    expect(r.body.replyCount).toBe(1)
    expect(await Notification.countDocuments({ refId: no, userId: fr.userId, text: /Support replied/ })).toBe(1)
  })

  it('status: the desk sets Waiting on user; a requester reply moves it back to In Progress and notifies the assignee', async () => {
    const w = await api().post(`${P}/support/tickets/${no}/status`).set(T(sub)).send({ status: 'Waiting on user', note: 'Send the device log' })
    expect(w.status).toBe(200)
    expect(w.body.status).toBe('Waiting on user')
    expect(await Notification.countDocuments({ refId: no, userId: fr.userId, text: /now Waiting on user/ })).toBe(1)
    const file = await upload(fr, 'device-log.pdf')
    const other = await upload(ops, 'not-mine.pdf')
    expect((await api().post(`${P}/support/tickets/${no}/comments`).set(T(fr)).send({ text: 'Log attached', attachments: [other] })).status).toBe(403)
    const c = await api().post(`${P}/support/tickets/${no}/comments`).set(T(fr)).send({ text: 'Log attached', attachments: [file] })
    expect(c.status).toBe(201)
    expect(c.body.status).toBe('In Progress')
    expect(c.body.attachments.map((a: any) => a.fileId)).toEqual([file])
    expect(await Notification.countDocuments({ refId: no, userId: sub.userId, text: /replied/ })).toBe(1)
    expect((await api().get(`${P}/support/tickets/${no}/attachments/${file}`).set(T(fr))).status).toBe(200)
    expect((await api().get(`${P}/support/tickets/${no}/attachments/${file}`).set(T(sub))).status).toBe(200)
  })

  it('the requester cannot set desk statuses; the desk resolves', async () => {
    expect((await api().post(`${P}/support/tickets/${no}/status`).set(T(fr)).send({ status: 'Resolved' })).status).toBe(403)
    expect((await api().post(`${P}/support/tickets/${no}/status`).set(T(fr)).send({ status: 'In Progress' })).status).toBe(400) // already
    expect((await api().post(`${P}/support/tickets/${no}/status`).set(T(ops)).send({ status: 'Resolved' })).status).toBe(404)
    const r = await api().post(`${P}/support/tickets/${no}/status`).set(T(sub)).send({ status: 'Resolved', note: 'Retry + OTP fallback added' })
    expect(r.status).toBe(200)
    expect(r.body.resolvedAt).toBeTruthy()
    expect(await AuditLog.countDocuments({ entity: 'SupportTicket', ref: no, action: 'Ticket resolved' })).toBe(1)
  })

  it('the requester reopens within the window (reason required), then closes; replies on a closed ticket are refused', async () => {
    expect((await api().post(`${P}/support/tickets/${no}/status`).set(T(fr)).send({ status: 'Open' })).status).toBe(400)
    const re = await api().post(`${P}/support/tickets/${no}/status`).set(T(fr)).send({ status: 'Open', note: 'Still timing out' })
    expect(re.status).toBe(200)
    expect(re.body.status).toBe('Open')
    expect(re.body.reopenCount).toBe(1)
    expect(re.body.resolvedAt).toBeUndefined()
    const cl = await api().post(`${P}/support/tickets/${no}/status`).set(T(fr)).send({ status: 'Closed', note: 'Works now' })
    expect(cl.status).toBe(200)
    expect(cl.body.closedAt).toBeTruthy()
    expect((await api().post(`${P}/support/tickets/${no}/comments`).set(T(fr)).send({ text: 'hello' })).status).toBe(409)
    expect((await api().post(`${P}/support/tickets/${no}/comments`).set(T(sub)).send({ text: 'hello' })).status).toBe(409)
  })

  it('the requester cannot reopen after the window; the desk still can', async () => {
    await SupportTicket.updateOne({ ticketNo: no }, { $set: { closedAt: new Date(Date.now() - 8 * 24 * 3600_000) } })
    const r = await api().post(`${P}/support/tickets/${no}/status`).set(T(fr)).send({ status: 'Open', note: 'Again' })
    expect(r.status).toBe(403)
    expect(r.body.error.code).toBe('REOPEN_WINDOW_PASSED')
    const d = await api().post(`${P}/support/tickets/${no}/status`).set(T(admin)).send({ status: 'In Progress' })
    expect(d.status).toBe(200)
    expect(d.body.reopenCount).toBe(2)
  })
})

describe('export', () => {
  it('is desk-only CSV with the list filters', async () => {
    expect((await api().get(`${P}/support/tickets/export.csv`).set(T(ops))).status).toBe(403)
    expect((await api().get(`${P}/support/tickets/export.csv`).set(T(fr))).status).toBe(403)
    const r = await api().get(`${P}/support/tickets/export.csv`).query({ priority: 'High' }).set(T(sa))
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toMatch(/text\/csv/)
    const lines = r.text.replace(/^﻿/, '').trim().split(/\r?\n/)
    expect(lines[0]).toContain('Ticket No')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('CBR EOD mismatch')
  })
})
