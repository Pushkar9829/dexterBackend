// Client spec "Final Draft for Web CRM – 14.11.2026", Finance & Accounts:
//   A. Overage / Shortage payments — register (signed amounts), ATM auto-fill, maker-checker, export, Excel bulk upload
//   B. ICICI SR — register linked to the ATM's ICICI account mapping, SR status rules, export
import ExcelJS from 'exceljs'
import { beforeAll, describe, expect, it } from 'vitest'
import { P, api, auth, mapSiteAccounts, useSeededDb } from './helpers.js'
import { FR, loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'
import { financeModel } from '../src/modules/finance/engine.js'
import { Franchise } from '../src/modules/franchises/model.js'

useSeededDb()

const MOBILE = '9876500411'
let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
let PAYOUT = { accountNo: '', bank: '' } // the ATM's mapped payout account (seed or mapSiteAccounts)
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
  await mapSiteAccounts() // every site gets a mapped payout account
  await Franchise.updateOne({ frId: FR }, { contactMobile: MOBILE })
  const { Site } = await import('../src/modules/sites/model.js')
  const p = (await Site.findOne({ atmId: s.ffm }, { payout: 1 }).lean())!.payout!
  PAYOUT = { accountNo: p.accountNo, bank: p.bank }
})

describe('Overage / Shortage payments', () => {
  let rec: string
  it('fills FR contact and the paid-to account from the ATM; stores negative / decimal amounts in paise', async () => {
    const look = await api().get(`${P}/finance/overage-payments/lookup/${s.ffm}`).set(auth(t.finance))
    expect(look.status).toBe(200)
    expect(look.body).toMatchObject({ atmId: s.ffm, frId: FR, frContact: MOBILE, paidToAccount: PAYOUT.accountNo, paidToBank: PAYOUT.bank })
    const opt = await api().get(`${P}/finance/overage-payments/options`).set(auth(t.finance))
    expect(opt.body.paymentTypes).toEqual(['ALF', 'Overage', 'Shortage', 'Difference Amount', 'CMT Amount'])
    expect(opt.body.paymentModes).toEqual(expect.arrayContaining(['UPI', 'NEFT', 'RTGS', 'Net Banking']))

    const proof = await uploadPdf(t.finance, 'utr-proof.pdf')
    const a = await api().post(`${P}/finance/overage-payments`).set(auth(t.finance)).send({ atmId: s.ffm, paymentType: 'shortage', transactionDate: '2026-11-10', transactionId: 'TXN-88001', amount: -253333, senderName: 'Dexter India', proofFileIds: [proof] })
    expect(a.status).toBe(201)
    expect(a.body.data).toMatchObject({ paymentType: 'Shortage', amount: -253333, frContact: MOBILE, paidToAccount: PAYOUT.accountNo, accountSource: 'Payout account mapping' })
    expect(a.body.recordId).toMatch(/^OSP/)
    rec = a.body.recordId
    // custom type is kept; typed account wins ("Entered"); 0 amount and duplicates are refused
    const b = await api().post(`${P}/finance/overage-payments`).set(auth(t.finance)).send({ atmId: s.sf, paymentType: 'Penalty Refund', transactionDate: '2026-11-11', amount: 526667, paidToAccount: '123456789012' })
    expect(b.status).toBe(201)
    expect(b.body.data).toMatchObject({ paymentType: 'Penalty Refund', accountSource: 'Entered', amount: 526667 })
    expect((await api().post(`${P}/finance/overage-payments`).set(auth(t.finance)).send({ atmId: s.ffm, paymentType: 'Overage', transactionDate: '2026-11-10', amount: 0 })).status).toBe(400)
    expect((await api().post(`${P}/finance/overage-payments`).set(auth(t.finance)).send({ atmId: s.ffm, paymentType: 'Shortage', transactionDate: '2026-11-12', transactionId: 'TXN-88001', amount: 100 })).body.error.code).toBe('DUPLICATE')
    expect((await api().get(`${P}/finance/overage-payments/options`).set(auth(t.finance))).body.paymentTypes).toContain('Penalty Refund')
  })

  it('submit needs the payment details; maker cannot approve; Admin approves; edits are audited in the trail', async () => {
    expect((await api().post(`${P}/finance/overage-payments/${rec}/submit`).set(auth(t.finance))).body.error.code).toBe('PAYMENT_DETAILS_REQUIRED')
    const e = await api().patch(`${P}/finance/overage-payments/${rec}`).set(auth(t.finance)).send({ paymentDate: '2026-11-15', paymentMode: 'NEFT', utrNumber: 'axisn12345678', remarks: 'Recovered' })
    expect(e.status).toBe(200)
    expect(e.body.data.utrNumber).toBe('AXISN12345678')
    expect((await api().post(`${P}/finance/overage-payments/${rec}/submit`).set(auth(t.finance))).body.status).toBe('Submitted')
    expect((await api().post(`${P}/finance/overage-payments/${rec}/approve`).set(auth(t.finance)).send({})).body.error.code).toBe('MAKER_CHECKER')
    const ap = await api().post(`${P}/finance/overage-payments/${rec}/approve`).set(auth(t.admin)).send({})
    expect(ap.status).toBe(200)
    expect(ap.body.status).toBe('Approved')
    const v = await api().get(`${P}/finance/overage-payments/${rec}/versions`).set(auth(t.finance))
    expect(v.body.trail.map((x: any) => x.action)).toEqual(['Created', 'Edited', 'Submitted for approval', 'Approved'])
    expect((await api().get(`${P}/finance/overage-payments`).set(auth(t.fr))).status).toBe(403)
    expect((await api().post(`${P}/finance/overage-payments`).set(auth(t.ops)).send({ atmId: s.ffm, paymentType: 'ALF', transactionDate: '2026-11-10', amount: 100 })).status).toBe(403)
  })

  it('list filters and export keep the sign and decimals', async () => {
    const l = await api().get(`${P}/finance/overage-payments?paymentType=Shortage`).set(auth(t.finance))
    expect(l.body.items.map((r: any) => r.recordId)).toEqual([rec])
    const csv = await api().get(`${P}/finance/overage-payments/export?format=csv&paymentType=Shortage`).set(auth(t.finance))
    expect(csv.status).toBe(200)
    const lines = csv.text.split('\r\n')
    expect(lines[0]).toBe('S.N.,Payment Type,Transaction Date,ATM ID,Transaction ID,Amount (₹),Sender Name,FR Contact,Paid to Account Number,Payment Date,UTR Number,Payment Mode,Remarks,FR Name,Record,Approval')
    expect(lines[1]).toContain(`1,Shortage,2026-11-10,${s.ffm},TXN-88001,-2533.33,Dexter India,${MOBILE},${PAYOUT.accountNo},2026-11-15,AXISN12345678,NEFT,Recovered`)
    const xlsx = await api().get(`${P}/finance/overage-payments/export`).set(auth(t.admin)).buffer(true)
    expect(xlsx.headers['content-type']).toContain('spreadsheetml')
  })

  it('bulk upload from Excel: dry run, then rows become drafts; bad rows are listed', async () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Sheet1')
    ws.addRow(['S.N.', 'Payment Type', 'Transaction Date', 'ATM ID', 'Transaction ID', 'Overage Amount', 'Sender Name', 'FR Contact', 'Paid to Account Number', 'Payment Date', 'UTR Number', 'Payment Mode'])
    ws.addRow([1, 'Overage', '05.11.2026', s.ffm, 'TXN-90001', '5266.67', 'HPY', '', '', '06-11-2026', 'UTIBN0000001', 'Net banking'])
    ws.addRow([2, 'CMT Amount', '2026-11-05', s.sf, 'TXN-90002', '-2533.33', 'HPY', '9000000001', '50100099998888', '', '', 'upi'])
    ws.addRow([3, 'ALF', '2026-11-05', 'NOPE0001', 'TXN-90003', '100', '', '', '', '', '', ''])
    ws.addRow([4, 'ALF', '2026-11-05', s.ffm, 'TXN-90004', 'abc', '', '', '', '', '', ''])
    const buf = Buffer.from(await wb.xlsx.writeBuffer())
    const dry = await api().post(`${P}/finance/overage-payments/import?dryRun=true`).set(auth(t.finance)).attach('file', buf, 'overage.xlsx')
    expect(dry.status).toBe(200)
    expect(dry.body).toMatchObject({ dryRun: true, total: 4, valid: 2, created: [] })
    expect(dry.body.errors.map((e: any) => e.row)).toEqual([4, 5])
    const up = await api().post(`${P}/finance/overage-payments/import`).set(auth(t.finance)).attach('file', buf, 'overage.xlsx')
    expect(up.status).toBe(201)
    expect(up.body.created).toHaveLength(2)
    expect(up.body.errors).toHaveLength(2)
    const one = await api().get(`${P}/finance/overage-payments/${up.body.created[1]}`).set(auth(t.finance))
    expect(one.body).toMatchObject({ status: 'Draft', atmId: s.sf })
    expect(one.body.data).toMatchObject({ paymentType: 'CMT Amount', amount: -253333, paymentMode: 'UPI', frContact: '9000000001', paidToAccount: '50100099998888' })
    const first = await api().get(`${P}/finance/overage-payments/${up.body.created[0]}`).set(auth(t.finance))
    expect(first.body.data).toMatchObject({ amount: 526667, transactionDate: '2026-11-05', paymentDate: '2026-11-06', paymentMode: 'Net Banking', frContact: MOBILE })
    expect((await api().post(`${P}/finance/overage-payments/import`).set(auth(t.ops)).attach('file', buf, 'overage.xlsx')).status).toBe(403)
  })
})

