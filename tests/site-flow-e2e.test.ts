// Site flow (08.12.2026) + UAT 08.12 lifecycle (LOI gate, tasks, first txn → Apna App, handover). One franchise application walked through every module. After each module's own approval the
// Site Master step it owns completes by itself (sites/flow.ts) — nobody ticks a step in Site Master.
import { beforeAll, describe, expect, it } from 'vitest'
import { StoredFile } from '../src/modules/files/model.js'
import { KycCase, OnboardingApplication } from '../src/modules/onboarding/model.js'
import { BizProject, SiteInstallation } from '../src/modules/projects/model.js'
import { Task } from '../src/modules/workflow/model.js'
import { Site, projectStatusOf } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { UNIT_STEP1 } from './onboarding.fixtures.js'

useSeededDb()

let admin: string, sub: string, ph: string, legal: string, fin: string, mis: string
beforeAll(async () => {
  ;[admin, sub, ph, legal, fin, mis] = (await Promise.all([EMAIL.admin, EMAIL.subAdmin, EMAIL.projectHead, EMAIL.legal, EMAIL.finance, EMAIL.mis].map(async (e) => (await login(e)).token))) as [string, string, string, string, string, string]
  await StoredFile.create({ fileId: 'FILE-FLOW-0001', originalName: 'proof.pdf', mimeType: 'application/pdf', size: 10, sha256: 'x', storageKey: 'k', provider: 'local', uploadedBy: 'USR-005', uploadedByName: 'Priya Nair' })
})

const SITE = 'SIT-FLW-01'
const ATM = 'FLW00001'
const FORM = {
  ...UNIT_STEP1,
  siteName: 'Flow Cash Point', state: 'Uttar Pradesh', city: 'Bareilly', district: 'Bareilly', franchiseName: 'Flow Cash Point', siteNumber: 'SITE-UP-BRL-01',
  contactNumber: '9876500021', email: 'flow.cash@example.com', pinCode: '243001', panNumber: 'ABCDE1234F', dob: '1985-04-12', aadhaar: '123456789012', applicantName: 'Ravi Kumar',
  documents: [{ file: { name: 'ppt.pdf', size: 1000 } }, { file: { name: 'pan.pdf', size: 1000 } }],
}
const site = async () => (await Site.findOne({ siteId: SITE }).lean())!
const step = async (k: string) => (await site()).steps[k]?.status

