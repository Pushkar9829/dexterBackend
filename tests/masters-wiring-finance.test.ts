// Masters wiring — Finance: register fields whose zod enum became an admin-editable master. For each field: a value
// the admin adds is accepted on create, an inactive value is rejected on create (400 MASTER_VALUE), and a record that
// already holds a value that was later deactivated can still be edited (the unchanged stored value is accepted).
import { beforeAll, describe, expect, it } from 'vitest'
import { masterOptions } from '../src/lib/masters.js'
import { BeneficiaryAccount } from '../src/modules/payout/accounts/model.js'
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login, mapSiteAccounts, useSeededDb } from './helpers.js'

useSeededDb()
let fin: string
let adm: string
let site: { siteId: string; atmId: string; frId: string }

const code = async (key: string, value: string) => (await masterOptions(key)).find((o) => o.value === value)!.code
const addValue = async (key: string, label: string) => {
  const r = await api().post(`${P}/masters/${key}`).set(auth(adm)).send({ label })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.value as string
}
const deactivate = async (key: string, value: string) => {
  const r = await api().patch(`${P}/masters/${key}/${await code(key, value)}`).set(auth(adm)).send({ active: false })
  expect(r.status, JSON.stringify(r.body)).toBe(200)
}
const expectMasterError = (r: { status: number; body: any }) => {
  expect(r.status, JSON.stringify(r.body)).toBe(400)
  expect(r.body.error.code).toBe('MASTER_VALUE')
}

beforeAll(async () => {
  ;[fin, adm] = (await Promise.all([EMAIL.finance, EMAIL.admin].map(async (e) => (await login(e)).token))) as [string, string]
  const s = (await Site.findOne({ operational: true }).sort({ siteId: -1 }).lean())!
  site = { siteId: s.siteId, atmId: s.atmId, frId: s.frId }
  await mapSiteAccounts()
})

describe('settlement banks: account type + settlement cycle', () => {
  const bank = (n: number, over: Record<string, unknown> = {}) => ({
    bankName: 'Axis Bank', accountNo: `92102005${String(4800 + n).padStart(7, '0')}`, accountName: 'Dexter Test A/C', accountType: 'Nodal', ifscCode: 'UTIB0000124',
    branchLocation: 'Noida', dailyLimit: 100_000, settlementCycle: 'T+1 (End of Day)', registeredDate: '2026-10-01', ...over,
  })
  it('admin-added values are accepted, inactive values rejected on create, unchanged stored values accepted on edit', async () => {
    const type = await addValue('settlementAccountTypes', 'Pool Account')
    const cycle = await addValue('settlementCycles', 'T+3 (Weekly)')
    const r = await api().post(`${P}/finance/settlement-banks`).set(auth(fin)).send(bank(1, { accountType: type, settlementCycle: cycle }))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(r.body.data).toMatchObject({ accountType: 'Pool Account', settlementCycle: 'T+3 (Weekly)' })
    await deactivate('settlementAccountTypes', type)
    await deactivate('settlementCycles', cycle)
    expectMasterError(await api().post(`${P}/finance/settlement-banks`).set(auth(fin)).send(bank(2, { accountType: type })))
    expectMasterError(await api().post(`${P}/finance/settlement-banks`).set(auth(fin)).send(bank(3, { settlementCycle: cycle })))
    const e = await api().patch(`${P}/finance/settlement-banks/${r.body.recordId}`).set(auth(fin)).send({ accountName: 'Dexter Test A/C (edited)', accountType: type })
    expect(e.status, JSON.stringify(e.body)).toBe(200)
    expect(e.body.data.settlementCycle).toBe('T+3 (Weekly)')
    // switching to a deactivated value of the seed is refused
    await deactivate('settlementAccountTypes', 'Virtual')
    expectMasterError(await api().patch(`${P}/finance/settlement-banks/${r.body.recordId}`).set(auth(fin)).send({ accountType: 'Virtual' }))
  })
})

describe('staff expenses: category', () => {
  const claim = (bill: string, category: string) => ({ empId: 'EMP-004', category, claimDate: '2026-11-05', expenseDate: '2026-11-04', billNumber: bill, billAmount: 10000 })
  it('add / inactive / unchanged on edit', async () => {
    const cat = await addValue('staffExpenseCategories', 'Courier & Postage')
    const r = await api().post(`${P}/finance/staff-expenses`).set(auth(fin)).send(claim('MW-1', cat))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    await deactivate('staffExpenseCategories', cat)
    expectMasterError(await api().post(`${P}/finance/staff-expenses`).set(auth(fin)).send(claim('MW-2', cat)))
    expect((await api().patch(`${P}/finance/staff-expenses/${r.body.recordId}`).set(auth(fin)).send({ billAmount: 12000 })).status).toBe(200)
  })
})

