// Setup configuration (/setup-config): SLA rules, escalation contacts, organisation units and notification schedules.
// Seeded from the current app's sample values on first read; read by any staff user; read back by the server jobs
// (workflow task due time, escalation recipients, chargeback reminder plan).
// client 17.12.2026: Setup settings are final — no write API. The behaviour tests put a setting in place through the
// service functions (what the jobs read from) instead of the removed routes.
import { beforeAll, describe, expect, it } from 'vitest'
import { HOUR } from '../src/lib/misc.js'
import { AuditLog } from '../src/modules/audit/model.js'
import { sendChargebackReminders } from '../src/modules/disputes/jobs.js'
import { Chargeback } from '../src/modules/disputes/model.js'
import { createContact, createSlaRule, storedReminderPlan, updateSchedule, updateSlaRule, type ContactInput, type SlaInput } from '../src/modules/setupcfg/service.js'
import { EmailLog, Task } from '../src/modules/workflow/model.js'
import { getConfig, runEscalations, updateConfig } from '../src/modules/workflow/service.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let sa: string, admin: string, ops: string, fin: string, mis: string, frUser: string
beforeAll(async () => {
  ;[sa, admin, ops, fin, mis, frUser] = (await Promise.all([EMAIL.superAdmin, EMAIL.admin, EMAIL.ops, EMAIL.finance, EMAIL.mis, EMAIL.franchisee].map(async (e) => (await login(e)).token))) as [string, string, string, string, string, string]
})
const S = `${P}/setup-config`

describe('setup config: read (seeded on first read)', () => {
  it('any staff user reads the seeded defaults; franchisees and anonymous callers are refused', async () => {
    const r = await api().get(`${S}/sla-rules`).set(auth(ops))
    expect(r.status).toBe(200)
    expect(r.body.total).toBe(12) // 8 samples + 4 Complaint Resolution rules (seed / ensure defaults)
    expect(r.body.items[0]).toMatchObject({ ruleCode: 'SLA-AUD-008', status: 'Inactive', targetHours: 72 })
    expect(r.body.items[0]._id).toBeUndefined()
    expect((await api().get(`${S}/escalation-contacts`).set(auth(mis))).body.total).toBe(9)
    expect((await api().get(`${S}/org-units`).set(auth(fin))).body.total).toBe(10)
    const sch = await api().get(`${S}/notification-schedules`).set(auth(ops))
    expect(sch.body.items.map((s: any) => [s.key, s.perDay, s.times.length])).toEqual([['chargeback_crm', 2, 2], ['chargeback_franchise', 7, 7]])
    expect((await api().get(`${S}/meta`).set(auth(ops))).body.orgRoot).toBe('Dexter India Ltd')
    expect((await api().get(`${S}/sla-rules`).set(auth(frUser))).status).toBe(403)
    expect((await api().get(`${S}/sla-rules`)).status).toBe(401)
  })

  it('filters and paging', async () => {
    const crit = await api().get(`${S}/sla-rules`).query({ severity: 'Critical' }).set(auth(ops))
    expect(crit.body.items.map((x: any) => x.ruleCode)).toEqual(['SLA-CBR-001', 'SLA-CR-CRITICAL', 'SLA-SLM-003'])
    const pg = await api().get(`${S}/sla-rules`).query({ limit: 3, page: 3 }).set(auth(ops))
    expect(pg.body).toMatchObject({ total: 12, pages: 4, page: 3 })
    expect(pg.body.items).toHaveLength(3)
    expect((await api().get(`${S}/sla-rules`).query({ q: 'chargeback' }).set(auth(ops))).body.items.map((x: any) => x.ruleCode)).toEqual(['SLA-CHRG-005'])
    expect((await api().get(`${S}/escalation-contacts`).query({ level: 2 }).set(auth(ops))).body.total).toBe(3)
    expect((await api().get(`${S}/org-units`).query({ type: 'Zonal Office' }).set(auth(ops))).body.total).toBe(3)
    expect((await api().get(`${S}/org-units`).query({ parentUnit: 'West Zone Operations Hub' }).set(auth(ops))).body.total).toBe(3)
    expect((await api().get(`${S}/sla-rules`).query({ severity: 'Bogus' }).set(auth(ops))).status).toBe(400)
  })

  it('CSV exports follow the filters', async () => {
    const r = await api().get(`${S}/sla-rules/export.csv`).query({ status: 'Inactive' }).set(auth(ops))
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toMatch(/text\/csv/)
    const lines = r.text.trim().split(/\r\n/)
    expect(lines[0]).toBe('#,Rule Code,Rule Name,Category,Severity,Target Resolution (h),Warning Threshold (h),Escalation Tier,Breach Action,Workflow Module,Status')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('SLA-AUD-008')
    const u = await api().get(`${S}/org-units/export.csv`).set(auth(ops))
    expect(u.text.trim().split(/\r\n/)).toHaveLength(11)
    const c = await api().get(`${S}/escalation-contacts/export.csv`).query({ level: 4 }).set(auth(ops))
    expect(c.text).toContain('Level 4')
    expect(c.text).toContain('Direct Call; Priority Email; SMS')
    expect((await api().get(`${S}/notification-schedules/export.csv`).set(auth(ops))).text).toContain('03:00 / 06:00 / 09:00 / 12:00 / 15:00 / 18:00 / 21:00')
  })
})

