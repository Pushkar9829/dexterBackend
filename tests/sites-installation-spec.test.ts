// Site Master / Site Installation spec gaps (spec site.txt, gap report 3-site-master-installation.md):
// executives are employees, functional roles + record scope, Incomplete lifecycle, AI log + photo checks,
// backend FR contact, reminders / alerts / test e-mail, Site/LOI identity + City, configurable completion rules, trend.
import { beforeAll, describe, expect, it } from 'vitest'
import { DAY } from '../src/lib/misc.js'
import { ProjectAiLog } from '../src/modules/projects/aiLog.js'
import { BizProject, SiteInstallation } from '../src/modules/projects/model.js'
import { InstallReminder, runInstallReminders } from '../src/modules/projects/reminders.js'
import { backfillExecutiveIds } from '../src/modules/projects/service.js'
import { Site } from '../src/modules/sites/model.js'
import { EmailLog, Notification, Task } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

const FR = 'FR-UP-00305'
let ph: string, admin: string, ops: string, sub: string, fr: string, sa: string
beforeAll(async () => {
  ;[ph, admin, ops, sub, fr, sa] = (await Promise.all([EMAIL.projectHead, EMAIL.admin, EMAIL.ops, EMAIL.subAdmin, EMAIL.franchisee, EMAIL.superAdmin].map(async (e) => (await login(e)).token))) as [string, string, string, string, string, string]
})

/** Every Site Master register row visible to the user (all pages). */
async function allRows(token: string) {
  const out: any[] = []
  for (let page = 1; ; page++) {
    const r = await api().get(`${P}/projects?limit=200&page=${page}`).set(auth(token))
    out.push(...r.body.items)
    if (page >= r.body.pages) return { rows: out, body: r.body }
  }
}

/** A site without any installation yet. */
async function freeSite(skip = 0, frId?: string) {
  const inst = new Set(await SiteInstallation.distinct('siteId'))
  const s = (await Site.find(frId ? { frId } : {}, { siteId: 1, atmId: 1, frId: 1, siteType: 1 }).sort('-siteId').lean()).filter((x) => !inst.has(x.siteId))
  return s[skip]!
}

