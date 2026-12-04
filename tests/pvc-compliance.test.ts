import { beforeAll, describe, expect, it } from 'vitest'
import { DAY } from '../src/lib/misc.js'
import { LegalEvent, LegalPvc } from '../src/modules/legal/model.js'
import { PvcCertificate, PvcNotification, PvcPerson } from '../src/modules/legal/pvcModel.js'
import { addDays, checkPvcCompliance, istToday, runPvcDaily } from '../src/modules/legal/pvcService.js'
import { User } from '../src/modules/users/model.js'
import { Task } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

const B = `${P}/legal/pvc-compliance`
let legal: string, sub: string, ph: string, admin: string, sa: string, field: string, eng: string, fr: string, mis: string
beforeAll(async () => {
  await User.updateOne({ email: EMAIL.field }, { mustChangePassword: false })
  ;[legal, sub, ph, admin, sa, field, eng, fr, mis] = (await Promise.all([EMAIL.legal, EMAIL.subAdmin, EMAIL.projectHead, EMAIL.admin, EMAIL.superAdmin, EMAIL.field, EMAIL.engineer, EMAIL.franchisee, EMAIL.mis].map(async (e) => (await login(e)).token))) as string[] as [string, string, string, string, string, string, string, string, string]
})
const T = () => istToday()
const cert = { certificateNumber: 'UPPV/2026/77001', issuingAuthority: 'SSP Lucknow', policeStation: 'Aliganj', fileName: 'pvc.pdf', fileSizeKb: 320 }

describe('seeded person-level PVC register', () => {
  it('derives statuses from dates and serves the dashboard to Legal only', async () => {
    const d = await api().get(`${B}/dashboard`).set(auth(legal))
    expect(d.status).toBe(200)
    expect(d.body.applicable).toBeGreaterThan(5)
    expect(d.body.compliant + d.body.nonCompliant).toBe(d.body.applicable)
    expect(d.body.expired).toBeGreaterThanOrEqual(1)
    expect(d.body.expiring).toBeGreaterThanOrEqual(1)
    expect(d.body.byFranchise.length).toBeGreaterThan(1)
    expect(d.body.buckets['0-7'] + d.body.buckets['8-15'] + d.body.buckets['16-30']).toBeGreaterThan(0)
    expect((await checkPvcCompliance('EMP-012')).reason).toBe('PVC_EXPIRED')
    expect((await checkPvcCompliance('EMP-013')).complianceStatus).toBe('COMPLIANT')
    expect((await checkPvcCompliance('EMP-014')).status).toBe('Expiring soon')
    expect((await checkPvcCompliance('EMP-001')).complianceStatus).toBe('NOT_REQUIRED') // no person record
    // field roles have no Legal rights: the staff register stays closed to them
    for (const t of [field, eng]) expect((await api().get(`${B}/persons`).set(auth(t))).status).toBe(403)
    expect((await api().get(`${B}/persons`).set(auth(fr))).status).toBe(403)
    const list = await api().get(`${B}/persons`).query({ compliance: 'NON_COMPLIANT' }).set(auth(mis))
    expect(list.status).toBe(200)
    expect(list.body.items.every((r: any) => r.compliance.complianceStatus === 'NON_COMPLIANT')).toBe(true)
    expect((await api().get(`${B}/persons/export.csv`).set(auth(legal))).status).toBe(200)
  })
})

