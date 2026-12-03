// Company settings (/settings/company): defaults from the old hard-coded values, read by any staff user, replaced by
// Super Admin / Admin only with validation and a full before/after audit entry. Plus the finance additions that use
// them: calculated-value overrides with a reason, and contact fields on salary / expense records.
import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { invalidateCompanySettingsCache } from '../src/modules/settings/service.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb({ withNetwork: false })

let sa: string, admin: string, fin: string, ops: string, mis: string, frUser: string
beforeAll(async () => {
  invalidateCompanySettingsCache()
  ;[sa, admin, fin, ops, mis, frUser] = (await Promise.all([EMAIL.superAdmin, EMAIL.admin, EMAIL.finance, EMAIL.ops, EMAIL.mis, EMAIL.franchisee].map(async (e) => (await login(e)).token))) as string[] as [string, string, string, string, string, string]
})

const valid = (over: Record<string, unknown> = {}) => ({
  legalName: 'Dexter India Pvt Ltd',
  address: 'Plot 12, Sector 62, Noida, Uttar Pradesh 201301',
  gstin: '09AAACD4321H1ZQ',
  pan: 'AAACD4321H',
  state: 'Uttar Pradesh',
  stateCode: '09',
  email: 'accounts@dexterindia.in',
  phone: '01204567890',
  sacCode: '998599',
  hsnConfirmed: true,
  bankAccounts: [
    { bank: 'HDFC Bank', accountName: 'Dexter Payout Account', accountNo: '50200012345678', ifsc: 'hdfc0000123', purpose: 'Payout source' },
    { bank: 'ICICI Bank', accountName: 'Dexter Ops Account', accountNo: '123456789012', ifsc: 'ICIC0000456', purpose: 'Operations' },
  ],
  banks: ['HDFC Bank', 'ICICI Bank', 'Axis Bank'],
  fyOptions: ['2026-27', '2027-28'],
  ...over,
})

describe('company settings: read', () => {
  it('defaults come from the old hard-coded values; any staff user reads them; franchisees are blocked', async () => {
    const r = await api().get(`${P}/settings/company`).set(auth(ops))
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ sacCode: '99940', hsnConfirmed: false, gstin: '09AAACD4321H1ZQ', pan: 'AAACD4321H', stateCode: '09', fyOptions: ['2025-26', '2026-27', '2027-28'] })
    expect(r.body.banks).toContain('State Bank of India')
    expect(r.body.bankAccounts.map((a: any) => a.label)).toEqual(['Dexter Ops Account - 1234567890', 'Dexter Payout Account - 5012004471'])
    expect(r.body.bankAccounts[1]).toMatchObject({ purpose: 'Payout source', maskedAccountNo: 'XXXXXX4471' })
    expect((await api().get(`${P}/settings/company`).set(auth(mis))).status).toBe(200)
    expect((await api().get(`${P}/settings/company`).set(auth(frUser))).status).toBe(403)
    expect((await api().get(`${P}/settings/company`)).status).toBe(401)
  })
})

