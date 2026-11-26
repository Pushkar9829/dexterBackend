import { beforeAll, describe, expect, it } from 'vitest'
import { publishDue } from '../src/modules/broadcast/service.js'
import { Broadcast, BroadcastDelivery } from '../src/modules/broadcast/model.js'
import { MailMessage } from '../src/modules/mail/model.js'
import { User } from '../src/modules/users/model.js'
import { providers } from '../src/providers/index.js'
import type { ConsoleEmailProvider } from '../src/providers/email.js'
import { pushProvider, type ConsolePushProvider } from '../src/providers/push.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let admin: string, ops: string, ph: string, legal: string, sub: string, fr: string, mis: string
beforeAll(async () => {
  ;[admin, ops, ph, legal, sub, fr, mis] = (await Promise.all([EMAIL.admin, EMAIL.ops, EMAIL.projectHead, EMAIL.legal, EMAIL.subAdmin, EMAIL.franchisee, EMAIL.mis].map(async (e) => (await login(e)).token))) as [string, string, string, string, string, string, string]
})
const due = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString()

describe('work management tasks', () => {
  it('lifecycle: assign → start → evidence → submit → approve (not by the assignee) → close; SLA attached', async () => {
    const c = await api().post(`${P}/tasks`).set(auth(admin)).send({ title: 'Verify October CBR exceptions', priority: 'High', department: 'Operations', assigneeId: 'EMP-003', dueAt: due(24) })
    expect(c.status).toBe(201)
    expect(c.body.status).toBe('Assigned')
    expect(c.body.approver.employeeId).toBe('EMP-002')
    expect(c.body.sla.targetMin).toBe(24 * 60)
    const id = c.body.taskId
    expect((await api().post(`${P}/tasks/${id}/submit`).set(auth(ops)).send({})).body.error.code).toBe('INVALID_STATE')
    await api().post(`${P}/tasks/${id}/start`).set(auth(ops)).send({}).expect(200)
    expect((await api().post(`${P}/tasks/${id}/submit`).set(auth(ops)).send({})).body.error.code).toBe('EVIDENCE_REQUIRED')
    await api().post(`${P}/tasks/${id}/evidence`).set(auth(ops)).send({ name: 'recon.xlsx', size: 20480 }).expect(201)
    const s = await api().post(`${P}/tasks/${id}/submit`).set(auth(ops)).send({ note: 'All reconciled' })
    expect(s.body.task.status).toBe('Pending Approval')
    expect((await api().post(`${P}/tasks/${id}/approve`).set(auth(ops)).send({})).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/tasks/${id}/close`).set(auth(mis)).send({})).status).toBe(403) // MIS Team has no global Close right
    expect((await api().post(`${P}/tasks/${id}/close`).set(auth(ops)).send({})).body.error.code).toBe('APPROVAL_REQUIRED') // Operations Team may close (ceiling), but not before approval
    expect((await api().post(`${P}/tasks/${id}/close`).set(auth(ph)).send({})).body.error.code).toBe('APPROVAL_REQUIRED')
    await api().post(`${P}/tasks/${id}/approve`).set(auth(admin)).send({ note: 'ok' }).expect(200)
    const cl = await api().post(`${P}/tasks/${id}/close`).set(auth(ph)).send({})
    expect(cl.body.task.status).toBe('Closed')
    const detail = await api().get(`${P}/tasks/${id}`).set(auth(admin))
    expect(detail.body.audit.map((a: any) => a.kind)).toEqual(['create', 'assign', 'start', 'evidence', 'submit', 'approve', 'close'])
  })

  it('dependencies: a blocked task cannot start and is unblocked when its blocker closes; reassign keeps SLA', async () => {
    const a = await api().post(`${P}/tasks`).set(auth(admin)).send({ title: 'Collect bank letter', priority: 'Medium', department: 'Finance', assigneeId: 'EMP-008', dueAt: due(48), kind: 'Daily Routine' })
    const b = await api().post(`${P}/tasks`).set(auth(admin)).send({ title: 'Activate settlement', priority: 'Medium', department: 'Finance', assigneeId: 'EMP-008', dueAt: due(72), blockedBy: [a.body.taskId], depLabel: 'Bank letter' })
    expect(b.body.status).toBe('Waiting/Blocked')
    expect((await api().post(`${P}/tasks/${b.body.taskId}/resume`).set(auth(admin)).send({})).body.error.code).toBe('BLOCKED')
    const r = await api().post(`${P}/tasks/${a.body.taskId}/reassign`).set(auth(admin)).send({ assigneeId: 'EMP-003', reason: 'Workload' })
    expect(r.body.assignee.employeeId).toBe('EMP-003')
    expect(r.body.tatHours).toBe(a.body.tatHours)
    await api().post(`${P}/tasks/${a.body.taskId}/start`).set(auth(ops)).send({}).expect(200)
    const cl = await api().post(`${P}/tasks/${a.body.taskId}/close`).set(auth(ph)).send({}) // routine task: no approval step
    expect(cl.body.unblocked).toEqual([b.body.taskId])
    expect((await api().get(`${P}/tasks/${b.body.taskId}`).set(auth(admin))).body.status).toBe('Assigned')
  })

  it('views and command center', async () => {
    const mine = await api().get(`${P}/tasks?view=mine&limit=100`).set(auth(ops))
    expect(mine.body.items.every((t: any) => t.assignee?.employeeId === 'EMP-003')).toBe(true)
    const appr = await api().get(`${P}/tasks?view=approvals`).set(auth(admin))
    expect(appr.body.items.every((t: any) => t.status === 'Pending Approval')).toBe(true)
    const cc = await api().get(`${P}/tasks/command-center?period=month`).set(auth(admin))
    expect(cc.status).toBe(200)
    expect(cc.body.total).toBeGreaterThan(5)
    expect(cc.body.cells.length).toBeGreaterThan(0)
    expect((await api().get(`${P}/tasks`).set(auth(fr))).status).toBe(403)
  })
})

describe('broadcast + push', () => {
  it('create → approval (maker-checker) → publish to franchisees → push + inbox → acknowledge', async () => {
    const push = pushProvider() as ConsolePushProvider
    const before = push.outbox.length
    const c = await api().post(`${P}/broadcasts`).set(auth(ops)).send({ title: 'ATM downtime window', message: 'Planned switch maintenance on Sunday 02:00-04:00.', priority: 'Important', audience: { allFranchisees: true }, channels: ['In-App', 'Push'], ackRequired: true })
    expect(c.status).toBe(201)
    expect(c.body.status).toBe('Pending Approval')
    expect(c.body.recipientsCount).toBe(await User.countDocuments({ role: 'Franchisee', status: 'Active' }))
    expect((await api().post(`${P}/broadcasts/${c.body.broadcastId}/decision`).set(auth(ops)).send({ decision: 'Approve' })).status).toBe(403)
    const ok = await api().post(`${P}/broadcasts/${c.body.broadcastId}/decision`).set(auth(ph)).send({ decision: 'Approve' })
    expect(ok.body.status).toBe('Published')
    expect(await BroadcastDelivery.countDocuments({ broadcastId: c.body.broadcastId })).toBe(c.body.recipientsCount)
    expect(push.outbox.length).toBeGreaterThan(before)
    expect(push.outbox[0]!.to).toContain('user:USR-009')
    const inbox = await api().get(`${P}/my/broadcasts`).set(auth(fr))
    expect(inbox.body.items.some((b: any) => b.broadcastId === c.body.broadcastId)).toBe(true)
    const ack = await api().post(`${P}/my/broadcasts/${c.body.broadcastId}/ack`).set(auth(fr))
    expect(ack.body.ackAt).toBeTruthy()
    expect((await api().post(`${P}/my/broadcasts/${c.body.broadcastId}/ack`).set(auth(fr))).body.error.code).toBe('ALREADY_ACKNOWLEDGED')
    const st = await api().get(`${P}/broadcasts/${c.body.broadcastId}`).set(auth(ops))
    expect(st.body.stats.acknowledged).toBe(1)
    // own broadcast cannot be approved by its author
    const own = await api().post(`${P}/broadcasts`).set(auth(ph)).send({ title: 'PH note', message: 'Hello team', audience: { roles: ['Project Team'] }, channels: ['In-App'] })
    expect(own.body.error.code).toBe('EMPTY_AUDIENCE') // no active Project Team users in the seed
    const own2 = await api().post(`${P}/broadcasts`).set(auth(ph)).send({ title: 'PH note', message: 'Hello team', audience: { roles: ['Legal Team'] }, channels: ['In-App'] })
    expect((await api().post(`${P}/broadcasts/${own2.body.broadcastId}/decision`).set(auth(ph)).send({ decision: 'Approve' })).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/broadcasts/${own2.body.broadcastId}/decision`).set(auth(admin)).send({ decision: 'Request Changes' })).body.error.code).toBe('REASON_REQUIRED')
    expect((await api().post(`${P}/broadcasts/${own2.body.broadcastId}/decision`).set(auth(admin)).send({ decision: 'Request Changes', remarks: 'Add a date' })).body.status).toBe('Changes Requested')
    expect((await api().patch(`${P}/broadcasts/${own2.body.broadcastId}`).set(auth(ph)).send({ message: 'Hello team — meeting on Monday', submit: true })).body.status).toBe('Pending Approval')
  })

  it('scheduled broadcast publishes when due; staff inbox works; push campaigns', async () => {
    const c = await api().post(`${P}/broadcasts`).set(auth(ops)).send({ title: 'Year-end closing', message: 'Books close on 31 March.', audience: { roles: ['Legal Team', 'Finance Team'] }, publishType: 'Scheduled', scheduledFor: due(2), channels: ['In-App', 'Email'] })
    expect((await api().post(`${P}/broadcasts/${c.body.broadcastId}/decision`).set(auth(admin)).send({ decision: 'Approve' })).body.status).toBe('Scheduled')
    const outbox = (providers.email as ConsoleEmailProvider).outbox
    const n = outbox.length
    const r = await publishDue(new Date(Date.now() + 3 * 3_600_000))
    expect(r.published).toBeGreaterThanOrEqual(1)
    expect((await Broadcast.findOne({ broadcastId: c.body.broadcastId }).lean())!.status).toBe('Published')
    expect(outbox.length).toBeGreaterThan(n)
    const inbox = await api().get(`${P}/broadcasts/inbox`).set(auth(legal))
    expect(inbox.body.items.some((b: any) => b.broadcastId === c.body.broadcastId)).toBe(true)
    const pc = await api().post(`${P}/broadcasts/push`).set(auth(ops)).send({ campaignName: 'EOD reminder', title: 'Submit EOD by 6 PM', description: 'Daily reminder', fromDate: '2026-01-01', toDate: '2099-12-31' })
    expect(pc.status).toBe(201)
    expect(pc.body.status).toBe('Active')
    expect(pc.body.sentCount).toBeGreaterThan(0)
    expect((await api().post(`${P}/broadcasts/push/${pc.body.campaignId}/toggle`).set(auth(ops))).body.status).toBe('Expired')
  })
})

