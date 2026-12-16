// Follow-ups + ops: chargeback reminder schedule, payout XLSX upload, settlement mapping → Site Master, signed bank
// webhook, readiness probe, metrics, audit-log retention, presigned download links.
import ExcelJS from 'exceljs'
import mongoose from 'mongoose'
import { S3Client } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { env } from '../src/config/env.js'
import { HOUR } from '../src/lib/misc.js'
import { AuditLog } from '../src/modules/audit/model.js'
import { AUDIT_ARCHIVE_COLLECTION, archiveOldAuditLogs } from '../src/modules/audit/retention.js'
import { dueReminderSlot, sendChargebackReminders } from '../src/modules/disputes/jobs.js'
import { Chargeback } from '../src/modules/disputes/model.js'
import { StoredFile } from '../src/modules/files/model.js'
import { PayoutBatch, PayoutLine } from '../src/modules/payout/monthly/model.js'
import { Site } from '../src/modules/sites/model.js'
import { EmailLog, Notification } from '../src/modules/workflow/model.js'
import { DevBankPayout, setBankPayout, signGenericWebhook } from '../src/providers/bankpayout.js'
import { providers, setProviders } from '../src/providers/index.js'
import { type ConsolePushProvider, pushProvider } from '../src/providers/push.js'
import { S3Storage } from '../src/providers/storage.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let fin: string
let adm: string
beforeAll(async () => {
  setBankPayout(new DevBankPayout())
  ;[fin, adm] = (await Promise.all([EMAIL.finance, EMAIL.admin].map(async (e) => (await login(e)).token))) as [string, string]
})

describe('chargeback response-window reminders', () => {
  it('slots are spread evenly across the window', () => {
    const W = 24 * HOUR
    expect([5, 6, 11.9, 12, 18, 23.9].map((h) => dueReminderSlot(0, W, 3, h * HOUR))).toEqual([0, 1, 1, 2, 3, 3])
    expect([7.9, 8, 16, 23].map((h) => dueReminderSlot(0, W, 2, h * HOUR))).toEqual([0, 1, 2, 2])
    // 7/day = every 3 hours: +3 h, +6 h … +21 h
    expect([2.9, 3, 5.9, 6, 9, 12, 15, 18, 21, 23.9].map((h) => dueReminderSlot(0, W, 7, h * HOUR))).toEqual([0, 1, 1, 2, 3, 4, 5, 6, 7, 7])
    expect(dueReminderSlot(0, W, 3, W)).toBe(0) // window closed → escalation takes over
    expect(dueReminderSlot(0, W, 0, 12 * HOUR)).toBe(0)
  })
  it('default 7/day (every 3 h) to the franchise and 2/day to CRM; each slot once; missed slots are not replayed', async () => {
    const cb = (await Chargeback.findOne({ status: 'Awaiting Franchise Response' }).lean())!
    const end = cb.responseDueAt.getTime()
    const start = end - 24 * HOUR
    const at = (h: number) => start + h * HOUR
    const mine = async () => ((await Chargeback.findOne({ cbId: cb.cbId }).lean())!.reminders ?? []).map((r) => `${r.audience}#${r.seq}/${r.of}`)

    await sendChargebackReminders(at(1))
    expect(await mine()).toEqual([])
    await sendChargebackReminders(at(3.5))
    expect(await mine()).toEqual(['Franchise#1/7'])
    await sendChargebackReminders(at(6.2))
    expect(await mine()).toEqual(['Franchise#1/7', 'Franchise#2/7'])
    await sendChargebackReminders(at(8.2))
    await sendChargebackReminders(at(8.3)) // same slots again → nothing new
    expect(await mine()).toEqual(['Franchise#1/7', 'Franchise#2/7', 'CRM#1/2'])
    await sendChargebackReminders(at(19)) // franchise slots 3–5 (9/12/15 h) were missed → only slot 6 (18 h) goes out
    expect(await mine()).toEqual(['Franchise#1/7', 'Franchise#2/7', 'CRM#1/2', 'Franchise#6/7', 'CRM#2/2'])
    await sendChargebackReminders(end + HOUR)
    expect(await mine()).toHaveLength(5)

    const mails = await EmailLog.find({ refId: cb.cbId, event: 'Reminder' }).sort({ at: 1 }).lean()
    expect(mails).toHaveLength(5)
    expect(mails[0]!.to).toContain('ranjeetpal@gmail.com') // franchise user of the case's franchise
    expect(mails[0]!.subject).toMatch(/Reminder 1\/7: chargeback .* needs your evidence/)
    expect(mails[2]!.to.length).toBe(1)
    expect(mails[2]!.to).not.toContain('ranjeetpal@gmail.com') // CRM employee
    const doc = (await Chargeback.findOne({ cbId: cb.cbId }).lean())!
    expect(doc.reminders!.every((r) => r.emailId)).toBe(true)
    expect(doc.history.some((h) => /Reminder 6\/7 sent to franchise/.test(h.text))).toBe(true)
    // franchise app: each franchise reminder is an in-app notice (Bell feed) and a high-priority push to the franchise user
    const notes = await Notification.find({ refId: cb.cbId, text: /^Reminder \d\/7: chargeback/ }).lean()
    expect([...new Set(notes.map((n) => n.text.slice(0, 13)))].sort()).toEqual(['Reminder 1/7:', 'Reminder 2/7:', 'Reminder 6/7:'])
    expect(notes.some((n) => n.to === 'ranjeetpal@gmail.com')).toBe(true)
    const pushes = (pushProvider() as ConsolePushProvider).outbox.filter((m) => m.data?.refId === cb.cbId && m.data?.kind === 'CHARGEBACK_REMINDER')
    expect(pushes).toHaveLength(3)
    expect(pushes.every((m) => m.priority === 'high' && m.to.length > 0)).toBe(true)
  })
  it('a new window (evidence returned → due date reset) starts a new reminder cycle; plan 0/0 sends nothing', async () => {
    const cb = (await Chargeback.findOne({ status: 'Awaiting Franchise Response' }).lean())!
    const newDue = new Date(cb.responseDueAt.getTime() + 48 * HOUR)
    await Chargeback.updateOne({ cbId: cb.cbId }, { responseDueAt: newDue })
    const start = newDue.getTime() - 24 * HOUR
    expect(await sendChargebackReminders(start + 9 * HOUR, { franchise: 0, crm: 0 })).toEqual({ scanned: 0, sent: 0 })
    const r = await sendChargebackReminders(start + 9 * HOUR)
    expect(r.sent).toBeGreaterThanOrEqual(2)
    const rem = (await Chargeback.findOne({ cbId: cb.cbId }).lean())!.reminders!.filter((x) => x.windowDueAt.getTime() === newDue.getTime())
    expect(rem.map((x) => `${x.audience}#${x.seq}`)).toEqual(['Franchise#3', 'CRM#1']) // 9 h in: franchise slot 3 (every 3 h), CRM slot 1 (8 h)
  })
})

