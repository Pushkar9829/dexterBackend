import { describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { Site } from '../src/modules/sites/model.js'
import { EmailLog, Notification, Task } from '../src/modules/workflow/model.js'
import { runEscalations } from '../src/modules/workflow/service.js'
import { providers } from '../src/providers/index.js'
import type { ConsoleEmailProvider } from '../src/providers/email.js'
import { EMAIL, P, api, auth, login, sleep, useSeededDb } from './helpers.js'

useSeededDb()

describe('workflow engine', () => {
  it('emit: creates task, sends module template email to hierarchy recipient, notification, audit', async () => {
    const ph = await login(EMAIL.projectHead)
    const r = await api().post(`${P}/workflow/events`).set(auth(ph.token)).send({ module: 'Legal', event: 'Submit', refId: 'LEG-T-1', vars: { Site_ID: 'SITE-X', ATM_ID: 'DXX1' }, nextAction: { title: 'Verify LOI', dueHours: 1 } })
    expect(r.status).toBe(201)
    expect(r.body.task.assignedTo).toBe('EMP-011') // Legal module owner (Kavita Rao)
    const mail = await EmailLog.findOne({ refId: 'LEG-T-1' }).lean()
    expect(mail!.templateCode).toBe('LEGAL_SUBMIT')
    expect(mail!.to).toEqual(['kavita.rao@dexterindia.in'])
    expect(mail!.subject).toContain('LEG-T-1')
    expect(mail!.status).toBe('Sent')
    expect((providers.email as ConsoleEmailProvider).outbox.some((m) => m.subject === mail!.subject)).toBe(true)
    expect(await Notification.countDocuments({ refId: 'LEG-T-1' })).toBe(1)
    expect(await AuditLog.countDocuments({ ref: 'LEG-T-1', category: 'workflow' })).toBe(1)
    // the assignee sees the notification
    const kr = await login(EMAIL.legal)
    const n = await api().get(`${P}/notifications`).set(auth(kr.token))
    expect(n.body.items.some((x: any) => x.refId === 'LEG-T-1')).toBe(true)
  })

  it('falls back to GENERIC_<EVENT> when the module has no template; next event completes the open task', async () => {
    const ph = await login(EMAIL.projectHead)
    await api().post(`${P}/workflow/events`).set(auth(ph.token)).send({ module: 'Projects', event: 'Return', refId: 'PRJ-T-1', nextAction: { title: 'Fix photos' } })
    expect((await EmailLog.findOne({ refId: 'PRJ-T-1' }).lean())!.templateCode).toBe('GENERIC_RETURN')
    await api().post(`${P}/workflow/events`).set(auth(ph.token)).send({ module: 'Projects', event: 'Close', refId: 'PRJ-T-1' })
    expect((await Task.findOne({ refId: 'PRJ-T-1' }).lean())!.status).toBe('Completed')
  })

  it('escalation marks overdue tasks and escalates up the hierarchy', async () => {
    const ph = await login(EMAIL.projectHead)
    const r = await api().post(`${P}/workflow/events`).set(auth(ph.token)).send({ module: 'CBR', event: 'Submit', refId: 'CBR-T-1', nextAction: { title: 'Verify CBR', dueHours: 1 } })
    expect(r.body.task.assignedTo).toBe('EMP-005')
    const res = await runEscalations(Date.now() + 27 * 3600_000) // 26 h late → L3 (frontend rule: late >= afterHours - 24)
    expect(res.escalated).toBeGreaterThanOrEqual(1)
    const t = await Task.findOne({ refId: 'CBR-T-1' }).lean()
    expect(t!.status).toBe('Overdue')
    expect(t!.escalationLevel).toBe(3)
    const esc = await EmailLog.findOne({ refId: 'CBR-T-1', event: 'Overdue' }).lean()
    expect(esc!.to).toEqual(['vikram.mehta@dexterindia.in']) // EMP-005 → EMP-004 → EMP-003
    const again = await runEscalations(Date.now() + 27 * 3600_000)
    expect(again.escalated).toBe(0)
  })

  it('templates: edit creates a new version; generic templates cannot be deactivated; ops cannot edit', async () => {
    const admin = await login(EMAIL.admin)
    const u = await api().patch(`${P}/workflow/templates/CBR_SUBMIT`).set(auth(admin.token)).send({ subject: 'CBR {Record_ID} awaiting check', note: 'shorter' })
    expect(u.status).toBe(200)
    expect(u.body.version).toBe(2)
    const v = await api().get(`${P}/workflow/templates/CBR_SUBMIT/versions`).set(auth(admin.token))
    expect(v.body.versions).toHaveLength(2)
    expect((await api().post(`${P}/workflow/templates/GENERIC_SUBMIT/status`).set(auth(admin.token)).send({ status: 'Inactive' })).status).toBe(400)
    const list = await api().get(`${P}/workflow/templates`).set(auth(admin.token))
    expect(list.body.items.filter((t: any) => t.code.startsWith('GENERIC_'))).toHaveLength(10)
    const ops = await login(EMAIL.ops)
    expect((await api().patch(`${P}/workflow/templates/CBR_SUBMIT`).set(auth(ops.token)).send({ subject: 'x x x' })).status).toBe(403)
  })

  it('employee exit moves reportees, ownership and open tasks to the replacement', async () => {
    const admin = await login(EMAIL.admin)
    const ph = await login(EMAIL.projectHead)
    await api().post(`${P}/workflow/events`).set(auth(ph.token)).send({ module: 'ALF', event: 'Submit', refId: 'ALF-T-1', nextAction: { title: 'Verify ALF' } })
    const r = await api().post(`${P}/employees/EMP-006/exit`).set(auth(admin.token)).send({ replacementId: 'EMP-005', reason: 'Resigned' })
    expect(r.status).toBe(200)
    expect(r.body.tasksReassigned).toBeGreaterThanOrEqual(1)
    expect((await Task.findOne({ refId: 'ALF-T-1' }).lean())!.assignedTo).toBe('EMP-005')
    const chain = await api().get(`${P}/employees/EMP-006/chain`).set(auth(admin.token))
    expect(chain.body.chain[0].employeeId).toBe('EMP-005')
  })
})

describe('transfers, maker-checker and audit', () => {
  it('full approval chain: final approval is Super Admin only, requester cannot approve, remap keeps history', async () => {
    const ph = await login(EMAIL.projectHead)
    const sa = await login(EMAIL.superAdmin)
    const admin = await login(EMAIL.admin)
    const fr = await Franchise.findOne({ tier: 'Franchise', 'parent.kind': 'MF', status: 'Active' }).lean()
    const target = await Franchise.findOne({ tier: 'Master', status: 'Active', frId: { $ne: fr!.parent.id } }).lean()
    const c = await api().post(`${P}/transfers`).set(auth(sa.token)).send({ type: 'FR to FR/MF', subjectIds: [fr!.frId], scope: 'FR', next: { kind: 'MF', id: target!.frId }, reason: 'Territory realignment', effectiveDate: '2026-12-01' })
    expect(c.status).toBe(201)
    const id = c.body.transferId
    expect((await api().post(`${P}/transfers/${id}/noc`).set(auth(ph.token)).send({ noc: 'NOC.pdf' })).body.stage).toBe(2)
    expect((await api().post(`${P}/transfers/${id}/accept`).set(auth(ph.token)).send({})).body.stage).toBe(3)
    // early final approval is refused (wrong stage)
    expect((await api().post(`${P}/transfers/${id}/approve`).set(auth(sa.token)).send({ remark: 'ok go' })).status).toBe(409)
    expect((await api().post(`${P}/transfers/${id}/verify`).set(auth(admin.token)).send({})).body.stage).toBe(4)
    // Admin / Project Head cannot give final approval
    const notSa = await api().post(`${P}/transfers/${id}/approve`).set(auth(admin.token)).send({ remark: 'approve' })
    expect(notSa.status).toBe(403)
    expect(notSa.body.error.code).toBe('ROLE_REQUIRED')
    // Super Admin raised it → maker-checker
    const own = await api().post(`${P}/transfers/${id}/approve`).set(auth(sa.token)).send({ remark: 'approve' })
    expect(own.status).toBe(403)
    expect(own.body.error.code).toBe('MAKER_CHECKER')
  })

  it('transfer raised by Project Head is completed by Super Admin; history and audit preserved', async () => {
    const ph = await login(EMAIL.projectHead)
    const sa = await login(EMAIL.superAdmin)
    const admin = await login(EMAIL.admin)
    const fr = await Franchise.findOne({ tier: 'Franchise', 'parent.kind': 'MF', status: 'Active', frId: { $ne: 'FR-UP-00305' } }).skip(5).lean()
    const target = await Franchise.findOne({ tier: 'Master', status: 'Active', frId: { $ne: fr!.parent.id } }).skip(3).lean()
    const id = (await api().post(`${P}/transfers`).set(auth(ph.token)).send({ type: 'FR to FR/MF', subjectIds: [fr!.frId], scope: 'FR', next: { kind: 'MF', id: target!.frId }, reason: 'Franchisee request', effectiveDate: '2026-12-01' })).body.transferId
    // the requester cannot verify their own transfer
    expect((await api().post(`${P}/transfers/${id}/noc-override`).set(auth(sa.token)).send({ remark: 'Director call' })).body.stage).toBe(2)
    await api().post(`${P}/transfers/${id}/accept`).set(auth(ph.token)).send({})
    expect((await api().post(`${P}/transfers/${id}/verify`).set(auth(ph.token)).send({})).body.error.code).toBe('MAKER_CHECKER')
    await api().post(`${P}/transfers/${id}/verify`).set(auth(admin.token)).send({})
    const ok = await api().post(`${P}/transfers/${id}/approve`).set(auth(sa.token)).send({ remark: 'Approved after review' })
    expect(ok.status).toBe(200)
    expect(ok.body.status).toBe('Completed')
    const after = await Franchise.findOne({ frId: fr!.frId }).lean()
    expect(after!.parent.id).toBe(target!.frId)
    expect(after!.mappingHistory[0]).toMatchObject({ transferId: id, approvedBy: 'Paras Dubey' })
    expect(after!.mappingHistory[0]!.from!.id).toBe(fr!.parent.id)
    expect(after!.mappingHistory.length).toBe(fr!.mappingHistory.length + 1)
    const audit = await AuditLog.find({ ref: { $in: [id, fr!.frId] } }).lean()
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['Transfer requested', 'Transfer approved & completed', 'Parent mapping changed']))
  })

  // client 09.12.2026: no separate Master Data approval of the site account — the maker-checker is on the Finance
  // settlement mapping (and A/C change request); once approved there it is in force on the site at once.
  it('maker-checker on account mapping: the mapper cannot approve (Finance settlement mapping → Site Master)', async () => {
    const fin = await login(EMAIL.finance)
    const site = (await Site.findOne({ atmId: { $exists: true, $ne: null } }).lean())!
    const body = { atmId: site.atmId, mappingType: 'WLA', nameAsPerBank: 'Test Holder', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', aadhaarLinkedMobile: '9876543210', emailId: 'holder@example.test', city: 'Main', effectiveDate: '2026-12-01', submit: true }
    const c = await api().post(`${P}/finance/settlement-mappings`).set(auth(fin.token)).send(body)
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    const own = await api().post(`${P}/finance/settlement-mappings/${c.body.recordId}/approve`).set(auth(fin.token)).send({})
    expect(own.body.error.code).toBe('MAKER_CHECKER')
    expect((await Site.findOne({ siteId: site.siteId }).lean())!.account?.accountNo).not.toBe('123456789012')
    const admin = await login(EMAIL.admin)
    const ok = await api().post(`${P}/finance/settlement-mappings/${c.body.recordId}/approve`).set(auth(admin.token)).send({})
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    const s = (await Site.findOne({ siteId: site.siteId }).lean())!
    expect(s.account).toMatchObject({ accountNo: '123456789012', approval: 'Approved', settlement: 'Active' })
    // the old Site Master approval step is gone
    expect((await api().post(`${P}/sites/${site.siteId}/account/decision`).set(auth(admin.token)).send({ decision: 'Approved' })).status).toBe(404)
  })

  it('exit requires the checklist and Super Admin; franchise becomes Exited and its network is remapped', async () => {
    const ph = await login(EMAIL.projectHead)
    const sa = await login(EMAIL.superAdmin)
    const mf = await Franchise.findOne({ tier: 'Master', status: 'Active' }).skip(7).lean()
    const kids = await Franchise.countDocuments({ 'parent.id': mf!.frId })
    const e = await api().post(`${P}/exits`).set(auth(ph.token)).send({ frId: mf!.frId, reason: 'Closing business' })
    expect(e.status).toBe(201)
    const id = e.body.exitId
    expect((await api().post(`${P}/exits/${id}/approve`).set(auth(sa.token)).send({ remark: 'approve now' })).body.error.code).toBe('EXIT_CHECKLIST_INCOMPLETE')
    await api().patch(`${P}/exits/${id}/checklist`).set(auth(ph.token)).send({ settlementCleared: true, documentsReturned: true, nocIssued: true })
    expect((await api().post(`${P}/exits/${id}/approve`).set(auth(ph.token)).send({ remark: 'approve now' })).status).toBe(403)
    const ok = await api().post(`${P}/exits/${id}/approve`).set(auth(sa.token)).send({ remark: 'All cleared' })
    expect(ok.status).toBe(200)
    expect(ok.body.result.remapped).toHaveLength(kids)
    expect((await Franchise.findOne({ frId: mf!.frId }).lean())!.status).toBe('Exited')
    expect(await Franchise.countDocuments({ 'parent.id': mf!.frId })).toBe(0)
  })

  it('every mutating request is audited (incl. denied ones) and the audit log is immutable', async () => {
    const ops = await login(EMAIL.ops)
    await api().post(`${P}/franchises`).set(auth(ops.token)).send({ name: 'Denied Co', tier: 'Franchise', state: 'Delhi', city: 'New Delhi', parent: { kind: 'Company' } })
    await sleep(150)
    const denied = await AuditLog.findOne({ category: 'request', path: `${P}/franchises`, 'actor.userId': 'USR-003' }).lean()
    expect(denied).toMatchObject({ statusCode: 403, outcome: 'failure' })
    const ph = await login(EMAIL.projectHead)
    const c = await api().post(`${P}/franchises`).set(auth(ph.token)).send({ name: 'Fresh Cash Point', tier: 'Franchise', state: 'Delhi', city: 'New Delhi', parent: { kind: 'Company' } })
    expect(c.status).toBe(201)
    const entry = await AuditLog.findOne({ entity: 'Franchise', ref: c.body.frId, action: 'Franchise created' }).lean()
    expect(entry!.actor).toMatchObject({ userId: 'USR-006', role: 'Project Head' })
    expect(entry!.ip).toBeTruthy()
    await expect(AuditLog.updateOne({ _id: entry!._id }, { action: 'tampered' })).rejects.toThrow(/immutable/)
    await expect(AuditLog.deleteOne({ _id: entry!._id })).rejects.toThrow(/immutable/)
    const admin = await login(EMAIL.admin)
    const list = await api().get(`${P}/audit?category=security&limit=5`).set(auth(admin.token))
    expect(list.status).toBe(200)
    expect(list.body.items.length).toBeGreaterThan(0)
  })
})

describe('file upload', () => {
  it('accepts a real PDF, rejects a fake one and other types', async () => {
    const ph = await login(EMAIL.projectHead)
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF')
    const ok = await api().post(`${P}/files`).set(auth(ph.token)).field('purpose', 'NOC').attach('file', pdf, 'noc.pdf')
    expect(ok.status).toBe(201)
    expect(ok.body.mimeType).toBe('application/pdf')
    expect(ok.body.storageKey).toBeUndefined()
    const dl = await api().get(`${P}/files/${ok.body.fileId}/download`).set(auth(ph.token))
    expect(dl.status).toBe(200)
    const fake = await api().post(`${P}/files`).set(auth(ph.token)).attach('file', Buffer.from('not a pdf'), 'evil.pdf')
    expect(fake.body.error.code).toBe('FILE_CONTENT_MISMATCH')
    const exe = await api().post(`${P}/files`).set(auth(ph.token)).attach('file', Buffer.from('MZ'), 'x.exe')
    expect(exe.body.error.code).toBe('FILE_TYPE_NOT_ALLOWED')
  })
})
