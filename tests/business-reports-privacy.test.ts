import mongoose from 'mongoose'
import { beforeAll, describe, expect, it } from 'vitest'
import { PrivacyConsent, PrivacyDeletion, PrivacyGrievance } from '../src/modules/privacy/model.js'
import { escalateOverdue } from '../src/modules/privacy/service.js'
import { ReportSheetRow } from '../src/modules/reports/model.js'
import { Site } from '../src/modules/sites/model.js'
import { providers } from '../src/providers/index.js'
import type { ConsoleEmailProvider } from '../src/providers/email.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let admin: string, mis: string, finance: string, ops: string, legal: string, fr: string, sa: string
beforeAll(async () => {
  ;[admin, mis, finance, ops, legal, fr, sa] = (await Promise.all([EMAIL.admin, EMAIL.mis, EMAIL.finance, EMAIL.ops, EMAIL.legal, EMAIL.franchisee, EMAIL.superAdmin].map(async (e) => (await login(e)).token))) as [string, string, string, string, string, string, string]
})

describe('reports hub', () => {
  it('catalog, live report, CSV export (audited), external report degrades gracefully', async () => {
    const cat = await api().get(`${P}/reports`).set(auth(mis))
    expect(cat.status).toBe(200)
    expect(cat.body.categories).toHaveLength(6)
    expect(cat.body.reports.length).toBeGreaterThan(35)
    const r = await api().get(`${P}/reports/franchise-register?limit=5`).set(auth(mis))
    expect(r.body.total).toBeGreaterThan(1000)
    expect(r.body.rows).toHaveLength(5)
    const kyc = await api().get(`${P}/reports/pan-aadhaar-log`).set(auth(mis))
    expect(kyc.body.rows.every((x: any) => !x.aadhaar || /^XXXX-XXXX-\d{4}$/.test(x.aadhaar))).toBe(true)
    const csv = await api().get(`${P}/reports/state-atm-distribution/export.csv`).set(auth(mis))
    expect(csv.headers['content-type']).toContain('text/csv')
    expect(csv.text).toContain('State,Sites,Operational')
    const exp = await api().get(`${P}/reports/export-activity`).set(auth(mis))
    expect(exp.body.rows.some((x: any) => x.ref === 'state-atm-distribution')).toBe(true)
    const ext = await api().get(`${P}/reports/spare-parts`).set(auth(mis))
    expect(ext.status).toBe(200)
    expect(ext.body.available).toBe(false)
    expect(ext.body.rows).toEqual([])
    expect((await api().get(`${P}/reports/nope`).set(auth(mis))).status).toBe(404)
    expect((await api().get(`${P}/reports`).set(auth(fr))).status).toBe(403)
  })

  it('financial sheets: list → record → versioned update (optimistic lock), Site Master validation, atomic import', async () => {
    const list = await api().get(`${P}/reports/sheets/bs`).set(auth(finance))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(12)
    const row = list.body.items[0]
    expect((await api().patch(`${P}/reports/sheets/bs/${row.rowId}`).set(auth(legal)).send({ data: { remark: 'x' } })).status).toBe(403) // Legal: Reports / Finance view only
    const u = await api().patch(`${P}/reports/sheets/bs/${row.rowId}`).set(auth(finance)).send({ data: { upload: 'Uploaded', remark: 'Checked' }, version: 1 })
    expect(u.body.version).toBe(2)
    expect(u.body.history[0].changes.map((c: any) => c.key).sort()).toEqual(['remark', 'upload'].filter((k) => row.data[k] !== (k === 'upload' ? 'Uploaded' : 'Checked')).sort())
    expect((await api().patch(`${P}/reports/sheets/bs/${row.rowId}`).set(auth(finance)).send({ data: { remark: 'stale' }, version: 1 })).body.error.code).toBe('VERSION_CONFLICT')
    expect((await api().patch(`${P}/reports/sheets/bs/${row.rowId}`).set(auth(ops)).send({ data: { remark: 'x' } })).status).toBe(403)
    expect((await api().post(`${P}/reports/sheets/clf`).set(auth(finance)).send({ data: { atmId: 'NOPE00001', amount: '100' } })).body.error.code).toBe('SITE_NOT_FOUND')
    const site = await Site.findOne().lean()
    const add = await api().post(`${P}/reports/sheets/clf`).set(auth(finance)).send({ data: { atmId: site!.atmId.toLowerCase(), amount: '250000' } })
    expect(add.status).toBe(201)
    expect(add.body.siteId).toBe(site!.siteId)
    const before = await ReportSheetRow.countDocuments({ sheet: 'sd' })
    const bad = await api().post(`${P}/reports/sheets/sd/import`).set(auth(finance)).send({ rows: [{ atmId: site!.atmId }, { atmId: 'BAD0001' }] })
    expect(bad.body.error.code).toBe('IMPORT_INVALID')
    expect(await ReportSheetRow.countDocuments({ sheet: 'sd' })).toBe(before)
    expect((await api().post(`${P}/reports/sheets/sd/import`).set(auth(finance)).send({ rows: [{ atmId: site!.atmId, status: 'Received' }] })).body.imported).toBe(1)
    const csv = await api().get(`${P}/reports/sheets/bs/export.csv`).set(auth(mis))
    expect(csv.text.split('\r\n')).toHaveLength(13)
  })

  it('monthly CBR MIS reads the Operations CBR collection defensively; monthly txns use the transaction-data contract', async () => {
    const site = await Site.findOne().lean()
    await mongoose.connection.db!.collection('cbr_records').insertOne({ recordId: 'CBR-T-1', kind: 'CBR', atmId: site!.atmId, date: '2026-10-25', status: 'Approved', openingBalancePaise: 5_000_000, denominations: [{ denomination: 500, count: 100 }, { denomination: 100, count: 550 }] })
    const r = await api().get(`${P}/reports/monthly/cbr-mis?month=2026-10`).set(auth(mis))
    expect(r.body.available).toBe(true)
    const row = r.body.rows.find((x: any) => x.refId === 'CBR-T-1' && x.denomination === 500)
    expect(row.loading).toBe(100)
    expect(row.loadingAmountPaise).toBe(100 * 500 * 100)
    expect(row.openingBalancePaise).toBe(5_000_000)
    expect((await api().get(`${P}/reports/monthly/cbr-mis?month=2026-13`).set(auth(mis))).status).toBe(400)
    const t = await api().get(`${P}/reports/monthly/txns?month=2026-10`).set(auth(mis))
    expect(t.status).toBe(200)
    expect(Array.isArray(t.body.rows)).toBe(true)
  })

  it('saved views + scheduled export send an email', async () => {
    const v = await api().post(`${P}/reports/saved-views`).set(auth(mis)).send({ name: 'KYC this week', reportId: 'kyc-status' })
    expect(v.status).toBe(201)
    expect((await api().get(`${P}/reports/saved-views`).set(auth(mis))).body.items.some((x: any) => x.viewId === v.body.viewId)).toBe(true)
    const s = await api().post(`${P}/reports/schedules`).set(auth(mis)).send({ reportId: 'kyc-status', frequency: 'Daily', time: '08:00', recipients: ['deepak.joshi@dexterindia.in'] })
    const outbox = (providers.email as ConsoleEmailProvider).outbox
    const run = await api().post(`${P}/reports/schedules/${s.body.scheduleId}/run`).set(auth(mis))
    expect(run.body.sent).toBe(true)
    expect(outbox[0]!.subject).toContain('KYC Verification Status')
  })

  it('dashboard summary for staff and franchisee; notices', async () => {
    const d = await api().get(`${P}/dashboard/summary`).set(auth(admin))
    expect(d.status).toBe(200)
    expect(d.body.kpis.find((k: any) => k.key === 'atms').value).toBe(await Site.countDocuments())
    expect(d.body.approvals.kyc).toBeGreaterThan(0)
    const f = await api().get(`${P}/dashboard/summary`).set(auth(fr))
    expect(f.body.franchise.frId).toBe('FR-UP-00305')
    expect(f.body.sites).toBe(await Site.countDocuments({ frId: 'FR-UP-00305' }))
    const n = await api().get(`${P}/dashboard/notices`).set(auth(fr))
    expect(n.status).toBe(200)
    expect(typeof n.body.unread).toBe('number')
  })
})