describe('site flow: every module completes its own Site Master step', () => {
  let frId = ''
  let installId = ''
  let appId = ''

  it('1–2 · registration → admin approval → site created, installation LOCKED until the LOI is verified → KYC → final approval', async () => {
    const c = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ form: FORM, submit: true })
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    appId = c.body.appId
    await api().post(`${P}/onboarding/applications/${appId}/status`).set(auth(ph)).send({ status: 'KYC pending' }).expect(200)
    const st = await api().post(`${P}/onboarding/applications/${appId}/start-installation`).set(auth(sub)).send({ siteId: SITE, atmId: ATM, executive: 'Arjun Sethi', crmExecutive: 'Kiran Rao', targetDate: '2027-01-31' })
    expect(st.status, JSON.stringify(st.body)).toBe(200)
    frId = st.body.network.frId
    // UAT 08.12 LOI gate: the site exists, the installation does not open yet
    expect(st.body.network.installation.installId).toBeUndefined()
    expect(st.body.network.installation.pending.executive).toBe('Arjun Sethi')
    expect(await SiteInstallation.exists({ siteId: SITE })).toBeNull()
    expect(await step('projectMapping')).not.toBe('Completed')
    // §4: site-wise department tasks opened at onboarding (no duplicates on a re-run)
    const tasks = await Task.find({ refId: new RegExp(`^${SITE}/lifecycle/`) }).lean()
    expect(tasks.map((t) => t.refId.split('/').pop()).sort()).toEqual(['affidavit', 'agreement', 'cashRegister', 'clf', 'loi', 'payout', 'settlement', 'siteDocs'])
    // direct starts are refused while the LOI is not verified
    const direct = await api().post(`${P}/installations`).set(auth(admin)).send({ site: SITE, executive: 'Arjun Sethi', crmExecutive: 'Kiran Rao', targetDate: '2027-01-31' })
    expect(direct.status, JSON.stringify(direct.body)).toBe(409)
    expect(direct.body.error.code).toBe('LOI_NOT_VERIFIED')
    const tis = await api().put(`${P}/sites/${SITE}/tis`).set(auth(admin)).send({ createdBy: 'Engineer', responsible: 'Ajay Chauhan', createdOn: '2026-12-08', photos: 0, verification: 'Pending' })
    expect(tis.status).toBe(409)
    expect(tis.body.error.code).toBe('LOI_NOT_VERIFIED')
    // KYC runs in parallel: approved by Legal → the site's Legal › KYC track completes
    const caseId = (await OnboardingApplication.findOne({ appId }).lean())!.kycCaseId!
    for (const type of ['PAN Card', 'Aadhaar', 'Rent Agreement', 'EB Bill']) await api().post(`${P}/onboarding/kyc/${caseId}/documents`).set(auth(sub)).send({ type, name: `${type}.pdf` }).expect(200)
    await api().post(`${P}/onboarding/kyc/${caseId}/verify`).set(auth(legal)).expect(200)
    for (const type of ['Aadhaar', 'Rent Agreement', 'EB Bill']) await api().post(`${P}/onboarding/kyc/${caseId}/document-review`).set(auth(legal)).send({ type, status: 'Verified' }).expect(200)
    expect((await api().post(`${P}/onboarding/kyc/${caseId}/decision`).set(auth(legal)).send({ approve: true })).body.status).toBe('Approved')
    expect((await KycCase.findOne({ caseId }).lean())!.franchiseId).toBe(frId)
    expect((await site()).legal.KYC.final).toBe('Complete')
    await api().post(`${P}/onboarding/applications/${appId}/decision`).set(auth(ph)).send({ decision: 'Approved' }).expect(200)
    expect(await step('onboarding')).toBe('Completed')
    const row = (await api().get(`${P}/sites/lifecycle?siteId=${SITE}`).set(auth(admin))).body.items[0]
    expect(row).toMatchObject({ status: 'Mapping Pending', loi: 'Pending', project: 'Locked' })
  })

  it('LOI verified in Legal → the installation opens by itself (Project Mapping) and the LOI task closes', async () => {
    await api().patch(`${P}/sites/${SITE}/legal/LOI`).set(auth(legal)).send({ upload: 'Uploaded', fileId: 'FILE-FLOW-0001' }).expect(200)
    expect(await SiteInstallation.exists({ siteId: SITE })).toBeNull() // uploaded, not verified
    await api().patch(`${P}/sites/${SITE}/legal/LOI`).set(auth(admin)).send({ verification: 'Verified', final: 'Complete' }).expect(200)
    const app = (await OnboardingApplication.findOne({ appId }).lean())!
    installId = app.network!.installation!.installId!
    expect(installId).toMatch(/^INS-/)
    expect((await SiteInstallation.findOne({ installId }).lean())!.executive).toBeTruthy()
    expect(await step('projectMapping')).toBe('Completed')
    expect((await Task.findOne({ refId: `${SITE}/lifecycle/loi` }).lean())!.status).toBe('Completed')
    const chk = (await api().get(`${P}/sites/${SITE}/steps-check`).set(auth(admin))).body
    expect(chk.lifecycle).toMatchObject({ loi: 'Done', loiStage: 'LOI Verified', status: 'In-Pipeline', project: 'In Progress' })
  })

  // client 09.12.2026: no verify / verified by / SFR on the TIS — it is closed by its close date once the model is chosen
  // and every applicable work is Completed or N/A (Fabrication was dropped from the works; older clients may still send it).
  it('3 · itemised TIS works (model Back Room) → TIS closed → TIS Creation', async () => {
    const base = { createdBy: 'Engineer', responsible: 'Ajay Chauhan', createdOn: '2026-12-08', photos: 4, model: 'Back Room' as const }
    const works = Object.fromEntries(['backRoom', 'stand', 'frontDoor', 'civil', 'paint', 'electrical'].map((k) => [k, { status: 'Completed' }]))
    await api().put(`${P}/sites/${SITE}/tis`).set(auth(admin)).send({ ...base, works: { ...works, fabrication: { status: 'Completed' }, paint: { status: 'In Progress' } } }).expect(200)
    expect(await step('tis')).toBe('In Progress')
    expect((await site()).tis?.works).not.toHaveProperty('fabrication')
    const noModel = await api().put(`${P}/sites/${SITE}/tis`).set(auth(admin)).send({ ...base, model: undefined, closedOn: '2026-12-08', works })
    expect(noModel.body.error?.code).toBe('TIS_MODEL_MISSING')
    const open = await api().put(`${P}/sites/${SITE}/tis`).set(auth(admin)).send({ ...base, closedOn: '2026-12-08', works: { ...works, paint: { status: 'In Progress' } } })
    expect(open.body.error?.code).toBe('TIS_WORKS_OPEN')
    const early = await api().put(`${P}/sites/${SITE}/tis`).set(auth(admin)).send({ ...base, closedOn: '2026-12-01', works })
    expect(early.body.error?.code).toBe('TIS_CLOSE_DATE')
    // cabinet is not applicable for the Back Room model, so it is not required
    await api().put(`${P}/sites/${SITE}/tis`).set(auth(admin)).send({ ...base, closedOn: '2026-12-08', works }).expect(200)
    expect((await site()).tis).toMatchObject({ closedOn: '2026-12-08', verification: 'Verified' })
    expect(await step('tis')).toBe('Completed')
    // §7.3 asset vendor + delivery date on the equipment checklist
    const ups = await api().patch(`${P}/installations/${installId}/entries/equipment/ups`).set(auth(sub)).send({ status: 'Delivered', vendor: 'Hitachi Payments', deliveryDate: '2026-12-09' })
    expect(ups.status, JSON.stringify(ups.body)).toBe(200)
    expect((await SiteInstallation.findOne({ installId }).lean())!.equipment.ups).toMatchObject({ vendor: 'Hitachi Payments', deliveryDate: '2026-12-09' })
  })

  it('9 · engineer assigned → Engineer Mapping', async () => {
    await api().put(`${P}/sites/${SITE}/engineer`).set(auth(admin)).send({ engineerId: 'EMP-020', name: 'Ajay Chauhan', mobile: '9876500031', type: 'FLM' }).expect(200)
    expect(await step('engineerMapping')).toBe('Completed')
  })

  it('7 · Account Mapping needs the WLA account approved AND the payout account mapped', async () => {
    // client 09.12.2026: no separate Master Data approval — the WLA account is in force as soon as it is mapped
    const acc = await api().put(`${P}/sites/${SITE}/account`).set(auth(fin)).send({ type: 'WLA', bank: 'HDFC Bank', holder: 'Flow Cash Point', accountNo: '123456789012', ifsc: 'HDFC0001234', branch: 'Civil Lines' })
    expect(acc.status, JSON.stringify(acc.body)).toBe(200)
    expect((await site()).account).toMatchObject({ approval: 'Approved', settlement: 'Active' })
    expect(await step('accountMapping')).toBe('In Progress') // WLA alone is not enough
    const req = await api().put(`${P}/sites/${SITE}/payout`).set(auth(fin)).send({ bank: 'Axis Bank', accountNo: '917020011112222', ifsc: 'UTIB0000123' })
    expect([200, 202], JSON.stringify(req.body)).toContain(req.status) // 202: change request waiting for a checker
    if ((await site()).payout?.status !== 'Mapped') await api().post(`${P}/sites/${SITE}/payout/decision`).set(auth(admin)).send({ decision: 'Approved' }).expect(200)
    expect((await site()).payout?.status).toBe('Mapped')
    expect(await step('accountMapping')).toBe('Completed')
  })

  it('6 · Finance › Security deposit approved (plan amount received) → SD Mapping', async () => {
    const { financeModel } = await import('../src/modules/finance/engine.js')
    // the Finance registers read the site's WLA settlement mapping (Finance › Accounts)
    await financeModel<any>('settlement-mappings').collection.insertOne({ recordId: 'SAM-FLOW-0001', siteId: SITE, atmId: ATM, frId, status: 'Approved', version: 1, data: { mappingType: 'WLA', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', nameAsPerBank: 'Flow Cash Point', effectiveDate: '2026-12-01' }, trail: [], createdAt: new Date(), updatedAt: new Date() })
    const body = { atmId: ATM, paymentType: 'NEFT', paymentDate: '2026-12-08', txnNumber: 'SDFLOW0001', amount: 5000000, requiredSd: 5000000, depositCategory: 'Security Deposit', frBankName: 'HDFC Bank', accountHolder: 'Ravi Kumar', frAccount: '123456789012', frIfsc: 'HDFC0001234', attachmentFileId: 'FILE-FLOW-0001', submit: true }
    const sd = await api().post(`${P}/finance/security-deposits`).set(auth(mis)).send(body)
    expect(sd.status, JSON.stringify(sd.body)).toBe(201)
    expect(await step('sdMapping')).not.toBe('Completed')
    await api().post(`${P}/finance/security-deposits/${sd.body.recordId}/verify`).set(auth(fin)).send({}).expect(200)
    await api().post(`${P}/finance/security-deposits/${sd.body.recordId}/approve`).set(auth(admin)).send({}).expect(200)
    expect(await step('sdMapping')).toBe('Completed')
  })

  // client 09.12.2026: the whole Documentation stage is view-only on the installation (GST too: Onboarding › GST)
  it('stage 5 items linked to Legal / Finance / Apna App / Onboarding cannot be marked Complete by hand', async () => {
    for (const d of ['loi', 'gst']) {
      const r = await api().patch(`${P}/installations/${installId}/entries/documentation/${d}`).set(auth(sub)).send({ status: 'Complete' })
      expect(r.status).toBe(400)
      expect(r.body.error.code).toBe('DOCS_READ_ONLY')
    }
  })

  it('8 · Legal: Affidavit / Agreement + PVC + CLF (Apna App comes after the first transaction)', async () => {
    for (const doc of ['Affidavit', 'Agreement']) {
      await api().patch(`${P}/sites/${SITE}/legal/${doc}`).set(auth(legal)).send({ upload: 'Uploaded', fileId: 'FILE-FLOW-0001' }).expect(200)
      await api().patch(`${P}/sites/${SITE}/legal/${doc}`).set(auth(admin)).send({ verification: 'Verified', final: 'Complete' }).expect(200)
    }
    const rec = await api().get(`${P}/installations/${installId}`).set(auth(sub))
    expect(rec.body.documentation?.loi?.linked ?? rec.body.record?.documentation?.loi?.linked).toBe('Legal')
    const pvc = await api().post(`${P}/legal/pvc`).set(auth(legal)).send({ siteId: SITE, pvcDate: '2026-12-01', expiryDate: '2027-11-30', status: 'Active' })
    expect(pvc.status, JSON.stringify(pvc.body)).toBe(201)
    expect((await site()).legal.PVC.final).toBe('Complete')
    expect((await Task.findOne({ refId: `${SITE}/lifecycle/siteDocs` }).lean())!.status).toBe('Completed')
    // §12 cash loading register waits for the CLF to be transferred
    expect((await api().post(`${P}/sites/${SITE}/cash-register`).set(auth(admin)).send({})).body.error?.code).toBe('CLF_NOT_TRANSFERRED')
    const clf = await api().post(`${P}/finance/clf`).set(auth(mis)).send({ atmId: ATM, clfStatus: '1st', clfAmount: 500000, paymentType: 'NEFT', paymentDate: '2026-12-08', settlementBank: 'Axis Indent', utr: 'CLFFLOW00001' })
    expect(clf.status, JSON.stringify(clf.body)).toBe(201)
    await api().post(`${P}/finance/clf/${clf.body.recordId}/submit`).set(auth(mis)).expect(200)
    await api().post(`${P}/finance/clf/${clf.body.recordId}/verify`).set(auth(fin)).send({}).expect(200)
    await api().post(`${P}/finance/clf/${clf.body.recordId}/approve`).set(auth(admin)).send({}).expect(200)
    expect(await step('legal')).toBe('In Progress') // Apna App still missing
    const cr = await api().post(`${P}/sites/${SITE}/cash-register`).set(auth(admin)).send({ remark: 'Mapped for daily loading' })
    expect(cr.status, JSON.stringify(cr.body)).toBe(200)
    const chk = (await api().get(`${P}/sites/${SITE}/steps-check`).set(auth(admin))).body
    expect(chk.lifecycle.clfStage).toBe('Cash Loading Register Mapped')
    expect((await Task.findOne({ refId: `${SITE}/lifecycle/cashRegister` }).lean())!.status).toBe('Completed')
  })

  it('§7.5–7.6 · installation approved + first txn slip verified → Apna App task + handover alert; Apna registered → Project Completed', async () => {
    await SiteInstallation.updateOne({ installId }, { $set: { status: 'Approved', locked: true, 'activation.cashLive': 'Live', 'activation.techLive': 'Live', 'activation.crmReview': 'Verified' } })
    const re = await api().post(`${P}/sites/${SITE}/recompute-steps`).set(auth(admin))
    expect(re.status, JSON.stringify(re.body)).toBe(200)
    expect(re.body.changed).toEqual(expect.arrayContaining(['siteSetup → Completed', 'assetsDelivery → Completed', 'firstTxn → Completed', 'Apna App registration task opened', 'operations handover alert']))
    expect(await step('final')).not.toBe('Completed') // Apna App not registered yet
    expect((await Task.findOne({ refId: `${SITE}/lifecycle/apnaApp` }).lean())!.status).toBe('Pending')
    expect((await site()).handover?.status).toBe('Pending')
    expect(await Task.countDocuments({ refId: `${SITE}/lifecycle/handover`, status: 'Pending' })).toBe(1)

    const apna = await api().post(`${P}/apna-app`).set(auth(admin)).send({ sn: '901', siteLoiNumber: SITE, atmId: ATM, location: 'Civil Lines, Bareilly', franchiseName: 'Flow Cash Point', franchiseContact: '9876500021', franchiseEmail: 'flow.cash@example.com', masterFranchise: 'Dexter India', masterContact: '9876500022', masterEmail: 'mf@example.com', userId: 'APNA_FLW00001', password: 'Secret@123', sharedStatus: 'Shared' })
    expect(apna.status, JSON.stringify(apna.body)).toBe(201)
    expect((await Task.findOne({ refId: `${SITE}/lifecycle/apnaApp` }).lean())!.status).toBe('Completed')
    const s = await site()
    expect(Object.fromEntries(Object.entries(s.steps).map(([k, v]) => [k, v.status]))).toEqual({
      onboarding: 'Completed', projectMapping: 'Completed', tis: 'Completed', siteSetup: 'Completed', assetsDelivery: 'Completed', sdMapping: 'Completed',
      accountMapping: 'Completed', legal: 'Completed', engineerMapping: 'Completed', firstTxn: 'Completed', final: 'Completed',
    })
    expect(projectStatusOf(s)).toBe('Completed')
    expect(s.operational).toBe(true)
    const chk = await api().get(`${P}/sites/${SITE}/steps-check`).set(auth(admin))
    expect(chk.body.items).toHaveLength(11)
    expect(chk.body.items.every((x: { status: string }) => x.status === 'Completed')).toBe(true)
    expect(chk.body.lifecycle.status).toBe('Completed')
    expect((await api().post(`${P}/sites/${SITE}/recompute-steps`).set(auth(admin))).body.changed).toEqual([])
    // Site Master list shows the overall status only
    const list = await api().get(`${P}/sites?q=${SITE}`).set(auth(admin))
    expect(list.body.items.find((x: { siteId: string }) => x.siteId === SITE).lifecycleStatus).toBe('Completed')
  })

  it('§15–16 · operations handover: assign executive → takeover checklist → handed over, project Closed, project tasks closed', async () => {
    await api().post(`${P}/sites/${SITE}/handover/assign`).set(auth(admin)).send({ employeeId: 'EMP-030', name: 'Vikas Ops' }).expect(200)
    expect((await Task.findOne({ refId: `${SITE}/lifecycle/handover` }).lean())!.assignedTo).toBe('EMP-030')
    const partial = await api().post(`${P}/sites/${SITE}/handover/takeover`).set(auth(admin)).send({ checklist: { siteDetails: true } })
    expect(partial.status).toBe(400)
    expect(partial.body.error.code).toBe('TAKEOVER_CHECKS')
    const checklist = { siteDetails: true, projectCompletion: true, firstTxn: true, clfLimit: true, cashRegister: true, documentsAccounts: true }
    const ok = await api().post(`${P}/sites/${SITE}/handover/takeover`).set(auth(admin)).send({ checklist, remark: 'All verified on site' })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    const s = await site()
    expect(s.handover).toMatchObject({ status: 'Completed', operationsExecutive: 'Vikas Ops' })
    expect((await BizProject.findOne({ siteId: SITE }).lean())!.closure?.status).toBe('Closed')
    expect(await Task.countDocuments({ siteId: SITE, module: { $in: ['Projects', 'Site Installation'] }, status: { $in: ['Pending', 'In Progress', 'Overdue'] } })).toBe(0)
    expect((await Task.findOne({ refId: `${SITE}/lifecycle/handover` }).lean())!.status).toBe('Completed')
    const row = (await api().get(`${P}/sites/lifecycle?siteId=${SITE}`).set(auth(admin))).body.items[0]
    expect(row).toMatchObject({ status: 'Handed over to Operations', loi: 'Done', project: 'Done', legal: 'Done', settlement: 'Done', payout: 'Done', clf: 'Done', firstTxn: 'Done', handover: 'Done', operationsExecutive: 'Vikas Ops' })
    expect(row.tasks.open).toBe(0)
  })

  it('a step is never lowered by the re-check, and On Hold stays on hold', async () => {
    await Site.updateOne({ siteId: SITE }, { $set: { 'steps.tis.status': 'On Hold', 'tis.verification': 'Pending' } })
    expect((await api().post(`${P}/sites/${SITE}/recompute-steps`).set(auth(admin))).body.changed).toEqual([])
    expect(await step('tis')).toBe('On Hold')
    const all = await api().post(`${P}/sites/recompute-steps`).set(auth(admin))
    expect(all.status).toBe(200)
    expect(all.body.sites).toBeGreaterThan(1)
  })
})
