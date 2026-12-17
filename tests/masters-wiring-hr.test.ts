// Masters wiring — HR: task department ('departments'), HRMS expense head category ('expenseHeadCategories') and the
// HRMS claim line payment mode ('paymentModes'). A value the admin adds is accepted on create, an inactive value is
// rejected on create (400 MASTER_VALUE), and the record's unchanged stored value is accepted on edit.
import { beforeAll, describe, expect, it } from 'vitest'
import { masterOptions } from '../src/lib/masters.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()
let admin: string
let ops: string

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
const due = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString()

beforeAll(async () => {
  ;[admin, ops] = (await Promise.all([EMAIL.admin, EMAIL.ops].map(async (e) => (await login(e)).token))) as [string, string]
})

describe('tasks: department', () => {
  it('admin-added department accepted and shown on the command center grid; inactive rejected; reserved stays', async () => {
    const dept = await addValue('departments', 'Treasury')
    const t = await api().post(`${P}/tasks`).set(auth(admin)).send({ title: 'Reconcile treasury float', priority: 'High', department: dept, assigneeId: 'EMP-003', dueAt: due(24) })
    expect(t.status, JSON.stringify(t.body)).toBe(201)
    expect(t.body.department).toBe('Treasury')
    const cc = await api().get(`${P}/tasks/command-center`).set(auth(admin))
    expect(cc.status).toBe(200)
    expect(cc.body.cells.some((c: any) => c.dept === 'Treasury' && c.total >= 1)).toBe(true)
    expect((await api().get(`${P}/tasks`).query({ department: 'Treasury' }).set(auth(admin))).status).toBe(200)
    await deactivate('departments', dept)
    expectMasterError(await api().post(`${P}/tasks`).set(auth(admin)).send({ title: 'Another treasury task', priority: 'High', department: dept, assigneeId: 'EMP-003', dueAt: due(24) }))
    // the task that holds the deactivated department still shows on the grid
    expect((await api().get(`${P}/tasks/command-center`).set(auth(admin))).body.cells.some((c: any) => c.dept === 'Treasury')).toBe(true)
    expect((await api().patch(`${P}/masters/departments/${await code('departments', 'Verification')}`).set(auth(admin)).send({ active: false })).status).toBe(409)
  })
})

describe('HRMS expense heads: category', () => {
  it('add / inactive / unchanged on edit; the reserved Other stays', async () => {
    const cat = await addValue('expenseHeadCategories', 'Training & learning')
    const h = await api().post(`${P}/hrms/expense-heads`).set(auth(admin)).send({ name: 'Course Fees', category: cat })
    expect(h.status, JSON.stringify(h.body)).toBe(201)
    expect(h.body.category).toBe('Training & learning')
    await deactivate('expenseHeadCategories', cat)
    expectMasterError(await api().post(`${P}/hrms/expense-heads`).set(auth(admin)).send({ name: 'Certification Fees', category: cat }))
    expect((await api().patch(`${P}/hrms/expense-heads/${h.body.headId}`).set(auth(admin)).send({ receiptMandatory: true, category: cat })).status).toBe(200)
    expectMasterError(await api().patch(`${P}/hrms/expense-heads/${h.body.headId}`).set(auth(admin)).send({ category: 'Nope' }))
    expect((await api().get(`${P}/hrms/expense-heads`).query({ category: cat }).set(auth(admin))).body.items.map((i: any) => i.name)).toEqual(['Course Fees'])
    expect((await api().patch(`${P}/masters/expenseHeadCategories/${await code('expenseHeadCategories', 'Other')}`).set(auth(admin)).send({ active: false })).status).toBe(409)
  })
})

describe('HRMS claim line: payment mode', () => {
  const line = (paymentMode?: string) => ({ date: '2026-11-24', category: 'Office Stationery', purpose: 'Files', amountPaise: 9_900, ...(paymentMode ? { paymentMode } : {}) })
  it('default UPI, admin-added accepted, inactive rejected on create, unchanged stored value accepted on a draft edit', async () => {
    const d = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [line()], submit: false })
    expect(d.status, JSON.stringify(d.body)).toBe(201)
    expect(d.body.items[0].paymentMode).toBe('UPI')
    const mode = await addValue('paymentModes', 'Petty Cash Voucher')
    const c = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [line(mode)], submit: false })
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    await deactivate('paymentModes', mode)
    expectMasterError(await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [line(mode)], submit: false }))
    const e = await api().patch(`${P}/hrms/expenses/${c.body.claimNo}`).set(auth(ops)).send({ items: [{ ...line(mode), purpose: 'Files and folders' }] })
    expect(e.status, JSON.stringify(e.body)).toBe(200)
    expectMasterError(await api().patch(`${P}/hrms/expenses/${d.body.claimNo}`).set(auth(ops)).send({ items: [line(mode)] }))
  })
})