describe('executives are employees', () => {
  it('dropdown lists employees by functional role; start stores ids; tasks go to the assigned CRM executive', async () => {
    const pe = (await api().get(`${P}/installations/executives?role=Project%20Executive`).set(auth(ph))).body.items
    expect(pe.map((e: any) => e.employeeId)).toEqual(expect.arrayContaining(['EMP-010', 'EMP-009']))
    const crm = (await api().get(`${P}/installations/executives?role=CRM%20Executive`).set(auth(ph))).body.items
    expect(crm.map((e: any) => e.employeeId)).toEqual(expect.arrayContaining(['EMP-005', 'EMP-006']))
    const s = await freeSite(0)
    // a non-PE employee cannot be the Project Executive
    const bad = await api().post(`${P}/installations`).set(auth(ph)).send({ site: s.siteId, executive: 'EMP-008', crmExecutive: 'EMP-006', targetDate: '2027-03-31' })
    expect(bad.body.error.code).toBe('FUNCTIONAL_ROLE_MISSING')
    const st = await api().post(`${P}/installations`).set(auth(ph)).send({ site: s.siteId, executive: 'EMP-010', crmExecutive: 'EMP-006', targetDate: '2027-03-31' })
    expect(st.status).toBe(201)
    expect(st.body.record).toMatchObject({ executiveId: 'EMP-010', executive: 'Arjun Sethi', crmExecutiveId: 'EMP-006', crmExecutive: 'Sunil Yadav' })
    const task = await Task.findOne({ refId: st.body.record.installId, status: 'Pending' }).lean()
    expect(task!.assignedTo).toBe('EMP-006') // not the old fixed EMP-005
    // Site Master ownership follows when no executive was set; legacy name input still resolves
    expect((await BizProject.findOne({ siteId: s.siteId }).lean())!.executiveId).toBeTruthy()
    // reassignment moves the open task with it
    const re = await api().post(`${P}/installations/${st.body.record.installId}/reassign`).set(auth(ph)).send({ field: 'crmExecutive', to: 'Kiran Rao', reason: 'Workload balance' })
    expect(re.body.crmExecutiveId).toBe('EMP-005')
    expect((await Task.findOne({ taskId: task!.taskId }).lean())!.assignedTo).toBe('EMP-005')
  })

  it('admin rejection returns to the submitter; employee replacement moves open work', async () => {
    const r = await SiteInstallation.findOne({ status: 'Pending Admin Approval' }).lean()
    const rej = await api().post(`${P}/installations/${r!.installId}/decision`).set(auth(admin)).send({ decision: 'Rejected', remarks: 'Signage photo unclear' })
    expect(rej.body.status).toBe('Rejected by Admin')
    // seeded submitter USR-006 = Rohit Verma (EMP-009)
    expect((await Task.findOne({ refId: r!.installId, status: 'Pending' }).lean())!.assignedTo).toBe('EMP-009')
    const open = await SiteInstallation.countDocuments({ crmExecutiveId: 'EMP-006', locked: false, status: { $ne: 'Approved' } })
    const rep = await api().post(`${P}/installations/replace-executive`).set(auth(admin)).send({ from: 'EMP-006', to: 'EMP-005', reason: 'Moved to Operations' })
    expect(rep.status).toBe(200)
    expect(rep.body.installations).toBe(open)
    expect(await SiteInstallation.countDocuments({ crmExecutiveId: 'EMP-006', locked: false, status: { $ne: 'Approved' } })).toBe(0)
    expect(await Task.countDocuments({ module: 'Site Installation', assignedTo: 'EMP-006', status: { $in: ['Pending', 'In Progress', 'Overdue'] } })).toBe(0)
  })

  it('migration links legacy executive names to employee ids', async () => {
    await SiteInstallation.updateOne({ installId: 'INS-0002' }, { $unset: { executiveId: 1, crmExecutiveId: 1 } })
    const b = await backfillExecutiveIds()
    expect(b.installs).toBeGreaterThanOrEqual(1)
    const r = await SiteInstallation.findOne({ installId: 'INS-0002' }).lean()
    expect(r!.executiveId).toBe('EMP-009')
  })
})

describe('functional roles and record scope', () => {
  it('Operations Team without a functional role cannot start; Sub-Admin with Project Executive can start but not submit', async () => {
    const s = await freeSite(1)
    const o = await api().post(`${P}/installations`).set(auth(ops)).send({ site: s.siteId, executive: 'EMP-010', crmExecutive: 'EMP-005', targetDate: '2027-03-31' })
    expect(o.status).toBe(403)
    expect(o.body.error.code).toBe('FUNCTIONAL_ROLE_REQUIRED')
    const access = (await api().get(`${P}/installations/access`).set(auth(sub))).body
    expect(access.functionalRoles).toContain('Project Executive')
    expect(access.actions).toMatchObject({ Start: true, Verify: false, Submit: false, Approve: false, Reopen: false })
    const st = await api().post(`${P}/installations`).set(auth(sub)).send({ site: s.siteId, executive: 'EMP-010', crmExecutive: 'EMP-005', targetDate: '2027-03-31' })
    expect(st.status).toBe(201)
    expect((await api().post(`${P}/installations/${st.body.record.installId}/submit`).set(auth(sub))).body.error.code).toBe('FUNCTIONAL_ROLE_REQUIRED')
  })

  it('staff without full access see only sites assigned to them', async () => {
    const list = await api().get(`${P}/installations?limit=100`).set(auth(sub))
    expect(list.status).toBe(200)
    expect(list.body.items.length).toBeGreaterThan(0)
    expect(list.body.items.every((x: any) => x.executiveId === 'EMP-010' || x.crmExecutiveId === 'EMP-010')).toBe(true)
    const other = await SiteInstallation.findOne({ executiveId: { $ne: 'EMP-010' }, crmExecutiveId: { $ne: 'EMP-010' } }).lean()
    expect((await api().get(`${P}/installations/${other!.installId}`).set(auth(sub))).status).toBe(404)
    const all = await api().get(`${P}/installations?limit=100`).set(auth(ph))
    expect(all.body.total).toBe(await SiteInstallation.countDocuments())
    const prj = await allRows(sub)
    expect(prj.rows.length).toBeGreaterThan(0)
    expect(prj.rows.length).toBeLessThan(await Site.countDocuments())
    expect(prj.rows.every((r: any) => r.executiveId === 'EMP-010' || r.installation?.executiveId === 'EMP-010' || r.installation?.crmExecutiveId === 'EMP-010')).toBe(true)
  })

  it('Site Master creation needs the Onboarding Executive role or full access', async () => {
    // Project Team has no seeded user here: full-access Project Head creates; the guard reports the role for others
    const access = (await api().get(`${P}/installations/access`).set(auth(ops))).body
    expect(access.actions.CreateSite).toBe(false)
  })
})

