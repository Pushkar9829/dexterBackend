// Finance registers: generic lifecycle (draft → submit → approve / reject, lock, controlled correction with versions),
// role checks (module rights 'Finance'), site validation, server-side maths, GST IRN via the GSP stub, SD refund,
// A/C change request → Site Master sync.
import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { StoredFile } from '../src/modules/files/model.js'
import { Site } from '../src/modules/sites/model.js'
import { EmailLog } from '../src/modules/workflow/model.js'
import { DevGsp, setGsp } from '../src/providers/gsp.js'
import { EMAIL, P, api, auth, login, mapSiteAccounts, useSeededDb } from './helpers.js'

useSeededDb()

let fin: string
let adm: string
let mis: string
let frUser: string
let legal: string
let site: { siteId: string; atmId: string; frId: string }
const gsp = new DevGsp()

beforeAll(async () => {
  setGsp(gsp)
  ;[fin, adm, mis, frUser, legal] = (await Promise.all([EMAIL.finance, EMAIL.admin, EMAIL.mis, EMAIL.franchisee, EMAIL.legal].map(async (e) => (await login(e)).token))) as [string, string, string, string, string]
  const s = (await Site.findOne({ operational: true }).sort({ siteId: -1 }).lean())!
  site = { siteId: s.siteId, atmId: s.atmId, frId: s.frId }
  await mapSiteAccounts()
  await StoredFile.create({ fileId: 'FILE-T-0001', originalName: 'cheque.pdf', mimeType: 'application/pdf', size: 10, sha256: 'x', storageKey: 'k', provider: 'local', uploadedBy: 'USR-005', uploadedByName: 'Priya Nair' })
})

describe('access', () => {
  it('Finance module rights: MIS views and may create; Legal / Franchisee are blocked', async () => {
    expect((await api().get(`${P}/finance/summary`).set(auth(mis))).status).toBe(200)
    expect((await api().get(`${P}/finance/clf`).set(auth(mis))).status).toBe(200)
    expect((await api().post(`${P}/finance/settlement-banks`).set(auth(mis)).send({})).body.error.code).toBe('VALIDATION_ERROR') // MIS passes the Create guard (global ceiling)
    expect((await api().post(`${P}/finance/settlement-banks`).set(auth(legal)).send({})).status).toBe(403)
    expect((await api().get(`${P}/finance/clf`).set(auth(frUser))).status).toBe(403)
    expect((await api().post(`${P}/finance/clf/CLF-0001/approve`).set(auth(legal)).send({})).status).toBe(403)
  })
  it('seeded registers are listed with status counts', async () => {
    const r = await api().get(`${P}/finance/gst-invoices`).set(auth(mis))
    expect(r.body.total).toBe(8)
    expect(r.body.counts.Approved).toBeGreaterThan(0)
  })
})