/** Every listed write route is gone (Express falls through to the central 404 handler). */
async function expectNoWriteRoute(calls: (() => Promise<{ status: number; body: any }>)[]) {
  for (const call of calls) {
    const r = await call()
    expect(r.status, JSON.stringify(r.body)).toBe(404)
    expect(r.body.error.code).toBe('ROUTE_NOT_FOUND')
  }
}

describe('setup config: SLA rules', () => {
  const rule = (over: Partial<SlaInput> = {}): SlaInput => ({ ruleCode: 'SLA-PRJ-101', ruleName: 'Project handover', category: 'Operations & CBR', severity: 'High', targetHours: 6, warningHours: 4, escalationTier: '', breachAction: '', description: '', status: 'Active', ...over })

  it('create / edit / delete routes are gone', async () => {
    // client 17.12.2026: Setup settings are final — no write API
    await expectNoWriteRoute([
      () => api().post(`${S}/sla-rules`).set(auth(admin)).send(rule()),
      () => api().patch(`${S}/sla-rules/SLA-CBR-001`).set(auth(sa)).send({ ruleName: 'x y z' }),
      () => api().delete(`${S}/sla-rules/SLA-AUD-008`).set(auth(admin)),
    ])
    expect((await api().get(`${S}/sla-rules/SLA-AUD-008`).set(auth(ops))).status).toBe(200) // still there
  })

  it('a rule linked to a workflow module sets the due time of that module’s new tasks; one active rule per module', async () => {
    await createSlaRule(rule({ ruleCode: 'SLA-PRJ-102', targetHours: 6, warningHours: 5, module: 'Projects' }))
    await expect(createSlaRule(rule({ ruleCode: 'SLA-PRJ-103', module: 'Projects' }))).rejects.toMatchObject({ status: 409, code: 'SLA_MODULE_TAKEN' })

    const ph = await login(EMAIL.projectHead)
    const t0 = Date.now()
    const e = await api().post(`${P}/workflow/events`).set(auth(ph.token)).send({ module: 'Projects', event: 'Return', refId: 'PRJ-SLA-1', nextAction: { title: 'Fix photos' } })
    expect(e.status).toBe(201)
    const due = new Date(e.body.task.dueAt).getTime() - t0
    expect(due).toBeGreaterThan(5.9 * HOUR)
    expect(due).toBeLessThan(6.1 * HOUR)
    // an explicit due time still wins; an unlinked module keeps the 24 h default
    const ex = await api().post(`${P}/workflow/events`).set(auth(ph.token)).send({ module: 'Projects', event: 'Return', refId: 'PRJ-SLA-2', nextAction: { title: 'Fix', dueHours: 2 } })
    expect(new Date(ex.body.task.dueAt).getTime() - Date.now()).toBeLessThan(2.1 * HOUR)
    const other = await api().post(`${P}/workflow/events`).set(auth(ph.token)).send({ module: 'Legal', event: 'Submit', refId: 'LEG-SLA-1', nextAction: { title: 'Verify' } })
    expect(new Date(other.body.task.dueAt).getTime() - Date.now()).toBeGreaterThan(23.9 * HOUR)

    // unlink → back to the default
    expect((await updateSlaRule('SLA-PRJ-102', { module: null })).module).toBeUndefined()
    const after = await api().post(`${P}/workflow/events`).set(auth(ph.token)).send({ module: 'Projects', event: 'Return', refId: 'PRJ-SLA-3', nextAction: { title: 'Fix' } })
    expect(new Date(after.body.task.dueAt).getTime() - Date.now()).toBeGreaterThan(23.9 * HOUR)
  })
})

