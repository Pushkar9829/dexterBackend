// Fix-everything round: complaint SLA from Setup › SLA rules, netreg documents copied to the franchise on approval,
// payout-plan list shows a pending re-activation, workflow task reassign requires a reason.
import { beforeAll, describe, expect, it } from 'vitest'
import { HOUR } from '../src/lib/misc.js'
import { AuditLog } from '../src/modules/audit/model.js'
import { Complaint } from '../src/modules/complaints/model.js'
import { runComplaintSla } from '../src/modules/complaints/service.js'
import { FranchiseDocument } from '../src/modules/franchises/profile.js'
import { NetworkRegistration } from '../src/modules/netreg/model.js'
import { copyRegistrationDocs } from '../src/modules/netreg/service.js'
import { PayoutPlan } from '../src/modules/payout/plans/model.js'
import { Site } from '../src/modules/sites/model.js'
import { Task } from '../src/modules/workflow/model.js'
import { createSlaRule, updateSlaRule } from '../src/modules/setupcfg/service.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let sa: string, admin: string, fin: string, fr: string
let frAtm: string
beforeAll(async () => {
  ;[sa, admin, fin, fr] = (await Promise.all([EMAIL.superAdmin, EMAIL.admin, EMAIL.finance, EMAIL.franchisee].map(async (e) => (await login(e)).token))) as [string, string, string, string]
  const s = await Site.findOne({ frId: 'FR-UP-00305' }).sort({ siteId: 1 }).lean()
  if (!s) throw new Error('persona franchise has no sites')
  frAtm = s.atmId
})

const PDF = Buffer.from('%PDF-1.4\n%test\n%%EOF\n', 'latin1')
async function upload(token: string, name: string) {
  const r = await api().post(`${P}/files`).set(auth(token)).attach('file', PDF, name)
  expect(r.status).toBe(201)
  return r.body.fileId as string
}

describe('complaint SLA from Setup › SLA rules (Complaint Resolution)', () => {
  const raise = (priority: string) =>
    api().post(`${P}/complaints`).set(auth(fr)).send({ atmOrSite: frAtm, category: 'Network', subcategory: 'Router Issue', priority, title: `SLA rule check ${priority}` })

  it('keeps the built-in hours without a rule, uses the active rule per priority, and falls back when it is deactivated', async () => {
    const meta0 = await api().get(`${P}/complaints/meta`).set(auth(admin))
    expect(meta0.body.slaHours).toEqual({ Critical: 24, High: 48, Medium: 72, Low: 120 })
    expect(meta0.body.defaultSlaHours).toEqual({ Critical: 24, High: 48, Medium: 72, Low: 120 })
    expect(meta0.body.slaRuleCategory).toBe('Complaint Resolution')
    const c0 = await raise('High')
    expect(c0.status).toBe(201)
    expect(c0.body.slaHours).toBe(48)

    // client 17.12.2026: SLA rules are final (no write API) — the saved rule is set up directly
    expect((await api().post(`${P}/setup-config/sla-rules`).set(auth(admin)).send({})).status).toBe(404)
    await createSlaRule({ ruleCode: 'SLA-CMP-HIGH', ruleName: 'Complaint resolution (High)', category: 'Complaint Resolution', severity: 'High', targetHours: 6, warningHours: 4 } as any)
    expect((await api().get(`${P}/complaints/meta`).set(auth(admin))).body.slaHours).toEqual({ Critical: 24, High: 6, Medium: 72, Low: 120 })

    const c1 = await raise('High')
    expect(c1.body.slaHours).toBe(6)
    expect(new Date(c1.body.slaDueAt).getTime() - new Date(c1.body.slaStartAt).getTime()).toBe(6 * HOUR)
    const cm = await raise('Medium')
    expect(cm.body.slaHours).toBe(72) // no rule for Medium → default

    // breach uses the rule's due time: escalated 7 h later (6 h rule), while the 48 h complaint is not
    await runComplaintSla(Date.now() + 7 * HOUR)
    expect((await Complaint.findOne({ complaintId: c1.body.complaintId }).lean())!).toMatchObject({ slaBreached: true, escalationLevel: 2 })
    expect((await Complaint.findOne({ complaintId: c0.body.complaintId }).lean())!).toMatchObject({ slaBreached: false, escalationLevel: 1 })

    // a priority change re-reads the rule
    const ch = await api().patch(`${P}/complaints/${cm.body.complaintId}`).set(auth(sa)).send({ priority: 'High', reason: 'Raised after the site visit' })
    expect(ch.status).toBe(200)
    expect(ch.body.slaHours).toBe(6)

    await updateSlaRule('SLA-CMP-HIGH', { status: 'Inactive' } as any)
    expect((await raise('High')).body.slaHours).toBe(48)
  })
})

