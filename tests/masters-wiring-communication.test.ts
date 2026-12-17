// Masters wiring — Communication (§2): broadcast, push, mail and dak fields read admin-editable masters.
// Per field: a value the admin added is accepted on create; an inactive value is rejected on create; the record's
// unchanged inactive value is accepted on edit (another inactive value is not).
import { beforeAll, describe, expect, it } from 'vitest'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()
let admin = ''
let ops = ''
let legal = ''

/** Admin adds a value to a master; returns { value, code }. */
async function add(key: string, label: string) {
  const r = await api().post(`${P}/masters/${key}`).set(auth(admin)).send({ label })
  expect(r.status, `${key} add: ${JSON.stringify(r.body)}`).toBe(201)
  return { value: r.body.value as string, code: r.body.code as string }
}
async function deactivate(key: string, code: string) {
  const r = await api().patch(`${P}/masters/${key}/${code}`).set(auth(admin)).send({ active: false })
  expect(r.status, `${key} deactivate: ${JSON.stringify(r.body)}`).toBe(200)
}
/** Two fresh values of a key: `a` stays on the record, `b` is deactivated straight away. */
async function pair(key: string, tag: string) {
  const a = await add(key, `Wired ${tag} A`)
  const b = await add(key, `Wired ${tag} B`)
  await deactivate(key, b.code)
  return { a, b }
}
const masterErr = (r: { status: number; body: { error?: { code?: string } } }) => {
  expect(r.status).toBe(400)
  expect(r.body.error?.code).toBe('MASTER_VALUE')
}

beforeAll(async () => {
  ;[admin, ops, legal] = await Promise.all([login(EMAIL.admin), login(EMAIL.ops), login(EMAIL.legal)]).then((x) => x.map((l) => l!.token))
})

describe('broadcast compose: type, language, approval level, audience departments', () => {
  it('create accepts added values, rejects inactive; edit keeps the stored inactive values', async () => {
    const type = await pair('broadcastTypes', 'type')
    const lang = await pair('broadcastLanguages', 'lang')
    const lvl = await pair('broadcastApprovalLevels', 'level')
    const dept = await pair('departments', 'dept')
    const body = { title: 'Masters wiring notice', message: 'Hello network', audience: { allFranchisees: true, departments: [dept.a.value] }, channels: ['In-App'], submit: false }
    const c = await api().post(`${P}/broadcasts`).set(auth(ops)).send({ ...body, type: type.a.value, language: lang.a.value, approvalLevel: lvl.a.value })
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    expect(c.body).toMatchObject({ type: type.a.value, language: lang.a.value, approvalLevel: lvl.a.value })

    masterErr(await api().post(`${P}/broadcasts`).set(auth(ops)).send({ ...body, type: type.b.value }))
    masterErr(await api().post(`${P}/broadcasts`).set(auth(ops)).send({ ...body, language: lang.b.value }))
    masterErr(await api().post(`${P}/broadcasts`).set(auth(ops)).send({ ...body, approvalLevel: lvl.b.value }))
    masterErr(await api().post(`${P}/broadcasts`).set(auth(ops)).send({ ...body, audience: { ...body.audience, departments: [dept.b.value] } }))

    // the admin retires the values now on the draft: an edit that keeps them still saves
    await deactivate('broadcastTypes', type.a.code)
    await deactivate('broadcastLanguages', lang.a.code)
    await deactivate('broadcastApprovalLevels', lvl.a.code)
    await deactivate('departments', dept.a.code)
    const id = c.body.broadcastId
    const e = await api().patch(`${P}/broadcasts/${id}`).set(auth(ops)).send({ title: 'Masters wiring notice v2', type: type.a.value, language: lang.a.value, approvalLevel: lvl.a.value, audience: body.audience })
    expect(e.status, JSON.stringify(e.body)).toBe(200)
    masterErr(await api().patch(`${P}/broadcasts/${id}`).set(auth(ops)).send({ type: type.b.value }))
    masterErr(await api().patch(`${P}/broadcasts/${id}`).set(auth(ops)).send({ audience: { ...body.audience, departments: [dept.b.value] } }))
    // reserved defaults still work
    const d = await api().post(`${P}/broadcasts`).set(auth(ops)).send({ ...body, audience: { allFranchisees: true } })
    expect(d.status).toBe(201)
    expect(d.body).toMatchObject({ type: 'Announcement', language: 'English' })
  })
})