describe('lifecycle: Incomplete = mandatory item pending; Overdue is separate', () => {
  it('started projects with pending categories are Incomplete; Active has nothing pending', async () => {
    const { rows, body } = await allRows(ph)
    const r = { body }
    expect(rows.filter((x) => x.lifecycle === 'Incomplete').every((x) => x.pending.length > 0)).toBe(true)
    expect(rows.filter((x) => x.lifecycle === 'Active').every((x) => x.pending.length === 0)).toBe(true)
    expect(rows.some((x) => typeof x.overdue === 'boolean')).toBe(true)
    expect(r.body.overdueCount).toBe(rows.filter((x) => x.overdue).length)
    const sum = (await api().get(`${P}/projects/summary`).set(auth(ph))).body
    expect(sum.lifecycle.Incomplete).toBe(rows.filter((x) => x.lifecycle === 'Incomplete').length)
  })
})

describe('AI log, server AI summary and photo checks', () => {
  it('AI summary is computed on the server for a period, includes quarterly trend and KPIs, and is logged with feedback', async () => {
    const r = await api().get(`${P}/projects/ai-summary?days=180`).set(auth(ph))
    expect(r.status).toBe(200)
    expect(r.body.period.days).toBe(180)
    expect(r.body.trend.quarterly).toHaveLength(8)
    expect(r.body.trend.monthly).toHaveLength(12)
    expect(r.body.kpis).toHaveProperty('approvalTatDays')
    expect(r.body.summary).toMatch(/incomplete/)
    const run = await ProjectAiLog.findOne({ runId: r.body.runId }).lean()
    expect(run).toMatchObject({ module: 'Projects', kind: 'site-master-overview', version: r.body.ruleVersion })
    expect(run!.by.userId).toBeTruthy()
    const fb = await api().post(`${P}/projects/ai-log/${r.body.runId}/feedback`).set(auth(ph)).send({ rating: 'Helpful', comment: 'Good' })
    expect(fb.body.feedback).toHaveLength(1)
    const client = await api().post(`${P}/projects/ai-log`).set(auth(ph)).send({ kind: 'browser-insights', inputs: { period: 90 }, outputs: { summary: 'x' } })
    expect(client.status).toBe(201)
    expect((await api().get(`${P}/projects/ai-log?kind=browser-insights`).set(auth(ph))).body.total).toBe(1)
  })

  it('photo rules: wrong type / count are refused, duplicates are flagged for the CRM', async () => {
    const inst = await SiteInstallation.findOne({ installId: 'INS-0001' }).lean()
    const key = Object.keys(inst!.readiness).find((k) => k !== 'tis_status')!
    const pdf = await api().post(`${P}/installations/INS-0001/photos`).set(auth(ph)).send({ stage: 'readiness', itemKey: key, name: 'scan.pdf' })
    expect(pdf.body.error.code).toBe('PHOTO_RULES')
    const hash = 'abcdef0123456789abcdef0123456789'
    await api().post(`${P}/installations/INS-0001/photos`).set(auth(ph)).send({ stage: 'readiness', itemKey: key, name: 'a.jpg', hash, sizeKb: 800 }).expect(201)
    const dup = await api().post(`${P}/installations/INS-0001/photos`).set(auth(ph)).send({ stage: 'readiness', itemKey: key, name: 'b.jpg', hash, sizeKb: 800 })
    expect(dup.status).toBe(201)
    expect(dup.body.photos.at(-1).checks.map((c: any) => c.code)).toContain('DUPLICATE')
    const big = await api().post(`${P}/installations/INS-0001/photos`).set(auth(ph)).send({ stage: 'readiness', itemKey: key, name: 'c.jpg', sizeKb: 99_999 })
    expect(big.body.error.code).toBe('PHOTO_RULES')
    const checks = (await api().get(`${P}/installations/INS-0001/photo-checks`).set(auth(ph))).body
    expect(checks.duplicates.length).toBeGreaterThan(0)
  })
})