describe('generic lifecycle (CLF)', () => {
  let id: string
  it('validates the site, rejects unknown ATM and duplicate UTR', async () => {
    const body = { atmId: site.atmId, clfStatus: '1st', clfAmount: 500000, paymentType: 'NEFT', paymentDate: '2026-11-01', settlementBank: 'Axis Indent', utr: 'CLFT00000001' }
    expect((await api().post(`${P}/finance/clf`).set(auth(mis)).send({ ...body, atmId: 'NOSUCH01' })).body.error.code).toBe('UNMAPPED_SITE')
    expect((await api().post(`${P}/finance/clf`).set(auth(mis)).send({ ...body, atmId: undefined })).body.error.code).toBe('SITE_REQUIRED')
    const c = await api().post(`${P}/finance/clf`).set(auth(mis)).send(body)
    expect(c.status).toBe(201)
    expect(c.body).toMatchObject({ status: 'Draft', siteId: site.siteId, frId: site.frId, version: 1 })
    expect(c.body.data.franchiseeNo).toBe(site.frId)
    id = c.body.recordId
    expect((await api().post(`${P}/finance/clf`).set(auth(mis)).send(body)).body.error.code).toBe('DUPLICATE')
  })
  it('two-stage: submit → Finance verifies → Admin approves (three different people); reject → edit → resubmit', async () => {
    expect((await api().post(`${P}/finance/clf/${id}/submit`).set(auth(mis))).body.status).toBe('Submitted')
    // UAT 07.12.2026 §4: editable until approval; the record stays in review
    const ed = await api().patch(`${P}/finance/clf/${id}`).set(auth(fin)).send({ clfAmount: 550000 })
    expect(ed.body).toMatchObject({ status: 'Submitted', data: { clfAmount: 550000 } })
    expect((await api().post(`${P}/finance/clf/${id}/approve`).set(auth(adm)).send({})).body.error.code).toBe('NOT_VERIFIED')
    expect((await api().post(`${P}/finance/clf/${id}/verify`).set(auth(adm)).send({})).body.error.code).toBe('APPROVAL_STAGE') // Admin is not a verifier
    expect((await api().post(`${P}/finance/clf/${id}/reject`).set(auth(fin)).send({ reason: 'wrong amount' })).body.status).toBe('Rejected')
    const e = await api().patch(`${P}/finance/clf/${id}`).set(auth(fin)).send({ clfAmount: 600000 })
    expect(e.body.status).toBe('Draft')
    await api().post(`${P}/finance/clf/${id}/submit`).set(auth(mis))
    const v = await api().post(`${P}/finance/clf/${id}/verify`).set(auth(fin)).send({ note: 'UTR matched' })
    expect(v.body).toMatchObject({ status: 'Verified', verifiedByName: expect.any(String) })
    // an edit after verification goes back to the first check
    expect((await api().patch(`${P}/finance/clf/${id}`).set(auth(adm)).send({ clfAmount: 600000 })).body.status).toBe('Submitted')
    expect((await api().post(`${P}/finance/clf/${id}/verify`).set(auth(fin)).send({ note: 'UTR matched' })).body.status).toBe('Verified')
    expect((await api().post(`${P}/finance/clf/${id}/approve`).set(auth(fin)).send({})).body.error.code).toBe('MAKER_CHECKER') // the verifier
    const a = await api().post(`${P}/finance/clf/${id}/approve`).set(auth(adm)).send({ note: 'ok' })
    expect(a.body).toMatchObject({ status: 'Approved', locked: true })
    expect(a.body.data.siteFundingType).toBeTruthy()
    expect((await api().patch(`${P}/finance/clf/${id}`).set(auth(fin)).send({ clfAmount: 1 })).body.error.code).toBe('LOCKED')
    expect((await api().delete(`${P}/finance/clf/${id}`).set(auth(fin))).status).toBe(409)
    expect(await AuditLog.countDocuments({ entity: 'Finance:clf', ref: id })).toBeGreaterThanOrEqual(7)
    const mails = await EmailLog.find({ refId: id }).lean()
    expect(mails.map((m) => m.templateCode)).toEqual(expect.arrayContaining(['FIN_SUBMIT', 'FIN_REJECT', 'FIN_APPROVE']))
  })
  it('controlled correction keeps the approved version and needs a fresh approval by someone else', async () => {
    const c = await api().post(`${P}/finance/clf/${id}/correct`).set(auth(adm)).send({ reason: 'Bank corrected the UTR', changes: { utr: 'CLFT00000002' } })
    expect(c.status).toBe(200)
    expect(c.body).toMatchObject({ status: 'Draft', version: 2, locked: false })
    await api().post(`${P}/finance/clf/${id}/submit`).set(auth(mis))
    await api().post(`${P}/finance/clf/${id}/verify`).set(auth(fin)).send({})
    expect((await api().post(`${P}/finance/clf/${id}/approve`).set(auth(adm)).send({})).body.error.code).toBe('MAKER_CHECKER') // corrector
    const su = (await login(EMAIL.superAdmin)).token
    expect((await api().post(`${P}/finance/clf/${id}/approve`).set(auth(su)).send({})).body.status).toBe('Approved')
    const v = await api().get(`${P}/finance/clf/${id}/versions`).set(auth(mis))
    expect(v.body.versions).toHaveLength(1)
    expect(v.body.versions[0]).toMatchObject({ version: 1, status: 'Approved', reason: 'Bank corrected the UTR' })
    expect(v.body.versions[0].data.utr).toBe('CLFT00000001')
    expect(v.body.current.data.utr).toBe('CLFT00000002')
  })
})

