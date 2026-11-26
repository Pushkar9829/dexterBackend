import { beforeAll, describe, expect, it } from 'vitest'
import { PushToken, pushTargets } from '../src/modules/devices/push.js'
import { HrmsAttendance } from '../src/modules/hrms/model.js'
import { leaveDates } from '../src/modules/hrms/leave.js'
import { notifyRecipients } from '../src/modules/projects/common.js'
import { pushProvider, type ConsolePushProvider } from '../src/providers/push.js'
import { EMAIL, P, api, auth, login, sleep, useSeededDb } from './helpers.js'

useSeededDb({ withNetwork: false })

let ops: string, sub: string, ph: string, legal: string, fr: string
beforeAll(async () => {
  ;[ops, sub, ph, legal, fr] = (await Promise.all([EMAIL.ops, EMAIL.subAdmin, EMAIL.projectHead, EMAIL.legal, EMAIL.franchisee].map(async (e) => (await login(e)).token))) as string[] as [string, string, string, string, string]
})

// future working days (no Sunday) so cancellation of approved leave is allowed
const FROM = '2027-01-11'
const TO = '2027-01-13'

describe('HRMS leave requests', () => {
  it('apply → balance shows pending → approver (not self) approves → attendance On Leave → balance used', async () => {
    expect(leaveDates('2027-01-09', '2027-01-11')).toEqual(['2027-01-09', '2027-01-11']) // Sunday skipped
    const b0 = await api().get(`${P}/hrms/leaves/balance`).query({ fy: '2026-27' }).set(auth(ops))
    expect(b0.body.types.find((t: any) => t.type === 'Casual Leave')).toMatchObject({ entitled: 12, used: 0, pending: 0, available: 12 })
    expect((await api().post(`${P}/hrms/leaves`).set(auth(ops)).send({ type: 'Casual Leave', from: TO, to: FROM, reason: 'Family function' })).body.error.code).toBe('INVALID_RANGE')
    const a = await api().post(`${P}/hrms/leaves`).set(auth(ops)).send({ type: 'Casual Leave', from: FROM, to: TO, reason: 'Family function' })
    expect(a.status).toBe(201)
    expect(a.body).toMatchObject({ status: 'Pending', days: 3, fy: '2026-27', employeeId: 'EMP-003' })
    expect((await api().post(`${P}/hrms/leaves`).set(auth(ops)).send({ type: 'Sick Leave', from: TO, to: TO, reason: 'Overlap test' })).body.error.code).toBe('LEAVE_OVERLAP')
    expect((await api().get(`${P}/hrms/leaves/balance`).query({ fy: '2026-27' }).set(auth(ops))).body.types[0]).toMatchObject({ pending: 3, available: 9 })
    expect((await api().get(`${P}/hrms/leaves/balance`).query({ employeeId: 'EMP-006' }).set(auth(ops))).status).toBe(403)
    expect((await api().post(`${P}/hrms/leaves/${a.body.leaveId}/decision`).set(auth(ops)).send({ decision: 'Approved' })).status).toBe(403) // no HRMS Approve
    expect((await api().post(`${P}/hrms/leaves/${a.body.leaveId}/decision`).set(auth(ph)).send({ decision: 'Rejected' })).body.error.code).toBe('REASON_REQUIRED')
    const ok = await api().post(`${P}/hrms/leaves/${a.body.leaveId}/decision`).set(auth(ph)).send({ decision: 'Approved' })
    expect(ok.body.status).toBe('Approved')
    expect(await HrmsAttendance.countDocuments({ employeeId: 'EMP-003', date: { $gte: FROM, $lte: TO }, status: 'On Leave' })).toBe(3)
    expect((await api().get(`${P}/hrms/leaves/balance`).query({ fy: '2026-27' }).set(auth(ops))).body.types[0]).toMatchObject({ used: 3, pending: 0, available: 9 })
    // own list vs approver list
    expect((await api().get(`${P}/hrms/leaves`).set(auth(ops))).body.items.every((x: any) => x.employeeId === 'EMP-003')).toBe(true)
    // only the applicant cancels; future approved leave → attendance rows removed
    expect((await api().post(`${P}/hrms/leaves/${a.body.leaveId}/cancel`).set(auth(ph)).send({ reason: 'not mine' })).body.error.code).toBe('NOT_OWNER')
    const c = await api().post(`${P}/hrms/leaves/${a.body.leaveId}/cancel`).set(auth(ops)).send({ reason: 'Plans changed' })
    expect(c.body.status).toBe('Cancelled')
    expect(await HrmsAttendance.countDocuments({ employeeId: 'EMP-003', date: { $gte: FROM, $lte: TO } })).toBe(0)
  })

  it('balance is enforced; LWP is unlimited; Franchisee has no HRMS access', async () => {
    const big = await api().post(`${P}/hrms/leaves`).set(auth(ops)).send({ type: 'Earned Leave', from: '2027-02-01', to: '2027-02-28', reason: 'Long trip' })
    expect(big.body.error.code).toBe('INSUFFICIENT_BALANCE')
    expect((await api().post(`${P}/hrms/leaves`).set(auth(ops)).send({ type: 'Leave Without Pay', from: '2027-02-01', to: '2027-02-28', reason: 'Long trip' })).status).toBe(201)
    expect((await api().get(`${P}/hrms/leaves`).set(auth(fr))).status).toBe(403)
  })
})