describe('privacy (DPDP)', () => {
  it('officer dashboard and access control', async () => {
    const d = await api().get(`${P}/privacy/dashboard`).set(auth(legal))
    expect(d.status).toBe(200)
    expect(d.body.breaches.open).toBe(1)
    expect((await api().get(`${P}/privacy/grievances`).set(auth(ops))).status).toBe(403)
    expect((await api().get(`${P}/privacy/grievances`).set(auth(fr))).body.error.code).toBe('FRANCHISEE_SELF_SERVICE_ONLY')
  })

  it('breach register: immediate alert, 72-hour timer, board intimation order, closure gate', async () => {
    const outbox = (providers.email as ConsoleEmailProvider).outbox
    const c = await api().post(`${P}/privacy/breaches`).set(auth(ops)).send({ title: 'Laptop with franchise KYC lost', detectedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), source: 'Employee report', description: 'A field laptop containing scanned KYC files was lost in transit.', severity: 'High', dataTypes: ['Documents (KYC)'], systems: 'Field laptop' })
    expect(c.status).toBe(201)
    expect(c.body.alert.recipients.length).toBeGreaterThan(0)
    expect(outbox[0]!.subject).toContain(c.body.breachId)
    expect(c.body.timer.state).toBe('Report pending')
    expect(c.body.timer.hoursLeft).toBeGreaterThan(69)
    expect(c.body.timer.hoursLeft).toBeLessThanOrEqual(70)
    const id = c.body.breachId
    const act = (body: any) => api().post(`${P}/privacy/breaches/${id}/actions`).set(auth(legal)).send(body)
    expect((await act({ kind: 'board-detailed', ref: 'DPB/DET/1' })).body.error.code).toBe('BOARD_INITIAL_REQUIRED')
    expect((await act({ kind: 'notify-users', channel: 'Email', message: 'Your KYC copies may be exposed.' })).body.error.code).toBe('NO_AFFECTED_USERS')
    await act({ kind: 'block', blockKind: 'Account', target: 'Laptop VPN certificate revoked' }).expect(200)
    await act({ kind: 'affected', users: [{ name: 'Ranjeet Pal', contact: 'ranjeetpal@gmail.com', dataTypes: 'KYC' }] }).expect(200)
    await act({ kind: 'notify-users', channel: 'Email', message: 'Your KYC copies may be exposed.' }).expect(200)
    await act({ kind: 'board-initial', ref: 'DPB/INT/9' }).expect(200)
    await act({ kind: 'corrective-add', action: 'Enable disk encryption on field laptops', owner: 'IT', due: '2026-12-15' }).expect(200)
    expect((await act({ kind: 'close', summary: 'Laptop recovered intact.' })).body.error.code).toBe('ROOT_CAUSE_REQUIRED')
    await act({ kind: 'investigation', rootCause: 'Laptop left in cab', securityGap: 'No full-disk encryption' }).expect(200)
    expect((await act({ kind: 'close', summary: 'Laptop recovered intact.' })).body.error.code).toBe('BOARD_REPORT_REQUIRED')
    const det = await act({ kind: 'board-detailed', ref: 'DPB/DET/9' })
    expect(det.body.timer.state).toBe('Detailed report sent')
    expect((await act({ kind: 'close', summary: 'Laptop recovered intact.' })).body.error.code).toBe('ACTIONS_OPEN')
    await act({ kind: 'corrective-toggle', actionId: `${id}-CA1`, done: true }).expect(200)
    const closed = await act({ kind: 'close', summary: 'Laptop recovered intact; encryption rolled out.' })
    expect(closed.body.status).toBe('Closed')
    expect((await act({ kind: 'evidence', item: 'Disk image', location: 'Vault' })).body.error.code).toBe('LOCKED')
  })

  it('breach detected 80 h ago shows the report as overdue until the Board extension', async () => {
    const c = await api().post(`${P}/privacy/breaches`).set(auth(legal)).send({ title: 'Old incident', detectedAt: new Date(Date.now() - 80 * 3_600_000).toISOString(), source: 'Internal audit', description: 'Found during the quarterly audit of access logs.', severity: 'Medium', dataTypes: ['Email'], systems: 'CRM' })
    expect(c.body.timer.state).toBe('Report overdue')
    const ext = await api().post(`${P}/privacy/breaches/${c.body.breachId}/actions`).set(auth(legal)).send({ kind: 'board-extension', until: new Date(Date.now() + 48 * 3_600_000).toISOString(), letterRef: 'DPB/EXT/3' })
    expect(ext.body.timer.state).toBe('Report pending')
    expect(ext.body.timer.extended).toBe(true)
  })

  it('grievances: SLA by priority, identity verification before closure, auto-escalation when overdue', async () => {
    const g = await api().post(`${P}/privacy/grievances`).set(auth(ops)).send({ complainant: { name: 'Walk-in Customer', email: 'walkin@example.com' }, category: 'Data Correction', subject: 'Wrong name on receipt', description: 'My name is misspelt on the ATM receipt records.', priority: 'High' })
    expect(g.status).toBe(201)
    expect(g.body.slaDays).toBe(7)
    const id = g.body.grievanceId
    const up = (b: any) => api().patch(`${P}/privacy/grievances/${id}`).set(auth(legal)).send(b)
    expect((await up({ status: 'Resolved' })).body.error.code).toBe('REASON_REQUIRED')
    await up({ status: 'Resolved', resolutionRemarks: 'Name corrected' }).expect(200)
    expect((await up({ status: 'Closed', closure: { details: 'Informed by email', userInformed: true } })).body.error.code).toBe('IDENTITY_NOT_VERIFIED')
    await up({ verified: true }).expect(200)
    expect((await up({ status: 'Closed', closure: { details: 'Informed by email', userInformed: true } })).body.status).toBe('Closed')
    await PrivacyGrievance.updateOne({ grievanceId: 'GRV-00004' }, { dueAt: new Date(Date.now() - 86_400_000) })
    const esc = await escalateOverdue()
    expect(esc.escalated).toBeGreaterThanOrEqual(1)
    expect((await PrivacyGrievance.findOne({ grievanceId: 'GRV-00004' }).lean())!.escalated).toBe(true)
  })

  it('My Privacy (franchisee): own consents only, withdraw consent-based processing, rights request, grievance', async () => {
    const me = await api().get(`${P}/my/privacy`).set(auth(fr))
    expect(me.status).toBe(200)
    expect(me.body.principal.ref).toBe('FR-UP-00305')
    expect(me.body.consents.every((c: any) => c.principalRef === 'FR-UP-00305')).toBe(true)
    const consentBased = me.body.consents.find((c: any) => c.legalBasis === 'Consent' && c.status === 'Active')
    const legalBasis = me.body.consents.find((c: any) => c.legalBasis !== 'Consent')
    expect((await api().post(`${P}/my/privacy/consents/${consentBased.consentId}/withdraw`).set(auth(fr)).send({ note: 'No marketing' })).body.status).toBe('Withdrawn')
    expect((await api().post(`${P}/my/privacy/consents/${legalBasis.consentId}/withdraw`).set(auth(fr)).send({})).body.error.code).toBe('NOT_CONSENT_BASED')
    const others = await PrivacyConsent.findOne({ principalRef: { $ne: 'FR-UP-00305' }, status: 'Active' }).lean()
    expect((await api().post(`${P}/my/privacy/consents/${others!.consentId}/withdraw`).set(auth(fr)).send({})).status).toBe(404)
    const r = await api().post(`${P}/my/privacy/rights`).set(auth(fr)).send({ type: 'Access', details: 'Send me my data please' })
    expect(r.body.status).toBe('In Progress') // registered account = identity verified
    expect(r.body.userId).toBe('USR-009')
    const g = await api().post(`${P}/my/privacy/grievances`).set(auth(fr)).send({ category: 'Consent', subject: 'Still getting SMS', description: 'I withdrew consent but SMS continue.' })
    expect(g.body.verification.verified).toBe(true)
    expect(g.body.source).toBe('Self-service')
    // staff use the same self-service under /privacy/my
    expect((await api().get(`${P}/privacy/my`).set(auth(ops))).body.principal.type).toBe('Employee')
  })

  it('rights erasure completion queues deletion; deletion needs approval by someone other than the requester', async () => {
    const r = await api().post(`${P}/privacy/rights`).set(auth(legal)).send({ principal: 'Kavya Menon', principalRef: 'APP-2026-0004', contact: 'kavya3@example.com', type: 'Erasure', details: 'Erase my application data' })
    expect((await api().patch(`${P}/privacy/rights/${r.body.requestId}`).set(auth(legal)).send({ status: 'Completed' })).body.error.code).toBe('RESPONSE_REQUIRED')
    await api().patch(`${P}/privacy/rights/${r.body.requestId}`).set(auth(legal)).send({ status: 'Completed', response: 'Queued for erasure' }).expect(200)
    const item = await PrivacyDeletion.findOne({ recordRef: r.body.requestId }).lean()
    expect(item!.status).toBe('Due')
    expect((await api().post(`${P}/privacy/deletion/${item!.itemId}/approve`).set(auth(legal)).send({})).body.error.code).toBe('MAKER_CHECKER')
    await api().post(`${P}/privacy/deletion/${item!.itemId}/approve`).set(auth(admin)).send({}).expect(200)
    const del = await api().post(`${P}/privacy/deletion/${item!.itemId}/delete`).set(auth(sa)).send({})
    expect(del.body.status).toBe('Deleted')
    expect(del.body.certificate).toMatch(/^CERT-/)
  })
})
