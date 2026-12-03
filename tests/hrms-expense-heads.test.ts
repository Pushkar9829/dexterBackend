import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { HrmsExpenseHead, STANDARD_HEADS } from '../src/modules/hrms/heads.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let admin: string, sub: string, ops: string, fr: string
beforeAll(async () => {
  ;[admin, sub, ops, fr] = (await Promise.all([EMAIL.admin, EMAIL.subAdmin, EMAIL.ops, EMAIL.franchisee].map(async (e) => (await login(e)).token))) as [string, string, string, string]
})
const line = (over: Record<string, unknown>) => ({ date: '2026-11-24', category: 'Office Stationery', purpose: 'Files and pens', amountPaise: 9_900, ...over })
const headId = async (name: string) => (await HrmsExpenseHead.findOne({ name }).lean())!.headId

describe('HRMS expense heads master', () => {
  it('seeds the 24 standard heads on first read; readable by every HRMS user, not by franchisees', async () => {
    expect(await HrmsExpenseHead.countDocuments()).toBe(0)
    const r = await api().get(`${P}/hrms/expense-heads`).set(auth(ops))
    expect(r.status).toBe(200)
    expect(r.body.items).toHaveLength(24)
    expect(r.body.items.map((h: any) => h.name).sort()).toEqual(STANDARD_HEADS.map((h) => h.name).sort())
    expect(r.body.items.every((h: any) => h.active && h.standard && h.singleLimitPaise === null && h.receiptMandatory === false)).toBe(true)
    // a second read does not seed again
    expect((await api().get(`${P}/hrms/expense-heads`).set(auth(sub))).body.items).toHaveLength(24)
    expect((await api().get(`${P}/hrms/expense-heads`).query({ category: 'Travel & field' }).set(auth(ops))).body.items.every((h: any) => h.category === 'Travel & field')).toBe(true)
    expect((await api().get(`${P}/hrms/expense-heads`).query({ q: 'speed' }).set(auth(ops))).body.items.map((h: any) => h.name)).toEqual(['Speed Post'])
    expect((await api().get(`${P}/hrms/expense-heads`).set(auth(fr))).status).toBe(403)
  })

  it('create / update / delete need HRMS Edit; duplicates and limit above cap rejected; audited', async () => {
    const body = { name: 'Client Lunch', category: 'Staff welfare', singleLimitPaise: 50_000, monthlyCapPaise: 200_000, receiptMandatory: true }
    expect((await api().post(`${P}/hrms/expense-heads`).set(auth(ops)).send(body)).status).toBe(403)
    const c = await api().post(`${P}/hrms/expense-heads`).set(auth(admin)).send(body)
    expect(c.status).toBe(201)
    expect(c.body).toMatchObject({ name: 'Client Lunch', active: true, applicableTo: 'All employees', standard: false, receiptMandatory: true })
    expect((await api().post(`${P}/hrms/expense-heads`).set(auth(sub)).send({ name: '  client   LUNCH ' })).body.error.code).toBe('DUPLICATE_HEAD')
    expect((await api().post(`${P}/hrms/expense-heads`).set(auth(sub)).send({ name: 'Bad cap', singleLimitPaise: 300, monthlyCapPaise: 200 })).body.error.code).toBe('LIMIT_ABOVE_CAP')
    expect((await api().post(`${P}/hrms/expense-heads`).set(auth(sub)).send({ name: 'X' })).status).toBe(400)
    expect((await api().post(`${P}/hrms/expense-heads`).set(auth(sub)).send({ name: 'Bad money', singleLimitPaise: 10.5 })).status).toBe(400)
    const u = await api().patch(`${P}/hrms/expense-heads/${await headId('Office Stationery')}`).set(auth(sub)).send({ receiptMandatory: true })
    expect(u.body.receiptMandatory).toBe(true)
    expect((await api().patch(`${P}/hrms/expense-heads/${await headId('Office Stationery')}`).set(auth(ops)).send({ active: false })).status).toBe(403)
    expect((await api().patch(`${P}/hrms/expense-heads/${await headId('Speed Post')}`).set(auth(sub)).send({ name: 'Office Supplies' })).body.error.code).toBe('DUPLICATE_HEAD')
    expect((await api().patch(`${P}/hrms/expense-heads/EXH-NOPE`).set(auth(sub)).send({ active: false })).status).toBe(404)
    expect(await AuditLog.countDocuments({ entity: 'HrmsExpenseHead', action: /Client Lunch|Office Stationery/ })).toBe(2)
  })

  it('claims: head must be active; receipt-mandatory and per-line limit enforced with clear errors', async () => {
    const bad = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [line({ category: 'Travel & Conveyance', receiptName: 'a.pdf' })] })
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('INVALID_EXPENSE_HEAD')
    expect(bad.body.error.message).toBe('Line 1: "Travel & Conveyance" is not an expense head')
    const noRcpt = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [line({ category: 'Speed Post' }), line({ category: 'office  stationery' })] })
    expect(noRcpt.body.error.code).toBe('RECEIPT_REQUIRED')
    expect(noRcpt.body.error.message).toBe('Line 2: a receipt is mandatory for Office Stationery')
    expect(noRcpt.body.error.details['items.1.receipt']).toBeTruthy()
    // a draft may wait for the bill; submitting it needs the receipt
    const draft = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', submit: false, items: [line({})] })
    expect(draft.status).toBe(201)
    expect((await api().patch(`${P}/hrms/expenses/${draft.body.claimNo}`).set(auth(ops)).send({ submit: true })).body.error.code).toBe('RECEIPT_REQUIRED')
    expect((await api().patch(`${P}/hrms/expenses/${draft.body.claimNo}`).set(auth(ops)).send({ items: [line({ receiptName: 'bill.pdf' })], submit: true })).status).toBe(200)
    const over = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [line({ category: 'Client Lunch', amountPaise: 60_000, receiptName: 'bill.pdf' })] })
    expect(over.body.error.code).toBe('OVER_HEAD_LIMIT')
    expect(over.body.error.message).toBe('Line 1: ₹600.00 is above the ₹500.00 per-line limit for Client Lunch')
    const ok = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [line({ category: 'office stationery', receiptName: 'bill.pdf' }), line({ category: 'Client Lunch', amountPaise: 50_000, receiptName: 'bill2.pdf' })] })
    expect(ok.status).toBe(201)
    expect(ok.body.items.map((i: any) => i.category)).toEqual(['Office Stationery', 'Client Lunch']) // canonical names
    // inactive head
    await api().patch(`${P}/hrms/expense-heads/${await headId('Client Lunch')}`).set(auth(admin)).send({ active: false }).expect(200)
    const inactive = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [line({ category: 'Client Lunch', receiptName: 'b.pdf' })] })
    expect(inactive.body.error).toMatchObject({ code: 'INVALID_EXPENSE_HEAD', message: 'Line 1: "Client Lunch" is inactive' })
  })

  it('claim edit / resubmission re-checks the lines', async () => {
    const d = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', submit: false, items: [line({ category: 'Speed Post', amountPaise: 4_000 })] })
    expect(d.status).toBe(201)
    await api().patch(`${P}/hrms/expense-heads/${await headId('Speed Post')}`).set(auth(admin)).send({ singleLimitPaise: 3_000 }).expect(200)
    expect((await api().patch(`${P}/hrms/expenses/${d.body.claimNo}`).set(auth(ops)).send({ submit: true })).body.error.code).toBe('OVER_HEAD_LIMIT')
    expect((await api().patch(`${P}/hrms/expenses/${d.body.claimNo}`).set(auth(ops)).send({ items: [line({ category: 'Nope head' })] })).body.error.code).toBe('INVALID_EXPENSE_HEAD')
    const fixed = await api().patch(`${P}/hrms/expenses/${d.body.claimNo}`).set(auth(ops)).send({ items: [line({ category: 'Speed Post', amountPaise: 3_000 })], submit: true })
    expect(fixed.status).toBe(200)
    expect(fixed.body.status).toBe('Pending')
  })

  it('monthly cap per employee and head: enforced on submit only, across submitted / approved claims of the month', async () => {
    const h = await api().post(`${P}/hrms/expense-heads`).set(auth(admin)).send({ name: 'Cap Test Head', category: 'Other', monthlyCapPaise: 100_000, receiptMandatory: false })
    expect(h.status).toBe(201)
    const cap = (amountPaise: number, date = '2026-11-10') => line({ category: 'Cap Test Head', amountPaise, date })
    const a = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [cap(60_000)] })
    expect(a.status).toBe(201)
    // a draft may go over the cap; submitting it may not
    const b = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', submit: false, items: [cap(50_000, '2026-11-20')] })
    expect(b.status).toBe(201)
    expect(b.body.status).toBe('Draft')
    const bSub = await api().patch(`${P}/hrms/expenses/${b.body.claimNo}`).set(auth(ops)).send({ submit: true })
    expect(bSub.status).toBe(400)
    expect(bSub.body.error.code).toBe('OVER_MONTHLY_CAP')
    expect(bSub.body.error.message).toMatch(/^Line 1: ₹500\.00 takes Cap Test Head for 2026-11 to ₹1,100\.00, above the ₹1,000\.00 monthly cap/)
    expect(bSub.body.error.details['items.0.amountPaise']).toMatch(/monthly cap/)
    // exactly at the cap is fine; the error is keyed to the line that crosses it
    const c = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [line({ receiptName: 'bill.pdf' }), cap(40_000)] })
    expect(c.status).toBe(201)
    const d = await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [cap(1, '2026-12-01'), cap(100_000, '2026-12-02')] })
    expect(d.body.error.code).toBe('OVER_MONTHLY_CAP')
    expect(d.body.error.message).toMatch(/^Line 2: /)
    expect(Object.keys(d.body.error.details)).toEqual(['items.1.amountPaise'])
    // another month and another employee have their own allowance
    expect((await api().post(`${P}/hrms/expenses`).set(auth(ops)).send({ segment: 'Office', items: [cap(100_000, '2026-12-02')] })).status).toBe(201)
    expect((await api().post(`${P}/hrms/expenses`).set(auth(sub)).send({ segment: 'Office', items: [cap(100_000)] })).status).toBe(201)
    // a rejected claim no longer counts: B now fits (40k + 50k)
    expect((await api().post(`${P}/hrms/expenses/${a.body.claimNo}/decision`).set(auth(admin)).send({ decision: 'Rejected', remark: 'Duplicate bill' })).status).toBe(200)
    const again = await api().patch(`${P}/hrms/expenses/${b.body.claimNo}`).set(auth(ops)).send({ submit: true })
    expect(again.status).toBe(200)
    expect(again.body.status).toBe('Pending')
  })

  it('delete and restore the standard heads', async () => {
    const id = await headId('Incentive')
    expect((await api().delete(`${P}/hrms/expense-heads/${id}`).set(auth(ops))).status).toBe(403)
    await api().delete(`${P}/hrms/expense-heads/${id}`).set(auth(admin)).expect(200)
    await api().patch(`${P}/hrms/expense-heads/${await headId('Speed Post')}`).set(auth(admin)).send({ active: false }).expect(200)
    expect((await api().get(`${P}/hrms/expense-heads`).query({ active: 'true' }).set(auth(ops))).body.items.some((h: any) => h.name === 'Incentive' || h.name === 'Speed Post')).toBe(false)
    expect((await api().post(`${P}/hrms/expense-heads/restore-standard`).set(auth(ops))).status).toBe(403)
    const r = await api().post(`${P}/hrms/expense-heads/restore-standard`).set(auth(sub))
    expect(r.body).toEqual({ added: 1, reactivated: 1 })
    const all = (await api().get(`${P}/hrms/expense-heads`).set(auth(ops))).body.items
    expect(all.filter((h: any) => h.standard && h.active)).toHaveLength(24)
    expect(all.find((h: any) => h.name === 'Client Lunch').active).toBe(false) // custom heads untouched
    expect(await AuditLog.countDocuments({ entity: 'HrmsExpenseHead', action: /deleted|restored/ })).toBe(2)
  })
})