describe('network registration approval copies the KYC documents to the franchise', () => {
  it('copies every uploaded document once (idempotent), skips name-only entries', async () => {
    const pan = await upload(admin, 'pan.pdf')
    const kyc = await upload(admin, 'kyc.pdf')
    const form = {
      contactName: 'Docs Copy', mobile: '9826098260', email: 'docs.copy@example.in', entity: 'Individual', companyName: 'Docs Copy Cash Point', state: 'Madhya Pradesh', district: 'Indore', parentKind: 'Company',
      partnerCode: 'pc-mp-7777', pan: 'abcde7777f', aadhaarLast4: '7777', address: '7 MG Road', pin: '452001', bankName: 'HDFC Bank', accountNo: '50100077777777', ifsc: 'HDFC0007777',
      agreementNo: 'AGR-2026-7', agreementDate: '2026-11-01', agreementValidTill: '2029-10-31', reportingManager: 'Rahul Mehta', assignedTeam: 'CRM West',
    }
    const docs = { PAN: { name: 'pan.pdf', size: 100, fileId: pan }, 'KYC (Aadhaar / permitted)': { name: 'kyc.pdf', size: 100, fileId: kyc }, 'Cancelled cheque': { name: 'cheque.pdf', size: 10 } }
    const c = await api().post(`${P}/netreg`).set(auth(admin)).send({ tier: 'Franchise', method: 'B', form, docs })
    expect(c.status).toBe(201)
    const id = c.body.regId as string
    expect((await api().post(`${P}/netreg/${id}/submit`).set(auth(admin))).status).toBe(200)
    const ok = await api().post(`${P}/netreg/${id}/approve`).set(auth(sa)).send({})
    expect(ok.status).toBe(200)
    const frId = ok.body.frId as string

    const copied = await FranchiseDocument.find({ frId }).sort({ type: 1 }).lean()
    expect(copied.map((d) => [d.type, d.fileId, d.version, d.status])).toEqual([
      ['KYC (Aadhaar / permitted)', kyc, 1, 'Current'],
      ['PAN', pan, 1, 'Current'],
    ])
    expect(copied.every((d) => d.note === `From network registration ${id}`)).toBe(true)
    expect(await AuditLog.countDocuments({ entity: 'Franchise document', ref: frId })).toBe(2)
    // visible through the franchise documents API
    expect((await api().get(`${P}/franchises/${frId}/documents`).set(auth(admin))).body.items).toHaveLength(2)
    // the registration log says so
    expect((await NetworkRegistration.findOne({ regId: id }).lean())!.log.some((l) => l.text.includes(`copied to franchise ${frId}`))).toBe(true)

    // idempotent: running the copy again adds nothing
    const reg = (await NetworkRegistration.findOne({ regId: id }).lean())!
    const again = await copyRegistrationDocs(id, frId, reg.docs)
    expect(again.copied).toEqual([])
    expect(again.skipped).toEqual(expect.arrayContaining([{ type: 'PAN', reason: 'already-copied' }, { type: 'Cancelled cheque', reason: 'no-file' }]))
    expect(await FranchiseDocument.countDocuments({ frId })).toBe(2)
  })
})