describe('company settings: update', () => {
  it('only Super Admin / Admin may replace them', async () => {
    for (const t of [fin, ops, mis]) {
      const r = await api().put(`${P}/settings/company`).set(auth(t)).send(valid())
      expect(r.status).toBe(403)
      expect(r.body.error.code).toBe('ROLE_REQUIRED')
    }
    expect((await api().put(`${P}/settings/company`).set(auth(frUser)).send(valid())).status).toBe(403)
  })

  it('validates GSTIN / PAN / IFSC formats, GSTIN ↔ state code / PAN, duplicates and FY shape', async () => {
    const bad = async (body: Record<string, unknown>) => {
      const r = await api().put(`${P}/settings/company`).set(auth(admin)).send(body)
      expect(r.status).toBe(400)
      expect(r.body.error.code).toBe('VALIDATION_ERROR')
      return (r.body.error.details as { path: string }[]).map((d) => d.path)
    }
    expect(await bad(valid({ gstin: '09AAACD4321H1Q' }))).toContain('gstin')
    expect(await bad(valid({ pan: 'AAAC4321H' }))).toContain('pan')
    expect(await bad(valid({ stateCode: '07' }))).toContain('gstin')
    expect(await bad(valid({ pan: 'AAACD4322H' }))).toContain('pan')
    expect(await bad(valid({ bankAccounts: [{ bank: 'HDFC Bank', accountName: 'X Account', accountNo: '50200012345678', ifsc: 'HDFC123', purpose: 'Payout source' }] }))).toContain('bankAccounts.0.ifsc')
    expect(await bad(valid({ fyOptions: ['2026-28'] }))).toContain('fyOptions.0')
    expect(await bad(valid({ banks: ['HDFC Bank', 'hdfc bank'] }))).toContain('banks')
    expect(await bad(valid({ sacCode: '99A40' }))).toContain('sacCode')
    expect(await bad(valid({ unknownField: 1 }))).toBeDefined()
  })

  it('saves, normalises, audits before / after with the actor, and serves the new values', async () => {
    const r = await api().put(`${P}/settings/company`).set(auth(admin)).send(valid())
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ sacCode: '998599', hsnConfirmed: true, updatedByName: expect.any(String) })
    expect(r.body.bankAccounts[0]).toMatchObject({ ifsc: 'HDFC0000123', label: 'Dexter Payout Account - 50200012345678', maskedAccountNo: 'XXXXXXXXXX5678' })
    const a = await AuditLog.findOne({ entity: 'CompanySettings', ref: 'company', action: 'Company settings changed' }).sort({ at: -1 }).lean()
    expect(a).toBeTruthy()
    expect(a!.actor.role).toBe('Admin')
    expect((a!.before as any).sacCode).toBe('99940')
    expect((a!.after as any).sacCode).toBe('998599')
    expect(a!.detail).toMatch(/sacCode/)
    expect((a!.diff as { path: string }[]).some((d) => d.path === 'hsnConfirmed')).toBe(true)
    invalidateCompanySettingsCache()
    const g = await api().get(`${P}/settings/company`).set(auth(fin))
    expect(g.body).toMatchObject({ sacCode: '998599', hsnConfirmed: true, address: 'Plot 12, Sector 62, Noida, Uttar Pradesh 201301', fyOptions: ['2026-27', '2027-28'] })
    // Super Admin may save too
    expect((await api().put(`${P}/settings/company`).set(auth(sa)).send(valid({ hsnConfirmed: false }))).status).toBe(200)
  })
})