async function workbook(rows: (string | number)[][]) {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Payout')
  rows.forEach((r) => ws.addRow(r))
  return Buffer.from(await wb.xlsx.writeBuffer())
}

describe('payout file upload — XLSX', () => {
  let atms: string[]
  beforeAll(async () => {
    atms = (await PayoutLine.find({ batchId: 'BAT-00001' }, { atmId: 1 }).sort({ atmId: 1 }).limit(4).lean()).map((l) => l.atmId)
  })
  const head = ['ATM ID', 'Cash', 'Non Cash', 'Post Cash', 'Post Non Cash', 'Deposit', 'NT Penalty', 'TDS/GST %']
  it('multipart .xlsx is parsed like CSV (numbers, rupee decimals, unmapped rows)', async () => {
    const b = await api().post(`${P}/payout/batches`).set(auth(fin)).send({ name: 'PAYOUT_OCT26_XLSX', month: '2026-10', type: 'File-Based Payout' })
    const buf = await workbook([head, [atms[0]!, 1200, 100, 0, 0, 0, 1000.5, 2], [atms[1]!, 800, 50, 0, 0, 0, 0, 2], ['ZZZ00000', 10, 1, 0, 0, 0, 0, 2]])
    const u = await api().post(`${P}/payout/batches/${b.body.batchId}/upload-file`).set(auth(fin)).attach('file', buf, 'oct_payout.xlsx')
    expect(u.status).toBe(200)
    expect(u.body).toMatchObject({ rows: 3, accepted: 2 })
    expect(u.body.issues.map((i: any) => i.kind)).toEqual(['Unmapped Site'])
    const line = (await PayoutLine.findOne({ batchId: b.body.batchId, atmId: atms[0] }).lean())!
    expect(line.txn.cash).toBe(1200)
    expect(line.ded.ntPenalty).toBe(100050)
    const batch = (await PayoutBatch.findOne({ batchId: b.body.batchId }).lean())!
    expect(batch.file).toMatchObject({ fileName: 'oct_payout.xlsx', fileType: 'XLSX', rows: 3, accepted: 2 })
    // the same workbook bytes cannot be uploaded to another batch
    const b2 = await api().post(`${P}/payout/batches`).set(auth(fin)).send({ name: 'PAYOUT_OCT26_XLSX2', month: '2026-10', type: 'File-Based Payout' })
    expect((await api().post(`${P}/payout/batches/${b2.body.batchId}/upload-file`).set(auth(fin)).attach('file', buf, 'copy.xlsx')).body.error.code).toBe('DUPLICATE_FILE')
  })
  it('JSON body with xlsxBase64 works too; unreadable workbook and wrong file types are refused', async () => {
    const b = await api().post(`${P}/payout/batches`).set(auth(fin)).send({ name: 'PAYOUT_OCT26_XLSX3', month: '2026-10', type: 'File-Based Payout' })
    const buf = await workbook([head, ...atms.slice(0, 3).map((a, i) => [a, 900 + i, 10, 0, 0, 0, 0, 2])])
    const u = await api().post(`${P}/payout/batches/${b.body.batchId}/upload`).set(auth(fin)).send({ fileName: 'nov.xlsx', xlsxBase64: buf.toString('base64') })
    expect(u.status).toBe(200)
    expect(u.body).toMatchObject({ accepted: 3, status: 'Validated' })
    expect((await api().post(`${P}/payout/batches/${b.body.batchId}/upload`).set(auth(fin)).send({ fileName: 'bad.xlsx', xlsxBase64: Buffer.from('not a workbook').toString('base64') })).body.error.code).toBe('FILE_UNREADABLE')
    expect((await api().post(`${P}/payout/batches/${b.body.batchId}/upload-file`).set(auth(fin)).attach('file', Buffer.from('x'), 'payout.pdf')).body.error.code).toBe('FILE_TYPE_NOT_ALLOWED')
    const csv = await api().post(`${P}/payout/batches/${b.body.batchId}/upload-file`).set(auth(fin)).attach('file', Buffer.from(`${head.join(',')}\n${atms[3]},700,7,0,0,0,0,2\n`), 'nov.csv')
    expect(csv.body).toMatchObject({ accepted: 1 })
  })
})

