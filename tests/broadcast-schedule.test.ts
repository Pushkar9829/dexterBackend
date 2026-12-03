import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { Broadcast, BroadcastDelivery } from '../src/modules/broadcast/model.js'
import { publishDue } from '../src/modules/broadcast/service.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

// GET /broadcasts audience + multi-status filters, export.csv honouring list filters, and
// POST /broadcasts/:id/reschedule | cancel for Scheduled / Approved broadcasts (author or Broadcast approver).

useSeededDb()

let admin: string, ops: string, ph: string, sub: string, fr: string
const due = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString()
const csvIds = (text: string) =>
  text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .slice(1)
    .filter(Boolean)
    .map((l) => l.split(',')[0]!.replace(/^"|"$/g, ''))

beforeAll(async () => {
  ;[admin, ops, ph, sub, fr] = (await Promise.all([EMAIL.admin, EMAIL.ops, EMAIL.projectHead, EMAIL.subAdmin, EMAIL.franchisee].map(async (e) => (await login(e)).token))) as [string, string, string, string, string]
})

type Aud = { allStaff: boolean; allFranchisees: boolean; roles: string[]; departments: string[]; franchiseIds: string[]; states: string[] }
const empty: Aud = { allStaff: false, allFranchisees: false, roles: [], departments: [], franchiseIds: [], states: [] }
const seedBroadcast = (id: string, audience: Partial<Aud>, status = 'Draft') =>
  Broadcast.create({ broadcastId: id, title: `Audience test ${id}`, subject: '', type: 'Announcement', audienceLabel: id, audience: { ...empty, ...audience }, recipientsCount: 1, priority: 'Normal', message: 'x', publishType: 'Instant', status, channels: ['In-App'], ackRequired: false, createdBy: 'USR-X', createdByName: 'Tester', history: [] })

describe('GET /broadcasts — audience and status filters; export honours them', () => {
  beforeAll(async () => {
    await seedBroadcast('BR-T-STAFF', { allStaff: true })
    await seedBroadcast('BR-T-FR', { allFranchisees: true })
    await seedBroadcast('BR-T-STATE', { states: ['Maharashtra'] }, 'Scheduled')
    await seedBroadcast('BR-T-FIN', { departments: ['Finance'] }, 'Approved')
    await seedBroadcast('BR-T-LEGAL', { departments: ['Legal'] })
    await seedBroadcast('BR-T-ROLE', { roles: ['Legal Team'] })
  })
  const ids = async (qs: string) => ((await api().get(`${P}/broadcasts?${qs}&limit=200&q=Audience%20test`).set(auth(ops))).body.items as any[]).map((b) => b.broadcastId).sort()

  it('staff = goes to all staff; franchisees = all franchisees or a state / franchise pick', async () => {
    expect(await ids('audience=staff')).toEqual(['BR-T-STAFF'])
    expect(await ids('audience=franchisees')).toEqual(['BR-T-FR', 'BR-T-STATE'])
  })

  it('a department matches when named or when the broadcast goes to all staff (dept: prefix accepted)', async () => {
    expect(await ids('audience=Finance')).toEqual(['BR-T-FIN', 'BR-T-STAFF'])
    expect(await ids('audience=dept%3ALegal')).toEqual(['BR-T-LEGAL', 'BR-T-STAFF'])
    expect(await ids('audience=Technical')).toEqual(['BR-T-STAFF'])
  })

  it('status takes one value or a comma list; invalid values are rejected; counts include Cancelled', async () => {
    expect(await ids('status=Scheduled,Approved')).toEqual(['BR-T-FIN', 'BR-T-STATE'])
    expect(await ids('status=Draft&audience=franchisees')).toEqual(['BR-T-FR'])
    expect((await api().get(`${P}/broadcasts?status=Nope`).set(auth(ops))).status).toBe(400)
    const r = await api().get(`${P}/broadcasts?limit=1`).set(auth(ops))
    expect(r.body.counts).toHaveProperty('Cancelled')
  })

  it('export.csv honours the list filters', async () => {
    const csv = await api().get(`${P}/broadcasts/export.csv?audience=Finance&q=Audience%20test`).set(auth(ops))
    expect(csv.status).toBe(200)
    expect(csvIds(csv.text).sort()).toEqual(['BR-T-FIN', 'BR-T-STAFF'])
    const st = await api().get(`${P}/broadcasts/export.csv?status=Scheduled,Approved&q=Audience%20test`).set(auth(ops))
    expect(csvIds(st.text).sort()).toEqual(['BR-T-FIN', 'BR-T-STATE'])
    const all = await api().get(`${P}/broadcasts/export.csv`).set(auth(ops))
    expect(csvIds(all.text).length).toBe(await Broadcast.countDocuments({}))
  })
})