describe('GST', () => {
  it('GST mapping validates GSTIN vs PAN / state; invoice auto-fills from it and computes tax server-side', async () => {
    const pan = 'QWERT1234Y'
    const m = await api().post(`${P}/finance/gst-mappings`).set(auth(fin)).send({ franchiseId: site.frId, legalBusinessName: 'Test Traders', panNumber: pan, gstin: `27${pan}1Z5`, state: 'Maharashtra', stateCode: '09', registrationType: 'Regular Taxpayer', filingFrequency: 'Monthly (GSTR-1 & 3B)', effectiveDate: '2026-04-01' })
    expect(m.body.error.code).toBe('GSTIN_STATE_MISMATCH')
    const ok = await api().post(`${P}/finance/gst-mappings`).set(auth(fin)).send({ franchiseId: site.frId, legalBusinessName: 'Test Traders', panNumber: pan, gstin: `09${pan}1Z5`, state: 'Uttar Pradesh', stateCode: '09', registrationType: 'Regular Taxpayer', filingFrequency: 'Monthly (GSTR-1 & 3B)', effectiveDate: '2026-04-01', verificationStatus: 'Verified', submit: true })
    expect(ok.body.status).toBe('Submitted')
    await api().post(`${P}/finance/gst-mappings/${ok.body.recordId}/approve`).set(auth(adm)).send({})

    // computed fields can't be sent
    const base = { atmId: site.atmId, fYear: '2026-27', month: '2026-10', invoiceNumber: 'TT/26-27/001', invoiceDate: '2026-11-02', basicAmount: 1000001, tds: 20000 }
    expect((await api().post(`${P}/finance/gst-invoices`).set(auth(fin)).send({ ...base, cgst: 1 })).body.error.code).toBe('COMPUTED_FIELD')
    const inv = await api().post(`${P}/finance/gst-invoices`).set(auth(mis)).send(base)
    expect(inv.status).toBe(201)
    expect(inv.body.data).toMatchObject({ gstNumber: `09${pan}1Z5`, panNumber: pan, cgst: 90000, sgst: 90000, igst: 0, invoiceAmount: 1180001, totalDeductions: 20000, netAmount: 1160001 })
    expect((await api().post(`${P}/finance/gst-invoices`).set(auth(fin)).send({ ...base, gstNumber: '09ZZZZZ9999Z1Z5', invoiceNumber: 'TT/26-27/002' })).body.error.code).toBe('GSTIN_MISMATCH')
    await api().post(`${P}/finance/gst-invoices/${inv.body.recordId}/submit`).set(auth(mis))
    expect((await api().post(`${P}/finance/gst-invoices/${inv.body.recordId}/verify`).set(auth(fin)).send({})).body.status).toBe('Verified')
    const ap = await api().post(`${P}/finance/gst-invoices/${inv.body.recordId}/approve`).set(auth(adm)).send({})
    expect(ap.status).toBe(200)
    expect(ap.body.ext).toMatchObject({ irnStatus: 'Generated', gsp: 'dev-gsp' })
    expect(ap.body.ext.irn).toHaveLength(64)
    // correction cancels the IRN at the GSP
    const c = await api().post(`${P}/finance/gst-invoices/${inv.body.recordId}/correct`).set(auth(fin)).send({ reason: 'Wrong basic amount', changes: { basicAmount: 1000000 } })
    expect(c.body.ext.irnStatus).toBe('Cancelled')
    expect(c.body.data.invoiceAmount).toBe(1180000)
  })
  it('paid amount is checked against the overridden net payable, not the calculated one', async () => {
    const base = { atmId: site.atmId, fYear: '2026-27', month: '2026-10', invoiceDate: '2026-11-02', basicAmount: 50000 } // net calculated 59000
    const under = await api().post(`${P}/finance/gst-invoices`).set(auth(fin)).send({ ...base, invoiceNumber: 'TT/26-27/OV1', paidAmount: 50000, overrides: { netAmount: 40000 }, overrideReason: 'Agreed short payment' })
    expect(under.status).toBe(400)
    expect(under.body.error.code).toBe('OVERPAID')
    expect(under.body.error.message).toContain('40000')
    const over = await api().post(`${P}/finance/gst-invoices`).set(auth(fin)).send({ ...base, invoiceNumber: 'TT/26-27/OV2', paidAmount: 65000, overrides: { netAmount: 70000 }, overrideReason: 'Arrears added to net' })
    expect(over.status).toBe(201)
    expect(over.body.data).toMatchObject({ netAmount: 70000, paidAmount: 65000 })
    expect(over.body.overrides.netAmount).toMatchObject({ value: 70000, computed: 59000 })
    // an edit re-checks against the kept override
    expect((await api().patch(`${P}/finance/gst-invoices/${over.body.recordId}`).set(auth(fin)).send({ paidAmount: 70001 })).body.error.code).toBe('OVERPAID')
    expect((await api().patch(`${P}/finance/gst-invoices/${over.body.recordId}`).set(auth(fin)).send({ paidAmount: 70000 })).status).toBe(200)
  })
  it('a failed IRN keeps the invoice Submitted (transaction rolled back)', async () => {
    setGsp({ name: 'down', generateIrn: async () => ({ ok: false, code: 'GSP_DOWN', error: 'IRP unavailable' }), cancelIrn: async () => ({ ok: true }) })
    const inv = await api().post(`${P}/finance/gst-invoices`).set(auth(mis)).send({ atmId: site.atmId, fYear: '2026-27', month: '2026-10', invoiceNumber: 'TT/26-27/009', invoiceDate: '2026-11-02', basicAmount: 50000, submit: true })
    await api().post(`${P}/finance/gst-invoices/${inv.body.recordId}/verify`).set(auth(fin)).send({})
    const ap = await api().post(`${P}/finance/gst-invoices/${inv.body.recordId}/approve`).set(auth(adm)).send({})
    expect(ap.status).toBe(422)
    expect(ap.body.error.code).toBe('GSP_ERROR')
    expect((await api().get(`${P}/finance/gst-invoices/${inv.body.recordId}`).set(auth(mis))).body.status).toBe('Verified')
    setGsp(gsp)
  })
})

