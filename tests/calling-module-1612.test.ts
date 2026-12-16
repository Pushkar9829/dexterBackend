// Client UAT 16.12.2026: Operations › Calling Module — add ATM (auto-fill SPOC / FR name / mobile), inline Call Status /
// Next Calling Date / Call Summary edits with history, tiles, due follow-ups, export, rights and the Calling Report.
import { beforeAll, describe, expect, it } from 'vitest'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { FR, loginAll, prepareSites, type Tokens } from './operations-a.fixtures.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { HampRow } from '../src/modules/opsintel/model.js'
import { OpsPermission } from '../src/modules/rbac/model.js'
import { defaultOpsMatrix } from '../src/modules/rbac/defaults.js'
import { Site } from '../src/modules/sites/model.js'

useSeededDb()

const MOBILE = '9876500161'
const DAY = '2026-12-16'
const NEXT = '2026-12-18'
let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
  await Franchise.updateOne({ frId: FR }, { contactMobile: MOBILE })
  await Site.updateOne({ atmId: s.ncr }, { manager: { managerId: 'EMP-T', name: 'Site Manager RM', empCode: 'T1', mobile: '', email: '', department: 'Operations', reportingManager: '', mappedOn: '2026-12-01' } })
  await HampRow.deleteMany({ atmId: { $in: [s.ffm, s.ncr] } })
  await HampRow.create({ hampId: 'HMP-T-1', type: 'CRM', spoc: 'Harsh', atmId: s.ffm, siteId: s.ffmSite, frId: FR, franchiseeName: 'x', cbrDate: '', counterDate: '', status: '', remarks: '', date: DAY, history: [] })
})