describe('POST /broadcasts/:id/reschedule and /cancel', () => {
  /** ops writes a scheduled broadcast, admin approves it → Scheduled. */
  async function scheduled(h = 6) {
    const c = await api().post(`${P}/broadcasts`).set(auth(ops)).send({ title: 'Branch audit week', message: 'Audits start Monday.', audience: { roles: ['Legal Team', 'Finance Team'] }, publishType: 'Scheduled', scheduledFor: due(h), channels: ['In-App'] })
    expect(c.status).toBe(201)
    const a = await api().post(`${P}/broadcasts/${c.body.broadcastId}/decision`).set(auth(admin)).send({ decision: 'Approve' })
    expect(a.body.status).toBe('Scheduled')
    return a.body as { broadcastId: string; message: string; approvedBy: string; approvedAt: string }
  }

  it('the author reschedules: approval kept, still Scheduled, history + audit written; PATCH stays LOCKED', async () => {
    const b = await scheduled()
    expect((await api().patch(`${P}/broadcasts/${b.broadcastId}`).set(auth(ops)).send({ scheduledFor: due(10) })).body.error.code).toBe('LOCKED')
    const at = due(12)
    const r = await api().post(`${P}/broadcasts/${b.broadcastId}/reschedule`).set(auth(ops)).send({ publishAt: at, reason: 'Moved after the holiday' })
    expect(r.status).toBe(200)
    expect(r.body.status).toBe('Scheduled')
    expect(new Date(r.body.scheduledFor).toISOString()).toBe(at)
    expect(r.body.approvedBy).toBe(b.approvedBy)
    expect(r.body.approvedAt).toBe(b.approvedAt)
    expect(r.body.message).toBe(b.message)
    expect(r.body.history.at(-1).action).toBe('Rescheduled')
    expect(await AuditLog.countDocuments({ entity: 'Broadcast', ref: b.broadcastId, action: 'Broadcast rescheduled' })).toBe(1)
    // the new time is what the scheduler uses
    await publishDue(new Date(Date.now() + 8 * 3_600_000)) // past the old time (6h), before the new one (12h)
    expect((await Broadcast.findOne({ broadcastId: b.broadcastId }).lean())!.status).toBe('Scheduled')
  })

  it('validation: a reason and a future time are required', async () => {
    const b = await scheduled()
    expect((await api().post(`${P}/broadcasts/${b.broadcastId}/reschedule`).set(auth(ops)).send({ publishAt: due(5) })).body.error.code).toBe('VALIDATION_ERROR')
    expect((await api().post(`${P}/broadcasts/${b.broadcastId}/reschedule`).set(auth(ops)).send({ publishAt: due(-1), reason: 'Too late' })).body.error.code).toBe('INVALID_SCHEDULE')
    expect((await api().post(`${P}/broadcasts/${b.broadcastId}/cancel`).set(auth(ops)).send({ reason: '' })).body.error.code).toBe('VALIDATION_ERROR')
  })

  it('only the author or a Broadcast approver: Sub-Admin (view only) is refused, franchisee has no access', async () => {
    const b = await scheduled()
    const r = await api().post(`${P}/broadcasts/${b.broadcastId}/reschedule`).set(auth(sub)).send({ publishAt: due(9), reason: 'Not mine' })
    expect(r.status).toBe(403)
    expect(r.body.error.code).toBe('NOT_ALLOWED')
    expect((await api().post(`${P}/broadcasts/${b.broadcastId}/cancel`).set(auth(sub)).send({ reason: 'Not mine' })).status).toBe(403)
    expect((await api().post(`${P}/broadcasts/${b.broadcastId}/cancel`).set(auth(fr)).send({ reason: 'Not mine' })).status).toBe(403)
    // an approver who is not the author may reschedule
    expect((await api().post(`${P}/broadcasts/${b.broadcastId}/reschedule`).set(auth(ph)).send({ publishAt: due(9), reason: 'Approver moved it' })).status).toBe(200)
  })

  it('an approver cancels: nothing is delivered, the scheduler skips it, and it cannot be changed again', async () => {
    const b = await scheduled(1)
    const r = await api().post(`${P}/broadcasts/${b.broadcastId}/cancel`).set(auth(ph)).send({ reason: 'Superseded by a new circular' })
    expect(r.status).toBe(200)
    expect(r.body.status).toBe('Cancelled')
    expect(r.body.cancelReason).toBe('Superseded by a new circular')
    expect(r.body.history.at(-1).action).toBe('Cancelled')
    expect(await AuditLog.countDocuments({ entity: 'Broadcast', ref: b.broadcastId, action: 'Broadcast cancelled' })).toBe(1)
    await publishDue(new Date(Date.now() + 2 * 3_600_000))
    expect((await Broadcast.findOne({ broadcastId: b.broadcastId }).lean())!.status).toBe('Cancelled')
    expect(await BroadcastDelivery.countDocuments({ broadcastId: b.broadcastId })).toBe(0)
    expect((await api().post(`${P}/broadcasts/${b.broadcastId}/cancel`).set(auth(ph)).send({ reason: 'Again' })).body.error.code).toBe('INVALID_STATE')
    expect((await api().post(`${P}/broadcasts/${b.broadcastId}/reschedule`).set(auth(ops)).send({ publishAt: due(3), reason: 'Revive' })).body.error.code).toBe('INVALID_STATE')
    expect(await api().get(`${P}/broadcasts?status=Cancelled&limit=200`).set(auth(ops)).then((x) => x.body.items.some((i: any) => i.broadcastId === b.broadcastId))).toBe(true)
  })

  it('the author can cancel their own; Approved (not yet published) counts; published and pending ones cannot', async () => {
    const b = await scheduled()
    expect((await api().post(`${P}/broadcasts/${b.broadcastId}/cancel`).set(auth(ops)).send({ reason: 'No longer needed' })).body.status).toBe('Cancelled')
    await seedBroadcast('BR-T-APPR', { roles: ['Legal Team'] }, 'Approved')
    await Broadcast.updateOne({ broadcastId: 'BR-T-APPR' }, { $set: { publishType: 'Scheduled', scheduledFor: new Date(due(5)), approvedBy: 'Meera' } })
    const ra = await api().post(`${P}/broadcasts/BR-T-APPR/reschedule`).set(auth(ph)).send({ publishAt: due(7), reason: 'Later slot' })
    expect(ra.body.status).toBe('Scheduled')
    expect(ra.body.approvedBy).toBe('Meera')
    const inst = await api().post(`${P}/broadcasts`).set(auth(ops)).send({ title: 'Instant note', message: 'Now please', audience: { roles: ['Legal Team'] }, channels: ['In-App'] })
    expect((await api().post(`${P}/broadcasts/${inst.body.broadcastId}/cancel`).set(auth(ops)).send({ reason: 'Pending one' })).body.error.code).toBe('INVALID_STATE')
    await api().post(`${P}/broadcasts/${inst.body.broadcastId}/decision`).set(auth(admin)).send({ decision: 'Approve' }).expect(200)
    const pub = await api().post(`${P}/broadcasts/${inst.body.broadcastId}/cancel`).set(auth(ops)).send({ reason: 'Too late' })
    expect(pub.status).toBe(409)
    expect(pub.body.error.code).toBe('INVALID_STATE')
  })
})