describe('mail', () => {
  it('compose to internal + external, inbox copy, reply threads, case timeline; own mailbox only', async () => {
    const outbox = (providers.email as ConsoleEmailProvider).outbox
    const s = await api().post(`${P}/mail/send`).set(auth(legal)).send({ to: ['arjun.sethi@dexterindia.in', 'lawyer@outside.example'], subject: 'Agreement draft', body: 'Please review', link: { module: 'Legal', refId: 'LEG-CASE-1' } })
    expect(s.status).toBe(201)
    expect(s.body.delivery).toEqual({ internal: 1, external: 1 })
    expect(outbox[0]!.to).toEqual(['lawyer@outside.example'])
    const inbox = await api().get(`${P}/mail?folder=inbox`).set(auth(sub))
    const got = inbox.body.items.find((m: any) => m.subject === 'Agreement draft')
    expect(got).toBeTruthy()
    expect(got.bcc).toEqual([])
    const reply = await api().post(`${P}/mail/send`).set(auth(sub)).send({ to: ['kavita.rao@dexterindia.in'], subject: 'Re: Agreement draft', body: 'Looks fine', replyTo: got.mailId })
    expect(reply.body.threadId).toBe(s.body.threadId)
    const thread = await api().get(`${P}/mail/threads/${s.body.threadId}`).set(auth(legal))
    expect(thread.body.items.map((m: any) => m.folder)).toEqual(['sent', 'inbox'])
    const tl = await api().get(`${P}/mail/cases/LEG-CASE-1`).set(auth(legal))
    expect(tl.body.items.length).toBeGreaterThanOrEqual(2)
    // someone else's message is invisible
    expect((await api().get(`${P}/mail/${got.mailId}`).set(auth(legal))).status).toBe(404)
    expect((await api().post(`${P}/mail/send`).set(auth(legal)).send({ to: ['not-an-email'], subject: 'x' })).body.error.code).toBe('INVALID_ADDRESS')
    // drafts → send; scheduled send
    const d = await api().post(`${P}/mail/drafts`).set(auth(legal)).send({ subject: 'Later', body: 'x' })
    expect((await api().post(`${P}/mail/send`).set(auth(legal)).send({ draftId: d.body.mailId })).body.error.code).toBe('NO_RECIPIENTS')
    const sch = await api().post(`${P}/mail/send`).set(auth(legal)).send({ draftId: d.body.mailId, to: ['deepak.joshi@dexterindia.in'], scheduledAt: due(1) })
    expect(sch.body.sendState).toBe('Scheduled')
    expect(await MailMessage.countDocuments({ subject: 'Later', folder: 'inbox' })).toBe(0)
    expect((await api().get(`${P}/mail`).set(auth(fr))).status).toBe(403)
    void mis
  })
})
