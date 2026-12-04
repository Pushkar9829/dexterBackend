import { beforeAll, describe, expect, it } from 'vitest'
import { escalateLapsedChargebacks } from '../src/modules/disputes/jobs.js'
import { Chargeback } from '../src/modules/disputes/model.js'
import { runComplaintSla } from '../src/modules/complaints/service.js'
import { Site } from '../src/modules/sites/model.js'
import { Task } from '../src/modules/workflow/model.js'
import { RulesAiProvider, setAiProvider } from '../src/providers/ai.js'
import { providers } from '../src/providers/index.js'
import type { ConsoleEmailProvider } from '../src/providers/email.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()
setAiProvider(new RulesAiProvider()) // never call an external AI from tests

const PDF = Buffer.from('%PDF-1.4\n%test\n%%EOF\n', 'latin1')
async function upload(token: string, name: string) {
  const r = await api().post(`${P}/files`).set(auth(token)).attach('file', PDF, name)
  expect(r.status).toBe(201)
  return r.body.fileId as string
}

let T: Record<'crm' | 'admin' | 'superAdmin' | 'finance' | 'ops' | 'fr' | 'mis' | 'eng', string>
let frSite: { siteId: string; atmId: string; frId: string }
let otherSite: { siteId: string; atmId: string; frId: string }
beforeAll(async () => {
  const [crm, admin, superAdmin, finance, ops, fr, mis, eng] = await Promise.all([EMAIL.subAdmin, EMAIL.admin, EMAIL.superAdmin, EMAIL.finance, EMAIL.ops, EMAIL.franchisee, EMAIL.mis, EMAIL.engineer].map((e) => login(e)))
  T = { crm: crm!.token, admin: admin!.token, superAdmin: superAdmin!.token, finance: finance!.token, ops: ops!.token, fr: fr!.token, mis: mis!.token, eng: eng!.token }
  // a Full Funding site of the franchisee persona (chargebacks apply to FF / SF only)
  let s = await Site.findOne({ frId: 'FR-UP-00305' }).sort({ siteId: 1 })
  if (!s) throw new Error('persona franchise has no sites')
  if (s.siteType !== 'FFM') await Site.updateOne({ siteId: s.siteId }, { siteType: 'FFM' })
  s = await Site.findOne({ siteId: s.siteId })
  frSite = s!.toObject()
  otherSite = (await Site.findOne({ frId: { $ne: 'FR-UP-00305' }, siteType: 'SF' }).lean())!
})