describe('TDS compliance: section', () => {
  it('add / inactive / unchanged on edit', async () => {
    const sec = await addValue('tdsSections', '194Q')
    const body = (fy: string) => ({ atmId: site.atmId, panNo: 'ABCDE1234F', sectionCode: sec, financialYear: fy, annualWithdrawal: 1_500_000_000, tdsRate: 2, form15GStatus: 'Not Submitted' })
    const r = await api().post(`${P}/finance/tds-compliance`).set(auth(fin)).send(body('2024-25'))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    await deactivate('tdsSections', sec)
    expectMasterError(await api().post(`${P}/finance/tds-compliance`).set(auth(fin)).send(body('2023-24')))
    expect((await api().patch(`${P}/finance/tds-compliance/${r.body.recordId}`).set(auth(fin)).send({ tdsRate: 1 })).status).toBe(200)
  })
})

describe('payout accounts + beneficiaries: bank account type', () => {
  it('payout account mapping: add / inactive / unchanged on edit', async () => {
    const t = await addValue('bankAccountTypes', 'NRO')
    const body = (acc: string, accountType: string) => ({ atmId: site.atmId, bankName: 'HDFC Bank', accName: 'Test Holder', accNo: acc, ifsc: 'HDFC0001234', accountType, panName: 'Test Holder', panNo: 'ABCDE1234F', documentFileIds: [] })
    const r = await api().post(`${P}/finance/payout-accounts`).set(auth(fin)).send(body('602000999001', t))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    await deactivate('bankAccountTypes', t)
    expectMasterError(await api().post(`${P}/finance/payout-accounts`).set(auth(fin)).send(body('602000999002', t)))
    expect((await api().patch(`${P}/finance/payout-accounts/${r.body.recordId}`).set(auth(fin)).send({ accName: 'Test Holder 2', accountType: t })).status).toBe(200)
  })
  it('payout beneficiary: an inactive type is rejected on create; the stored one is kept on a draft edit; vertical is kept without a site', async () => {
    const owner = (await BeneficiaryAccount.findOne({ status: 'Active' }).lean())!
    const t = await addValue('bankAccountTypes', 'Overdraft')
    const body = (acc: string, accountType: string) => ({ beneficiaryType: 'Franchisee', beneficiaryId: owner.beneficiaryId, pan: 'ABCDE1234F', bank: 'Axis Bank', holder: owner.holder, accountNo: acc, ifsc: 'UTIB0001234', accountType, effectiveFrom: '2026-10-01', draft: true })
    const d = await api().post(`${P}/payout/beneficiaries`).set(auth(fin)).send(body('998877000111', t))
    expect(d.status, JSON.stringify(d.body)).toBe(201)
    expect(d.body.accountType).toBe('Overdraft')
    await deactivate('bankAccountTypes', t)
    expectMasterError(await api().post(`${P}/payout/beneficiaries`).set(auth(fin)).send(body('998877000222', t)))
    expect((await api().patch(`${P}/payout/beneficiaries/${d.body.accountId}`).set(auth(fin)).send({ holder: 'Edited Holder', accountType: t })).status).toBe(200)
    expectMasterError(await api().patch(`${P}/payout/beneficiaries/${d.body.accountId}`).set(auth(fin)).send({ accountType: 'NRO' }))
    const v = await api().post(`${P}/payout/beneficiaries`).set(auth(fin)).send({ ...body('998877000333', 'Savings'), beneficiaryType: 'Other', beneficiaryId: 'OTH-1', name: 'Vendor X', vertical: 'Business Model' })
    expect(v.body.vertical).toBe('Business Model')
  })
})

