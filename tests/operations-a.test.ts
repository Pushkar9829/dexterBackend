import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { findCashSource } from '../src/modules/cbr/lookup.js'
import { CbrRecord } from '../src/modules/cbr/model.js'
import { Task } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { ACK, FR, daysAgo, loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

describe('Operations permissions (§17)', () => {
  it('effective rights follow the matrix + role mapping', async () => {
    const crm = await api().get(`${P}/ops-permissions/me`).set(auth(t.crm))
    expect(crm.status).toBe(200)
    expect(crm.body.opsRoles).toEqual(['CRM Executive'])
    expect(crm.body.modules.CBR).toEqual(expect.arrayContaining(['Verify', 'Create', 'View']))
    expect(crm.body.modules.CBR).not.toContain('Approve')
    const ops = await api().get(`${P}/ops-permissions/me`).set(auth(t.ops))
    expect(ops.body.opsRoles).toEqual(['Operations Executive']) // explicit mapping EMP-003
    expect(ops.body.modules.CBR).toEqual(['View'])
    const fr = await api().get(`${P}/ops-permissions/me`).set(auth(t.fr))
    expect(fr.body.opsRoles).toEqual(['Franchise'])
    expect(fr.body.modules.CBR).toEqual(expect.arrayContaining(['Create', 'Submit', 'View Own']))
  })

  it('admin edits are audited; overrides grant / revoke; non-admin cannot edit', async () => {
    expect((await api().put(`${P}/ops-permissions/matrix/CBR/Franchise`).set(auth(t.crm)).send({ actions: ['View Own'] })).status).toBe(403)
    // RBAC phase 1 (intentional change): permission edits are Super Admin only (was Admin)
    const sa = (await login(EMAIL.superAdmin)).token
    expect((await api().post(`${P}/ops-permissions/overrides`).set(auth(t.admin)).send({ employeeId: 'EMP-003', module: 'Forecasting', action: 'Analyze', effect: 'Grant', reason: 'Covering Finance' })).status).toBe(403)
    const o = await api().post(`${P}/ops-permissions/overrides`).set(auth(sa)).send({ employeeId: 'EMP-003', module: 'Forecasting', action: 'Analyze', effect: 'Grant', reason: 'Covering Finance' })
    expect(o.status).toBe(201)
    const me = await api().get(`${P}/ops-permissions/me`).set(auth(t.ops))
    expect(me.body.modules.Forecasting).toContain('Analyze')
    const del = await api().delete(`${P}/ops-permissions/overrides/${o.body.id}`).set(auth(sa)).send({ reason: 'Cover ended' })
    expect(del.status).toBe(200)
    expect((await api().get(`${P}/ops-permissions/me`).set(auth(t.ops))).body.modules.Forecasting).not.toContain('Analyze')
    expect(await AuditLog.countDocuments({ entity: 'OpsPermission', ref: 'EMP-003' })).toBeGreaterThanOrEqual(2)
  })

  it('global action right is the ceiling (OPS_TO_GLOBAL)', async () => {
    // Sub-Admin loses the global Edit right → CRM "Verify" (→ Edit) is denied even though the matrix grants it
    // RBAC phase 1 (intentional change): permission edits are Super Admin only (was Admin)
    const sa = (await login(EMAIL.superAdmin)).token
    const r = await api().put(`${P}/rbac/roles/Sub-Admin/actions`).set(auth(sa)).send({ actions: ['View', 'Create', 'Assign', 'Export'] })
    expect(r.status).toBe(200)
    const me = await api().get(`${P}/ops-permissions/me`).set(auth(t.crm))
    expect(me.body.modules.CBR).not.toContain('Verify')
    await api().put(`${P}/rbac/roles/Sub-Admin/actions`).set(auth(sa)).send({ actions: ['View', 'Create', 'Edit', 'Assign', 'Export'] })
    expect((await api().get(`${P}/ops-permissions/me`).set(auth(t.crm))).body.modules.CBR).toContain('Verify')
  })
})

describe('CBR master (Full Funding)', () => {
  let id = ''
  it('funding separation: CBR only for FFM, Cash Loading only for SF sites', async () => {
    const a = await api().post(`${P}/cbr/records`).set(auth(t.crm)).send({ atmId: s.sf, date: daysAgo(1), amountPaise: 100000 })
    expect(a.status).toBe(400)
    expect(a.body.error.code).toBe('FUNDING_MISMATCH')
    const b = await api().post(`${P}/cash-loading/records`).set(auth(t.crm)).send({ atmId: s.ffm, date: daysAgo(1), amountPaise: 100000 })
    expect(b.body.error.code).toBe('FUNDING_MISMATCH')
    const c = await api().get(`${P}/cbr/check-site`).query({ atmId: s.ffm }).set(auth(t.crm))
    expect(c.body.site.fundingModel).toBe('Full Funding')
  })

  it('franchise self-service: draft with denominations → submit with bilingual ack → CRM task', async () => {
    expect((await api().get(`${P}/cbr/records`).set(auth(t.fr))).status).toBe(403) // staff register blocked
    expect((await api().post(`${P}/my/cbr/records`).set(auth(t.fr)).send({ atmId: s.otherFfm, date: daysAgo(2) })).status).toBe(403)
    const bad = await api().post(`${P}/my/cbr/records`).set(auth(t.fr)).send({ atmId: s.ffm, date: daysAgo(2), amountPaise: 1, denominations: [{ denomination: 500, count: 10 }] })
    expect(bad.body.error.code).toBe('DENOMINATION_MISMATCH')
    const d = await api().post(`${P}/my/cbr/records`).set(auth(t.fr)).send({ atmId: s.ffm, date: daysAgo(2), denominations: [{ denomination: 500, count: 400 }, { denomination: 100, count: 100 }], dailyIndentPaise: 25_000_000, cashWithdrawalPaise: 12_000_000 })
    expect(d.status).toBe(201)
    id = d.body.recordId
    expect(id).toMatch(/^CBR-\d{4}-\d{4}$/)
    expect(d.body.amountPaise).toBe(21_000_000) // (400×500 + 100×100) × 100
    expect(d.body.channel).toBe('Franchise App')
    expect(d.body.frId).toBe(FR)
    expect((await api().post(`${P}/my/cbr/records/${id}/submit`).set(auth(t.fr)).send({ ...ACK })).body.error.code).toBe('DOCUMENT_REQUIRED')
    const fileId = await uploadPdf(t.fr)
    expect((await api().post(`${P}/my/cbr/records/${id}/documents`).set(auth(t.fr)).send({ fileId })).status).toBe(201)
    expect((await api().post(`${P}/my/cbr/records/${id}/submit`).set(auth(t.fr)).send({ lang: 'Hindi', accepted: false })).status).toBe(400)
    const sub = await api().post(`${P}/my/cbr/records/${id}/submit`).set(auth(t.fr)).send(ACK)
    expect(sub.status).toBe(200)
    expect(sub.body.status).toBe('Pending Verification')
    expect(sub.body.trail.acknowledgement).toMatchObject({ version: 'ACK-v1.0', lang: 'Hindi' })
    expect(sub.body.trail.acknowledgement.text).toContain('मैं पुष्टि')
    const task = await Task.findOne({ refId: id, status: 'Pending' }).lean()
    expect(task!.assignedTo).toBe('EMP-005')
    const own = await api().get(`${P}/my/cbr/records`).set(auth(t.fr))
    expect(own.body.items.every((r: any) => r.frId === FR)).toBe(true)
    expect(own.body.items.some((r: any) => r.recordId === id)).toBe(true)
  })

  it('duplicate ATM + date is rejected on submit', async () => {
    const fileId = await uploadPdf(t.fr)
    const d = await api().post(`${P}/my/cbr/records`).set(auth(t.fr)).send({ atmId: s.ffm, date: daysAgo(2), amountPaise: 500_000, fileIds: [fileId] })
    const r = await api().post(`${P}/my/cbr/records/${d.body.recordId}/submit`).set(auth(t.fr)).send(ACK)
    expect(r.status).toBe(409)
    expect(r.body.error.code).toBe('DUPLICATE_RECORD')
  })

  it('verify needs the CRM right; approve needs Admin; record locks after approval', async () => {
    expect((await api().post(`${P}/cbr/records/${id}/verify`).set(auth(t.ops)).send({})).body.error.code).toBe('OPS_FORBIDDEN')
    const v = await api().post(`${P}/cbr/records/${id}/verify`).set(auth(t.crm)).send({ remark: 'Slip OK' })
    expect(v.status).toBe(200)
    expect(v.body.status).toBe('Pending Approval')
    expect((await api().post(`${P}/cbr/records/${id}/approve`).set(auth(t.crm)).send({})).status).toBe(403)
    const a = await api().post(`${P}/cbr/records/${id}/approve`).set(auth(t.admin)).send({ remark: 'ok' })
    expect(a.status).toBe(200)
    expect(a.body).toMatchObject({ status: 'Approved', locked: true, version: 1 })
    expect((await api().patch(`${P}/my/cbr/records/${id}`).set(auth(t.fr)).send({ remarks: 'change' })).status).toBe(409)
    // franchise cannot touch documents on a locked record
    const f2 = await uploadPdf(t.fr)
    expect((await api().post(`${P}/my/cbr/records/${id}/documents`).set(auth(t.fr)).send({ fileId: f2 })).body.error.code).toBe('RECORD_LOCKED')
  })

  it('controlled correction after lock: Admin only, reason, new version + history', async () => {
    expect((await api().post(`${P}/cbr/records/${id}/correct`).set(auth(t.crm)).send({ field: 'amountPaise', value: 20_000_000, reason: 'Recount' })).status).toBe(403)
    const c = await api().post(`${P}/cbr/records/${id}/correct`).set(auth(t.admin)).send({ field: 'amountPaise', value: 20_000_000, reason: 'Recount after vault audit' })
    expect(c.status).toBe(200)
    expect(c.body.version).toBe(2)
    expect(c.body.amountPaise).toBe(20_000_000)
    const h = await api().get(`${P}/cbr/records/${id}/versions`).set(auth(t.finance))
    expect(h.body.versions).toHaveLength(2)
    expect(h.body.modifications[0]).toMatchObject({ field: 'Injection / Loading Amount', oldValue: '21000000', newValue: '20000000', reason: 'Recount after vault audit', version: 2 })
    expect((await api().post(`${P}/cbr/records/${id}/correct`).set(auth(t.admin)).send({ field: 'amountPaise', value: 20_000_000, reason: 'same' })).body.error.code).toBe('NO_CHANGE')
    expect(await AuditLog.countDocuments({ entity: 'CBR', ref: id, action: 'Controlled correction' })).toBe(1)
    const src = await findCashSource(s.ffm, daysAgo(2))
    expect(src).toMatchObject({ kind: 'CBR', refId: id, funding: 'Full Funding', status: 'Approved' })
  })

  it('maker-checker: staff creator cannot verify; return for correction → edit → resubmit', async () => {
    const fileId = await uploadPdf(t.crm)
    const d = await api().post(`${P}/cbr/records`).set(auth(t.crm)).send({ atmId: s.otherFfm, date: daysAgo(3), amountPaise: 1_500_000, fileIds: [fileId], onBehalfOfFranchise: true })
    expect(d.status).toBe(201)
    const rid = d.body.recordId
    await api().post(`${P}/cbr/records/${rid}/submit`).set(auth(t.crm)).send(ACK).expect(200)
    const v = await api().post(`${P}/cbr/records/${rid}/verify`).set(auth(t.crm)).send({})
    expect(v.status).toBe(403)
    expect(v.body.error.code).toBe('MAKER_CHECKER')
    const ret = await api().post(`${P}/cbr/records/${rid}/return`).set(auth(t.admin)).send({ reason: 'Daily indent missing' })
    expect(ret.body.status).toBe('Returned for Correction')
    const e = await api().patch(`${P}/cbr/records/${rid}`).set(auth(t.crm)).send({ dailyIndentPaise: 2_000_000 })
    expect(e.body.dailyIndentPaise).toBe(2_000_000)
    const re = await api().post(`${P}/cbr/records/${rid}/submit`).set(auth(t.crm)).send(ACK)
    expect(re.body.status).toBe('Pending Verification')
    expect(re.body.statusLog.some((l: any) => l.note === 'Resubmitted after correction')).toBe(true)
    const rej = await api().post(`${P}/cbr/records/${rid}/reject`).set(auth(t.admin)).send({ reason: 'Duplicate cycle' })
    expect(rej.body.status).toBe('Rejected')
  })

  it('register queries: summary, daily, consolidated', async () => {
    const sum = await api().get(`${P}/cbr/summary`).set(auth(t.finance))
    expect(sum.status).toBe(200)
    expect(sum.body.total).toBeGreaterThan(10)
    expect(sum.body.byStatus.Approved).toBeGreaterThan(0)
    const daily = await api().get(`${P}/cbr/daily`).set(auth(t.ops))
    expect(daily.status).toBe(200)
    const cons = await api().get(`${P}/cbr/consolidated`).query({ atmId: s.ffm }).set(auth(t.ops))
    expect(cons.body.items[0]).toMatchObject({ atmId: s.ffm, amountPaise: 20_000_000 })
    expect((await api().get(`${P}/cbr/summary`).set(auth(t.fr))).status).toBe(403)
    const mine = await api().get(`${P}/my/cbr/summary`).set(auth(t.fr))
    expect(mine.body.total).toBeGreaterThan(0)
  })
})

describe('Daily denomination CBR', () => {
  it('upload a day, reconcile, consolidated row and EOD summary', async () => {
    const date = daysAgo(1)
    const groups = { opening: [400, 1500, 2400, null, null], dispensed: [50, 200, 300, null, null], purge: [0, 0, 0, null, null], replenishment: [200, 800, 1600, null, null], closing: [550, 2100, 3700, null, null] }
    const r = await api().put(`${P}/cbr/daily/${s.ffm}/${date}`).set(auth(t.crm)).send({ eodTime: '21:30', groups })
    expect(r.status).toBe(200)
    expect(r.body.reconcile.diffPaise).toBe(0)
    expect((await api().put(`${P}/cbr/daily/${s.sf}/${date}`).set(auth(t.crm)).send({ groups })).body.error.code).toBe('FUNDING_MISMATCH')
    const c = await api().get(`${P}/cbr/daily/consolidated`).query({ atmId: s.ffm }).set(auth(t.finance))
    const row = c.body.items.find((x: any) => x.date === date)
    expect(row.dispensePaise).toBe((50 * 100 + 200 * 200 + 300 * 500) * 100)
    const fr = await api().get(`${P}/my/cbr/daily/eod-summary`).set(auth(t.fr))
    expect(fr.body.items.every((x: any) => x.frId === FR)).toBe(true)
    expect(fr.body.items.find((x: any) => x.atmId === s.ffm).days.find((d: any) => d.date === date).uploaded).toBe(true)
    const cl = await api().post(`${P}/cbr/daily/counters`).set(auth(t.crm)).send({ atmId: s.ffm, clearedAt: new Date(Date.now() - 3600_000).toISOString() })
    expect(cl.status).toBe(201)
  })
})

describe('Cash Loading master (Self Funding)', () => {
  it('same engine, separate master and ids (CL-…)', async () => {
    const fileId = await uploadPdf(t.fr)
    const d = await api().post(`${P}/my/cash-loading/records`).set(auth(t.fr)).send({ atmId: s.sf, date: daysAgo(1), amountPaise: 30_000_000, openingBalancePaise: 5_000_000, cashWithdrawalPaise: 20_000_000, fileIds: [fileId] })
    expect(d.status).toBe(201)
    expect(d.body.recordId).toMatch(/^CL-/)
    const sub = await api().post(`${P}/my/cash-loading/records/${d.body.recordId}/submit`).set(auth(t.fr)).send({ lang: 'English', accepted: true })
    expect(sub.body.status).toBe('Pending Verification')
    expect(await CbrRecord.countDocuments({ recordId: d.body.recordId })).toBe(0)
    const cons = await api().get(`${P}/cash-loading/consolidated`).query({ atmId: s.sf }).set(auth(t.ops))
    expect(cons.body.items[0].balancePaise).toBe(5_000_000 + 30_000_000 - 20_000_000)
    const src = await findCashSource(s.sf, daysAgo(1))
    expect(src).toMatchObject({ kind: 'Cash Loading', funding: 'Self Funding', status: 'Pending Verification' })
  })
})