describe('submit → verify → approve with maker-checker and lock', () => {
  let personId: string, v1: string
  it('enrols a person from the employee master (policy decides mandatory)', async () => {
    const r = await api().post(`${B}/persons`).set(auth(sub)).send({ personType: 'Team Member', employeeId: 'EMP-008' })
    expect(r.status).toBe(201)
    personId = r.body.personId
    expect(r.body).toMatchObject({ name: 'Sanjay Gupta', pvcMandatory: true, complianceStatus: 'NON_COMPLIANT', complianceReason: 'PVC_NOT_SUBMITTED' })
    expect((await api().post(`${B}/persons`).set(auth(sub)).send({ personType: 'Team Member', employeeId: 'EMP-008' })).status).toBe(409)
    expect((await api().post(`${B}/persons`).set(auth(mis)).send({ personType: 'Consultant', name: 'X Y' })).status).toBe(403)
  })

  it('runs the three-person workflow and locks the approved certificate', async () => {
    const up = await api().post(`${B}/persons/${personId}/certificates`).set(auth(sub)).send({ ...cert, issueDate: addDays(T(), -10), expiryDate: addDays(T(), 355) })
    expect(up.status).toBe(201)
    v1 = up.body.certId
    expect(up.body.status).toBe('Submitted')
    // a second upload while one is in progress is refused
    expect((await api().post(`${B}/persons/${personId}/certificates`).set(auth(sub)).send({ ...cert, issueDate: addDays(T(), -10), expiryDate: addDays(T(), 355) })).body.error.code).toBe('PVC_IN_PROGRESS')
    // Sub-Admin is not a verifier; Admin is not a verifier by default
    expect((await api().post(`${B}/certificates/${v1}/verify`).set(auth(admin)).send({ decision: 'Verified' })).body.error.code).toBe('PVC_ROLE')
    // approval before verification is refused
    expect((await api().post(`${B}/certificates/${v1}/approve`).set(auth(admin)).send({ decision: 'Approved' })).body.error.code).toBe('INVALID_STATE')
    const ver = await api().post(`${B}/certificates/${v1}/verify`).set(auth(legal)).send({ decision: 'Verified' })
    expect(ver.status).toBe(200)
    expect(ver.body).toMatchObject({ status: 'Verified', verificationStatus: 'Verified' })
    expect((await checkPvcCompliance(personId)).reason).toBe('PVC_PENDING_APPROVAL')
    // Legal Team is not an approver
    expect((await api().post(`${B}/certificates/${v1}/approve`).set(auth(legal)).send({ decision: 'Approved' })).body.error.code).toBe('PVC_ROLE')
    const ap = await api().post(`${B}/certificates/${v1}/approve`).set(auth(admin)).send({ decision: 'Approved' })
    expect(ap.status).toBe(200)
    expect(ap.body).toMatchObject({ status: 'Approved', approvalStatus: 'Approved', locked: true, isCurrent: true })
    expect((await checkPvcCompliance('EMP-008')).complianceStatus).toBe('COMPLIANT')
    // locked: no edit, no delete, no replacement outside the renewal window
    expect((await api().patch(`${B}/certificates/${v1}`).set(auth(legal)).send({ expiryDate: addDays(T(), 400) })).body.error.code).toBe('LOCKED')
    expect((await api().delete(`${B}/certificates/${v1}`).set(auth(legal)).send({ reason: 'cleanup' })).body.error.code).toBe('LOCKED')
    expect((await api().post(`${B}/persons/${personId}/certificates`).set(auth(sub)).send({ ...cert, issueDate: addDays(T(), -1), expiryDate: addDays(T(), 364) })).body.error.code).toBe('PVC_LOCKED')
    const events = (await LegalEvent.find({ ref: personId }).lean()).map((e) => e.event)
    expect(events).toEqual(expect.arrayContaining(['PVC_REQUIREMENT_ENABLED', 'PVC_UPLOADED', 'PVC_VERIFIED', 'PVC_APPROVED', 'PVC_LOCKED', 'PVC_COMPLIANCE_CHANGED']))
  })

  it('maker-checker: the submitter cannot verify and the verifier cannot approve', async () => {
    const p = await api().post(`${B}/persons`).set(auth(legal)).send({ personType: 'Franchise Staff', name: 'Test Staff One', frId: 'FR-UP-00305' })
    expect(p.status).toBe(201)
    const up = await api().post(`${B}/persons/${p.body.personId}/certificates`).set(auth(legal)).send({ ...cert, issueDate: addDays(T(), -3), expiryDate: addDays(T(), 362) })
    expect((await api().post(`${B}/certificates/${up.body.certId}/verify`).set(auth(legal)).send({ decision: 'Verified' })).body.error.code).toBe('MAKER_CHECKER')
    // policy: let Admin verify too, then Admin may not also approve
    expect((await api().put(`${B}/policy`).set(auth(legal)).send({ verifierRoles: ['Legal Team', 'Admin'] })).status).toBe(403)
    expect((await api().put(`${B}/policy`).set(auth(admin)).send({ verifierRoles: ['Legal Team', 'Admin'] })).status).toBe(200)
    await api().post(`${B}/certificates/${up.body.certId}/verify`).set(auth(admin)).send({ decision: 'Verified' }).expect(200)
    expect((await api().post(`${B}/certificates/${up.body.certId}/approve`).set(auth(admin)).send({ decision: 'Approved' })).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${B}/certificates/${up.body.certId}/approve`).set(auth(ph)).send({ decision: 'Rejected' })).body.error.code).toBe('REASON_REQUIRED')
    await api().post(`${B}/certificates/${up.body.certId}/approve`).set(auth(ph)).send({ decision: 'Approved' }).expect(200)
    await api().put(`${B}/policy`).set(auth(admin)).send({ verifierRoles: ['Legal Team'] }).expect(200)
  })

  it('management modification request → re-upload → new version; old version kept', async () => {
    expect((await api().post(`${B}/certificates/${v1}/request-modification`).set(auth(admin)).send({ code: 'NOPE', remark: 'x' })).status).toBe(400)
    const m = await api().post(`${B}/certificates/${v1}/request-modification`).set(auth(admin)).send({ code: 'INCORRECT_DETAILS', remark: 'Father name is wrong on the certificate' })
    expect(m.status).toBe(200)
    expect(m.body.status).toBe('Modification required')
    expect((await PvcPerson.findOne({ personId }).lean())!.reuploadAllowed).toBe(true)
    expect((await checkPvcCompliance(personId)).reason).toBe('PVC_MODIFICATION_REQUIRED')
    const v2 = await api().post(`${B}/persons/${personId}/certificates`).set(auth(sub)).send({ ...cert, certificateNumber: 'UPPV/2026/77002', issueDate: addDays(T(), -2), expiryDate: addDays(T(), 363) })
    expect(v2.status).toBe(201)
    expect(v2.body).toMatchObject({ versionNo: 2, replaces: v1 })
    await api().post(`${B}/certificates/${v2.body.certId}/start-verification`).set(auth(legal)).expect(200)
    await api().post(`${B}/certificates/${v2.body.certId}/verify`).set(auth(legal)).send({ decision: 'Verified' }).expect(200)
    await api().post(`${B}/certificates/${v2.body.certId}/approve`).set(auth(ph)).send({ decision: 'Approved' }).expect(200)
    const old = (await PvcCertificate.findOne({ certId: v1 }).lean())!
    expect(old).toMatchObject({ status: 'Superseded', isCurrent: false, supersededBy: v2.body.certId, certificateNumber: 'UPPV/2026/77001' })
    const det = await api().get(`${B}/persons/${personId}`).set(auth(legal))
    expect(det.body.certificates.map((c: any) => c.versionNo)).toEqual([2, 1])
    expect(det.body.compliance.complianceStatus).toBe('COMPLIANT')
  })
})

describe('compliance guard on task assignment + overrides', () => {
  const task = (assigneeId: string) => ({ title: 'Collect dak from bank', priority: 'Medium', department: 'Operations', assigneeId, dueAt: new Date(Date.now() + 3 * DAY).toISOString() })
  it('hard-blocks an expired PVC, warns (allows) a pending one; an override lifts the block', async () => {
    const r = await api().post(`${P}/tasks`).set(auth(sa)).send(task('EMP-012'))
    expect(r.status).toBe(403)
    expect(r.body.error.code).toBe('PVC_COMPLIANCE_REQUIRED')
    expect(r.body.error.details).toMatchObject({ reason: 'PVC_EXPIRED', level: 'Hard block' })
    expect(await LegalEvent.countDocuments({ event: 'PVC_COMPLIANCE_BLOCKED' })).toBeGreaterThan(0)
    expect((await api().post(`${P}/tasks`).set(auth(sa)).send(task('EMP-005'))).status).toBe(201) // pending verification = Warning
    const neha = (await PvcPerson.findOne({ employeeId: 'EMP-012' }).lean())!
    // overrides: policy roles only, reason + limited validity
    expect((await api().post(`${B}/persons/${neha.personId}/overrides`).set(auth(legal)).send({ reason: 'Renewal applied at the police station', endDate: addDays(T(), 10) })).body.error.code).toBe('PVC_ROLE')
    expect((await api().post(`${B}/persons/${neha.personId}/overrides`).set(auth(sa)).send({ reason: 'Renewal applied at the police station', endDate: addDays(T(), 200) })).body.error.code).toBe('OVERRIDE_TOO_LONG')
    const o = await api().post(`${B}/persons/${neha.personId}/overrides`).set(auth(sa)).send({ reason: 'Renewal applied at the police station', endDate: addDays(T(), 10) })
    expect(o.status).toBe(201)
    expect((await checkPvcCompliance('EMP-012')).override?.overrideId).toBe(o.body.overrideId)
    expect((await api().post(`${P}/tasks`).set(auth(sa)).send(task('EMP-012'))).status).toBe(201)
    const rep = await api().get(`${B}/overrides`).query({ status: 'Active' }).set(auth(legal))
    expect(rep.body.items.some((x: any) => x.overrideId === o.body.overrideId && x.person.name === 'Neha Sharma')).toBe(true)
    await api().post(`${B}/overrides/${o.body.overrideId}/revoke`).set(auth(admin)).send({ reason: 'Renewal rejected' }).expect(200)
    expect((await api().post(`${P}/tasks`).set(auth(sa)).send(task('EMP-012'))).status).toBe(403)
  })
})

describe('site PVC register lock', () => {
  it('Active records cannot be edited or deleted; a modification request unlocks and keeps history', async () => {
    const rec = (await LegalPvc.findOne({ deleted: false, status: 'Active' }).lean())!
    expect((await api().patch(`${P}/legal/pvc/${rec.pvcId}`).set(auth(legal)).send({ expiryDate: '2030-01-01' })).body.error.code).toBe('LOCKED')
    expect((await api().patch(`${P}/legal/pvc/${rec.pvcId}`).set(auth(legal)).send({ remark: 'Original seen at office' })).status).toBe(200)
    expect((await api().delete(`${P}/legal/pvc/${rec.pvcId}`).set(auth(legal)).send({ reason: 'Duplicate entry' })).body.error.code).toBe('LOCKED')
    expect((await api().post(`${P}/legal/pvc/${rec.pvcId}/request-modification`).set(auth(sub)).send({ reason: 'Wrong expiry' })).status).toBe(403) // needs Legal Approve
    const m = await api().post(`${P}/legal/pvc/${rec.pvcId}/request-modification`).set(auth(legal)).send({ reason: 'Wrong expiry entered' })
    expect(m.status).toBe(200)
    expect(m.body.status).toBe('Pending')
    expect(m.body.versions).toHaveLength(1)
    expect(m.body.versions[0]).toMatchObject({ status: 'Active', expiryDate: rec.expiryDate })
    expect((await api().patch(`${P}/legal/pvc/${rec.pvcId}`).set(auth(legal)).send({ expiryDate: '2030-01-01' })).status).toBe(200)
  })
})

describe('self-service My PVC (no Legal rights needed)', () => {
  it('field officer sees own compliant PVC; a locked PVC cannot be replaced early', async () => {
    const r = await api().get(`${P}/my/pvc`).set(auth(field))
    expect(r.status).toBe(200)
    expect(r.body.person).toMatchObject({ name: 'Manoj Kumar', personType: 'Field Executive' })
    expect(r.body.person.compliance.complianceStatus).toBe('COMPLIANT')
    expect(r.body.person.certificates.length).toBeGreaterThanOrEqual(2) // history kept
    expect(r.body.reports.some((x: any) => x.name === 'Ajay Chauhan')).toBe(true) // team view
    const up = await api().post(`${P}/my/pvc/upload`).set(auth(field)).send({ ...cert, issueDate: addDays(T(), -1), expiryDate: addDays(T(), 364) })
    expect(up.body.error.code).toBe('PVC_LOCKED')
  })
  it('engineer in the renewal window views, acknowledges and uploads a renewal', async () => {
    const r = await api().get(`${P}/my/pvc`).set(auth(eng))
    expect(r.body.person.compliance.status).toBe('Expiring soon')
    const open = r.body.notifications.find((n: any) => n.type === '15_DAY')
    expect(open).toBeTruthy()
    expect((await PvcNotification.findOne({ notificationId: open.notificationId }).lean())!.status).toBe('Viewed')
    const ak = await api().post(`${P}/my/pvc/notifications/${open.notificationId}/acknowledge`).set(auth(eng)).send({})
    expect(ak.status).toBe(200)
    expect((await api().post(`${P}/my/pvc/notifications/PVN-000003/acknowledge`).set(auth(eng)).send({})).status).toBe(404) // someone else's
    const up = await api().post(`${P}/my/pvc/upload`).set(auth(eng)).send({ ...cert, issueDate: addDays(T(), -2), expiryDate: addDays(T(), 363) })
    expect(up.status).toBe(201)
    expect(up.body).toMatchObject({ status: 'Submitted', source: 'Self-service', versionNo: 2 })
    // still compliant on the approved version while the renewal is verified
    const c = await checkPvcCompliance('EMP-014')
    expect(c).toMatchObject({ compliant: true, pendingPvcId: up.body.certId, actionRequired: 'AWAIT_VERIFICATION' })
  })
  it('franchisee sees own PVC and franchise staff, uploads for a staff member', async () => {
    const r = await api().get(`${P}/my/pvc`).set(auth(fr))
    expect(r.status).toBe(200)
    expect(r.body.person.personType).toBe('Franchisee')
    const rakesh = r.body.team.find((t: any) => t.name === 'Rakesh Yadav')
    expect(rakesh.compliance.reason).toBe('PVC_REJECTED')
    const up = await api().post(`${P}/my/pvc/upload`).set(auth(fr)).send({ ...cert, personId: rakesh.personId, source: 'Mobile app', issueDate: addDays(T(), -4), expiryDate: addDays(T(), 361) })
    expect(up.status).toBe(201)
    expect(up.body.source).toBe('Mobile app')
    const stranger = (await PvcPerson.findOne({ frId: { $ne: 'FR-UP-00305' }, personType: 'Franchise Staff' }).lean())!
    expect((await api().post(`${P}/my/pvc/upload`).set(auth(fr)).send({ ...cert, personId: stranger.personId, issueDate: addDays(T(), -4), expiryDate: addDays(T(), 361) })).status).toBe(404)
    const st = await api().post(`${P}/my/pvc/staff`).set(auth(fr)).send({ name: 'New Guard' })
    expect(st.status).toBe(201)
    expect(st.body).toMatchObject({ frId: 'FR-UP-00305', personType: 'Franchise Staff', pvcMandatory: true })
  })
  it('a staff user without a record is enrolled on first upload', async () => {
    const r = await api().get(`${P}/my/pvc`).set(auth(mis))
    expect(r.body.person).toBeNull()
    const up = await api().post(`${P}/my/pvc/upload`).set(auth(mis)).send({ ...cert, issueDate: addDays(T(), -4), expiryDate: addDays(T(), 361) })
    expect(up.status).toBe(201)
    expect((await PvcPerson.findOne({ employeeId: 'EMP-004' }).lean())!).toMatchObject({ personType: 'Employee', userId: 'USR-008' })
  })
})

// last: the job runs with future dates and expires seeded certificates
describe('daily job: expiry, reminders, acknowledgement, escalation, exit', () => {
  it('sends the 30-day reminder once, expires the certificate and escalates unacknowledged reminders', async () => {
    const p = await api().post(`${B}/persons`).set(auth(sub)).send({ personType: 'Franchise Staff', frId: 'FR-UP-00305', name: 'Reminder Person', email: 'reminder.person@example.com', managerEmployeeId: 'EMP-009' })
    expect(p.status).toBe(201)
    const id = p.body.personId
    const certId = 'PVCC-T0001'
    await PvcCertificate.create({ certId, personId: id, versionNo: 1, isCurrent: true, certificateNumber: 'C1', issueDate: addDays(T(), -335), expiryDate: addDays(T(), 30), fileName: 'x.pdf', status: 'Approved', verificationStatus: 'Verified', approvalStatus: 'Approved', locked: true, source: 'Workspace', deleted: false, createdBy: 'USR-007' })
    await runPvcDaily(T())
    await runPvcDaily(T())
    const n30 = await PvcNotification.find({ personId: id, type: '30_DAY' }).lean()
    expect(n30).toHaveLength(1)
    expect(n30[0]).toMatchObject({ status: 'Delivered', priority: 'Medium' })
    // day 7: one 7-day alert, then daily
    await runPvcDaily(addDays(T(), 23))
    await runPvcDaily(addDays(T(), 24))
    expect(await PvcNotification.countDocuments({ personId: id, type: '7_DAY' })).toBe(1)
    expect(await PvcNotification.countDocuments({ personId: id, type: 'DAILY' })).toBe(1)
    expect(await PvcNotification.countDocuments({ personId: id, type: '15_DAY' })).toBe(0) // skipped straight to the 7-day window
    // past expiry → Expired, daily expired alert escalated to the manager at once
    const day31 = addDays(T(), 31)
    const r = await runPvcDaily(day31)
    expect(r.expired).toBeGreaterThanOrEqual(1)
    expect((await PvcCertificate.findOne({ certId }).lean())!.status).toBe('Expired')
    const exp = (await PvcNotification.findOne({ personId: id, type: 'EXPIRED_DAILY' }).lean())!
    expect(exp.escalationLevel).toBe(1)
    expect(exp.escalations[0]!.to).toContain('Rohit Verma')
    expect((await checkPvcCompliance(id)).reason).toBe('PVC_EXPIRED')
    // still unacknowledged after 2 × escalateAfterDays → compliance escalation + follow-up task
    await runPvcDaily(day31, Date.now() + 5 * DAY)
    expect((await PvcNotification.findOne({ notificationId: exp.notificationId }).lean())!.escalationLevel).toBe(2)
    expect(await Task.countDocuments({ refId: id, module: 'Legal' })).toBe(1)
    // the franchisee acknowledges from self-service (person is in the franchise)
    const ack = await api().post(`${P}/my/pvc/notifications/${exp.notificationId}/acknowledge`).set(auth(fr)).send({})
    expect(ack.status).toBe(200)
    expect(ack.body.status).toBe('Acknowledged')
    const rep = await api().get(`${B}/notifications`).query({ personId: id }).set(auth(legal))
    expect(rep.body.items.find((x: any) => x.notificationId === exp.notificationId).acknowledgedBy).toBe('Ranjeet Pal')
    // exit: monitoring stops, open reminders cancelled; re-activation re-checks
    await api().post(`${B}/persons/${id}/exit`).set(auth(legal)).send({ reason: 'Franchise closed' }).expect(200)
    expect(await PvcNotification.countDocuments({ personId: id, status: { $in: ['Delivered', 'Viewed', 'Pending'] } })).toBe(0)
    const before = await PvcNotification.countDocuments({ personId: id })
    await runPvcDaily(addDays(T(), 32))
    expect(await PvcNotification.countDocuments({ personId: id })).toBe(before)
    expect((await checkPvcCompliance(id)).complianceStatus).toBe('EXITED')
    await api().post(`${B}/persons/${id}/reactivate`).set(auth(legal)).send({}).expect(200)
    expect((await checkPvcCompliance(id)).complianceStatus).toBe('NON_COMPLIANT')
  })
})
