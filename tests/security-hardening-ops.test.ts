// Regression tests for the security review fixes (business / operations part): payout account maker-checker,
// payout adjustment / release / bank-status controls, webhook replay, CBR / ALF approver independence, daily CBR
// lock, complaint AI visibility, masked account numbers, soft deletes, franchise legal registers, people picker,
// response fields, plan re-activation gap.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { env } from '../src/config/env.js'
import { AuditLog } from '../src/modules/audit/model.js'
import { Complaint } from '../src/modules/complaints/model.js'
import { LegalCheque, LegalOtherDoc, LegalPvc } from '../src/modules/legal/model.js'
import { OnboardingApplication, OnboardingEmployee } from '../src/modules/onboarding/model.js'
import { BeneficiaryAccount } from '../src/modules/payout/accounts/model.js'
import { PayoutLine, type PayoutLineDoc } from '../src/modules/payout/monthly/model.js'
import { PayoutPlan } from '../src/modules/payout/plans/model.js'
import { periodsOf, resolvePlan } from '../src/modules/payout/plans/service.js'
import { Site } from '../src/modules/sites/model.js'
import { DevBankPayout, setBankPayout, signGenericWebhook } from '../src/providers/bankpayout.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { ACK, FR, daysAgo, prepareSites, uploadPdf } from './operations-a.fixtures.js'

useSeededDb()

let sa: string, adm: string, fin: string, crm: string, fr: string, legal: string, eng: string, mis: string
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  ;[sa, adm, fin, crm, fr, legal, eng, mis] = (await Promise.all([EMAIL.superAdmin, EMAIL.admin, EMAIL.finance, EMAIL.subAdmin, EMAIL.franchisee, EMAIL.legal, EMAIL.engineer, EMAIL.mis].map(async (e) => (await login(e)).token))) as string[] as [string, string, string, string, string, string, string, string]
})