describe('contacts, notifications, reminders, test e-mail', () => {
  it('FR contact comes from the franchise record; the mobile app gets the CRM contact from the employee record', async () => {
    const mine = (await api().get(`${P}/my/installations`).set(auth(fr))).body.items[0]
    expect(mine.crmContact).toMatchObject({ employeeId: expect.stringMatching(/^EMP-/) })
    expect(mine.crmContact.email).toMatch(/@/)
    expect(mine.franchiseContact.frId).toBe(FR)
    const detail = await api().get(`${P}/projects/${mine.siteId}`).set(auth(ph))
    expect(detail.body.franchiseContact.frId).toBe(FR)
    expect(detail.body.franchiseContact).toHaveProperty('contactMobile')
  })

  it('franchise photo upload alerts the CRM and confirms to the franchise; submission is confirmed', async () => {
    const mine = (await api().get(`${P}/my/installations`).set(auth(fr))).body.items.find((x: any) => !x.locked && x.status !== 'Pending Admin Approval')
    const key = Object.keys(mine.readiness).find((k) => mine.readiness[k].status === 'Pending' && k !== 'tis_status')!
    const before = await Notification.countDocuments({ refId: mine.installId })
    const up = await api().post(`${P}/my/installations/${mine.installId}/photos`).set(auth(fr)).send({ stage: 'readiness', itemKey: key, name: 'shot.jpg', source: 'GPS Camera' })
    expect(up.status).toBe(201)
    const notes = await Notification.find({ refId: mine.installId }).sort('-at').lean()
    expect(notes.length).toBeGreaterThan(before)
    expect(notes.some((n) => /review pending/.test(n.text))).toBe(true)
    expect(notes.some((n) => /Photo received/.test(n.text))).toBe(true)
    const crmPhoto = up.body.photos.at(-1)
    await api().post(`${P}/installations/${mine.installId}/photos/${crmPhoto.photoId}/review`).set(auth(ph)).send({ decision: 'Accepted' }).expect(200)
    const sub2 = await api().post(`${P}/my/installations/${mine.installId}/submit`).set(auth(fr)).send({})
    expect(sub2.status).toBe(200)
    expect(await Notification.countDocuments({ refId: mine.installId, text: /Submission received/ })).toBe(1)
  })

  it('reminders are sent before and on the due date, once each', async () => {
    await api().put(`${P}/installations/rules`).set(auth(admin)).send({ reminders: { beforeDueDays: 2, onDue: true, franchiseReminder: true } }).expect(200)
    const s = await freeSite(2)
    await verifyLoi(s.siteId)
    const st = await api().post(`${P}/installations`).set(auth(ph)).send({ site: s.siteId, executive: 'EMP-010', crmExecutive: 'EMP-005', targetDate: '2027-03-31' })
    const t = await Task.findOne({ refId: st.body.record.installId, status: 'Pending' }).lean()
    const due = new Date(t!.dueAt).getTime()
    const r1 = await runInstallReminders(due - 40 * 3600_000)
    expect(r1.sent).toBeGreaterThanOrEqual(1)
    expect(await InstallReminder.countDocuments({ taskId: t!.taskId, kind: 'before' })).toBe(1)
    await runInstallReminders(due - 39 * 3600_000)
    expect(await InstallReminder.countDocuments({ taskId: t!.taskId, kind: 'before' })).toBe(1)
    await runInstallReminders(due - 60_000)
    expect(await InstallReminder.countDocuments({ taskId: t!.taskId, kind: 'due' })).toBe(1)
    expect(await EmailLog.countDocuments({ taskId: t!.taskId, event: { $in: ['Due', 'Due soon'] } })).toBe(2)
    // completed task: no more reminders
    expect(await runInstallReminders(due + DAY)).toMatchObject({ sent: 0 })
  })

  it('test e-mail goes through the e-mail queue', async () => {
    const r = await api().post(`${P}/installations/test-email`).set(auth(admin)).send({ code: 'INSTALL_SUBMIT', to: 'qa@example.com' })
    expect(r.status).toBe(202)
    const log = await EmailLog.findOne({ emailId: r.body.emailId }).lean()
    expect(log).toMatchObject({ event: 'Test', templateCode: 'INSTALL_SUBMIT', to: ['qa@example.com'] })
    expect((await api().post(`${P}/installations/test-email`).set(auth(ops)).send({ code: 'INSTALL_SUBMIT' })).status).toBe(403)
  })
})