describe('payout plan list: pending re-activation', () => {
  it('list rows carry pendingReactivation; ?reactivationPending=true lists them; a second request is refused', async () => {
    const inactive = (await PayoutPlan.findOne({ code: 'PLN000658' }).sort({ version: -1 }).lean())!
    expect(inactive.status).toBe('Inactive')
    const row0 = (await api().get(`${P}/payout/plans`).query({ q: 'PLN000658' }).set(auth(fin))).body.items.find((p: any) => p.code === 'PLN000658')
    expect(row0.pendingReactivation).toBeNull()
    expect((await api().get(`${P}/payout/plans`).query({ reactivationPending: 'true' }).set(auth(fin))).body.total).toBe(0)

    const base = `${P}/payout/plans/PLN000658/v/${inactive.version}`
    await api().post(`${base}/reactivate`).set(auth(fin)).send({ reason: 'Legacy sites back on the plan' }).expect(200)

    const row = (await api().get(`${P}/payout/plans`).query({ q: 'PLN000658' }).set(auth(fin))).body.items.find((p: any) => p.code === 'PLN000658')
    expect(row.pendingReactivation).toMatchObject({ version: inactive.version, reason: 'Legacy sites back on the plan', requestedByName: expect.any(String), requestedAt: expect.any(String) })
    const pending = await api().get(`${P}/payout/plans`).query({ reactivationPending: 'true' }).set(auth(fin))
    expect(pending.body.items.map((p: any) => [p.code, p.version])).toEqual([['PLN000658', inactive.version]])
    expect(pending.body.items[0].pendingReactivation.version).toBe(inactive.version)
    // other plans are not flagged
    expect((await api().get(`${P}/payout/plans`).set(auth(fin))).body.items.filter((p: any) => p.pendingReactivation).map((p: any) => p.code)).toEqual(['PLN000658'])
    expect((await api().post(`${base}/reactivate`).set(auth(fin)).send({ reason: 'second request' })).body.error.code).toBe('PENDING_EXISTS')

    await api().post(`${base}/reactivate/reject`).set(auth(admin)).send({ reason: 'Not now' }).expect(200)
    const after = (await api().get(`${P}/payout/plans`).query({ q: 'PLN000658' }).set(auth(fin))).body.items.find((p: any) => p.code === 'PLN000658')
    expect(after.pendingReactivation).toBeNull()
  })
})

describe('workflow task reassign requires a reason', () => {
  it('refuses a blank reason; stores it in the task history and the audit', async () => {
    const t = (await Task.findOne({ status: { $in: ['Pending', 'In Progress', 'Overdue'] }, assignedTo: { $ne: 'EMP-014' } }).lean())!
    expect(t).toBeTruthy()
    const url = `${P}/workflow/tasks/${t.taskId}/assign`
    // reason is optional on the wire (v1 sends none), but a blank one is refused
    expect((await api().post(url).set(auth(sa)).send({ assignedTo: 'EMP-014', reason: '  ' })).status).toBe(400)
    expect((await Task.findOne({ taskId: t.taskId }).lean())!.assignedTo).toBe(t.assignedTo)

    const r = await api().post(url).set(auth(sa)).send({ assignedTo: 'EMP-014', reason: 'Engineer on leave this week' })
    expect(r.status).toBe(200)
    expect(r.body.assignedTo).toBe('EMP-014')
    expect(r.body.history.at(-1).text).toBe(`Reassigned ${t.assignedTo} → EMP-014: Engineer on leave this week`)
    const log = await AuditLog.findOne({ entity: 'Task', ref: t.taskId, action: 'Task reassigned' }).lean()
    expect(log?.detail).toBe(`${t.assignedTo} → EMP-014: Engineer on leave this week`)
  })
})