describe('Calling Module', () => {
  let ffmCall: string
  let ncrCall: string

  it('creates a row with SPOC / FR name / mobile filled from the HAMP entry, the site manager and the franchise', async () => {
    const look = await api().get(`${P}/calling/lookup/${s.ffm}`).set(auth(t.crm))
    expect(look.status).toBe(200)
    expect(look.body).toMatchObject({ atmId: s.ffm, frId: FR, spoc: 'Harsh', mobile: MOBILE, siteType: 'FFM' })
    expect(look.body.franchiseeName).toBeTruthy()

    const a = await api().post(`${P}/calling`).set(auth(t.crm)).send({ atmOrSite: s.ffm.toLowerCase(), purpose: 'Monthly EOD', date: DAY })
    expect(a.status).toBe(201)
    expect(a.body).toMatchObject({ atmId: s.ffm, spoc: 'Harsh', mobile: MOBILE, siteType: 'FFM', purpose: 'Monthly EOD', callStatus: '', nextCallingDate: '', date: DAY })
    expect(a.body.callId).toMatch(/^CALL/)
    ffmCall = a.body.callId

    const b = await api().post(`${P}/calling`).set(auth(t.ops)).send({ atmOrSite: s.ncr, purpose: 'HAMP Status', date: DAY })
    expect(b.status).toBe(201)
    expect(b.body.spoc).toBe('Site Manager RM') // no HAMP entry → mapped site manager
    ncrCall = b.body.callId

    // same ATM + purpose + date twice is refused; unknown ATM / purpose are refused
    expect((await api().post(`${P}/calling`).set(auth(t.crm)).send({ atmOrSite: s.ffm, purpose: 'Monthly EOD', date: DAY })).body.error.code).toBe('CALL_EXISTS')
    expect((await api().post(`${P}/calling`).set(auth(t.crm)).send({ atmOrSite: 'NOPE0001', purpose: 'Monthly EOD', date: DAY })).body.error.code).toBe('SITE_NOT_FOUND')
    expect((await api().post(`${P}/calling`).set(auth(t.crm)).send({ atmOrSite: s.ffm, purpose: 'Something else', date: DAY })).status).toBe(400)
    // a third row on another date with a status
    const c = await api().post(`${P}/calling`).set(auth(t.crm)).send({ atmOrSite: s.sf, purpose: 'Counter Slip', date: '2026-12-15', callStatus: 'Connected', nextCallingDate: DAY })
    expect(c.status).toBe(201)
    expect(c.body.siteType).toBe('SF') // Site Type from the Site Master funding (spec 14.11.2026)
  })

  it('spec 14.11.2026: Site Type is editable and filterable; new topics Calling For EOD / Camera Installation', async () => {
    const add = await api().post(`${P}/calling`).set(auth(t.crm)).send({ atmOrSite: s.ffm, purpose: 'Camera Installation', date: '2026-12-14', siteType: 'SF' })
    expect(add.status).toBe(201)
    expect(add.body).toMatchObject({ purpose: 'Camera Installation', siteType: 'SF' }) // typed Site Type wins over the Site Master
    const p = await api().patch(`${P}/calling/${add.body.callId}`).set(auth(t.ops)).send({ siteType: 'FFM', purpose: 'Calling For EOD' })
    expect(p.status).toBe(200)
    expect(p.body).toMatchObject({ siteType: 'FFM', purpose: 'Calling For EOD' })
    const one = await api().get(`${P}/calling/${add.body.callId}`).set(auth(t.mis))
    expect(one.body.history.at(-1).diff).toEqual(expect.arrayContaining([{ field: 'siteType', from: 'SF', to: 'FFM' }]))
    expect((await api().patch(`${P}/calling/${add.body.callId}`).set(auth(t.ops)).send({ siteType: 'XYZ' })).status).toBe(400)
    const sf = await api().get(`${P}/calling?siteType=SF`).set(auth(t.mis))
    expect(sf.body.items.map((r: any) => r.atmId)).toEqual([s.sf])
    // a row saved before Site Type existed reads it from the Site Master
    const { CallingRecord } = await import('../src/modules/calling/model.js')
    await CallingRecord.updateOne({ callId: add.body.callId }, { $unset: { siteType: 1 } })
    expect((await api().get(`${P}/calling/${add.body.callId}`).set(auth(t.mis))).body.siteType).toBe('FFM')
    await CallingRecord.deleteOne({ callId: add.body.callId }) // keep the counts of the following tests
  })

  it('inline edits save with a history entry (who / when / from → to)', async () => {
    const p = await api().patch(`${P}/calling/${ffmCall}`).set(auth(t.crm)).send({ callStatus: 'Connected', nextCallingDate: NEXT, callSummary: 'FR will send the EOD tonight' })
    expect(p.status).toBe(200)
    expect(p.body).toMatchObject({ callStatus: 'Connected', nextCallingDate: NEXT, callSummary: 'FR will send the EOD tonight', mobile: MOBILE })
    const p2 = await api().patch(`${P}/calling/${ncrCall}`).set(auth(t.ops)).send({ callStatus: 'Not Connected' })
    expect(p2.status).toBe(200)
    const one = await api().get(`${P}/calling/${ffmCall}`).set(auth(t.finance))
    expect(one.status).toBe(200)
    const last = one.body.history.at(-1)
    expect(last.by).toBeTruthy()
    expect(last.at).toBeTruthy()
    expect(last.diff).toEqual(expect.arrayContaining([{ field: 'callStatus', from: '', to: 'Connected' }, { field: 'nextCallingDate', from: '', to: NEXT }]))
    // clear the next date again
    expect((await api().patch(`${P}/calling/${ncrCall}`).set(auth(t.ops)).send({ nextCallingDate: '' })).status).toBe(200)
    expect((await api().patch(`${P}/calling/${ncrCall}`).set(auth(t.ops)).send({ nextCallingDate: '18-12-2026' })).status).toBe(400)
    expect((await api().patch(`${P}/calling/${ncrCall}`).set(auth(t.ops)).send({})).status).toBe(400)
  })

  it('list for a Date of Calling with tiles, filters, search, sorting and due follow-ups', async () => {
    const l = await api().get(`${P}/calling?date=${DAY}`).set(auth(t.mis))
    expect(l.status).toBe(200)
    expect(l.body.total).toBe(2)
    expect(l.body.items.map((r: any) => r.sn)).toEqual([1, 2])
    expect(l.body.tiles).toMatchObject({ total: 2, connected: 1, notConnected: 1, notCalled: 0, followUp: 1, dueFollowUps: 1 })
    expect((await api().get(`${P}/calling?date=${DAY}&callStatus=Connected`).set(auth(t.mis))).body.items.map((r: any) => r.callId)).toEqual([ffmCall])
    expect((await api().get(`${P}/calling?date=${DAY}&purpose=HAMP%20Status`).set(auth(t.mis))).body.items.map((r: any) => r.callId)).toEqual([ncrCall])
    expect((await api().get(`${P}/calling?date=${DAY}&spoc=harsh`).set(auth(t.mis))).body.total).toBe(1)
    expect((await api().get(`${P}/calling?date=${DAY}&q=tonight`).set(auth(t.mis))).body.total).toBe(1)
    expect((await api().get(`${P}/calling?date=${DAY}&sort=-atmId`).set(auth(t.mis))).body.items[0].atmId).toBe([s.ffm, s.ncr].sort().reverse()[0])
    // due follow-ups: rows whose Next Calling Date is the selected date
    const due = await api().get(`${P}/calling?date=${DAY}&view=due`).set(auth(t.mis))
    expect(due.body.items).toHaveLength(1)
    expect(due.body.items[0]).toMatchObject({ atmId: s.sf, date: '2026-12-15' })
    const dueNext = await api().get(`${P}/calling?date=${NEXT}&view=due`).set(auth(t.mis))
    expect(dueNext.body.items.map((r: any) => r.callId)).toEqual([ffmCall])
    expect(dueNext.body.tiles.total).toBe(1) // tiles count the filtered set
    // database view (client 5:22 pm): all dates by default, newest DOC first, DOC as dd.mm.yyyy; DOC range; tiles follow filters
    const all = await api().get(`${P}/calling?limit=10`).set(auth(t.mis))
    expect(all.body.total).toBe(3)
    expect(all.body.items.map((r: any) => r.date)).toEqual([DAY, DAY, '2026-12-15'])
    expect(all.body.items[0].doc).toBe('16.12.2026')
    expect(all.body.tiles).toMatchObject({ total: 3, connected: 2, notConnected: 1, followUp: 2 })
    const range = await api().get(`${P}/calling?from=2026-12-15&to=2026-12-15`).set(auth(t.mis))
    expect(range.body.items.map((r: any) => r.atmId)).toEqual([s.sf])
    const byStatus = await api().get(`${P}/calling?q=not%20connected`).set(auth(t.mis))
    expect(byStatus.body.items.map((r: any) => r.callId)).toEqual([ncrCall])
    expect(byStatus.body.tiles).toMatchObject({ total: 1, notConnected: 1, connected: 0 })
    expect((await api().get(`${P}/calling?q=${MOBILE}`).set(auth(t.mis))).body.total).toBe(3)
    const opt = await api().get(`${P}/calling/options`).set(auth(t.mis))
    expect(opt.body.purposes[0]).toBe('Monthly EOD')
    expect(opt.body.purposes).toHaveLength(22)
    expect(opt.body.purposes.slice(-2)).toEqual(['Calling For EOD', 'Camera Installation'])
    expect(opt.body.siteTypes).toEqual(['FFM', 'SF'])
    expect(opt.body.spocs).toEqual(expect.arrayContaining(['Harsh', 'Site Manager RM']))
  })

  it('exports CSV / Excel with the table columns', async () => {
    const csv = await api().get(`${P}/calling/export?date=${DAY}`).set(auth(t.finance))
    expect(csv.status).toBe(200)
    expect(csv.headers['content-type']).toContain('text/csv')
    const lines = csv.text.split('\r\n')
    expect(lines[0]).toBe('S.N.,DOC,SPOC,ATM ID,FR NAME,Site Type,Mobile,Purpose / Topic,Call Status,Next Calling Date,Call Summary / Remark')
    expect(lines).toHaveLength(3)
    expect(lines[1]).toMatch(/^1,16\.12\.2026,/)
    const xlsx = await api().get(`${P}/calling/export?date=${DAY}&format=xlsx`).set(auth(t.crm)).buffer(true)
    expect(xlsx.status).toBe(200)
    expect(xlsx.headers['content-type']).toContain('spreadsheetml')
  })

  it('rights: franchise refused; finance views only; CRM / Operations create and edit', async () => {
    expect((await api().get(`${P}/calling?date=${DAY}`).set(auth(t.fr))).status).toBe(403)
    expect((await api().post(`${P}/calling`).set(auth(t.fr)).send({ atmOrSite: s.ffm, purpose: 'Counter Slip' })).status).toBe(403)
    expect((await api().post(`${P}/calling`).set(auth(t.finance)).send({ atmOrSite: s.ffm, purpose: 'Counter Slip' })).status).toBe(403)
    expect((await api().patch(`${P}/calling/${ffmCall}`).set(auth(t.finance)).send({ callSummary: 'x' })).status).toBe(403)
    expect((await api().get(`${P}/calling?date=${DAY}`).set(auth(t.finance))).status).toBe(200)
    const me = await api().get(`${P}/ops-permissions/me`).set(auth(t.crm))
    expect(me.body.modules.Calling).toEqual(expect.arrayContaining(['View', 'Create', 'Process']))
  })

  it('a stored matrix without the Calling row reads the defaults; other stored rights are kept', async () => {
    const doc = await OpsPermission.findById('default').lean()
    const matrix = { ...doc!.matrix }
    delete matrix.Calling
    matrix['AI Overview'] = { ...matrix['AI Overview']!, 'Finance Executive': [] } // a customised stored right
    await OpsPermission.updateOne({ _id: 'default' }, { $set: { matrix } })
    const perms = await api().get(`${P}/ops-permissions`).set(auth(t.admin))
    expect(perms.status).toBe(200)
    expect(perms.body.meta.modules).toContain('Calling')
    expect(perms.body.matrix.Calling).toEqual(defaultOpsMatrix().Calling)
    expect(perms.body.matrix['AI Overview']['Finance Executive']).toEqual([])
    expect((await api().get(`${P}/calling?date=${DAY}`).set(auth(t.ops))).status).toBe(200)
    // editing one cell of the missing row keeps the other roles' defaults
    // RBAC phase 1 (intentional change): permission edits are Super Admin only (was Admin)
    const sa = (await login(EMAIL.superAdmin)).token
    const put = await api().put(`${P}/ops-permissions/matrix/Calling/Finance%20Executive`).set(auth(sa)).send({ actions: [] })
    expect(put.status).toBe(200)
    const stored = (await OpsPermission.findById('default').lean())!.matrix
    expect(stored.Calling).toMatchObject({ 'Finance Executive': [], 'CRM Executive': ['View', 'Create', 'Process'], Franchise: [] })
    expect(stored['AI Overview']!['Finance Executive']).toEqual([])
    expect((await api().get(`${P}/calling?date=${DAY}`).set(auth(t.finance))).status).toBe(403)
    expect((await api().get(`${P}/calling?date=${DAY}`).set(auth(t.crm))).status).toBe(200)
  })

  it('the Calling Report in the reports catalogue reads the calling register', async () => {
    const cat = await api().get(`${P}/reports`).set(auth(t.mis))
    expect(cat.body.reports.find((r: any) => r.id === 'calling-report')).toMatchObject({ kind: 'live', category: 'franchise' })
    const r = await api().get(`${P}/reports/calling-report?from=${DAY}&to=${DAY}`).set(auth(t.mis))
    expect(r.status).toBe(200)
    expect(r.body.available).toBe(true)
    expect(r.body.total ?? r.body.rows.length).toBe(2)
    expect(r.body.columns.map((c: any) => c.label)).toEqual(['Date of Calling', 'SPOC', 'ATM ID', 'FR Name', 'Mobile', 'Purpose / Topic', 'Call Status', 'Next Calling Date', 'Call Summary'])
    const csv = await api().get(`${P}/reports/calling-report/export.csv`).set(auth(t.mis))
    expect(csv.text).toContain('Date of Calling,SPOC,ATM ID')
    expect(csv.text).toContain('FR will send the EOD tonight')
  })
})