describe('payout plans: plan type + incentive transaction type', () => {
  const plan = (name: string, over: Record<string, unknown> = {}) => ({
    name, vertical: 'Franchise Model', siteCategory: 'WLA ATM', planType: 'Upfront Fee Model', modelType: 'ATM', applicableFor: 'Both', eligibility: 'Registered WLA franchisee',
    investment: { initial: 21000000, refundableDeposit: 6000000, upfrontFee: 15000000, gstRate: 18 }, planCategory: 'Slab Wise Per TXN',
    txnSlabs: [{ from: 1, to: null, fr: { cash: 300, nonCash: 50 }, mf: { cash: 100, nonCash: 10 }, tl: { cash: 20, nonCash: 5 } }],
    depositSlabs: [{ from: 1, to: null, fr: 1300, mf: 100, tl: 50 }], incentives: [], rentalMg: [], guaranteeType: 'None', noFixedMonthlyGuarantee: true, fixedFee: 0, tdsPct: 2, effectiveFrom: '2027-05-01', effectiveTo: null,
    ...over,
  })
  const inc = (txnType: string) => [{ name: 'Volume bonus', type: 'Threshold-Based', applicableTo: 'Franchisee', basis: 'Per Site', txnType, threshold: 1000, amount: 50000, frequency: 'Monthly' }]
  it('add / inactive / unchanged on a draft edit', async () => {
    const pt = await addValue('payoutPlanTypes', 'Hybrid Model')
    const tt = await addValue('incentiveTxnTypes', 'Deposit')
    const r = await api().post(`${P}/payout/plans`).set(auth(fin)).send(plan('Masters Wiring Plan', { planType: pt, incentives: inc(tt) }))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    await deactivate('payoutPlanTypes', pt)
    await deactivate('incentiveTxnTypes', tt)
    expectMasterError(await api().post(`${P}/payout/plans`).set(auth(fin)).send(plan('Masters Wiring Plan 2', { planType: pt })))
    expectMasterError(await api().post(`${P}/payout/plans`).set(auth(fin)).send(plan('Masters Wiring Plan 3', { incentives: inc(tt) })))
    const e = await api().patch(`${P}/payout/plans/${r.body.code}/v/1`).set(auth(fin)).send({ eligibility: 'Edited', planType: pt, incentives: inc(tt) })
    expect(e.status, JSON.stringify(e.body)).toBe(200)
    expect(e.body.planType).toBe('Hybrid Model')
  })
})

describe('CLF: payment type (paymentModes master)', () => {
  const clf = (utr: string, paymentType: string) => ({ atmId: site.atmId, clfStatus: '1st', clfAmount: 100000, paymentType, paymentDate: '2026-11-03', settlementBank: 'Axis Indent', utr })
  it('add / inactive / unchanged on edit; the reserved NEFT stays accepted', async () => {
    const mode = await addValue('paymentModes', 'Wallet Transfer')
    const r = await api().post(`${P}/finance/clf`).set(auth(fin)).send(clf('MWCLF0000001', mode))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    await deactivate('paymentModes', mode)
    expectMasterError(await api().post(`${P}/finance/clf`).set(auth(fin)).send(clf('MWCLF0000002', mode)))
    expect((await api().patch(`${P}/finance/clf/${r.body.recordId}`).set(auth(fin)).send({ clfAmount: 120000, paymentType: mode })).status).toBe(200)
    expect((await api().post(`${P}/finance/clf`).set(auth(fin)).send(clf('MWCLF0000003', 'NEFT'))).status).toBe(201)
    // the reserved value cannot be switched off
    expect((await api().patch(`${P}/masters/paymentModes/${await code('paymentModes', 'NEFT')}`).set(auth(adm)).send({ active: false })).status).toBe(409)
  })
})

describe('GST mapping: filing frequency (also the recipient part)', () => {
  const pan = 'MWGST1234Q'
  const mapping = (date: string, filingFrequency: string, recipient?: string) => ({
    franchiseId: site.frId, legalBusinessName: 'Masters Traders', panNumber: pan, gstin: `09${pan}1Z5`, state: 'Uttar Pradesh', stateCode: '09', registrationType: 'Regular Taxpayer', filingFrequency, effectiveDate: date,
    ...(recipient ? { recipient: { legalBusinessName: 'Dexter', filingFrequency: recipient } } : {}),
  })
  it('add / inactive / unchanged on edit', async () => {
    const ff = await addValue('gstFilingFrequencies', 'Annual (Composition)')
    const r = await api().post(`${P}/finance/gst-mappings`).set(auth(fin)).send(mapping('2026-04-01', ff, ff))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    await deactivate('gstFilingFrequencies', ff)
    expectMasterError(await api().post(`${P}/finance/gst-mappings`).set(auth(fin)).send({ ...mapping('2026-05-01', ff), gstin: undefined, registrationType: 'Consumer / Unregistered' }))
    expectMasterError(await api().post(`${P}/finance/gst-mappings`).set(auth(fin)).send({ ...mapping('2026-05-01', 'Monthly (GSTR-1 & 3B)', ff), gstin: undefined, registrationType: 'Consumer / Unregistered' }))
    const e = await api().patch(`${P}/finance/gst-mappings/${r.body.recordId}`).set(auth(fin)).send({ remarks: 'edited', filingFrequency: ff })
    expect(e.status, JSON.stringify(e.body)).toBe(200)
    expect(e.body.data.recipient.filingFrequency).toBe('Annual (Composition)')
  })
})

