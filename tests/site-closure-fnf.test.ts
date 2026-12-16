// Site Closure & FNF Settlement (client spec "Final Draft for Web CRM – 14.11.2026"):
// initiate → cheques fetched from Cheque Records → return creates ONE linked outward dak → dak status syncs the cheque
// record + closure → FNF calc (SD − outstanding − deductions) → payment → maker-checker Final Approval → site Closed;
// one-page history.
import { beforeAll, describe, expect, it } from 'vitest'
import { AlfRecord } from '../src/modules/alf/model.js'
import { financeModel } from '../src/modules/finance/engine.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { LegalCheque } from '../src/modules/legal/model.js'
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { uploadPdf } from './operations-a.fixtures.js'

useSeededDb()

const FR = 'FR-UP-00305'
let t: Record<'ph' | 'ops' | 'fin' | 'admin' | 'sa' | 'eng', string>
let siteId = ''
let atmId = ''
let site2 = ''
beforeAll(async () => {
  const [ph, ops, fin, admin, sa, eng] = await Promise.all([login(EMAIL.projectHead), login(EMAIL.ops), login(EMAIL.finance), login(EMAIL.admin), login(EMAIL.superAdmin), login(EMAIL.engineer)])
  t = { ph: ph.token, ops: ops.token, fin: fin.token, admin: admin.token, sa: sa.token, eng: eng.token }
  const sites = await Site.find({ frId: FR }).sort('siteId').limit(2).lean()
  siteId = sites[0]!.siteId
  atmId = sites[0]!.atmId
  site2 = sites[1]?.siteId ?? (await Site.findOne({ frId: { $ne: FR } }).sort('-siteId').lean())!.siteId
  await Franchise.updateOne({ frId: FR }, { $set: { registeredAddress: '12 Hazratganj', pin: '226001', contactMobile: '8126817131', city: 'Lucknow', state: 'Uttar Pradesh' } })
  // existing Cheque Record for the site (2 security cheques) — test DB only
  await LegalCheque.deleteMany({ siteId })
  await LegalCheque.create({
    chequeId: 'CHQ-T-0001', siteId, atmId, frId: FR, franchiseeName: 'Awadh Banking Point', type: 'FR', frPod: 'POD-1', frPodDate: '2026-06-01', acknowledgement: 'Received', deleted: false, createdBy: 'USR-005',
    chequeEntries: [
      { sn: 1, bankName: 'HDFC Bank', accountNumber: '50100012345678', chequeNumber: '100001', allottedTo: 'Dexter', amount: 0 },
      { sn: 2, bankName: 'HDFC Bank', accountNumber: '50100012345678', chequeNumber: '100002', allottedTo: 'Hitachi', amount: 0 },
    ],
  })
  // approved SD ₹50,000 and an approved ALF with ₹2,000 still outstanding
  await financeModel<any>('security-deposits').deleteMany({ siteId })
  await financeModel<any>('security-deposits').collection.insertOne({ recordId: 'SD-T-0001', siteId, atmId, frId: FR, status: 'Approved', version: 1, data: { amount: 5_000_000, sdStatus: 'Verified' }, trail: [], createdAt: new Date(), updatedAt: new Date() })
  await AlfRecord.deleteMany({ siteId })
  await AlfRecord.collection.insertOne({ alfId: 'ALF-T-0001', siteId, atmId, frId: FR, status: 'Approved', approvedAmountPaise: 300_000, recoveries: [{ recoveryId: 'R1', date: '2026-11-01', amountPaise: 100_000, mode: 'Recovery', remarks: '', by: 'x', byName: 'x', at: new Date() }] })
})

