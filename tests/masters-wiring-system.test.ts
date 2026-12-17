// Masters wiring — System: support ticket types ('ticketCategories'), SLA rule categories ('slaCategories'),
// escalation contact categories / channels ('escalationCategories' / 'escalationChannels') and org unit types
// ('orgUnitTypes'). A value the admin adds is accepted on create, an inactive value is rejected on create
// (400 MASTER_VALUE), the record's unchanged stored value is accepted on edit, and /meta lists the master.
// Setup config records are saved through the service (client 17.12.2026: no write API).
import { beforeAll, describe, expect, it } from 'vitest'
import { masterOptions } from '../src/lib/masters.js'
import { createContact, createSlaRule, createUnit, updateContact, updateSlaRule, updateUnit, type ContactInput, type SlaInput, type UnitInput } from '../src/modules/setupcfg/service.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()
let admin: string
let ops: string
const S = `${P}/setup-config`

const code = async (key: string, value: string) => (await masterOptions(key)).find((o) => o.value === value)!.code
const addValue = async (key: string, label: string) => {
  const r = await api().post(`${P}/masters/${key}`).set(auth(admin)).send({ label })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.value as string
}
const deactivate = async (key: string, value: string) => {
  const r = await api().patch(`${P}/masters/${key}/${await code(key, value)}`).set(auth(admin)).send({ active: false })
  expect(r.status, JSON.stringify(r.body)).toBe(200)
}
const expectMasterError = (r: { status: number; body: any }) => {
  expect(r.status, JSON.stringify(r.body)).toBe(400)
  expect(r.body.error.code).toBe('MASTER_VALUE')
}

beforeAll(async () => {
  ;[admin, ops] = (await Promise.all([EMAIL.admin, EMAIL.ops].map(async (e) => (await login(e)).token))) as [string, string]
})

describe('support tickets: ticket type', () => {
  it('admin-added type is listed in /support/meta and accepted; inactive rejected', async () => {
    const t = await addValue('ticketCategories', 'Cash Logistics')
    const meta = await api().get(`${P}/support/meta`).set(auth(ops))
    expect(meta.body.categories).toContain('Cash Logistics')
    expect(meta.body.categoryOptions.find((o: any) => o.value === 'Cash Logistics').label).toBe('Cash Logistics')
    const r = await api().post(`${P}/support/tickets`).set(auth(ops)).send({ subject: 'Cash van delayed', category: t, priority: 'High', description: 'Van late at ATM-1' })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect((await api().get(`${P}/support/tickets`).query({ category: t }).set(auth(ops))).status).toBe(200)
    await deactivate('ticketCategories', t)
    expect((await api().get(`${P}/support/meta`).set(auth(ops))).body.categories).not.toContain('Cash Logistics')
    expectMasterError(await api().post(`${P}/support/tickets`).set(auth(ops)).send({ subject: 'Another cash van', category: t, priority: 'High' }))
  })
})

// client 17.12.2026: Setup settings are final — no write API. The service functions still validate master values, so the
// category / channel / type checks are made against them directly (the thrown AppError carries MASTER_VALUE).
const rejectsMaster = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ status: 400, code: 'MASTER_VALUE' })
const expectNoRoute = (r: { status: number; body: any }) => {
  expect(r.status, JSON.stringify(r.body)).toBe(404)
  expect(r.body.error.code).toBe('ROUTE_NOT_FOUND')
}

describe('setup config', () => {
  it('SLA rule category: add / inactive / unchanged on edit; the reserved Complaint Resolution stays', async () => {
    const cat = await addValue('slaCategories', 'Cash Logistics')
    const rule = (c: string, over: Partial<SlaInput> = {}): SlaInput => ({ ruleCode: c, ruleName: 'Van delay', category: cat, severity: 'High', targetHours: 6, warningHours: 4, escalationTier: '', breachAction: '', description: '', status: 'Active', ...over })
    expectNoRoute(await api().post(`${S}/sla-rules`).set(auth(admin)).send(rule('SLA-MW-000')))
    expect((await createSlaRule(rule('SLA-MW-001'))).category).toBe(cat)
    expect((await api().get(`${S}/meta`).set(auth(ops))).body.slaCategories).toContain('Cash Logistics')
    await deactivate('slaCategories', cat)
    await rejectsMaster(createSlaRule(rule('SLA-MW-002')))
    expect((await updateSlaRule('SLA-MW-001', { ruleName: 'Van delay (edited)', category: cat })).ruleName).toBe('Van delay (edited)')
    await rejectsMaster(updateSlaRule('SLA-MW-001', { category: 'Nope' }))
    expect((await api().patch(`${P}/masters/slaCategories/${await code('slaCategories', 'Complaint Resolution')}`).set(auth(admin)).send({ active: false })).status).toBe(409)
  })

  it('escalation contact category + channels: add / inactive / unchanged on edit', async () => {
    const cat = await addValue('escalationCategories', 'Cash Logistics')
    const ch = await addValue('escalationChannels', 'Teams')
    const contact = (name: string, over: Partial<ContactInput> = {}): ContactInput => ({ level: 2, category: cat, role: 'Logistics Desk', contactName: name, email: 'desk@dexter.in', phone: '+91 98111 22334', triggerTime: '', channels: ['Email', ch], status: 'Active', backupContact: '', modules: [], ...over })
    expectNoRoute(await api().post(`${S}/escalation-contacts`).set(auth(admin)).send(contact('Route Person')))
    const r = await createContact(contact('Ravi Logistics'))
    expect(r.channels).toEqual(['Email', ch])
    await deactivate('escalationCategories', cat)
    await deactivate('escalationChannels', ch)
    await rejectsMaster(createContact(contact('Other Person')))
    await rejectsMaster(createContact(contact('Other Person', { category: 'Cash Exhaustion & CBR' })))
    const e = await updateContact(r.contactId, { role: 'Logistics Desk (edited)', category: cat, channels: ['Email', ch] })
    expect(e.role).toBe('Logistics Desk (edited)')
  })

  it('org unit type: add / inactive / unchanged on edit', async () => {
    const type = await addValue('orgUnitTypes', 'Branch Office')
    const unit = (c: string, name: string): UnitInput => ({ code: c, name, type, parentUnit: 'North Zone Operations Hub', headOfUnit: 'Vivek Rathi', location: 'Jaipur', staffCount: 0, managedAtms: 0, status: 'Active', contactEmail: '', contactPhone: '' })
    expectNoRoute(await api().post(`${S}/org-units`).set(auth(admin)).send(unit('ORG-MW-000', 'Route Branch')))
    expect((await createUnit(unit('ORG-MW-001', 'Jaipur Branch'))).code).toBe('ORG-MW-001')
    expect((await api().get(`${S}/org-units`).query({ type }).set(auth(ops))).body.total).toBe(1)
    await deactivate('orgUnitTypes', type)
    await rejectsMaster(createUnit(unit('ORG-MW-002', 'Ajmer Branch')))
    expect((await updateUnit('ORG-MW-001', { location: 'Jaipur City', type })).location).toBe('Jaipur City')
  })
})