describe('setup config: escalation contacts', () => {
  const contact = (over: Partial<ContactInput> = {}): ContactInput => ({ level: 3, category: 'Cash Exhaustion & CBR', role: 'CBR Escalation Desk', contactName: 'Asha Kulkarni', email: 'asha.k@dexter.in', phone: '+91 98111 22334', triggerTime: '', channels: ['Email'], status: 'Active', backupContact: '', modules: [], ...over })

  it('create / edit / delete routes are gone', async () => {
    // client 17.12.2026: Setup settings are final — no write API
    await expectNoWriteRoute([
      () => api().post(`${S}/escalation-contacts`).set(auth(admin)).send(contact()),
      () => api().patch(`${S}/escalation-contacts/ESCC-001`).set(auth(admin)).send({ status: 'Under Review' }),
      () => api().delete(`${S}/escalation-contacts/ESCC-001`).set(auth(sa)),
    ])
  })

  it('the escalation job notifies active contacts linked to the task’s module at the level reached', async () => {
    await createContact(contact({ contactName: 'Rita Dsouza', email: 'rita.cbr@dexter.in', modules: ['CBR'] }))
    await createContact(contact({ contactName: 'Off Level', email: 'l2.cbr@dexter.in', level: 2, modules: ['CBR'] }))
    await createContact(contact({ contactName: 'Paused Person', email: 'paused.cbr@dexter.in', modules: ['CBR'], status: 'Under Review' }))
    await createContact(contact({ contactName: 'Other Module', email: 'legal.l3@dexter.in', modules: ['Legal'] }))

    const ph = await login(EMAIL.projectHead)
    await api().post(`${P}/workflow/events`).set(auth(ph.token)).send({ module: 'CBR', event: 'Submit', refId: 'CBR-ESC-1', nextAction: { title: 'Verify CBR', dueHours: 1 } })
    await runEscalations(Date.now() + 27 * HOUR) // 26 h late → L3 on the stored ladder
    const t = await Task.findOne({ refId: 'CBR-ESC-1' }).lean()
    expect(t!.escalationLevel).toBe(3)
    const esc = await EmailLog.findOne({ refId: 'CBR-ESC-1', event: 'Overdue' }).lean()
    expect(esc!.to).toEqual(['vikram.mehta@dexterindia.in', 'rita.cbr@dexter.in'])
    expect(t!.history.at(-1)!.text).toMatch(/\+ 1 escalation contact/)
  })

  it('the escalation job follows the stored ladder, not hard-coded hours', async () => {
    // client 17.12.2026: Setup settings are final — no write API (PATCH /workflow/config removed); the ladder is stored via the service
    await expectNoWriteRoute([() => api().patch(`${P}/workflow/config`).set(auth(admin)).send({ escalation: [] })])
    const others = (await getConfig()).escalation.filter((r: any) => r.module !== 'EOD')
    const eod = ([[1, 'Assigned Executive', 0], [2, 'Team Leader / Manager', 24], [3, 'Department Head', 200], [4, 'Admin', 300], [5, 'Management', 400]] as const).map(([level, designation, afterHours]) => ({ module: 'EOD', level, designation, afterHours }))
    await updateConfig({ escalation: [...others, ...eod] })
    const ph = await login(EMAIL.projectHead)
    await api().post(`${P}/workflow/events`).set(auth(ph.token)).send({ module: 'EOD', event: 'Submit', refId: 'EOD-ESC-1', nextAction: { title: 'Verify EOD', dueHours: 1 } })
    await runEscalations(Date.now() + 27 * HOUR) // 26 h late: L3 by the seeded ladder, but L3 is now at 200 h
    expect((await Task.findOne({ refId: 'EOD-ESC-1' }).lean())!.escalationLevel).toBe(2)
  })
})

describe('setup config: organisation units', () => {
  it('create / edit / delete routes are gone', async () => {
    // client 17.12.2026: Setup settings are final — no write API
    const unit = { code: 'ORG-RJ-011', name: 'Rajasthan Regional Division', type: 'Regional Division', parentUnit: 'North Zone Operations Hub', headOfUnit: 'Vivek Rathi', location: 'Jaipur' }
    await expectNoWriteRoute([
      () => api().post(`${S}/org-units`).set(auth(admin)).send(unit),
      () => api().patch(`${S}/org-units/ORG-NZ-003`).set(auth(admin)).send({ location: 'Delhi' }),
      () => api().delete(`${S}/org-units/ORG-NZ-003`).set(auth(admin)),
    ])
  })
})

describe('setup config: notification schedules drive the chargeback reminder job', () => {
  it('the reminder job uses the stored per-day count', async () => {
    expect(await storedReminderPlan()).toEqual({ franchise: 7, crm: 2 }) // seeded from env
    // client 17.12.2026: Setup settings are final — no write API
    await expectNoWriteRoute([() => api().patch(`${S}/notification-schedules/chargeback_franchise`).set(auth(admin)).send({ perDay: 1, times: ['12:00'] })])
    await updateSchedule('chargeback_franchise', { perDay: 1, times: ['12:00'] })
    expect(await AuditLog.countDocuments({ entity: 'NotificationSchedule', ref: 'chargeback_franchise' })).toBe(1)
    expect(await storedReminderPlan()).toEqual({ franchise: 1, crm: 2 })

    const cb = (await Chargeback.findOne({ status: 'Awaiting Franchise Response' }).lean())!
    const end = cb.responseDueAt.getTime()
    const start = end - 24 * HOUR
    await sendChargebackReminders(start + 12.5 * HOUR) // 1/day → one slot at the middle of the window
    const rem = ((await Chargeback.findOne({ cbId: cb.cbId }).lean())!.reminders ?? []).map((r) => `${r.audience}#${r.seq}/${r.of}`)
    expect(rem).toEqual(['Franchise#1/1', 'CRM#1/2'])
  })
})