describe('Site Closure & FNF', () => {
  let closureId = ''
  let dakId = ''

  it('rights: engineer cannot initiate; site lookup gives site + franchise + cheques + SD', async () => {
    expect((await api().post(`${P}/site-closures`).set(auth(t.eng)).send({ ref: atmId, reason: 'Agreement termination', closureDate: '2026-12-10' })).status).toBe(403)
    const look = await api().get(`${P}/site-closures/site-lookup`).query({ ref: atmId }).set(auth(t.ph))
    expect(look.status).toBe(200)
    expect(look.body.site.siteId).toBe(siteId)
    expect(look.body.franchise.frId).toBe(FR)
    expect(look.body.chequesOnRecord).toBe(2)
    expect(look.body.sd.netPaise).toBe(5_000_000)
  })

  it('initiate: Under Closure on the closure and the Site Master lifecycle; one closure per site', async () => {
    const bad = await api().post(`${P}/site-closures`).set(auth(t.ph)).send({ ref: atmId, reason: 'Other', closureDate: '2026-12-10' })
    expect(bad.body.error.code).toBe('REASON_REQUIRED')
    const r = await api().post(`${P}/site-closures`).set(auth(t.ph)).send({ ref: atmId, reason: 'Agreement termination', closureDate: '2026-12-10', remarks: 'FR exit' })
    expect(r.status).toBe(201)
    closureId = r.body.closureId
    expect(r.body.status).toBe('Under Closure')
    expect(r.body.checklist).toHaveLength(6)
    expect((await api().post(`${P}/site-closures`).set(auth(t.ph)).send({ ref: siteId, reason: 'Agreement termination', closureDate: '2026-12-10' })).body.error.code).toBe('CLOSURE_EXISTS')
    const list = await api().get(`${P}/sites`).query({ q: siteId }).set(auth(t.admin))
    expect(list.body.items.find((s: { siteId: string }) => s.siteId === siteId).lifecycleStatus).toBe('Under Closure')
    const tab1 = await api().get(`${P}/site-closures`).query({ tab: 'under', q: atmId }).set(auth(t.fin))
    expect(tab1.body.items.map((c: { closureId: string }) => c.closureId)).toContain(closureId)
  })

  it('tab 2: cheques fetched from Cheque Records; return creates ONE linked outward dak in Postal', async () => {
    const ch = await api().get(`${P}/site-closures/${closureId}/cheques`).set(auth(t.ph))
    expect(ch.status).toBe(200)
    const mine = ch.body.items.filter((x: { chequeRecordId: string }) => x.chequeRecordId === 'CHQ-T-0001')
    expect(mine).toHaveLength(2)
    expect(mine.every((x: { returnable: boolean; returnStatus: string }) => x.returnable && x.returnStatus === 'Held')).toBe(true)

    // finance has no Franchise Edit → cannot dispatch
    expect((await api().post(`${P}/site-closures/${closureId}/return-cheques`).set(auth(t.fin)).send({ cheques: [{ chequeRecordId: 'CHQ-T-0001', sn: 1 }], dispatchDate: '2026-12-12', courierCompany: 'DTDC', awb: 'D1' })).status).toBe(403)
    const r = await api().post(`${P}/site-closures/${closureId}/return-cheques`).set(auth(t.ph)).send({
      cheques: [{ chequeRecordId: 'CHQ-T-0001', sn: 1 }, { chequeRecordId: 'CHQ-T-0001', sn: 2 }], dispatchDate: '2026-12-12', courierCompany: 'DTDC', awb: 'DTDC-CLS-1', handledBy: 'Manoj Kumar',
    })
    expect(r.status).toBe(201)
    dakId = r.body.dak.dakId
    expect(r.body.dak.chequeEnclosed).toBe(true)
    expect(r.body.dak.cheques.map((c: { chequeNo: string }) => c.chequeNo)).toEqual(['100001', '100002'])
    expect(r.body.dak.recipientName).toBe(r.body.closure.franchiseName)
    expect(r.body.dak.document.particulars).toContain('Cheque return – site closure')
    expect(r.body.dak.mapping.siteId).toBe(siteId)
    expect(r.body.closure.chequeReturns).toHaveLength(2)
    expect(r.body.closure.chequeReturns[0]).toMatchObject({ dakId, awb: 'DTDC-CLS-1', status: 'Return Dispatched', sentBy: 'Manoj Kumar', sentByCode: 'EMP-013' })
    // the dak lives in the Postal module (one linked transaction, no second entry system)
    const dak = await api().get(`${P}/courier/outward/${dakId}`).set(auth(t.ops))
    expect(dak.status).toBe(200)
    expect(dak.body.awb).toBe('DTDC-CLS-1')
    // original cheque record carries the dispatch id + tracking no.
    const rec = await LegalCheque.findOne({ chequeId: 'CHQ-T-0001' }).lean()
    expect(rec!.chequeEntries.map((e) => e.return?.status)).toEqual(['Return Dispatched', 'Return Dispatched'])
    expect(rec!.chequeEntries[0]!.return).toMatchObject({ dakId, awb: 'DTDC-CLS-1', closureId })
    // cannot be returned twice
    expect((await api().post(`${P}/site-closures/${closureId}/return-cheques`).set(auth(t.ph)).send({ cheques: [{ chequeRecordId: 'CHQ-T-0001', sn: 1 }], dispatchDate: '2026-12-12', courierCompany: 'DTDC', awb: 'D2' })).body.error.code).toBe('ALREADY_RETURNED')
  })

  it('postal status update syncs the cheque record and the closure automatically', async () => {
    const tr = await api().post(`${P}/courier/outward/${dakId}/delivery`).set(auth(t.ops)).send({ status: 'In Transit' })
    expect(tr.status).toBe(200)
    let c = await api().get(`${P}/site-closures/${closureId}`).set(auth(t.ph))
    expect(c.body.chequeReturns.every((r: { status: string }) => r.status === 'In Transit')).toBe(true)
    expect(c.body.status).toBe('Under Closure')

    const pod = await uploadPdf(t.ops, 'pod.pdf')
    const del = await api().post(`${P}/courier/outward/${dakId}/delivery`).set(auth(t.ops)).send({ status: 'Delivered', podFileId: pod, deliveredOn: '2026-12-14' })
    expect(del.status).toBe(200)
    c = await api().get(`${P}/site-closures/${closureId}`).set(auth(t.ph))
    expect(c.body.chequeReturns.every((r: { status: string; deliveredOn: string }) => r.status === 'Returned to FR' && r.deliveredOn === '2026-12-14')).toBe(true)
    expect(c.body.status).toBe('Cheques Returned')
    expect(c.body.checklist.find((i: { key: string }) => i.key === 'chequesReturned').done).toBe(true)
    const rec = await LegalCheque.findOne({ chequeId: 'CHQ-T-0001' }).lean()
    expect(rec!.chequeEntries.every((e) => e.return?.status === 'Returned to FR' && e.return.deliveredOn === '2026-12-14')).toBe(true)
    const tab2 = await api().get(`${P}/site-closures/cheque-returns`).query({ q: dakId }).set(auth(t.fin))
    expect(tab2.body.total).toBe(2)
    expect(tab2.body.items[0]).toMatchObject({ closureId, dakId, status: 'Returned to FR' })
    const csv = await api().get(`${P}/site-closures/cheque-returns/export.csv`).set(auth(t.admin))
    expect(csv.status).toBe(200)
    expect(csv.text).toContain('DTDC-CLS-1')
    // auto items cannot be ticked by hand
    expect((await api().post(`${P}/site-closures/${closureId}/checklist`).set(auth(t.ph)).send({ key: 'sdSettled', done: true })).body.error.code).toBe('AUTO_CHECK')
  })

  it('tab 3: FNF = SD − outstanding (ALF auto + manual) − deductions; Finance only', async () => {
    const pv = await api().get(`${P}/site-closures/${closureId}/fnf`).set(auth(t.fin))
    expect(pv.body.sd.netPaise).toBe(5_000_000)
    expect(pv.body.outstanding).toEqual([expect.objectContaining({ head: 'ALF outstanding', ref: 'ALF-T-0001', amountPaise: 200_000 })])
    const body = { outstanding: [{ head: 'CLF outstanding', amountPaise: 500_000, ref: 'CLF-1' }], deductions: [{ head: 'Penalty', amountPaise: 300_000, remark: 'Non-txn penalty Nov' }] }
    expect((await api().post(`${P}/site-closures/${closureId}/fnf`).set(auth(t.ph)).send(body)).status).toBe(403)
    expect((await api().post(`${P}/site-closures/${closureId}/fnf`).set(auth(t.fin)).send({ deductions: [{ head: 'Damage', amountPaise: 100 }] })).body.error.code).toBe('REASON_REQUIRED')
    const r = await api().post(`${P}/site-closures/${closureId}/fnf`).set(auth(t.fin)).send(body)
    expect(r.status).toBe(200)
    expect(r.body.fnf).toMatchObject({ sdNetPaise: 5_000_000, outstandingPaise: 700_000, deductionsPaise: 300_000, netPaise: 4_000_000, direction: 'Payable to FR' })
    expect(r.body.status).toBe('FNF Pending')
  })

  it('payment: amount = net, UTR + proof; then approval is blocked until formalities are done', async () => {
    const proof = await uploadPdf(t.fin, 'utr.pdf')
    expect((await api().post(`${P}/site-closures/${closureId}/payment`).set(auth(t.fin)).send({ date: '2026-12-15', amountPaise: 3_000_000, utr: 'UTR12345678', mode: 'NEFT', proofFileId: proof })).body.error.code).toBe('FNF_AMOUNT')
    expect((await api().post(`${P}/site-closures/${closureId}/payment`).set(auth(t.fin)).send({ date: '2026-12-15', amountPaise: 4_000_000, mode: 'NEFT', proofFileId: proof })).body.error.code).toBe('UTR_REQUIRED')
    const p = await api().post(`${P}/site-closures/${closureId}/payment`).set(auth(t.fin)).send({ date: '2026-12-15', amountPaise: 4_000_000, utr: 'utr12345678', mode: 'NEFT', proofFileId: proof })
    expect(p.status).toBe(200)
    expect(p.body.payment).toMatchObject({ utr: 'UTR12345678', amountPaise: 4_000_000, direction: 'Payable to FR' })
    expect(p.body.checklist.find((i: { key: string }) => i.key === 'sdSettled').done).toBe(true)
    // FNF locked once paid
    expect((await api().post(`${P}/site-closures/${closureId}/fnf`).set(auth(t.fin)).send({})).body.error.code).toBe('FNF_PAID')
    const nr = await api().post(`${P}/site-closures/${closureId}/request-approval`).set(auth(t.fin)).send({})
    expect(nr.body.error.code).toBe('NOT_READY')
    expect(nr.body.error.details.missing).toEqual(expect.arrayContaining(['Machine de-installation pending']))
    for (const key of ['machineDeinstall', 'cashWithdrawal', 'documents', 'keysHandover']) expect((await api().post(`${P}/site-closures/${closureId}/checklist`).set(auth(t.ph)).send({ key, done: true, remark: 'ok' })).status).toBe(200)
  })

  it('final approval: maker-checker, Admin only → site permanently Closed', async () => {
    const rq = await api().post(`${P}/site-closures/${closureId}/request-approval`).set(auth(t.fin)).send({ note: 'All done' })
    expect(rq.status).toBe(200)
    expect(rq.body.approval.status).toBe('Pending')
    // locked while pending
    expect((await api().post(`${P}/site-closures/${closureId}/checklist`).set(auth(t.ph)).send({ key: 'documents', done: false })).body.error.code).toBe('APPROVAL_PENDING')
    expect((await api().post(`${P}/site-closures/${closureId}/approval`).set(auth(t.fin)).send({ decision: 'Approve' })).status).toBe(403)
    expect((await api().post(`${P}/site-closures/${closureId}/approval`).set(auth(t.admin)).send({ decision: 'Reject' })).body.error.code).toBe('REASON_REQUIRED')
    const ok = await api().post(`${P}/site-closures/${closureId}/approval`).set(auth(t.admin)).send({ decision: 'Approve', remark: 'Verified' })
    expect(ok.status).toBe(200)
    expect(ok.body.status).toBe('Closed')
    const s = await Site.findOne({ siteId }).lean()
    expect(s!.closure).toMatchObject({ status: 'Closed', closureId })
    expect(s!.operational).toBe(false)
    const list = await api().get(`${P}/sites`).query({ q: siteId }).set(auth(t.admin))
    expect(list.body.items.find((x: { siteId: string }) => x.siteId === siteId).lifecycleStatus).toBe('Closed')
    expect((await api().patch(`${P}/site-closures/${closureId}`).set(auth(t.ph)).send({ remarks: 'x' })).body.error.code).toBe('INVALID_STATE')
  })

  it('history: one page with everything for audit / dispute', async () => {
    const h = await api().get(`${P}/site-closures/history/${atmId}`).set(auth(t.fin))
    expect(h.status).toBe(200)
    expect(h.body.summary).toMatchObject({
      status: 'Closed', closureDate: '2026-12-10', chequesReceived: 2, chequesReturned: 2, sdToReturnPaise: 5_000_000, deductedPaise: 1_000_000, fnfPaidPaise: 4_000_000, paymentDate: '2026-12-15', utr: 'UTR12345678', formalitiesComplete: true,
    })
    expect(h.body.summary.closedOn).toBeTruthy()
    expect(h.body.daks[0]).toMatchObject({ dakId, awb: 'DTDC-CLS-1', handledBy: 'Manoj Kumar', dispatchDate: '2026-12-12', deliveryStatus: 'Delivered' })
    expect(h.body.chequeReturns[0]).toMatchObject({ sentBy: 'Manoj Kumar', deliveredOn: '2026-12-14' })
    expect(h.body.timeline.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['Closure initiated', `Cheques returned — dak ${dakId}`, 'FNF calculated (v1)', 'Final Approval — site permanently Closed']))
    expect(h.body.audit.length).toBeGreaterThanOrEqual(8)
    const fnfCsv = await api().get(`${P}/site-closures/export.csv`).query({ tab: 'fnf' }).set(auth(t.fin))
    expect(fnfCsv.text).toContain('UTR12345678')
  })

  it('no-cheque + nil FNF path; the maker (even an Admin) cannot approve, another admin can', async () => {
    await financeModel<any>('security-deposits').deleteMany({ siteId: site2 })
    await AlfRecord.deleteMany({ siteId: site2 })
    const c = await api().post(`${P}/site-closures`).set(auth(t.admin)).send({ ref: site2, reason: 'Site relocation', closureDate: '2026-12-11' })
    expect(c.status).toBe(201)
    const id = c.body.closureId
    expect((await api().post(`${P}/site-closures/${id}/no-cheques`).set(auth(t.admin)).send({ reason: 'No security cheque was collected' })).body.status).toBe('Cheques Returned')
    const f = await api().post(`${P}/site-closures/${id}/fnf`).set(auth(t.fin)).send({})
    expect(f.body.fnf.direction).toBe('Nil')
    expect((await api().post(`${P}/site-closures/${id}/payment`).set(auth(t.fin)).send({ date: '2026-12-15', amountPaise: 0, mode: 'Nil' })).status).toBe(200)
    for (const key of ['machineDeinstall', 'cashWithdrawal', 'documents', 'keysHandover']) await api().post(`${P}/site-closures/${id}/checklist`).set(auth(t.admin)).send({ key, done: true })
    expect((await api().post(`${P}/site-closures/${id}/request-approval`).set(auth(t.fin)).send({})).status).toBe(200)
    expect((await api().post(`${P}/site-closures/${id}/approval`).set(auth(t.admin)).send({ decision: 'Approve' })).body.error.code).toBe('MAKER_CHECKER')
    const ok = await api().post(`${P}/site-closures/${id}/approval`).set(auth(t.sa)).send({ decision: 'Approve' })
    expect(ok.body.status).toBe('Closed')
  })

  it('cancel: allowed before anything is sent / paid, clears the site status', async () => {
    const other = await Site.findOne({ siteId: { $nin: [siteId, site2] }, closure: { $exists: false } }).lean()
    const c = await api().post(`${P}/site-closures`).set(auth(t.ph)).send({ ref: other!.siteId, reason: 'Bank / WLA instruction', closureDate: '2026-12-11' })
    expect(c.status).toBe(201)
    const x = await api().post(`${P}/site-closures/${c.body.closureId}/cancel`).set(auth(t.ph)).send({ reason: 'Bank withdrew the instruction' })
    expect(x.body.status).toBe('Cancelled')
    expect((await Site.findOne({ siteId: other!.siteId }).lean())!.closure).toBeUndefined()
  })
})