describe('finance: overriding calculated values', () => {
  const salary = { empId: 'EMP-003', fYear: '2024-25', month: 'February', workingDays: 28, paidDays: 28, basicSalary: 3000000, hra: 1000000, pfDeduction: 360000 }

  it('needs a reason, only for overridable fields; replaces only the overridden field; audited; kept on edit', async () => {
    const noReason = await api().post(`${P}/finance/salaries`).set(auth(fin)).send({ ...salary, overrides: { netSalary: 3500000 } })
    expect(noReason.body.error.code).toBe('OVERRIDE_REASON_REQUIRED')
    const notAllowed = await api().post(`${P}/finance/salaries`).set(auth(fin)).send({ ...salary, overrides: { basicSalary: 1 }, overrideReason: 'Agreed with HR' })
    expect(notAllowed.body.error.code).toBe('OVERRIDE_NOT_ALLOWED')
    // a computed field sent directly is still refused
    expect((await api().post(`${P}/finance/salaries`).set(auth(fin)).send({ ...salary, netSalary: 1 })).body.error.code).toBe('COMPUTED_FIELD')

    const c = await api().post(`${P}/finance/salaries`).set(auth(fin)).send({ ...salary, overrides: { netSalary: 3500000 }, overrideReason: 'Advance recovered off-system' })
    expect(c.status).toBe(201)
    expect(c.body.data).toMatchObject({ grossSalary: 4000000, totalDeductions: 360000, netSalary: 3500000 })
    expect(c.body.overrides.netSalary).toMatchObject({ value: 3500000, computed: 3640000, reason: 'Advance recovered off-system' })
    const id = c.body.recordId
    expect(await AuditLog.countDocuments({ entity: 'Finance:salaries', ref: id, action: 'Salary record calculated values overridden' })).toBe(1)

    // an edit recalculates the other fields and re-applies the override (no reason needed when it is unchanged)
    const e = await api().patch(`${P}/finance/salaries/${id}`).set(auth(fin)).send({ hra: 2000000 })
    expect(e.status).toBe(200)
    expect(e.body.data).toMatchObject({ grossSalary: 5000000, netSalary: 3500000 })
    expect(e.body.overrides.netSalary).toMatchObject({ value: 3500000, computed: 4640000 })
    expect(await AuditLog.countDocuments({ entity: 'Finance:salaries', ref: id, action: 'Salary record calculated values overridden' })).toBe(1)

    // a changed value needs a reason again; {} removes every override (audited)
    expect((await api().patch(`${P}/finance/salaries/${id}`).set(auth(fin)).send({ overrides: { netSalary: 3600000 } })).body.error.code).toBe('OVERRIDE_REASON_REQUIRED')
    const cl = await api().patch(`${P}/finance/salaries/${id}`).set(auth(fin)).send({ overrides: {} })
    expect(cl.body.data.netSalary).toBe(4640000)
    expect(cl.body.overrides).toEqual({})
    expect(await AuditLog.countDocuments({ entity: 'Finance:salaries', ref: id, action: 'Salary record overrides removed' })).toBe(1)
  })

  it('correction may override with the correction reason; GST net payable override', async () => {
    const s = await api().post(`${P}/finance/salaries`).set(auth(fin)).send({ ...salary, month: 'January', submit: true })
    expect(s.body.status).toBe('Submitted')
    const ap = await api().post(`${P}/finance/salaries/${s.body.recordId}/approve`).set(auth(admin)).send({})
    expect(ap.body.status).toBe('Approved')
    const corr = await api().post(`${P}/finance/salaries/${s.body.recordId}/correct`).set(auth(fin)).send({ reason: 'Net agreed after settlement', changes: { overrides: { totalDeductions: 400000 } } })
    expect(corr.status).toBe(200)
    expect(corr.body.data.totalDeductions).toBe(400000)
    expect(corr.body.data.netSalary).toBe(3640000) // only the overridden field changes
    expect(corr.body.overrides.totalDeductions.reason).toBe('Net agreed after settlement')
  })
})

describe('finance: contact fields on HR payment records', () => {
  it('salary and expense records keep contact person / mobile / e-mail, with format checks', async () => {
    const base = { empId: 'EMP-003', fYear: '2024-25', month: 'March', workingDays: 31, paidDays: 31, basicSalary: 100000 }
    expect((await api().post(`${P}/finance/salaries`).set(auth(fin)).send({ ...base, contactMobile: '12345' })).body.error.code).toBe('VALIDATION_ERROR')
    expect((await api().post(`${P}/finance/salaries`).set(auth(fin)).send({ ...base, contactEmail: 'not-mail' })).body.error.code).toBe('VALIDATION_ERROR')
    const s = await api().post(`${P}/finance/salaries`).set(auth(fin)).send({ ...base, contactPerson: 'Anita Rao', contactMobile: '9876543210', contactEmail: 'Anita.Rao@Example.com' })
    expect(s.status).toBe(201)
    expect(s.body.data).toMatchObject({ contactPerson: 'Anita Rao', contactMobile: '9876543210', contactEmail: 'anita.rao@example.com' })
    const cleared = await api().patch(`${P}/finance/salaries/${s.body.recordId}`).set(auth(fin)).send({ contactMobile: '', contactEmail: '' })
    expect(cleared.status).toBe(200)
    expect(cleared.body.data).toMatchObject({ contactMobile: '', contactEmail: '' })

    const x = await api()
      .post(`${P}/finance/staff-expenses`)
      .set(auth(fin))
      .send({ empId: 'EMP-003', category: 'Travel & Conveyance', claimDate: '2026-11-20', expenseDate: '2026-11-18', billNumber: 'CT-CONTACT-1', billAmount: 125000, contactPerson: 'Ravi', contactMobile: '9123456780', contactEmail: 'ravi@example.com' })
    expect(x.status).toBe(201)
    expect(x.body.data).toMatchObject({ contactPerson: 'Ravi', contactMobile: '9123456780', contactEmail: 'ravi@example.com' })
  })
})