describe('#2 site payout mapping: Pending until a different checker approves', () => {
  it('a change does not redirect payouts until approved; maker cannot approve; then Mapped', async () => {
    let site = null
    for (const x of await Site.find({ siteType: { $ne: 'BM' }, 'payout.status': 'Mapped' }).sort('siteId').limit(100).lean()) {
      if (!(await BeneficiaryAccount.exists({ beneficiaryId: x.frId }))) {
        site = x
        break
      }
    }
    expect(site).toBeTruthy()
    const reg = async () => (await api().get(`${P}/payout/beneficiaries/registered`).query({ frId: site!.frId, atmId: site!.atmId }).set(auth(mis))).body
    const before = await reg()
    expect(before.accountNo).toBe(site!.payout!.accountNo)
    const r = await api().put(`${P}/sites/${site!.siteId}/payout`).set(auth(fin)).send({ bank: 'Attacker Bank', accountNo: '999988887777', ifsc: 'HDFC0009999' })
    expect(r.status).toBe(202)
    expect(r.body.payoutRequest).toMatchObject({ status: 'Pending', accountNo: '999988887777' })
    expect(r.body.payout.accountNo).toBe(site!.payout!.accountNo)
    expect((await reg()).accountNo).toBe(site!.payout!.accountNo) // still the approved account
    expect((await api().put(`${P}/sites/${site!.siteId}/payout`).set(auth(fin)).send({ bank: 'X Bank', accountNo: '111122223333', ifsc: 'HDFC0001111' })).body.error.code).toBe('PENDING_EXISTS')
    expect((await api().post(`${P}/sites/${site!.siteId}/payout/decision`).set(auth(fin)).send({ decision: 'Approved' })).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/sites/${site!.siteId}/payout/decision`).set(auth(adm)).send({ decision: 'Rejected' })).body.error.code).toBe('REASON_REQUIRED')
    const ok = await api().post(`${P}/sites/${site!.siteId}/payout/decision`).set(auth(adm)).send({ decision: 'Approved', remark: 'Cancelled cheque verified' })
    expect(ok.status).toBe(200)
    expect(ok.body.payout).toMatchObject({ status: 'Mapped', accountNo: '999988887777', requestedBy: 'USR-004', approvedBy: 'USR-002' })
    expect(ok.body.payoutRequest).toBeUndefined()
    expect(ok.body.payoutHistory.at(-1).accountNo).toBe(site!.payout!.accountNo)
    expect((await reg()).accountNo).toBe('999988887777')
  })
})

describe('#3 / #8 payout adjustments, release and bank status', () => {
  const bank = new DevBankPayout()
  let batchId = ''
  let lines: PayoutLineDoc[] = []
  const secretBefore = env.BANK_WEBHOOK_SECRET
  const thresholdBefore = env.PAYOUT_ADJ_ADMIN_THRESHOLD_PAISE
  afterAll(() => {
    env.BANK_WEBHOOK_SECRET = secretBefore
    env.PAYOUT_ADJ_ADMIN_THRESHOLD_PAISE = thresholdBefore
  })

  beforeAll(async () => {
    setBankPayout(bank)
    const src = await PayoutLine.find({ batchId: 'BAT-00001', pay: 'Released' }).sort({ atmId: 1 }).limit(2).lean()
    const b = await api().post(`${P}/payout/batches`).set(auth(fin)).send({ name: 'SEC_TEST_DEC26', month: '2026-12', type: 'Manual Payout' })
    batchId = b.body.batchId
    for (const l of src) await api().put(`${P}/payout/batches/${batchId}/lines`).set(auth(fin)).send({ atmId: l.atmId, txn: { cash: 1500, nonCash: 200 }, taxPct: 2 }).expect(200)
    await api().post(`${P}/payout/batches/${batchId}/submit`).set(auth(fin)).expect(200)
    await api().post(`${P}/payout/batches/${batchId}/approve`).set(auth(adm)).send({}).expect(200)
    lines = await PayoutLine.find({ batchId }).sort({ atmId: 1 }).lean()
    for (const l of lines) {
      if (await BeneficiaryAccount.exists({ beneficiaryId: l.frId })) await BeneficiaryAccount.updateMany({ beneficiaryId: l.frId }, { status: 'Active', kycVerified: true })
      else await Site.updateOne({ atmId: l.atmId }, { payout: { bank: 'HDFC Bank', accountNo: '111122223333', ifsc: 'HDFC0000001', status: 'Mapped' } })
    }
  })

  it('adjustment is Pending until a different checker approves; bounded; large ones need Admin', async () => {
    const l0 = lines[0]!
    const url = `${P}/payout/batches/${batchId}/lines/${l0.lineId}/adjustments`
    expect((await api().post(url).set(auth(adm)).send({ after: -1, reason: 'negative payout' })).body.error.code).toBe('VALIDATION_ERROR')
    const a = await api().post(url).set(auth(adm)).send({ after: l0.net - 1000, reason: 'ICICI SR recovery missed' })
    expect(a.status).toBe(201)
    expect(a.body.adjustment).toMatchObject({ status: 'Pending', delta: -1000 })
    expect(a.body.adjTotal ?? 0).toBe(0) // not counted yet
    expect((await api().post(url).set(auth(adm)).send({ after: 1, reason: 'second request' })).body.error.code).toBe('PENDING_EXISTS')
    const decide = (token: string, body: object) => api().post(`${url}/${a.body.adjustment.adjId}/decision`).set(auth(token)).send(body)
    expect((await decide(adm, { decision: 'Approved' })).body.error.code).toBe('MAKER_CHECKER')
    env.PAYOUT_ADJ_ADMIN_THRESHOLD_PAISE = 500
    expect((await decide(fin, { decision: 'Approved' })).body.error.code).toBe('ADMIN_APPROVAL_REQUIRED')
    env.PAYOUT_ADJ_ADMIN_THRESHOLD_PAISE = thresholdBefore
    const ok = await decide(fin, { decision: 'Approved', remark: 'Checked' })
    expect(ok.status).toBe(200)
    expect(ok.body.adjTotal).toBe(-1000)
    expect(ok.body.adjustments[0]).toMatchObject({ status: 'Approved', decidedBy: 'USR-004' })
    expect((await AuditLog.countDocuments({ entity: 'PayoutLine', ref: l0.lineId, action: { $in: ['Adjustment requested', 'Adjustment approved'] } }))).toBe(2)
  })

  it('release: never by the batch maker / submitter or an adjuster', async () => {
    const rel = (token: string) => api().post(`${P}/payout/batches/${batchId}/release`).set(auth(token)).send({ paymentMode: 'NEFT', debitAccount: 'Dexter Payout Account - 5012004471' })
    expect((await rel(fin)).body.error.code).toBe('MAKER_CHECKER')
    expect((await rel(adm)).body.error.code).toBe('MAKER_CHECKER') // requested an adjustment on this batch
    const r = await rel(sa)
    expect(r.status).toBe(200)
    expect(r.body.count).toBe(2)
    const l = (await PayoutLine.findOne({ lineId: lines[0]!.lineId }).lean())!
    expect(l).toMatchObject({ pay: 'Released', attempt: 1 })
    expect(l.attempts).toHaveLength(1)
  })

  it('manual bank status: Credited needs a UTR, Failed needs a reason, a credited line can never be failed, manual failures need a second user before re-release', async () => {
    const [l0, l1] = [lines[0]!.lineId, lines[1]!.lineId]
    const post = (token: string, results: object[]) => api().post(`${P}/payout/batches/${batchId}/bank-status`).set(auth(token)).send({ results })
    expect((await post(adm, [{ ref: l0, status: 'Credited' }])).body.error.code).toBe('INVALID_UTR')
    expect((await post(adm, [{ ref: l1, status: 'Failed' }])).body.error.code).toBe('REASON_REQUIRED')
    expect((await post(adm, [{ ref: l0, status: 'Credited', utr: 'HDFCN26120000001' }])).body.credited).toBe(1)
    expect((await post(adm, [{ ref: l0, status: 'Failed', reason: 'reversal claimed by phone' }])).body.error.code).toBe('LINE_CREDITED')
    expect((await post(adm, [{ ref: l1, status: 'Failed', reason: 'Bank said rejected (phone)' }])).body.failed).toBe(1)
    expect((await PayoutLine.findOne({ lineId: l1 }).lean())!).toMatchObject({ pay: 'Failed', failSource: 'Manual', failMarkedBy: 'USR-002' })
    // a manual failure alone never re-pays
    expect((await api().post(`${P}/payout/batches/${batchId}/release`).set(auth(sa)).send({ paymentMode: 'NEFT', debitAccount: 'Dexter Payout Account - 5012004471' })).body.error.code).toBe('NOTHING_TO_RELEASE')
    const confirm = (token: string) => api().post(`${P}/payout/batches/${batchId}/lines/${l1}/failure/confirm`).set(auth(token)).send({ reason: 'Bank return file shows R03' })
    expect((await confirm(adm)).body.error.code).toBe('MAKER_CHECKER')
    expect((await confirm(fin)).body.failSource).toBe('Confirmed')
    const again = await api().post(`${P}/payout/batches/${batchId}/release`).set(auth(sa)).send({ paymentMode: 'NEFT', debitAccount: 'Dexter Payout Account - 5012004471' })
    expect(again.body.count).toBe(1)
    expect((await PayoutLine.findOne({ lineId: l1 }).lean())!).toMatchObject({ pay: 'Released', attempt: 2 })
  })

  it('webhook: statuses for an old attempt are ignored; a re-delivered event is processed once', async () => {
    env.BANK_WEBHOOK_SECRET = 'test-webhook-secret-0123456789'
    const l1 = lines[1]!.lineId
    const post = (raw: string) => api().post(`${P}/webhooks/bank-payout`).set({ 'content-type': 'application/json', ...signGenericWebhook(env.BANK_WEBHOOK_SECRET!, raw) }).send(raw)
    const stale = await post(JSON.stringify({ results: [{ ref: l1, status: 'Credited', utr: 'HDFCN26120000002', attempt: 1 }] }))
    expect(stale.body.applied[0]).toMatchObject({ credited: 0, ignored: 1 })
    expect((await PayoutLine.findOne({ lineId: l1 }).lean())!.utrStatus).toBe('Pending')
    const raw = JSON.stringify({ results: [{ ref: l1, status: 'Credited', utr: 'HDFCN26120000003', attempt: 2 }] })
    expect((await post(raw)).body.applied[0]).toMatchObject({ credited: 1, status: 'Completed' })
    const dup = await post(raw)
    expect(dup.body).toMatchObject({ duplicate: true, applied: [] })
  })
})

describe('#5 final approver ≠ verifier (all roles, Super Admin included)', () => {
  it('CBR: the Super Admin who verified cannot approve', async () => {
    const fileId = await uploadPdf(fr)
    const d = await api().post(`${P}/my/cbr/records`).set(auth(fr)).send({ atmId: s.ffm, date: daysAgo(1), amountPaise: 500_000, fileIds: [fileId] })
    expect(d.status).toBe(201)
    const id = d.body.recordId
    await api().post(`${P}/my/cbr/records/${id}/submit`).set(auth(fr)).send(ACK).expect(200)
    await api().post(`${P}/cbr/records/${id}/verify`).set(auth(sa)).send({ remark: 'ok' }).expect(200)
    expect((await api().post(`${P}/cbr/records/${id}/approve`).set(auth(sa)).send({})).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/cbr/records/${id}/approve`).set(auth(adm)).send({})).status).toBe(200)
  })
  it('ALF: the Super Admin who verified cannot approve the disbursement', async () => {
    const r = await api().post(`${P}/my/alf/records`).set(auth(fr)).send({ atmId: s.sf, requestDate: daysAgo(3), requestedAmountPaise: 2_000_000, purpose: 'Salary-day demand', submit: true })
    const id = r.body.alfId
    await api().post(`${P}/alf/records/${id}/verify`).set(auth(sa)).send({}).expect(200)
    await api().post(`${P}/alf/records/${id}/submit-email`).set(auth(fin)).expect(200)
    const body = { approvedAmountPaise: 1_000_000, disbursementDate: daysAgo(2), expectedRecoveryDate: daysAgo(-5) }
    expect((await api().post(`${P}/alf/records/${id}/approve`).set(auth(sa)).send(body)).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/alf/records/${id}/approve`).set(auth(adm)).send(body)).status).toBe(200)
  })
})

describe('#10 daily CBR lock', () => {
  const groups = { opening: [400, 1500, 2400, null, null], dispensed: [50, 200, 300, null, null], purge: [0, 0, 0, null, null], replenishment: [200, 800, 1600, null, null], closing: [550, 2100, 3700, null, null] }
  it('days older than the lock window need a staff correction with a reason', async () => {
    const date = daysAgo(env.CBR_DAILY_LOCK_DAYS + 3)
    const r = await api().put(`${P}/cbr/daily/${s.ffm}/${date}`).set(auth(crm)).send({ groups })
    expect(r.status).toBe(409)
    expect(r.body.error.code).toBe('DAILY_LOCKED')
    const c = await api().put(`${P}/cbr/daily/${s.ffm}/${date}`).set(auth(crm)).send({ groups, correctionReason: 'Late upload approved by CRM head' })
    expect(c.status).toBe(200)
    expect(c.body.corrections).toHaveLength(1)
    expect(c.body.corrections[0].reason).toBe('Late upload approved by CRM head')
    expect((await api().put(`${P}/my/cbr/daily/${s.ffm}/${date}`).set(auth(fr)).send({ groups, correctionReason: 'franchise tries' })).status).toBeGreaterThanOrEqual(403)
  })
  it('the day of an approved CBR record is locked', async () => {
    const r = await api().put(`${P}/cbr/daily/${s.ffm}/${daysAgo(1)}`).set(auth(crm)).send({ groups })
    expect(r.body.error).toMatchObject({ code: 'DAILY_LOCKED', details: { reason: 'the CBR record of this day is approved' } })
  })
  it('the franchise cannot overwrite a staff-entered day', async () => {
    const date = daysAgo(0)
    await api().put(`${P}/cbr/daily/${s.ncr}/${date}`).set(auth(crm)).send({ groups }).expect(200)
    expect((await api().put(`${P}/my/cbr/daily/${s.ncr}/${date}`).set(auth(fr)).send({ groups })).body.error.code).toBe('STAFF_ENTRY')
  })
})

describe('#14 complaint AI suggestion follows the complaint visibility', () => {
  it("an Engineer cannot get the AI view of someone else's complaint", async () => {
    const other = (await Complaint.findOne({ $or: [{ owner: { $ne: 'EMP-014' } }, { owner: { $exists: false } }] }).lean())!
    expect((await api().get(`${P}/complaints/${other.complaintId}/ai`).set(auth(eng))).status).toBe(404)
    expect((await api().get(`${P}/complaints/${other.complaintId}`).set(auth(eng))).status).toBe(404)
    const own = await Complaint.findOne({ owner: 'EMP-014' }).lean()
    if (own) expect((await api().get(`${P}/complaints/${own.complaintId}/ai`).set(auth(eng))).status).toBe(200)
  })
})

describe('#15 masked account numbers are never written back', () => {
  it('employee onboarding PATCH merges the profile and keeps the stored account number', async () => {
    const e = (await OnboardingEmployee.findOne({ 'profile.accountNumber': { $exists: true } }).lean())!
    const real = (e.profile as Record<string, string>).accountNumber!
    const view = await api().get(`${P}/onboarding/employees/${e.onboardingId}`).set(auth(adm))
    expect(view.body.profile.accountNumber).not.toBe(real)
    const r = await api().patch(`${P}/onboarding/employees/${e.onboardingId}`).set(auth(adm)).send({ profile: { accountNumber: view.body.profile.accountNumber, bankName: 'Axis Bank' } })
    expect(r.status).toBe(200)
    const after = (await OnboardingEmployee.findOne({ onboardingId: e.onboardingId }).lean())!.profile as Record<string, string>
    expect(after).toMatchObject({ accountNumber: real, bankName: 'Axis Bank', ifscCode: (e.profile as Record<string, string>).ifscCode })
  })
  it('application PUT merges the form and ignores a masked account number', async () => {
    const c = await api().post(`${P}/onboarding/applications`).set(auth(adm)).send({ form: { franchiseName: 'Mask Test', accountNumber: '123456789012', city: 'Agra' } })
    const id = c.body.appId
    await api().put(`${P}/onboarding/applications/${id}`).set(auth(adm)).send({ form: { accountNumber: 'XXXXXXXX9012', state: 'Uttar Pradesh' } }).expect(200)
    expect((await OnboardingApplication.findOne({ appId: id }).lean())!.form).toMatchObject({ accountNumber: '123456789012', city: 'Agra', state: 'Uttar Pradesh' })
    await api().put(`${P}/onboarding/applications/${id}`).set(auth(adm)).send({ form: { accountNumber: '••••9012' } }).expect(200)
    await api().put(`${P}/onboarding/applications/${id}`).set(auth(adm)).send({ form: { accountNumber: '998877665544' } }).expect(200)
    expect((await OnboardingApplication.findOne({ appId: id }).lean())!.form.accountNumber).toBe('998877665544')
  })
})

describe('#16 soft deletes (reason, audit, rights)', () => {
  it('Legal Team soft-deletes cheque / PVC / other-document records', async () => {
    const cheque = (await LegalCheque.findOne({ deleted: false }).lean())!
    const pvc = (await LegalPvc.findOne({ deleted: false, status: { $nin: ['Active', 'Expired'] } }).lean())! // Active / Expired PVCs are locked
    const other = (await LegalOtherDoc.findOne({ deleted: false }).lean())!
    for (const [path, id] of [['cheques', cheque.chequeId], ['pvc', pvc.pvcId], ['other-docs', other.otherId]] as const) {
      expect((await api().delete(`${P}/legal/${path}/${id}`).set(auth(legal)).send({})).body.error.code).toBe('VALIDATION_ERROR')
      expect((await api().delete(`${P}/legal/${path}/${id}`).set(auth(mis)).send({ reason: 'not mine' })).status).toBe(403)
      const r = await api().delete(`${P}/legal/${path}/${id}`).set(auth(legal)).send({ reason: 'Duplicate entry' })
      expect(r.status).toBe(200)
      expect((await api().get(`${P}/legal/${path}/${id}`).set(auth(legal))).status).toBe(404)
      expect(await AuditLog.countDocuments({ ref: id, action: /deleted \(soft\)/ })).toBe(1)
    }
    expect((await LegalPvc.findOne({ pvcId: pvc.pvcId }).lean())!).toMatchObject({ deleted: true, deletedBy: 'USR-005', deleteReason: 'Duplicate entry' })
  })

  it('report schedules and sheet rows', async () => {
    const reportId = (await api().get(`${P}/reports`).set(auth(adm))).body.reports?.[0]?.id ?? (await api().get(`${P}/reports`).set(auth(adm))).body[0]?.id
    const sc = await api().post(`${P}/reports/schedules`).set(auth(adm)).send({ reportId, frequency: 'Daily', time: '09:00', recipients: ['ops@dexterindia.in'] })
    expect(sc.status).toBe(201)
    expect((await api().delete(`${P}/reports/schedules/${sc.body.scheduleId}`).set(auth(adm)).send({ reason: 'No longer needed' })).status).toBe(200)
    expect((await api().get(`${P}/reports/schedules`).set(auth(adm))).body.items.some((x: any) => x.scheduleId === sc.body.scheduleId)).toBe(false)
    const row = await api().post(`${P}/reports/sheets/bs`).set(auth(fin)).send({ data: { franchise: 'Delete me' } })
    expect(row.status).toBe(201)
    expect((await api().delete(`${P}/reports/sheets/bs/${row.body.rowId}`).set(auth(fin)).send({ reason: 'Entered twice' })).status).toBe(200)
    expect((await api().get(`${P}/reports/sheets/bs/${row.body.rowId}`).set(auth(fin))).status).toBe(404)
  })

  it('onboarding: only Draft applications / not-activated employees', async () => {
    const draft = await api().post(`${P}/onboarding/applications`).set(auth(adm)).send({ form: { franchiseName: 'Draft to delete' } })
    expect((await api().delete(`${P}/onboarding/applications/${draft.body.appId}`).set(auth(adm)).send({ reason: 'Applicant withdrew' })).status).toBe(200)
    expect((await api().get(`${P}/onboarding/applications/${draft.body.appId}`).set(auth(adm))).status).toBe(404)
    const live = (await OnboardingApplication.findOne({ status: { $ne: 'Draft' } }).lean())!
    expect((await api().delete(`${P}/onboarding/applications/${live.appId}`).set(auth(adm)).send({ reason: 'try' })).body.error.code).toBe('NOT_DRAFT')
    const active = (await OnboardingEmployee.findOne({ status: { $ne: 'Pending' } }).lean())!
    expect((await api().delete(`${P}/onboarding/employees/${active.onboardingId}`).set(auth(adm)).send({ reason: 'try' })).body.error.code).toBe('NOT_DRAFT')
    const pending = await OnboardingEmployee.findOne({ status: 'Pending', employeeId: { $exists: false } }).lean()
    if (pending) {
      expect((await api().delete(`${P}/onboarding/employees/${pending.onboardingId}`).set(auth(adm)).send({ reason: 'Offer declined' })).status).toBe(200)
      expect((await api().get(`${P}/onboarding/employees/${pending.onboardingId}`).set(auth(adm))).status).toBe(404)
    }
  })
})

describe('#17 / #18 / #19 franchise legal registers, people picker, response fields', () => {
  it('Franchisee reads only its own cheque / PVC / other-document records; staff use the staff routes', async () => {
    await LegalCheque.updateOne({ deleted: false }, { frId: FR })
    for (const path of ['cheques', 'pvc', 'other-docs']) {
      const r = await api().get(`${P}/my/legal/${path}`).set(auth(fr))
      expect(r.status).toBe(200)
      expect(r.body.items.every((x: any) => x.frId === FR && !x.deleted)).toBe(true)
    }
    const mine = (await api().get(`${P}/my/legal/cheques`).set(auth(fr))).body.items
    expect(mine.length).toBeGreaterThan(0)
    expect((await api().get(`${P}/my/legal/cheques/${mine[0].chequeId}`).set(auth(fr))).status).toBe(200)
    const foreign = await LegalCheque.findOne({ frId: { $ne: FR }, deleted: false }).lean()
    if (foreign) expect((await api().get(`${P}/my/legal/cheques/${foreign.chequeId}`).set(auth(fr))).status).toBe(404)
    expect((await api().get(`${P}/my/legal/cheques`).set(auth(legal))).status).toBe(403)
  })

  it('people picker: any staff role, Active employees, minimal fields', async () => {
    const r = await api().get(`${P}/employees/picker`).set(auth(eng))
    expect(r.status).toBe(200)
    expect(r.body.items.length).toBeGreaterThan(0)
    for (const e of r.body.items) {
      expect(Object.keys(e).sort()).toEqual(['department', 'designation', 'employeeId', 'name', 'status'])
      expect(e.status).toBe('Active')
    }
    expect((await api().get(`${P}/employees/picker`).query({ q: 'Meera' }).set(auth(eng))).body.items[0].employeeId).toBe('EMP-002')
    expect((await api().get(`${P}/employees/picker`).set(auth(fr))).status).toBe(403)
  })

  it('projects createdAt / createdBy, legal site contact, broadcast read / ack %, expense summary filters', async () => {
    const pr = await api().get(`${P}/projects`).query({ limit: 2 }).set(auth(adm))
    expect(pr.body.items[0]).toHaveProperty('createdAt')
    expect(pr.body.items[0].createdBy).toBeTruthy()
    const site = (await Site.findOne().lean())!
    const ls = await api().get(`${P}/legal/sites/${site.siteId}`).set(auth(legal))
    expect(ls.body.site.contact).toHaveProperty('phone')
    expect(ls.body.site.contact).toHaveProperty('email')
    const br = await api().get(`${P}/broadcasts`).set(auth(adm))
    if (br.body.items.length) expect(br.body.items[0]).toMatchObject({ readPct: expect.any(Number), ackPct: expect.any(Number) })
    const ex = await api().get(`${P}/hrms/expenses/summary`).query({ from: '2026-01-01', to: '2026-12-31', department: 'Operations' }).set(auth(adm))
    expect(ex.status).toBe(200)
    expect(ex.body.filters).toEqual({ from: '2026-01-01', to: '2026-12-31', department: 'Operations' })
    expect((await api().get(`${P}/hrms/expenses/summary`).query({ from: 'yesterday' }).set(auth(adm))).status).toBe(400)
  })
})

describe('#20 plan re-activation keeps the gap', () => {
  it('months between deactivation and re-activation do not resolve to the re-activated plan', async () => {
    const inactive = (await PayoutPlan.findOne({ code: 'PLN000658' }).lean())!
    const base = `${P}/payout/plans/PLN000658/v/${inactive.version}`
    await api().post(`${base}/reactivate`).set(auth(fin)).send({ reason: 'Legacy sites back on the standard plan' }).expect(200)
    await api().post(`${base}/reactivate/approve`).set(auth(adm)).send({ note: 'OK' }).expect(200)
    const p = (await PayoutPlan.findOne({ code: 'PLN000658' }).lean())!
    const periods = periodsOf(p)
    expect(periods).toHaveLength(2)
    expect(periods[0]).toEqual({ from: inactive.effectiveFrom, to: inactive.effectiveTo })
    expect(periods[1]!.to).toBeNull()
    expect(periods[1]!.from > inactive.effectiveTo!).toBe(true)
    // a month inside the gap (after the old end, before the re-activation)
    const gapMonth = '2026-06'
    expect(gapMonth > inactive.effectiveTo!.slice(0, 7) && `${gapMonth}-31` < periods[1]!.from).toBe(true)
    const r = await resolvePlan('ZZZ00000', gapMonth)
    expect(r.plan?.code).not.toBe('PLN000658')
    const now = await resolvePlan('ZZZ00000', periods[1]!.from.slice(0, 7))
    expect(now.plan?.code).toBe('PLN000658') // longest-standing plan again once re-activated
  })
})