describe('failed transaction disputes', () => {
  it('franchise raises → CRM verifies → Ops processes → Admin approves → sent to bank → resolved → closed', async () => {
    const body = { atmId: frSite.atmId, txnDate: '2026-11-20', txnTime: '14:02', rrn: '632811223344', amountPaise: 500_000, customerName: 'Rakesh Kumar', bankName: 'SBI', cardDetails: '4111111111111111', remarks: 'Cash not dispensed', recipient: { name: 'SBI Disputes', email: 'disputes@sbi.example' } }
    expect((await api().post(`${P}/disputes/failed-txns`).set(auth(T.fr)).send({ ...body, atmId: otherSite.atmId })).body.error.code).toBe('NOT_YOUR_SITE')
    expect((await api().post(`${P}/disputes/failed-txns`).set(auth(T.fr)).send({ ...body, rrn: '123' })).body.error.code).toBe('INVALID_DISPUTE')
    const r = await api().post(`${P}/disputes/failed-txns`).set(auth(T.fr)).send(body)
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ raisedVia: 'Franchise Mobile', status: 'Pending Verification', cardDetails: 'XXXX1111', funding: 'Full Funding' })
    expect(r.body).toHaveProperty('cashSource') // §11.3 lookup (null until the CBR build lands)
    const id = r.body.disputeId
    expect((await api().post(`${P}/disputes/failed-txns`).set(auth(T.fr)).send(body)).body.error.code).toBe('DUPLICATE_DISPUTE')
    expect((await api().post(`${P}/disputes/failed-txns/${id}/verify`).set(auth(T.fr)).send({})).status).toBe(403)
    expect((await api().post(`${P}/disputes/failed-txns/${id}/verify`).set(auth(T.crm)).send({})).body.status).toBe('Verified')
    expect((await api().post(`${P}/disputes/failed-txns/${id}/process`).set(auth(T.crm)).send({ note: 'EJ checked' })).status).toBe(403)
    expect((await api().post(`${P}/disputes/failed-txns/${id}/process`).set(auth(T.ops)).send({ note: 'EJ shows dispense failure' })).body.status).toBe('Processed')
    expect((await api().post(`${P}/disputes/failed-txns/${id}/approve`).set(auth(T.ops))).status).toBe(403)
    expect((await api().post(`${P}/disputes/failed-txns/${id}/approve`).set(auth(T.admin))).body.status).toBe('Approved')
    expect((await api().patch(`${P}/disputes/failed-txns/${id}`).set(auth(T.crm)).send({ remarks: 'x', reason: 'late edit' })).body.error.code).toBe('LOCKED')
    const corr = await api().post(`${P}/disputes/failed-txns/${id}/correction`).set(auth(T.superAdmin)).send({ reason: 'Bank branch added', patch: { branch: 'Hazratganj' } })
    expect(corr.body).toMatchObject({ version: 2, branch: 'Hazratganj' })
    const sent = await api().post(`${P}/disputes/failed-txns/${id}/send-to-bank`).set(auth(T.crm)).send({})
    expect(sent.body.status).toBe('Sent to Bank')
    expect((providers.email as ConsoleEmailProvider).outbox.some((m) => m.to.includes('disputes@sbi.example') && m.subject.includes(id))).toBe(true)
    await api().post(`${P}/disputes/failed-txns/${id}/responses`).set(auth(T.ops)).send({ from: 'Bank', text: 'Reversal initiated' })
    expect((await api().post(`${P}/disputes/failed-txns/${id}/resolve`).set(auth(T.crm)).send({ outcome: 'Amount reversed to customer' })).body.status).toBe('Resolved')
    expect((await api().post(`${P}/disputes/failed-txns/${id}/close`).set(auth(T.crm))).body.status).toBe('Closed')
    const fr = await api().get(`${P}/disputes/failed-txns`).set(auth(T.fr))
    expect(fr.body.items.every((d: any) => d.frId === 'FR-UP-00305')).toBe(true)
  })

  it('maker-checker: the CRM raiser cannot verify; verification is a CRM right (not Admin) per the ops matrix', async () => {
    const r = await api().post(`${P}/disputes/failed-txns`).set(auth(T.crm)).send({ atmId: otherSite.atmId, txnDate: '2026-11-19', rrn: '632899990000', amountPaise: 100_000, customerName: 'A B', bankName: 'PNB', remarks: 'Failed' })
    expect(r.body.raisedVia).toBe('CRM Web')
    expect((await api().post(`${P}/disputes/failed-txns/${r.body.disputeId}/verify`).set(auth(T.crm)).send({})).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/disputes/failed-txns/${r.body.disputeId}/verify`).set(auth(T.admin)).send({})).status).toBe(403)
    expect((await api().post(`${P}/disputes/failed-txns/${r.body.disputeId}/approve`).set(auth(T.admin))).body.error.code).toBe('INVALID_STATE')
  })
})

describe('chargeback disputes', () => {
  it('bank file import → drafts with 24 h window → cron auto-escalates when it lapses', async () => {
    const csv = ['Case Ref,ATM ID,RRN,Txn Date,Txn Time,Dispute Amount,Reason', `NPCI/9001,${otherSite.atmId},633001112222,18-11-2026,10:12,"2,500.00",Cash not received`, 'NPCI/9002,ZZUNKNOWN1,633001113333,18-11-2026,10:12,100,Cash not received'].join('\n')
    const dry = await api().post(`${P}/disputes/chargebacks/import?dryRun=true`).set(auth(T.crm)).attach('file', Buffer.from(csv), 'npci.csv')
    expect(dry.body.drafts[0]).toMatchObject({ errors: [], extracted: { rrn: '633001112222', caseRef: 'NPCI/9001' } })
    expect(dry.body.drafts[1].errors[0]).toMatch(/Site Master/)
    const imp = await api().post(`${P}/disputes/chargebacks/import?source=NPCI`).set(auth(T.crm)).attach('file', Buffer.from(csv), 'npci.csv')
    expect(imp.status).toBe(201)
    expect(imp.body.created).toHaveLength(1)
    expect(imp.body.rejected).toHaveLength(1)
    const id = imp.body.created[0]
    const cb = await api().get(`${P}/disputes/chargebacks/${id}`).set(auth(T.crm))
    expect(cb.body).toMatchObject({ status: 'Awaiting Franchise Response', disputeAmountPaise: 250_000, txnDate: '2026-11-18', funding: 'Self Funding' })
    expect(new Date(cb.body.responseDueAt).getTime() - new Date(cb.body.receivedAt).getTime()).toBe(24 * 3600_000)
    await escalateLapsedChargebacks(Date.now() + 2 * 3600_000)
    expect((await Chargeback.findOne({ cbId: id }).lean())!.status).toBe('Awaiting Franchise Response')
    const res = await escalateLapsedChargebacks(Date.now() + 25 * 3600_000)
    expect(res.escalated).toBeGreaterThanOrEqual(1)
    expect((await Chargeback.findOne({ cbId: id }).lean())!.status).toBe('Escalated')
    expect(await Task.exists({ refId: id, priority: 'Critical', assignedTo: 'EMP-004' })).toBeTruthy()
    expect((await escalateLapsedChargebacks(Date.now() + 26 * 3600_000)).escalated).toBe(0)
    // escalated without evidence: finance can review only as "accept chargeback"
    await api().post(`${P}/disputes/chargebacks/${id}/verify-data`).set(auth(T.crm)).send({})
    expect((await api().post(`${P}/disputes/chargebacks/${id}/review`).set(auth(T.finance)).send({ decision: 'Representment — transaction successful', summary: 'no evidence available' })).body.error.code).toBe('NO_EVIDENCE')
  })

  it('email intake → franchise evidence → CRM evidence check → finance review → admin approval → submitted → closed', async () => {
    const text = `From NPCI\nCase No: CB/77/2026\nATM ID: ${frSite.atmId}\nRRN: 633009998888\nTxn Date: 2026-11-21\nTxn Time: 19:20\nDispute Amount: Rs. 4,000\nReason: Customer claims cash not received`
    const c = await api().post(`${P}/disputes/chargebacks/intake`).set(auth(T.crm)).send({ text })
    expect(c.status).toBe(201)
    const id = c.body.created[0]
    // franchise sees its own chargeback but not the intake internals
    const frView = await api().get(`${P}/disputes/chargebacks/${id}`).set(auth(T.fr))
    expect(frView.status).toBe(200)
    expect(frView.body.intake).toBeUndefined()
    const ev = { txnConfirmation: 'Successful — cash dispensed', eodDetails: 'EOD counters match', files: [{ fileId: await upload(T.fr, 'eod.pdf'), kind: 'EOD details' }] }
    expect((await api().post(`${P}/disputes/chargebacks/${id}/evidence`).set(auth(T.crm)).send(ev)).body.error.code).toBe('REASON_REQUIRED') // CRM may submit on behalf only with a reason
    expect((await api().post(`${P}/disputes/chargebacks/${id}/evidence`).set(auth(T.finance)).send({ ...ev, onBehalfReason: 'Not CRM' })).status).toBe(403)
    expect((await api().post(`${P}/disputes/chargebacks/${id}/evidence`).set(auth(T.fr)).send({ ...ev, files: [{ fileId: ev.files[0]!.fileId, kind: 'Video evidence' }] })).body.error.code).toBe('EVIDENCE_REQUIRED')
    const e = await api().post(`${P}/disputes/chargebacks/${id}/evidence`).set(auth(T.fr)).send(ev)
    expect(e.body).toMatchObject({ status: 'Evidence Submitted', evidence: { late: false } })
    expect((await api().post(`${P}/disputes/chargebacks/${id}/evidence-check`).set(auth(T.crm)).send({ result: 'Matched' })).body.error.code).toBe('DATA_NOT_VERIFIED')
    expect((await api().post(`${P}/disputes/chargebacks/${id}/verify-data`).set(auth(T.crm)).send({ patch: { txnTime: '19:21' } })).body.error.code).toBe('REASON_REQUIRED')
    expect((await api().post(`${P}/disputes/chargebacks/${id}/verify-data`).set(auth(T.crm)).send({ patch: { txnTime: '19:21' }, reason: 'Time per switch log' })).body.txnTime).toBe('19:21')
    const chk = await api().post(`${P}/disputes/chargebacks/${id}/evidence-check`).set(auth(T.crm)).send({ result: 'Matched', note: 'EOD matches' })
    expect(chk.body.status).toBe('Evidence Verified')
    expect(chk.body.evidenceCheck.against).toMatch(/CBR/) // Full Funding → CBR source record
    expect((await api().post(`${P}/disputes/chargebacks/${id}/review`).set(auth(T.crm)).send({ decision: 'Representment — transaction successful', summary: 'EOD proves dispense' })).status).toBe(403)
    const rv = await api().post(`${P}/disputes/chargebacks/${id}/review`).set(auth(T.finance)).send({ decision: 'Representment — transaction successful', summary: 'EOD proves dispense', recoveryPaise: 0 })
    expect(rv.body.status).toBe('Pending Approval')
    expect((await api().post(`${P}/disputes/chargebacks/${id}/approve`).set(auth(T.finance)).send({})).status).toBe(403)
    expect((await api().post(`${P}/disputes/chargebacks/${id}/approve`).set(auth(T.admin)).send({})).body.status).toBe('Approved')
    expect((await api().post(`${P}/disputes/chargebacks/${id}/submit-to-bank`).set(auth(T.crm)).send({ reference: 'DMS-55120' })).body.submission.withinSla).toBe(true)
    expect((await api().post(`${P}/disputes/chargebacks/${id}/close`).set(auth(T.crm)).send({ outcome: 'Won — representment accepted' })).body.status).toBe('Closed')
  })
})

describe('complaints', () => {
  it('franchise raises → assign → engineer updates & resolves → HD closes → franchise reopens', async () => {
    const c = await api().post(`${P}/complaints`).set(auth(T.fr)).send({ atmOrSite: frSite.atmId, category: 'Network', subcategory: 'Router fault', priority: 'High', title: 'ATM offline since morning' })
    expect(c.status).toBe(201)
    expect(c.body).toMatchObject({ raisedVia: 'Franchise', department: 'Network Operations', slaHours: 48, component: 'Router · Airtel 4G router', status: 'Open' })
    expect((await api().post(`${P}/complaints`).set(auth(T.fr)).send({ atmOrSite: otherSite.atmId, category: 'Network', subcategory: 'Router fault', priority: 'High', title: 'xx yy' })).status).toBe(403)
    expect((await api().post(`${P}/complaints`).set(auth(T.fr)).send({ atmOrSite: frSite.atmId, category: 'Network', subcategory: 'Paper jam', priority: 'High', title: 'xx yy' })).body.error.code).toBe('INVALID_SUBCATEGORY')
    const id = c.body.complaintId
    expect((await api().post(`${P}/complaints/${id}/assign`).set(auth(T.fr)).send({ employeeId: 'EMP-014' })).status).toBe(403)
    expect((await api().post(`${P}/complaints/${id}/assign`).set(auth(T.crm)).send({ employeeId: 'EMP-014' })).body.ownerName).toBe('Ajay Chauhan')
    const u = await api().post(`${P}/complaints/${id}/updates`).set(auth(T.eng)).send({ kind: 'Engineer', text: 'Router replaced, testing', subStatus: 'In progress' })
    expect(u.body.updates.at(-1)).toMatchObject({ byRole: 'Engineer', kind: 'Engineer' })
    const engList = await api().get(`${P}/complaints`).set(auth(T.eng))
    expect(engList.body.items.every((x: any) => x.owner === 'EMP-014')).toBe(true)
    expect((await api().post(`${P}/complaints/${id}/close`).set(auth(T.mis)).send({ hdValidation: true })).status).toBe(403) // MIS Team: Complaints view / export only
    expect((await api().post(`${P}/complaints/${id}/close`).set(auth(T.ops)).send({ hdValidation: true })).status).toBe(403) // §17 matrix: Complaint Verify (close) is CRM / Admin only — Operations Exec has no Verify
    expect((await api().post(`${P}/complaints/${id}/close`).set(auth(T.admin)).send({ hdValidation: true })).status).toBe(409)
    expect((await api().post(`${P}/complaints/${id}/resolve`).set(auth(T.eng)).send({ outcome: 'Resolved', note: 'Router replaced', downtimeH: 5 })).body.status).toBe('Resolved')
    expect((await api().post(`${P}/complaints/${id}/close`).set(auth(T.admin)).send({ hdValidation: false })).body.error.code).toBe('VALIDATION_REQUIRED')
    const cl = await api().post(`${P}/complaints/${id}/close`).set(auth(T.admin)).send({ hdValidation: true, frSignOff: true })
    expect(cl.body).toMatchObject({ status: 'Closed', slaMet: true })
    const ro = await api().post(`${P}/complaints/${id}/reopen`).set(auth(T.fr)).send({ reason: 'Went offline again' })
    expect(ro.body).toMatchObject({ status: 'Open', reopens: [{ reason: 'Went offline again' }] })
    const ai = await api().get(`${P}/complaints/${id}/ai`).set(auth(T.ops))
    expect(ai.body).toMatchObject({ provider: 'rules-dev', readOnly: true })
    const asset = await api().get(`${P}/complaints/assets/${frSite.atmId}`).set(auth(T.fr))
    expect(asset.body.stats.total).toBeGreaterThanOrEqual(1)
    expect((await api().get(`${P}/complaints/assets/${otherSite.atmId}`).set(auth(T.fr))).status).toBe(404)
  })

  it('SLA breach escalation (L2 then L3) and maintenance task', async () => {
    const c = await api().post(`${P}/complaints`).set(auth(T.ops)).send({ atmOrSite: otherSite.atmId, category: 'Cash dispenser', subcategory: 'Dispenser jam', priority: 'Critical', title: 'Dispenser jammed', receivedAt: new Date(Date.now() - 30 * 3600_000).toISOString() })
    expect(c.status).toBe(201)
    const id = c.body.complaintId
    await runComplaintSla()
    let d = await api().get(`${P}/complaints/${id}`).set(auth(T.ops))
    expect(d.body).toMatchObject({ escalationLevel: 2, slaBreached: true, slaState: 'Breached' })
    expect(d.body.escalations[0].to).toMatch(/^.+ \(.+\)$/) // central hierarchy: "<person up the owner chain> (<L2 designation from Setup>)"
    expect((await runComplaintSla()).escalated).toBe(0)
    await runComplaintSla(Date.now() + 10 * 3600_000)
    d = await api().get(`${P}/complaints/${id}`).set(auth(T.ops))
    expect(d.body.escalationLevel).toBe(3)
    const m = await api().post(`${P}/complaints/maintenance`).set(auth(T.ops)).send({ atmOrSite: otherSite.atmId, title: 'Preventive dispenser service', ownerId: 'EMP-014', due: '2026-12-05', complaintId: id })
    expect(m.status).toBe(201)
    const dash = await api().get(`${P}/complaints/dashboard`).set(auth(T.ops))
    expect(dash.body.breached).toBeGreaterThanOrEqual(1)
    expect((await api().get(`${P}/complaints/dashboard`).set(auth(T.fr))).status).toBe(403)
  })
})

describe('ops intel', () => {
  it('AI overview is read-only and staff-only', async () => {
    const r = await api().get(`${P}/ops-intel/overview`).set(auth(T.ops))
    expect(r.status).toBe(200)
    expect(r.body.counts).toHaveProperty('pendingCbr')
    expect(r.body.counts.openComplaints).toBeGreaterThan(0)
    expect(r.body.ai).toMatchObject({ provider: 'rules-dev', readOnly: true })
    expect(r.body.ai.observations.length).toBeGreaterThan(0)
    expect((await api().get(`${P}/ops-intel/overview`).set(auth(T.fr))).status).toBe(403)
  })

  it('MIS: four categories, mandatory funding filter, CSV export', async () => {
    const cats = await api().get(`${P}/ops-intel/mis/categories`).set(auth(T.mis))
    expect(cats.body.categories).toHaveLength(4)
    expect((await api().get(`${P}/ops-intel/mis/reports/txn`).set(auth(T.mis))).body.error.code).toBe('FUNDING_REQUIRED')
    const ff = await api().get(`${P}/ops-intel/mis/reports/txn?funding=Full%20Funding`).set(auth(T.finance))
    expect(ff.body.total).toBeGreaterThan(0)
    expect(ff.body.rows.every((x: any) => x.funding === 'Full Funding')).toBe(true)
    const csv = await api().get(`${P}/ops-intel/mis/reports/complaint?format=csv`).set(auth(T.mis))
    expect(csv.headers['content-type']).toMatch(/text\/csv/)
    expect(csv.text).toContain('Complaint')
    const cbr = await api().get(`${P}/ops-intel/mis/reports/cbr`).set(auth(T.ops))
    expect(cbr.body.funding).toBe('Full Funding')
  })

  it('RP rolls and HAMP report', async () => {
    const rp = await api().post(`${P}/ops-intel/rp-rolls`).set(auth(T.ops)).send({ atmOrSite: otherSite.atmId, despatchChallanNo: 'DC/1', courierName: 'DTDC', docketNo: 'RP1', dispatchDate: '2026-11-24', rolls: 20 })
    expect(rp.status).toBe(201)
    expect(rp.body.siteId).toBe(otherSite.siteId)
    expect((await api().patch(`${P}/ops-intel/rp-rolls/${rp.body.rpId}`).set(auth(T.ops)).send({ deliveryStatus: 'Delivered', deliveryStatusDate: '2026-11-26' })).body.deliveryStatus).toBe('Delivered')
    const h = await api().post(`${P}/ops-intel/hamp`).set(auth(T.ops)).send({ type: 'ATM', spoc: 'Kiran Rao', atmOrSite: otherSite.atmId, status: 'HAMP Not Open', date: '2026-11-25' })
    expect(h.status).toBe(201)
    const list = await api().get(`${P}/ops-intel/hamp?date=2026-11-25`).set(auth(T.mis))
    expect(list.body.summary['HAMP Not Open']).toBeGreaterThanOrEqual(1)
    expect((await api().post(`${P}/ops-intel/hamp`).set(auth(T.finance)).send({ type: 'ATM', spoc: 'x y', atmOrSite: otherSite.atmId, date: '2026-11-25' })).status).toBe(403)
  })
})