describe('push campaign: departments, designations, audience', () => {
  it('added values accepted, inactive rejected, "All …" sentinels and the default audience still work', async () => {
    const aud = await pair('pushAudiences', 'audience')
    const des = await pair('designations', 'desig')
    const dept = await pair('departments', 'pushdept')
    const base = { campaignName: 'Masters wiring push', title: 'Hello field team', description: 'Masters wiring', fromDate: '2099-01-01', toDate: '2099-12-31' }
    const c = await api().post(`${P}/broadcasts/push`).set(auth(ops)).send({ ...base, audience: aud.a.value, designations: [des.a.value], departments: [dept.a.value] })
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    masterErr(await api().post(`${P}/broadcasts/push`).set(auth(ops)).send({ ...base, audience: aud.b.value }))
    masterErr(await api().post(`${P}/broadcasts/push`).set(auth(ops)).send({ ...base, designations: [des.b.value] }))
    masterErr(await api().post(`${P}/broadcasts/push`).set(auth(ops)).send({ ...base, departments: [dept.b.value] }))
    const s = await api().post(`${P}/broadcasts/push`).set(auth(ops)).send({ ...base, departments: ['All Departments'], designations: ['All Designations'] })
    expect(s.status, JSON.stringify(s.body)).toBe(201)
    expect(s.body.audience).toBe('All Active Users (System-wide)')
  })
})

describe('mail compose: department', () => {
  it('draft create / edit / send', async () => {
    const dept = await pair('departments', 'maildept')
    const d = await api().post(`${P}/mail/drafts`).set(auth(legal)).send({ subject: 'Wired', body: 'x', department: dept.a.value })
    expect(d.status, JSON.stringify(d.body)).toBe(201)
    expect(d.body.department).toBe(dept.a.value)
    masterErr(await api().post(`${P}/mail/drafts`).set(auth(legal)).send({ subject: 'Wired', department: dept.b.value }))
    await deactivate('departments', dept.a.code)
    const e = await api().patch(`${P}/mail/drafts/${d.body.mailId}`).set(auth(legal)).send({ subject: 'Wired 2', department: dept.a.value })
    expect(e.status, JSON.stringify(e.body)).toBe(200)
    masterErr(await api().patch(`${P}/mail/drafts/${d.body.mailId}`).set(auth(legal)).send({ department: dept.b.value }))
    masterErr(await api().post(`${P}/mail/send`).set(auth(legal)).send({ to: ['arjun.sethi@dexterindia.in'], subject: 'x', department: dept.a.value }))
    const sent = await api().post(`${P}/mail/send`).set(auth(legal)).send({ draftId: d.body.mailId, to: ['arjun.sethi@dexterindia.in'], department: dept.a.value })
    expect(sent.status, JSON.stringify(sent.body)).toBe(201)
  })
})

