// Masters wiring — System: support ticket types ('ticketCategories'), SLA rule categories ('slaCategories'),
// escalation contact categories / channels ('escalationCategories' / 'escalationChannels') and org unit types
// ('orgUnitTypes'). A value the admin adds is accepted on create, an inactive value is rejected on create
// (400 MASTER_VALUE), the record's unchanged stored value is accepted on edit, and /meta lists the master.
import { beforeAll, describe, expect, it } from 'vitest'
import { masterOptions } from '../src/lib/masters.js'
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

describe('setup config', () => {
  it('SLA rule category: add / inactive / unchanged on edit; the reserved Complaint Resolution stays', async () => {
    const cat = await addValue('slaCategories', 'Cash Logistics')
    const rule = (c: string, over: Record<string, unknown> = {}) => ({ ruleCode: c, ruleName: 'Van delay', category: cat, severity: 'High', targetHours: 6, warningHours: 4, ...over })
    const r = await api().post(`${S}/sla-rules`).set(auth(admin)).send(rule('SLA-MW-001'))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect((await api().get(`${S}/meta`).set(auth(ops))).body.slaCategories).toContain('Cash Logistics')
    await deactivate('slaCategories', cat)
    expectMasterError(await api().post(`${S}/sla-rules`).set(auth(admin)).send(rule('SLA-MW-002')))
    expect((await api().patch(`${S}/sla-rules/SLA-MW-001`).set(auth(admin)).send({ ruleName: 'Van delay (edited)', category: cat })).status).toBe(200)
    expectMasterError(await api().patch(`${S}/sla-rules/SLA-MW-001`).set(auth(admin)).send({ category: 'Nope' }))
    expect((await api().patch(`${P}/masters/slaCategories/${await code('slaCategories', 'Complaint Resolution')}`).set(auth(admin)).send({ active: false })).status).toBe(409)
  })

  it('escalation contact category + channels: add / inactive / unchanged on edit', async () => {
    const cat = await addValue('escalationCategories', 'Cash Logistics')
    const ch = await addValue('escalationChannels', 'Teams')
    const contact = (name: string, over: Record<string, unknown> = {}) => ({ level: 2, category: cat, role: 'Logistics Desk', contactName: name, email: 'desk@dexter.in', phone: '+91 98111 22334', channels: ['Email', ch], ...over })
    const r = await api().post(`${S}/escalation-contacts`).set(auth(admin)).send(contact('Ravi Logistics'))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    await deactivate('escalationCategories', cat)
    await deactivate('escalationChannels', ch)
    expectMasterError(await api().post(`${S}/escalation-contacts`).set(auth(admin)).send(contact('Other Person')))
    expectMasterError(await api().post(`${S}/escalation-contacts`).set(auth(admin)).send(contact('Other Person', { category: 'Cash Exhaustion & CBR' })))
    const e = await api().patch(`${S}/escalation-contacts/${r.body.contactId}`).set(auth(admin)).send({ role: 'Logistics Desk (edited)', category: cat, channels: ['Email', ch] })
    expect(e.status, JSON.stringify(e.body)).toBe(200)
  })

  it('org unit type: add / inactive / unchanged on edit', async () => {
    const type = await addValue('orgUnitTypes', 'Branch Office')
    const unit = (c: string, name: string) => ({ code: c, name, type, parentUnit: 'North Zone Operations Hub', headOfUnit: 'Vivek Rathi', location: 'Jaipur' })
    const r = await api().post(`${S}/org-units`).set(auth(admin)).send(unit('ORG-MW-001', 'Jaipur Branch'))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect((await api().get(`${S}/org-units`).query({ type }).set(auth(ops))).status).toBe(200)
    await deactivate('orgUnitTypes', type)
    expectMasterError(await api().post(`${S}/org-units`).set(auth(admin)).send(unit('ORG-MW-002', 'Ajmer Branch')))
    expect((await api().patch(`${S}/org-units/ORG-MW-001`).set(auth(admin)).send({ location: 'Jaipur City', type })).status).toBe(200)
  })
})