describe('settlement account mapping → Site Master', () => {
  // client 09.12.2026: no separate Master Data approval — the approved mapping is in force on the site at once.
  // Account details (and so the site sync) come from the WLA form; Axis Indent / ICICI are branch mappings (SOL-ID + IFSC, no account).
  it('approval updates the site account through the sites service (history kept, in force at once)', async () => {
    const site = (await Site.findOne({ 'account.approval': 'Approved' }).sort({ siteId: 1 }).lean())!
    const before = site.account!
    const body = { atmId: site.atmId, mappingType: 'WLA', aadhaarLinkedMobile: '9876543210', emailId: 'owner@example.test', nameAsPerBank: 'New Holder Pvt Ltd', bankName: 'Axis Bank', accountNumber: '917020011223344', ifscCode: 'UTIB0000123', city: 'Lucknow', effectiveDate: '2026-12-01', submit: true }
    const c = await api().post(`${P}/finance/settlement-mappings`).set(auth(fin)).send(body)
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    expect(c.body.status).toBe('Submitted')
    expect((await Site.findOne({ siteId: site.siteId }).lean())!.account!.accountNo).toBe(before.accountNo) // nothing until approved
    const ap = await api().post(`${P}/finance/settlement-mappings/${c.body.recordId}/approve`).set(auth(adm)).send({})
    expect(ap.status).toBe(200)
    expect(ap.body.ext.siteSync).toMatch(/updated/)
    const after = (await Site.findOne({ siteId: site.siteId }).lean())!
    expect(after.account).toMatchObject({ type: 'WLA', bank: 'Axis Bank', holder: 'New Holder Pvt Ltd', accountNo: '917020011223344', ifsc: 'UTIB0000123', branch: 'Lucknow', approval: 'Approved', settlement: 'Active' })
    expect(after.accountHistory.at(-1)).toMatchObject({ accountNo: before.accountNo, approval: 'Approved' })
    expect(await AuditLog.exists({ entity: 'Site', ref: site.siteId, action: 'Account mapping changed' })).toBeTruthy()
    // a second approved mapping with the same account does not add history
    const c2 = await api().post(`${P}/finance/settlement-mappings`).set(auth(fin)).send({ ...body, effectiveDate: '2026-12-15' })
    const ap2 = await api().post(`${P}/finance/settlement-mappings/${c2.body.recordId}/approve`).set(auth(adm)).send({})
    expect(ap2.body.ext.siteSync).toMatch(/unchanged/)
    expect((await Site.findOne({ siteId: site.siteId }).lean())!.accountHistory).toHaveLength(after.accountHistory.length)
    // Axis Indent: SOL-ID + IFSC required; a branch mapping leaves the Site Master account as it is
    const noSol = await api().post(`${P}/finance/settlement-mappings`).set(auth(fin)).send({ atmId: site.atmId, mappingType: 'Axis Indent', ifscCode: 'UTIB0000123', effectiveDate: '2026-12-01', submit: true })
    expect(noSol.body.error?.code).toBe('AXIS_BRANCH_REQUIRED')
    const ax = await api().post(`${P}/finance/settlement-mappings`).set(auth(fin)).send({ atmId: site.atmId, mappingType: 'Axis Indent', branchSolId: 'SOL123', ifscCode: 'UTIB0000123', city: 'Lucknow', effectiveDate: '2026-12-01', submit: true })
    expect(ax.status, JSON.stringify(ax.body)).toBe(201)
    const apx = await api().post(`${P}/finance/settlement-mappings/${ax.body.recordId}/approve`).set(auth(adm)).send({})
    expect(apx.body.ext.siteSync).toMatch(/unchanged/)
    expect((await Site.findOne({ siteId: site.siteId }).lean())!.account!.accountNo).toBe('917020011223344')
  })
})