describe('dak inward / custody / outward', () => {
  let addressId = ''
  beforeAll(async () => {
    const a = await api().post(`${P}/courier/addresses`).set(auth(ops)).send({ name: 'Nodal Officer', organization: 'HDFC Bank Agra', line1: 'MG Road', city: 'Agra', state: 'Uttar Pradesh', pin: '282001', phone: '0562-222222' })
    expect(a.status).toBe(201)
    addressId = a.body.addressId
  })

  it('inward: branch, department, rack, envelope type, document category; custody location', async () => {
    const br = await pair('dakBranches', 'branch')
    const dp = await pair('dakDepartments', 'dept')
    const rk = await pair('dakRacks', 'rack')
    const ev = await pair('dakEnvelopeTypes', 'env')
    const dc = await pair('dakDocumentCategories', 'doc')
    const base = { receivedAt: '2026-12-17T10:00:00+05:30', mode: 'Speed Post', sender: { name: 'Axis Bank' }, receivedBy: 'Neha Sharma', register: 'INW/77', owner: 'Kavita Rao' }
    const good = { ...base, branch: br.a.value, department: dp.a.value, rack: rk.a.value, envelope: { type: ev.a.value }, documentType: dc.a.value }
    const c = await api().post(`${P}/courier/inward`).set(auth(ops)).send(good)
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    expect(c.body).toMatchObject({ branch: br.a.value, department: dp.a.value, rack: rk.a.value, documentType: dc.a.value, status: 'Stored' })
    masterErr(await api().post(`${P}/courier/inward`).set(auth(ops)).send({ ...good, branch: br.b.value }))
    masterErr(await api().post(`${P}/courier/inward`).set(auth(ops)).send({ ...good, department: dp.b.value }))
    masterErr(await api().post(`${P}/courier/inward`).set(auth(ops)).send({ ...good, rack: rk.b.value }))
    masterErr(await api().post(`${P}/courier/inward`).set(auth(ops)).send({ ...good, envelope: { type: ev.b.value } }))
    masterErr(await api().post(`${P}/courier/inward`).set(auth(ops)).send({ ...good, documentType: dc.b.value }))

    for (const [k, p] of [['dakBranches', br], ['dakDepartments', dp], ['dakRacks', rk], ['dakEnvelopeTypes', ev], ['dakDocumentCategories', dc]] as const) await deactivate(k, p.a.code)
    const id = c.body.dakId
    const e = await api().patch(`${P}/courier/inward/${id}`).set(auth(ops)).send({ branch: br.a.value, department: dp.a.value, rack: rk.a.value, envelope: { type: ev.a.value }, documentType: dc.a.value, reason: 'Edit keeps the retired values' })
    expect(e.status, JSON.stringify(e.body)).toBe(200)
    masterErr(await api().patch(`${P}/courier/inward/${id}`).set(auth(ops)).send({ rack: rk.b.value, reason: 'Move to a retired rack' }))
    masterErr(await api().patch(`${P}/courier/inward/${id}`).set(auth(ops)).send({ documentType: dc.b.value, reason: 'Retired category' }))

    // custody: the current (retired) rack may be named again; another retired rack may not; an active one may
    masterErr(await api().post(`${P}/courier/inward/${id}/custody`).set(auth(ops)).send({ to: 'Kavita Rao', location: rk.b.value, note: 'Handed over' }))
    expect((await api().post(`${P}/courier/inward/${id}/custody`).set(auth(ops)).send({ to: 'Kavita Rao', location: rk.a.value, note: 'Handed over' })).status).toBe(200)
    const nr = await add('dakRacks', 'Wired rack C')
    const t = await api().post(`${P}/courier/inward/${id}/custody`).set(auth(ops)).send({ to: 'Neha Sharma', location: nr.value, note: 'Moved to new rack' })
    expect(t.status).toBe(200)
    expect(t.body.rack).toBe(nr.value)
  })

  it('outward: dispatching branch and department; GET /courier/meta serves the masters', async () => {
    const br = await pair('dakBranches', 'outbranch')
    const dp = await pair('dakDepartments', 'outdept')
    const base = { dispatchDate: '2026-12-17', recipientName: 'Nodal Officer', addressId, document: { name: 'Security cheques' }, courierCompany: 'By Hand', paidBy: { kind: 'Company', name: 'Dexter India' } }
    const o = await api().post(`${P}/courier/outward`).set(auth(ops)).send({ ...base, branch: br.a.value, department: dp.a.value })
    expect(o.status, JSON.stringify(o.body)).toBe(201)
    expect(o.body).toMatchObject({ branch: br.a.value, department: dp.a.value })
    masterErr(await api().post(`${P}/courier/outward`).set(auth(ops)).send({ ...base, department: dp.b.value }))
    masterErr(await api().post(`${P}/courier/outward`).set(auth(ops)).send({ ...base, department: 'Finance', branch: br.b.value }))
    const meta = (await api().get(`${P}/courier/meta`).set(auth(ops))).body
    expect(meta.departments).toContain(dp.a.value)
    expect(meta.departments).not.toContain(dp.b.value)
    expect(meta.branches).toContain(br.a.value)
  })
})