describe('site identity, completion rules, live documentation', () => {
  it('new site with LOI Number and City; LOI unique; the LOI resolves the site', async () => {
    const base = { atmId: 'DXUP98001', frId: FR, projectType: 'HPY', plan: 'Gold', siteType: 'FFM', machineType: 'NCR', location: 'Main Road', address: 'Shop 1, MG Road', state: 'Uttar Pradesh', district: 'Lucknow', pin: '226001' }
    const r = await api().post(`${P}/sites`).set(auth(ph)).send({ ...base, siteId: 'SITE-UP-9801', city: 'Lucknow', loiNumber: 'LOI/UP/2026/9801' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ city: 'Lucknow', loiNumber: 'LOI/UP/2026/9801' })
    const dup = await api().post(`${P}/sites`).set(auth(ph)).send({ ...base, siteId: 'SITE-UP-9802', atmId: 'DXUP98002', loiNumber: 'loi/up/2026/9801' })
    expect(dup.body.error.code).toBe('LOI_TAKEN')
    expect(await Site.exists({ siteId: 'SITE-UP-9802' })).toBeNull()
    // older sites without LOI / City stay valid
    expect((await api().post(`${P}/sites`).set(auth(ph)).send({ ...base, siteId: 'SITE-UP-9803', atmId: 'DXUP98003' })).status).toBe(201)
    const got = await api().get(`${P}/sites/SITE-UP-9801`).set(auth(ph))
    expect(got.body.site).toMatchObject({ city: 'Lucknow', loiNumber: 'LOI/UP/2026/9801' })
    await verifyLoi('SITE-UP-9801')
    const st = await api().post(`${P}/installations`).set(auth(ph)).send({ site: 'LOI/UP/2026/9801', executive: 'EMP-010', crmExecutive: 'EMP-005', targetDate: '2027-03-31' })
    expect(st.body.record.siteId).toBe('SITE-UP-9801')
  })

  it('completion dependencies and mandatory stages come from settings', async () => {
    const rules = (await api().get(`${P}/installations/rules`).set(auth(ph))).body
    expect(rules.completion.default).toHaveLength(11)
    expect((await api().put(`${P}/installations/rules`).set(auth(admin)).send({ completion: { default: ['bogus'], byModel: {} } })).body.error.code).toBe('INVALID_STEP')
    // a site whose configured steps are all done becomes Completed
    const s = await Site.findOne({ siteId: 'SITE-UP-9803' }).lean()
    await Site.updateOne({ siteId: s!.siteId }, { $set: { 'steps.onboarding.status': 'Completed' } })
    const before = (await api().get(`${P}/projects/${s!.siteId}`).set(auth(ph))).body
    expect(before.lifecycle).not.toBe('Completed')
    await api().put(`${P}/installations/rules`).set(auth(admin)).send({ completion: { default: ['onboarding'], byModel: {} }, stages: { default: ['readiness', 'equipment', 'activation', 'documentation'], byModel: { FFM: ['readiness'] } } }).expect(200)
    expect((await api().get(`${P}/projects/${s!.siteId}`).set(auth(ph))).body.lifecycle).toBe('Completed')
    const d = await api().get(`${P}/installations/INS-0001`).set(auth(ph))
    const model = (await Site.findOne({ siteId: d.body.siteId }).lean())!.siteType
    if (model === 'FFM') expect(d.body.mandatoryStages).toEqual(['readiness'])
    // restore defaults for the rest of the file
    await api().put(`${P}/installations/rules`).set(auth(admin)).send({ completion: { default: rules.completion.default, byModel: {} }, stages: { default: rules.stages.default, byModel: {} } }).expect(200)
  })

  it('documentation is re-read live from Legal / Finance and readiness TIS from the TIS register', async () => {
    const r = await SiteInstallation.findOne({ installId: 'INS-0001' }).lean()
    await Site.updateOne({ siteId: r!.siteId }, { $set: { 'legal.LOI.final': 'Complete', 'tis.verification': 'Verified' } })
    const d = (await api().get(`${P}/installations/INS-0001`).set(auth(ph))).body
    expect(d.documentation.loi).toMatchObject({ status: 'Complete', linked: 'Legal' })
    expect(d.readiness.tis_status).toMatchObject({ status: 'Complete', linked: 'TIS register' })
    // stored record is not rewritten by a view
    expect((await SiteInstallation.findOne({ installId: 'INS-0001' }).lean())!.documentation.loi!.linked).toBeUndefined()
  })
})