describe('security deposit: deposit category', () => {
  const sd = (txn: string, depositCategory: string) => ({ atmId: site.atmId, paymentType: 'Cash', paymentDate: '2026-11-01', txnNumber: txn, amount: 100000, depositCategory, frBankName: 'HDFC Bank', accountHolder: 'Owner', frAccount: '123456789012', frIfsc: 'HDFC0001234' })
  it('inactive category rejected on create; the reserved Security Deposit cannot be switched off', async () => {
    const cat = await addValue('depositCategories', 'Interim Deposit')
    await deactivate('depositCategories', cat)
    expectMasterError(await api().post(`${P}/finance/security-deposits`).set(auth(fin)).send(sd('MWSD-0001', cat)))
    expect((await api().patch(`${P}/masters/depositCategories/${await code('depositCategories', 'Security Deposit')}`).set(auth(adm)).send({ active: false })).status).toBe(409)
  })
})

describe('finance document types (financeDocTypes, per-register meta.lists filter)', () => {
  const PDF = Buffer.from('%PDF-1.4\n% finance doc\n')
  const up = async (purpose: string) => {
    const r = await api().post(`${P}/files`).set(auth(fin)).field('purpose', purpose).field('entity', 'FinanceRecord').attach('file', PDF, 'doc.pdf')
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    return r.body.fileId as string
  }
  const wla = (over: Record<string, unknown> = {}) => ({
    atmId: site.atmId, mappingType: 'WLA', aadhaarLinkedMobile: '9876543210', emailId: 'owner@example.test', nameAsPerBank: 'Doc Type Holder', bankName: 'Axis Bank',
    accountNumber: '917020099887766', ifscCode: 'UTIB0000123', effectiveDate: '2026-12-02', ...over,
  })
  it('vendor KYC + document uploads: list values accepted, other lists / inactive rejected, stored values kept on edit', async () => {
    const kycNew = await addValue('financeDocTypes', 'Driving Licence')
    await api().patch(`${P}/masters/financeDocTypes/${await code('financeDocTypes', kycNew)}`).set(auth(adm)).send({ meta: { lists: ['vendorKyc'] } })
    const kyc = [{ person: 'First Person', vendorName: 'Ravi Traders', docType: kycNew, docRefNo: 'DL-1234' }]
    const doc = await up('Manager Verification Letter') // WLA list
    const r = await api().post(`${P}/finance/settlement-mappings`).set(auth(fin)).send(wla({ vendorKyc: kyc, documentFileIds: [doc] }))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(r.body.data.vendorKyc[0].docType).toBe('Driving Licence')
    // a value of another list is refused for the KYC table and for the register's documents
    expectMasterError(await api().post(`${P}/finance/settlement-mappings`).set(auth(fin)).send(wla({ effectiveDate: '2026-12-03', vendorKyc: [{ ...kyc[0], docType: 'Bank Statement' }] })))
    expectMasterError(await api().post(`${P}/finance/settlement-mappings`).set(auth(fin)).send(wla({ effectiveDate: '2026-12-04', documentFileIds: [await up('Passbook Copy')] })))
    // the account opening list has its own values
    const ao = await api().post(`${P}/finance/account-openings`).set(auth(fin)).send({ atmId: site.atmId, accountType: 'Firm Name', bankName: 'HDFC Bank', documentFileIds: [await up('Application Form')] })
    expect(ao.status, JSON.stringify(ao.body)).toBe(201)
    expectMasterError(await api().post(`${P}/finance/account-openings`).set(auth(fin)).send({ atmId: site.atmId, accountType: 'Firm Name', bankName: 'HDFC Bank', documentFileIds: [await up('Passbook Copy')] }))
    // deactivated: refused on a new record, the record's stored KYC row and file stay valid on edit
    await deactivate('financeDocTypes', kycNew)
    await deactivate('financeDocTypes', 'Manager Verification Letter')
    expectMasterError(await api().post(`${P}/finance/settlement-mappings`).set(auth(fin)).send(wla({ effectiveDate: '2026-12-05', vendorKyc: kyc })))
    expectMasterError(await api().post(`${P}/finance/settlement-mappings`).set(auth(fin)).send(wla({ effectiveDate: '2026-12-06', documentFileIds: [await up('Manager Verification Letter')] })))
    const e = await api().patch(`${P}/finance/settlement-mappings/${r.body.recordId}`).set(auth(fin)).send({ remarks: 'edited later', vendorKyc: kyc, documentFileIds: [doc] })
    expect(e.status, JSON.stringify(e.body)).toBe(200)
    // uploads without a document type purpose pass as before
    const plain = await api().post(`${P}/files`).set(auth(fin)).attach('file', PDF, 'x.pdf')
    expect((await api().patch(`${P}/finance/settlement-mappings/${r.body.recordId}`).set(auth(fin)).send({ documentFileIds: [doc, plain.body.fileId] })).status).toBe(200)
  })
})