describe('signed bank status webhook', () => {
  const secretBefore = env.BANK_WEBHOOK_SECRET
  afterAll(() => {
    env.BANK_WEBHOOK_SECRET = secretBefore
  })
  it('503 when unconfigured; 401 on bad / missing signature; applies statuses idempotently when signed', async () => {
    const line = (await PayoutLine.findOne({ batchId: 'BAT-00001', pay: 'Released' }).lean())!
    await PayoutLine.updateOne({ lineId: line.lineId }, { utrStatus: 'Pending', $unset: { utr: 1 } })
    const raw = JSON.stringify({ results: [{ ref: line.lineId, status: 'Credited', utr: 'HDFCN26113000042' }, { ref: 'PL9999999', status: 'Failed' }] })
    const post = (headers: Record<string, string>, body = raw) => api().post(`${P}/webhooks/bank-payout`).set({ 'content-type': 'application/json', ...headers }).send(body)

    env.BANK_WEBHOOK_SECRET = undefined
    expect((await post(signGenericWebhook('whatever-secret-123', raw))).body.error.code).toBe('WEBHOOK_DISABLED')
    env.BANK_WEBHOOK_SECRET = 'test-webhook-secret-0123456789'
    const bad = await post(signGenericWebhook('wrong-secret-0123456789', raw))
    expect(bad.status).toBe(401)
    expect(bad.body.error).toMatchObject({ code: 'INVALID_SIGNATURE', details: { reason: 'BAD_SIGNATURE' } })
    expect((await post({})).body.error.details.reason).toBe('MISSING_SIGNATURE')
    const stale = signGenericWebhook(env.BANK_WEBHOOK_SECRET, raw, Math.floor(Date.now() / 1000) - 3600)
    expect((await post(stale)).body.error.details.reason).toBe('STALE_TIMESTAMP')

    const ok = await post(signGenericWebhook(env.BANK_WEBHOOK_SECRET, raw))
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ received: 2, unknownRefs: ['PL9999999'], applied: [{ batchId: 'BAT-00001', credited: 1, failed: 0 }] })
    expect((await PayoutLine.findOne({ lineId: line.lineId }).lean())!).toMatchObject({ utr: 'HDFCN26113000042', utrStatus: 'Reconciled' })
    // provider retry of the same event: de-duplicated, nothing changes
    const again = await post(signGenericWebhook(env.BANK_WEBHOOK_SECRET, raw))
    expect(again.body).toMatchObject({ duplicate: true, applied: [] })
    // signed but malformed
    const junk = JSON.stringify({ results: [] })
    expect((await post(signGenericWebhook(env.BANK_WEBHOOK_SECRET, junk), junk)).body.error.code).toBe('VALIDATION_ERROR')
  })
})