describe('guards', () => {
  it('rules and functional-role mapping need Setup Edit', async () => {
    expect((await api().put(`${P}/installations/rules`).set(auth(ops)).send({ scopeAssignedOnly: false })).status).toBe(403)
    const set = await api().put(`${P}/installations/rules/roles/EMP-003`).set(auth(sa)).send({ roles: ['Project Executive'] })
    expect(set.body.roles).toEqual(['Project Executive'])
    const access = (await api().get(`${P}/installations/access`).set(auth(ops))).body
    expect(access.actions.Start).toBe(true)
  })
})

describe('new installation auto-fetch', () => {
  it('site-info resolves Site ID / LOI and returns the backend franchise contact', async () => {
    const p = await BizProject.findOne({ loiNumber: { $gt: '' } }).lean()
    const r = await api().get(`${P}/installations/site-info`).query({ ref: p!.loiNumber }).set(auth(ph))
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ siteId: p!.siteId, loiNumber: p!.loiNumber })
    expect(r.body.franchise).toHaveProperty('contactEmail')
    expect((await api().get(`${P}/installations/site-info`).query({ ref: 'NOPE-0000' }).set(auth(ph))).body.error.code).toBe('SITE_NOT_FOUND')
  })
})

async function verifyLoi(siteId: string) {
  const { Site } = await import('../src/modules/sites/model.js')
  await Site.updateOne({ siteId }, { $set: { 'legal.LOI.upload': 'Uploaded', 'legal.LOI.verification': 'Verified', 'legal.LOI.final': 'Complete' } })
}