describe('ICICI SR', () => {
  let rec: string
  beforeAll(async () => {
    const { Site } = await import('../src/modules/sites/model.js')
    const site = await Site.findOne({ atmId: s.ffm }).lean()
    await financeModel<any>('settlement-mappings').collection.insertOne({
      recordId: 'SAM-ICICI-T1', siteId: site!.siteId, atmId: s.ffm, frId: FR, status: 'Approved', version: 1,
      data: { mappingType: 'ICICI', bankName: 'ICICI Bank', ifscCode: 'ICIC0001234', branchSolId: '1234', hpyCode: 'HPY-ICI-77', franchiseeName: 'Ranjeet ICICI', effectiveDate: '2026-10-01' },
      trail: [], createdAt: new Date(), updatedAt: new Date(),
    })
  })

  it('fills the ICICI mapping for the ATM; links the mapping record; unmapped ATMs say so', async () => {
    const look = await api().get(`${P}/finance/icici-sr/lookup/${s.ffm}`).set(auth(t.finance))
    expect(look.body).toMatchObject({ atmId: s.ffm, mappingRecordId: 'SAM-ICICI-T1', mappingStatus: 'Mapped', bankName: 'ICICI Bank', ifscCode: 'ICIC0001234', hpyCode: 'HPY-ICI-77', frName: 'Ranjeet ICICI' })
    expect((await api().get(`${P}/finance/icici-sr/lookup/${s.sf}`).set(auth(t.finance))).body.mappingStatus).toBe('Not mapped')
    const doc = await uploadPdf(t.finance, 'sr.pdf')
    const a = await api().post(`${P}/finance/icici-sr`).set(auth(t.finance)).send({ atmId: s.ffm, srDate: '2026-12-01', srNumber: 'SR-778899', requestedAmount: 50_000_00, documentFileIds: [doc] })
    expect(a.status).toBe(201)
    expect(a.body.data).toMatchObject({ srStatus: 'Raised', mappingRecordId: 'SAM-ICICI-T1', branchSolId: '1234', bankName: 'ICICI Bank' })
    rec = a.body.recordId
    expect(rec).toMatch(/^ISR/)
    expect((await api().post(`${P}/finance/icici-sr`).set(auth(t.finance)).send({ atmId: s.sf, srDate: '2026-12-01', srNumber: 'SR-778899', requestedAmount: 100 })).body.error.code).toBe('DUPLICATE')
    expect((await api().post(`${P}/finance/icici-sr`).set(auth(t.finance)).send({ atmId: s.ffm, srDate: '2026-12-01', srNumber: 'SR-X', requestedAmount: 100, mappingRecordId: 'SAM-1' })).body.error.code).toBe('COMPUTED_FIELD')
  })

  it('status rules: credited needs amount / date / UTR (≤ requested); rejected needs remarks; then approval', async () => {
    expect((await api().patch(`${P}/finance/icici-sr/${rec}`).set(auth(t.finance)).send({ srStatus: 'Credited' })).body.error.code).toBe('CREDIT_DETAILS_REQUIRED')
    expect((await api().patch(`${P}/finance/icici-sr/${rec}`).set(auth(t.finance)).send({ srStatus: 'Credited', approvedAmount: 60_000_00, creditDate: '2026-12-03', utrNumber: 'ICICN0000123' })).body.error.code).toBe('AMOUNT_ABOVE_REQUEST')
    expect((await api().patch(`${P}/finance/icici-sr/${rec}`).set(auth(t.finance)).send({ srStatus: 'Rejected' })).body.error.code).toBe('REMARKS_REQUIRED')
    const ok = await api().patch(`${P}/finance/icici-sr/${rec}`).set(auth(t.finance)).send({ srStatus: 'Credited', approvedAmount: 48_000_00, creditDate: '2026-12-03', utrNumber: 'ICICN0000123' })
    expect(ok.status).toBe(200)
    expect((await api().post(`${P}/finance/icici-sr/${rec}/submit`).set(auth(t.finance))).body.status).toBe('Submitted')
    expect((await api().post(`${P}/finance/icici-sr/${rec}/approve`).set(auth(t.admin)).send({})).body.status).toBe('Approved')
    expect((await api().patch(`${P}/finance/icici-sr/${rec}`).set(auth(t.finance)).send({ remarks: 'x' })).body.error.code).toBe('LOCKED')
    const l = await api().get(`${P}/finance/icici-sr?srStatus=Credited`).set(auth(t.finance))
    expect(l.body.items.map((r: any) => r.recordId)).toEqual([rec])
    const csv = await api().get(`${P}/finance/icici-sr/export?format=csv`).set(auth(t.finance))
    expect(csv.text.split('\r\n')[0]).toBe('S.N.,Record,Date,ATM ID,Site ID,FR Name,Bank,Account,SR Number,Requested Amount (₹),Approved / Credited Amount (₹),Credit Date,UTR,SR Status,Remarks,Account Mapping,Approval')
    expect(csv.text).toContain('SR-778899,50000,48000,2026-12-03,ICICN0000123,Credited')
    const sum = await api().get(`${P}/finance/summary`).set(auth(t.finance))
    expect(sum.body.modules['icici-sr']).toMatchObject({ Approved: 1 })
    expect(sum.body.modules['overage-payments']).toBeTruthy()
    expect((await api().get(`${P}/finance/icici-sr`).set(auth(t.fr))).status).toBe(403)
  })
})
