import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { financeModel } from '../src/modules/finance/engine.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { KycCase, OnboardingApplication } from '../src/modules/onboarding/model.js'
import { Site } from '../src/modules/sites/model.js'
import { Task } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { MASTER_FORM, UNIT_STEP1 } from './onboarding.fixtures.js'

useSeededDb()

let admin: string, finance: string, legal: string, sub: string, ph: string, fr: string, ops: string
beforeAll(async () => {
  ;[admin, finance, legal, sub, ph, fr, ops] = (await Promise.all([EMAIL.admin, EMAIL.finance, EMAIL.legal, EMAIL.subAdmin, EMAIL.projectHead, EMAIL.franchisee, EMAIL.ops].map(async (e) => (await login(e)).token))) as string[] as [string, string, string, string, string, string, string]
})

const PDF = Buffer.from('%PDF-1.4\n% test document\n')
const upload = async (token: string, name = 'doc.pdf') => (await api().post(`${P}/files`).set(auth(token)).attach('file', PDF, name)).body.fileId as string

describe('sites: settlement status change (finance part, maker-checker)', () => {
  it('request → checker approves (not the maker) → applied with history; Active needs an approved account', async () => {
    const s = (await Site.findOne({ 'account.approval': 'Approved', 'account.settlement': 'Active' }).lean())!
    const url = `${P}/sites/${s.siteId}/account/settlement`
    expect((await api().post(url).set(auth(legal)).send({ status: 'Stopped', reason: 'Fraud alert' })).status).toBe(403)
    expect((await api().post(url).set(auth(finance)).send({ status: 'Active', reason: 'No change' })).body.error.code).toBe('NO_CHANGE')
    const r = await api().post(url).set(auth(finance)).send({ status: 'Stopped', reason: 'Bank freeze order' })
    expect(r.status).toBe(200)
    expect(r.body.settlementRequest).toMatchObject({ to: 'Stopped', reason: 'Bank freeze order' })
    expect(r.body.account.settlement).toBe('Active')
    expect((await api().post(url).set(auth(finance)).send({ status: 'Pending', reason: 'x2x' })).body.error.code).toBe('PENDING_EXISTS')
    expect((await api().post(`${url}/decision`).set(auth(finance)).send({ decision: 'Approved' })).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${url}/decision`).set(auth(admin)).send({ decision: 'Rejected' })).body.error.code).toBe('REASON_REQUIRED')
    const ok = await api().post(`${url}/decision`).set(auth(admin)).send({ decision: 'Approved', remark: 'Freeze confirmed' })
    expect(ok.body.account.settlement).toBe('Stopped')
    expect(ok.body.settlementRequest).toBeUndefined()
    expect(ok.body.settlementHistory.at(-1)).toMatchObject({ from: 'Active', to: 'Stopped', decision: 'Approved' })
    expect(await AuditLog.countDocuments({ entity: 'Site', ref: s.siteId, action: /Settlement change/ })).toBe(2)
    const pending = (await Site.findOne({ 'account.approval': 'Pending' }).lean())
    if (pending) expect((await api().post(`${P}/sites/${pending.siteId}/account/settlement`).set(auth(finance)).send({ status: 'Active', reason: 'Go live' })).body.error.code).toBe(pending.account!.settlement === 'Active' ? 'NO_CHANGE' : 'ACCOUNT_NOT_APPROVED')
  })
})

describe('onboarding: approval provisions the network', () => {
  it('creates the franchise (+ site stub) once, audited; provisioning is idempotent', async () => {
    const form = { ...UNIT_STEP1, siteName: 'Kanpur Cash Point', state: 'Uttar Pradesh', city: 'Kanpur', district: 'Kanpur Nagar', pinCode: '208001', siteAddress: '14 Mall Road, Kanpur', franchiseName: 'Kanpur Cash Point', contactNumber: '9876500011', email: 'kanpur.cash@example.com', shopOwnerName: 'Vivek Mishra', panNumber: 'ABCPM1234K', siteNumber: 'SITE-UP-NEW-01', existingAtmId: 'DXUP99901', siteType: 'Full Shop', plan: 'Topaz' }
    const c = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ form, submit: true })
    const id = c.body.appId
    const k = await api().post(`${P}/onboarding/applications/${id}/status`).set(auth(ph)).send({ status: 'KYC pending' })
    await KycCase.updateOne({ caseId: k.body.kycCaseId }, { status: 'Approved' })
    const ok = await api().post(`${P}/onboarding/applications/${id}/decision`).set(auth(ph)).send({ decision: 'Approved' })
    expect(ok.status).toBe(200)
    const app = (await OnboardingApplication.findOne({ appId: id }).lean())!
    expect(app.network!.frId).toMatch(/^FR-UP-\d{5}$/)
    expect(app.network!.siteIds).toEqual(['SITE-UP-NEW-01'])
    const f = (await Franchise.findOne({ frId: app.network!.frId }).lean())!
    // client 09.12.2026: an approved application (= KYC approved) makes the franchise Active — no separate network approval
    expect(f).toMatchObject({ name: 'Kanpur Cash Point', tier: 'Franchise', status: 'Active', city: 'Kanpur' })
    expect((await Site.findOne({ siteId: 'SITE-UP-NEW-01' }).lean())).toMatchObject({ atmId: 'DXUP99901', frId: f.frId, pin: '208001', city: 'Kanpur', siteType: 'FFM' }) // form Site Type (Full Shop) is not the funding model
    expect(await AuditLog.countDocuments({ entity: 'OnboardingApplication', ref: id, action: /Network records created/ })).toBe(1)
    const again = await api().post(`${P}/onboarding/applications/${id}/provision`).set(auth(ph))
    expect(again.body.network.frId).toBe(f.frId)
    expect(await Franchise.countDocuments({ name: 'Kanpur Cash Point' })).toBe(1)
  })

  it('invalid / taken site details are skipped (approval still goes through); MF application → Master tier', async () => {
    const taken = (await Site.findOne().lean())!
    const form = { ...UNIT_STEP1, siteName: 'Agra MF', state: 'Uttar Pradesh', city: 'Agra', franchiseName: 'Agra Master Partners', contactNumber: '9876500012', email: 'agra.mf@example.com', shopOwnerName: 'Ravi Gupta', panNumber: 'ABCPG1234K', siteNumber: taken.siteId, existingAtmId: taken.atmId, pinCode: '282001' }
    // a Master application carries the master form's mandatory fields (category-aware submit check)
    const c = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ form: { ...MASTER_FORM, ...form }, submit: true, type: 'Master Franchise' })
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    const id = c.body.appId
    const k = await api().post(`${P}/onboarding/applications/${id}/status`).set(auth(ph)).send({ status: 'KYC pending' })
    await KycCase.updateOne({ caseId: k.body.kycCaseId }, { status: 'Approved' })
    await api().post(`${P}/onboarding/applications/${id}/decision`).set(auth(ph)).send({ decision: 'Approved' }).expect(200)
    const app = (await OnboardingApplication.findOne({ appId: id }).lean())!
    expect((await Franchise.findOne({ frId: app.network!.frId }).lean())!.tier).toBe('Master')
    expect(app.network!.siteIds).toEqual([]) // site stubs are for Franchise-tier applications only
    // a Franchise application whose site is taken: skipped with a reason
    const c2 = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ form: { ...form, franchiseName: 'Agra Retail Point', email: 'agra.rp@example.com' }, submit: true })
    const k2 = await api().post(`${P}/onboarding/applications/${c2.body.appId}/status`).set(auth(ph)).send({ status: 'KYC pending' })
    await KycCase.updateOne({ caseId: k2.body.kycCaseId }, { status: 'Approved' })
    await api().post(`${P}/onboarding/applications/${c2.body.appId}/decision`).set(auth(ph)).send({ decision: 'Approved' }).expect(200)
    const app2 = (await OnboardingApplication.findOne({ appId: c2.body.appId }).lean())!
    expect(app2.network!.skipped[0]!.reason).toMatch(/already exists/)
    expect((await api().post(`${P}/onboarding/applications/${c2.body.appId}/provision`).set(auth(ops))).status).toBe(403)
  })
})

describe('franchise self-service finance (/my/finance)', () => {
  it('Franchisee submits own CLF / SD / A/C change / GST invoice into the staff registers (Submitted + workflow); scoped', async () => {
    const own = (await Site.find({ frId: 'FR-UP-00305' }).sort({ siteId: 1 }).lean())[0]!
    const other = (await Site.findOne({ frId: { $ne: 'FR-UP-00305' } }).lean())!
    // UAT 07.12 §10: CLF / SD cannot go to approval before the site's WLA (and payout) account is mapped
    if (!(await financeModel<any>('settlement-mappings').exists({ siteId: own.siteId, status: 'Approved', 'data.mappingType': 'WLA' })))
      await financeModel<any>('settlement-mappings').collection.insertOne({ recordId: 'SAM-SELF-0001', siteId: own.siteId, atmId: own.atmId, frId: own.frId, status: 'Approved', version: 1, data: { mappingType: 'WLA', bankName: 'HDFC Bank', accountNumber: '123456789099', ifscCode: 'HDFC0001234', nameAsPerBank: 'Self Service FR', effectiveDate: '2026-11-01' }, trail: [], createdAt: new Date(), updatedAt: new Date() })
    const fileId = await upload(fr, 'receipt.pdf')
    const staffFile = await upload(finance, 'staff.pdf')
    // staff cannot use the self-service routes
    expect((await api().get(`${P}/my/finance/clf`).set(auth(finance))).status).toBe(403)
    const clfBody = { atmId: own.atmId, clfStatus: '1st', clfAmount: 500000, paymentType: 'NEFT', paymentDate: '2026-11-20', settlementBank: 'Axis Indent', utr: 'SELFUTR0001234', receiptFileId: fileId }
    expect((await api().post(`${P}/my/finance/clf`).set(auth(fr)).send({ ...clfBody, atmId: other.atmId })).status).toBe(404)
    expect((await api().post(`${P}/my/finance/clf`).set(auth(fr)).send({ ...clfBody, receiptFileId: staffFile })).body.error.code).toBe('UNKNOWN_FILE')
    expect((await api().post(`${P}/my/finance/clf`).set(auth(fr)).send({ ...clfBody, franchiseeName: 'Spoof' })).body.error.code).toBe('VALIDATION_ERROR')
    const clf = await api().post(`${P}/my/finance/clf`).set(auth(fr)).send(clfBody)
    expect(clf.status, JSON.stringify(clf.body)).toBe(201)
    expect(clf.body).toMatchObject({ status: 'Submitted', frId: 'FR-UP-00305', atmId: own.atmId })
    expect(clf.body._id).toBeUndefined()
    expect(await Task.countDocuments({ refId: clf.body.recordId })).toBeGreaterThan(0)
    // the staff register sees it and the Finance checker can approve it (maker = franchise user)
    expect((await api().get(`${P}/finance/clf/${clf.body.recordId}`).set(auth(finance))).body.createdBy).toBe('USR-009')
    // two-stage: Finance verifies, Admin gives the final approval
    expect((await api().post(`${P}/finance/clf/${clf.body.recordId}/verify`).set(auth(finance)).send({})).body.status).toBe('Verified')
    expect((await api().post(`${P}/finance/clf/${clf.body.recordId}/approve`).set(auth(admin)).send({})).body.status).toBe('Approved')

    const sd = await api().post(`${P}/my/finance/security-deposits`).set(auth(fr)).send({ atmId: own.atmId, paymentType: 'NEFT', paymentDate: '2026-11-21', txnNumber: 'SELFSD0001', amount: 5_000_000, depositCategory: 'Security Deposit', frBankName: 'HDFC Bank', accountHolder: 'Ranjeet Pal', frAccount: '501003050001', frIfsc: 'HDFC0000305', attachmentFileId: fileId })
    expect(sd.body).toMatchObject({ status: 'Submitted' })
    expect(sd.body.data.sdStatus).toBe('Pending Verification')
    expect((await api().post(`${P}/my/finance/security-deposits`).set(auth(fr)).send({ atmId: own.atmId, paymentType: 'NEFT', paymentDate: '2026-11-21', txnNumber: 'SELFSD0002', amount: 1, depositCategory: 'Security Deposit', frBankName: 'HDFC', accountHolder: 'R P', frAccount: '501003050001', frIfsc: 'HDFC0000305', sdStatus: 'Verified' })).body.error.code).toBe('VALIDATION_ERROR')

    const acr = await api().post(`${P}/my/finance/ac-change-requests`).set(auth(fr)).send({ atmId: own.atmId, mobileNo: '8126817131', requestDate: '2026-11-22', hasSettlementChange: true, settlementNew: { nameAsPerBank: 'Awadh Banking Point', bankName: 'ICICI Bank', accountNumber: '030505009999', ifscCode: 'ICIC0000305' }, documentFileIds: [fileId] })
    expect(acr.status).toBe(201)
    expect(acr.body.status).toBe('Submitted')

    const gst = await api().post(`${P}/my/finance/gst-invoices`).set(auth(fr)).send({ atmId: own.atmId, fYear: '2026-27', month: '2026-10', invoiceNumber: 'AWP/26-27/77', invoiceDate: '2026-11-02', basicAmount: 2_500_000, invoiceFileId: fileId })
    expect(gst.status).toBe(201)
    expect(gst.body.data).toMatchObject({ invoiceStatus: 'Pending at Team', paymentStatus: 'Unpaid', cgst: 225_000, sgst: 225_000 })

    const list = await api().get(`${P}/my/finance/clf`).set(auth(fr))
    expect(list.body.items.every((x: any) => x.frId === 'FR-UP-00305')).toBe(true)
    expect(list.body.items.some((x: any) => x.recordId === clf.body.recordId)).toBe(true)
    const foreign = await financeModel('clf').findOne({ frId: { $ne: 'FR-UP-00305' } }).lean()
    expect((await api().get(`${P}/my/finance/clf/${foreign!.recordId}`).set(auth(fr))).status).toBe(404)
    const sum = await api().get(`${P}/my/finance/summary`).set(auth(fr))
    expect(sum.body.modules['ac-change-requests'].Submitted).toBeGreaterThanOrEqual(2) // + the seeded one
  })
})