describe('ops endpoints', () => {
  const tokenBefore = env.METRICS_TOKEN
  afterAll(() => {
    env.METRICS_TOKEN = tokenBefore
  })
  it('/health/ready pings the database', async () => {
    const r = await api().get(`${P}/health/ready`)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ status: 'ready', db: { ok: true } })
    expect(typeof r.body.db.pingMs).toBe('number')
  })
  it('/metrics: 404 without METRICS_TOKEN, 401 with a wrong token, Prometheus text with the token', async () => {
    env.METRICS_TOKEN = undefined
    expect((await api().get('/metrics')).status).toBe(404)
    env.METRICS_TOKEN = 'metrics-token-0123456789'
    expect((await api().get('/metrics')).status).toBe(401)
    expect((await api().get('/metrics').set('Authorization', 'Bearer metrics-token-0123456780')).status).toBe(401)
    const r = await api().get('/metrics').set('Authorization', 'Bearer metrics-token-0123456789')
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toMatch(/text\/plain/)
    expect(r.text).toMatch(/^http_requests_total\{method="GET",status="200"\} \d+$/m)
    expect(r.text).toContain('http_request_duration_seconds_bucket{le="+Inf"}')
    expect(r.text).toContain('mongodb_connected 1')
  })
})

describe('audit-log retention', () => {
  it('archives entries older than the retention period before deleting them; idempotent', async () => {
    const now = Date.now()
    const old = (d: number) => new Date(now - d * 24 * HOUR)
    await AuditLog.create([400, 401, 402, 500, 900].map((d, i) => ({ at: old(d), category: 'data', actor: { userId: 'SYSTEM', name: 'System', role: 'System' }, entity: 'RetentionTest', ref: `R-${i}`, action: 'old entry' })))
    await AuditLog.create({ at: old(10), category: 'data', actor: { userId: 'SYSTEM', name: 'System', role: 'System' }, entity: 'RetentionTest', ref: 'R-new', action: 'recent entry' })
    const archive = mongoose.connection.collection(AUDIT_ARCHIVE_COLLECTION)
    // simulate an interrupted earlier run: one entry already archived but not yet deleted
    const pre = (await AuditLog.findOne({ ref: 'R-4' }).lean())!
    await archive.insertOne({ ...pre, archivedAt: new Date() })
    const expected = await AuditLog.countDocuments({ at: { $lt: old(365) } })
    const r = await archiveOldAuditLogs({ days: 365, nowMs: now, batchSize: 2 })
    expect(r.deleted).toBe(expected)
    expect(r.archived).toBe(expected - 1)
    expect(await AuditLog.countDocuments({ entity: 'RetentionTest' })).toBe(1)
    expect(await archive.countDocuments({ entity: 'RetentionTest' })).toBe(5)
    expect(await AuditLog.exists({ entity: 'AuditLog', action: 'Audit log retention run' })).toBeTruthy()
    expect((await archiveOldAuditLogs({ days: 365, nowMs: now })).deleted).toBe(0)
    // the live model itself still refuses deletes
    await expect(AuditLog.deleteMany({ entity: 'RetentionTest' })).rejects.toThrow(/immutable/)
  })
})

describe('download links', () => {
  it('local storage → API download path; S3 storage → presigned GET (signed offline)', async () => {
    await StoredFile.create({ fileId: 'FIL-URL-0001', originalName: 'cheque.pdf', mimeType: 'application/pdf', size: 10, sha256: 'x', storageKey: '2026/11/FIL-URL-0001.pdf', provider: 'local', uploadedBy: 'USR-005', uploadedByName: 'Priya Nair' })
    const l = await api().get(`${P}/files/FIL-URL-0001/url`).set(auth(adm))
    expect(l.body).toEqual({ url: `${P}/files/FIL-URL-0001/download`, expiresAt: null, direct: false })
    const original = providers.storage
    try {
      const client = new S3Client({ region: 'ap-south-1', credentials: { accessKeyId: 'AKIAEXAMPLETEST00000', secretAccessKey: 'testsecretkeytestsecretkey0000000000000' } })
      setProviders({ storage: new S3Storage({ bucket: 'dexter-docs', region: 'ap-south-1', presignTtlSec: 60 }, client) })
      await StoredFile.create({ fileId: 'FIL-URL-0002', originalName: 'scan.pdf', mimeType: 'application/pdf', size: 10, sha256: 'x', storageKey: '2026/11/FIL-URL-0002.pdf', provider: 's3', uploadedBy: 'USR-005', uploadedByName: 'Priya Nair' })
      const s = await api().get(`${P}/files/FIL-URL-0002/url`).set(auth(adm))
      expect(s.body.direct).toBe(true)
      expect(new URL(s.body.url).searchParams.get('X-Amz-Expires')).toBe('60')
      expect(await AuditLog.exists({ entity: 'File', ref: 'FIL-URL-0002', action: 'Download link issued' })).toBeTruthy()
    } finally {
      setProviders({ storage: original })
    }
  })
})