describe('HRMS attendance regularisation', () => {
  it('request for a past day → approver applies it to attendance; maker-checker; cancel only pending', async () => {
    const date = '2026-11-02'
    const body = { date, punchIn: '2026-11-02T04:00:00.000Z', punchOut: '2026-11-02T12:45:00.000Z', reason: 'Biometric device was down' }
    expect((await api().post(`${P}/hrms/attendance/regularisations`).set(auth(ops)).send({ ...body, date: '2030-01-01' })).body.error.code).toBe('NOT_PAST')
    const r = await api().post(`${P}/hrms/attendance/regularisations`).set(auth(ops)).send(body)
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ status: 'Pending', requestedStatus: 'Present' })
    expect((await api().post(`${P}/hrms/attendance/regularisations`).set(auth(ops)).send(body)).body.error.code).toBe('PENDING_EXISTS')
    expect((await api().post(`${P}/hrms/attendance/regularisations/${r.body.regId}/decision`).set(auth(legal)).send({ decision: 'Approved' })).status).toBe(403)
    const ok = await api().post(`${P}/hrms/attendance/regularisations/${r.body.regId}/decision`).set(auth(sub)).send({ decision: 'Approved', remark: 'Device log confirms' })
    expect(ok.body.status).toBe('Approved')
    const att = (await HrmsAttendance.findOne({ employeeId: 'EMP-003', date }).lean())!
    expect(att).toMatchObject({ status: 'Present', workMinutes: 525 })
    expect(att.history.at(-1)!.action).toBe('Regularised')
    expect((await api().post(`${P}/hrms/attendance/regularisations/${r.body.regId}/cancel`).set(auth(ops))).body.error.code).toBe('INVALID_STATE')
    expect((await api().get(`${P}/hrms/attendance/regularisations`).set(auth(sub))).body.total).toBeGreaterThan(0)
  })
})

describe('push device-token registry', () => {
  const TOKEN = 'fcm-token-'.padEnd(80, 'x')
  it('any signed-in user (staff or franchise) registers / removes tokens; pushes go to tokens, else user topics', async () => {
    const r = await api().post(`${P}/my/devices/push-token`).set(auth(fr)).send({ token: TOKEN, platform: 'Android', deviceId: 'phone-1' })
    expect(r.status).toBe(201)
    expect((await api().post(`${P}/my/devices/push-token`).set(auth(fr)).send({ token: TOKEN, platform: 'Android' })).status).toBe(200) // refresh
    expect((await api().post(`${P}/my/devices/push-token`).set(auth(ops)).send({ token: 'short', platform: 'Web' })).status).toBe(400)
    await api().post(`${P}/my/devices/push-token`).set(auth(ops)).send({ token: 'web-token-'.padEnd(60, 'y'), platform: 'Web' }).expect(201)
    const list = await api().get(`${P}/my/devices/push-tokens`).set(auth(fr))
    expect(list.body.items).toHaveLength(1)
    expect(list.body.items[0].token).toMatch(/^…/) // never echoed in full
    const t = await pushTargets(['USR-009', 'USR-002'])
    expect(t.tokens).toEqual([TOKEN])
    expect(t.topics).toEqual(['user:USR-002'])
    const push = pushProvider() as ConsolePushProvider
    await notifyRecipients({ module: 'Test', refId: 'T-1', text: 'hello', recipients: [{ userId: 'USR-009' }, { userId: 'USR-002' }], push: true })
    await sleep(20)
    expect(push.outbox[0]!.to).toEqual(expect.arrayContaining([TOKEN, 'user:USR-002']))
    // the same token re-registered by another user moves to that user
    await api().post(`${P}/my/devices/push-token`).set(auth(sub)).send({ token: TOKEN, platform: 'Android' }).expect(201)
    expect((await PushToken.findOne({ token: TOKEN }).lean())!.userId).not.toBe('USR-009')
    expect((await api().delete(`${P}/my/devices/push-token`).set(auth(fr)).send({ token: TOKEN })).status).toBe(404)
    expect((await api().delete(`${P}/my/devices/push-token`).set(auth(sub)).send({ token: TOKEN })).status).toBe(204)
    expect((await pushTargets(['USR-009'])).topics).toEqual(['user:USR-009'])
  })
})