describe('module specifics', () => {
  it('security deposit: proof required, receipt no, two-stage approval, required vs received ledger; refund needs a second approver', async () => {
    const body = { atmId: site.atmId, paymentType: 'NEFT', paymentDate: '2026-11-01', txnNumber: 'SDT-00991', amount: 5000000, requiredSd: 10000000, remarks: 'First instalment', depositCategory: 'Security Deposit', frBankName: 'HDFC Bank', accountHolder: 'Owner', frAccount: '123456789012', frIfsc: 'HDFC0001234', submit: true }
    expect((await api().post(`${P}/finance/security-deposits`).set(auth(mis)).send(body)).body.error.code).toBe('PROOF_REQUIRED')
    const sd = await api().post(`${P}/finance/security-deposits`).set(auth(mis)).send({ ...body, attachmentFileId: 'FILE-T-0001' })
    expect(sd.body.data).toMatchObject({ sdStatus: 'Pending Verification', requiredSd: 10000000, remarks: 'First instalment' })
    expect(sd.body.data.receiptNo).toMatch(/^RCPT-\d{6}$/)
    await api().post(`${P}/finance/security-deposits/${sd.body.recordId}/verify`).set(auth(fin)).send({})
    const ap = await api().post(`${P}/finance/security-deposits/${sd.body.recordId}/approve`).set(auth(adm)).send({})
    expect(ap.body.data.sdStatus).toBe('Verified')
    const led = await api().get(`${P}/finance/security-deposits/ledger/summary`).set(auth(mis))
    const row = led.body.sites.find((x: any) => x.siteId === site.siteId)
    expect(row).toMatchObject({ required: 10000000 })
    expect(row.received).toBeGreaterThanOrEqual(5000000)
    expect(led.body.kpis).toHaveProperty('pendingAtAdmin')
    expect((await api().post(`${P}/finance/security-deposits/${sd.body.recordId}/refund`).set(auth(adm)).send({ amount: 6000000, date: '2026-11-20', utr: 'REFUND0001', reason: 'Exit' })).body.error.code).toBe('REFUND_AMOUNT')
    const rq = await api().post(`${P}/finance/security-deposits/${sd.body.recordId}/refund`).set(auth(adm)).send({ amount: 5000000, date: '2026-11-20', utr: 'REFUND0001', reason: 'Franchise exit' })
    expect(rq.body.data.sdStatus).toBe('Verified') // only requested
    expect(rq.body.data.refundRequest).toMatchObject({ amount: 5000000 })
    expect((await api().post(`${P}/finance/security-deposits/${sd.body.recordId}/refund/approve`).set(auth(adm)).send({})).body.error.code).toBe('MAKER_CHECKER')
    const su = (await login(EMAIL.superAdmin)).token
    const rf = await api().post(`${P}/finance/security-deposits/${sd.body.recordId}/refund/approve`).set(auth(su)).send({})
    expect(rf.body.data.sdStatus).toBe('Refunded')
    expect(rf.body.data.refundRequest).toBeUndefined()
    expect(rf.body.version).toBe(2)
    expect((await api().post(`${P}/finance/security-deposits`).set(auth(fin)).send({ atmId: site.atmId, paymentType: 'Cash', paymentDate: '2026-11-01', txnNumber: 'SDT-CASH1', amount: 25000000, depositCategory: 'Security Deposit', frBankName: 'HDFC Bank', accountHolder: 'Owner', frAccount: '123456789012', frIfsc: 'HDFC0001234' })).body.error.code).toBe('CASH_LIMIT')
  })
  it('salary: employee validated; gross / deductions / net computed; one record per employee-month', async () => {
    expect((await api().post(`${P}/finance/salaries`).set(auth(fin)).send({ empId: 'EMP-999', fYear: '2026-27', month: 'November', workingDays: 26, paidDays: 26, basicSalary: 100 })).body.error.code).toBe('UNKNOWN_EMPLOYEE')
    const s = await api().post(`${P}/finance/salaries`).set(auth(fin)).send({ empId: 'EMP-003', fYear: '2026-27', month: 'November', workingDays: 26, paidDays: 25, basicSalary: 3000000, hra: 1200000, pfDeduction: 360000, profTax: 20000 })
    expect(s.body.data).toMatchObject({ grossSalary: 4200000, totalDeductions: 380000, netSalary: 3820000 })
    expect(s.body.data.empName).toBeTruthy()
    expect((await api().post(`${P}/finance/salaries`).set(auth(fin)).send({ empId: 'EMP-003', fYear: '2026-27', month: 'November', workingDays: 26, paidDays: 26, basicSalary: 1 })).body.error.code).toBe('DUPLICATE')
  })
  it('staff expense: approved ≤ bill, reimbursement computed, bill required before approval', async () => {
    expect((await api().post(`${P}/finance/staff-expenses`).set(auth(fin)).send({ empId: 'EMP-004', category: 'Food & Meals', claimDate: '2026-11-05', expenseDate: '2026-11-04', billNumber: 'B-1', billAmount: 10000, approvedAmount: 20000 })).body.error.code).toBe('OVER_BILL')
    const e = await api().post(`${P}/finance/staff-expenses`).set(auth(fin)).send({ empId: 'EMP-004', category: 'Food & Meals', claimDate: '2026-11-05', expenseDate: '2026-11-04', billNumber: 'B-1', billAmount: 10000, deductionAmount: 1500, submit: true })
    expect(e.body.data).toMatchObject({ approvedAmount: 10000, reimbursementAmount: 8500 })
    expect((await api().post(`${P}/finance/staff-expenses/${e.body.recordId}/approve`).set(auth(adm)).send({})).body.error.code).toBe('BILL_REQUIRED')
  })
  it('TDS compliance computes TDS from withdrawal × rate', async () => {
    const t = await api().post(`${P}/finance/tds-compliance`).set(auth(fin)).send({ atmId: site.atmId, panNo: 'ABCDE1234F', sectionCode: '194N', financialYear: '2025-26', annualWithdrawal: 1_500_000_000, tdsRate: 2, form15GStatus: 'Not Submitted' })
    expect(t.body.data.tdsDeducted).toBe(30_000_000)
  })
  it('A/C change request: existing particulars come from the Site Master; approval syncs payout + settlement mapping', async () => {
    const body = { atmId: site.atmId, mobileNo: '9876543210', requestDate: '2026-11-10', hasSettlementChange: true, settlementNew: { nameAsPerBank: 'New Owner', bankName: 'Axis Bank', accountNumber: '917020099887766', ifscCode: 'UTIB0000123' }, hasPayoutChange: true, payoutNew: { nameAsPerBank: 'New Owner', bankName: 'Axis Bank', accountNumber: '917020099887766', ifscCode: 'UTIB0000123' } }
    // client 12.12.2026 (Sumit's form): documents are optional — a request without them is accepted as a draft
    expect((await api().post(`${P}/finance/ac-change-requests`).set(auth(fin)).send(body)).status).toBe(201)
    const c = await api().post(`${P}/finance/ac-change-requests`).set(auth(fin)).send({ ...body, documentFileIds: ['FILE-T-0001'], submit: true })
    expect(c.status).toBe(201)
    const ap = await api().post(`${P}/finance/ac-change-requests/${c.body.recordId}/approve`).set(auth(adm)).send({})
    expect(ap.status).toBe(200)
    expect(ap.body.ext.payoutSync).toBeTruthy()
    const s = (await Site.findOne({ siteId: site.siteId }).lean())!
    expect(s.payout).toMatchObject({ accountNo: '917020099887766', status: 'Mapped' })
    // client 09.12.2026: the A/C change request is the maker-checker; no second Master Data approval — in force at once
    expect(s.account).toMatchObject({ accountNo: '917020099887766', approval: 'Approved', settlement: 'Active' })
  })
})
