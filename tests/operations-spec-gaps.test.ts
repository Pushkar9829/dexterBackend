// Operations spec gap fixes (docs/spec-gap-2026-12-04/4-operations.md): AI audit trail, funding-model change
// control, §17 matrix enforcement, chargeback mailbox ingest + two-source evidence, server MIS, Monthly EOD master,
// email template test-send, complaint CRM verify, franchise indent submissions, forecasts, real WLA / TDS file checks.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pollMailbox, setMailboxFetcher } from '../src/modules/disputes/mailbox.js'
import { businessDateOf } from '../src/modules/eod/monthly.js'
import { applyDueFundingChanges } from '../src/modules/sites/fundingChange.js'
import { Site } from '../src/modules/sites/model.js'
import { RulesAiProvider, setAiProvider } from '../src/providers/ai.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { FR, daysAgo, prepareSites } from './operations-a.fixtures.js'

useSeededDb()
setAiProvider(new RulesAiProvider()) // never call an external AI from tests

const PDF = Buffer.from('%PDF-1.4\n%test\n%%EOF\n', 'latin1')
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)])
async function upload(token: string, name: string, buf = PDF) {
  const r = await api().post(`${P}/files`).set(auth(token)).attach('file', buf, name)
  expect(r.status).toBe(201)
  return r.body.fileId as string
}

type Who = 'superAdmin' | 'admin' | 'crm' | 'ops' | 'mis' | 'finance' | 'fr' | 'eng' | 'projectHead'
let T: Record<Who, string>
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  const who: [Who, string][] = [['superAdmin', EMAIL.superAdmin], ['admin', EMAIL.admin], ['crm', EMAIL.subAdmin], ['ops', EMAIL.ops], ['mis', EMAIL.mis], ['finance', EMAIL.finance], ['fr', EMAIL.franchisee], ['eng', EMAIL.engineer], ['projectHead', EMAIL.projectHead]]
  const toks = await Promise.all(who.map(([, e]) => login(e)))
  T = Object.fromEntries(who.map(([k], i) => [k, toks[i]!.token])) as Record<Who, string>
})
afterAll(() => setMailboxFetcher(undefined))

describe('AI audit trail (§15.3)', () => {
  it('server overview and complaint AI are recorded; browser runs posted; feedback; list is gated', async () => {
    const ov = await api().get(`${P}/ops-intel/overview`).set(auth(T.admin))
    expect(ov.status).toBe(200)
    expect(ov.body.runId).toMatch(/^AIR-/)
    const posted = await api().post(`${P}/ops-intel/ai-runs`).set(auth(T.admin)).send({ runs: [{ capability: 'Business Forecasting', model: 'rules-browser', ruleVersion: 'aiRules v1', inputsSummary: '30 txn rows', inputCount: 30, outputs: [{ severity: 'Info', text: 'Expected 1,000 txns' }] }] })
    expect(posted.status).toBe(201)
    const list = await api().get(`${P}/ops-intel/ai-runs`).set(auth(T.mis))
    expect(list.status).toBe(200)
    expect(list.body.items.map((r: any) => r.source)).toEqual(expect.arrayContaining(['Server', 'Browser']))
    const one = await api().get(`${P}/ops-intel/ai-runs/${ov.body.runId}`).set(auth(T.admin))
    expect(one.body).toMatchObject({ runId: ov.body.runId, source: 'Server', module: 'AI Overview' })
    expect(one.body.ruleVersion).toBeTruthy()
    const fb = await api().post(`${P}/ops-intel/ai-runs/${ov.body.runId}/feedback`).set(auth(T.admin)).send({ rating: 'Useful', note: 'Good summary' })
    expect(fb.status).toBe(200)
    expect(fb.body.feedback.at(-1)).toMatchObject({ rating: 'Useful' })
    // no Operations role → refused (Project Head, Engineer); franchise blocked
    expect((await api().get(`${P}/ops-intel/ai-runs`).set(auth(T.projectHead))).status).toBe(403)
    expect((await api().get(`${P}/ops-intel/overview`).set(auth(T.eng))).status).toBe(403)
    expect((await api().get(`${P}/ops-intel/ai-runs`).set(auth(T.fr))).status).toBe(403)
  })
})

describe('Site Master funding-model change control', () => {
  it('direct edit refused → request → maker-checker → applied on its effective date, audited', async () => {
    const site = (await Site.findOne({ siteType: 'BM' }).sort({ siteId: -1 }).lean())!
    const direct = await api().patch(`${P}/sites/${site.siteId}`).set(auth(T.superAdmin)).send({ siteType: 'SF' })
    expect(direct.status).toBe(409)
    expect(direct.body.error.code).toBe('FUNDING_CHANGE_REQUIRED')
    const today = daysAgo(0)
    expect((await api().post(`${P}/site-funding-changes`).set(auth(T.superAdmin)).send({ siteId: site.siteId, toType: 'BM', effectiveDate: today, reason: 'no change at all' })).status).toBe(400)
    const req = await api().post(`${P}/site-funding-changes`).set(auth(T.superAdmin)).send({ siteId: site.siteId, toType: 'SF', effectiveDate: today, reason: 'Franchise now self funds the ATM' })
    expect(req.status).toBe(201)
    expect(req.body).toMatchObject({ status: 'Pending Approval', fromType: 'BM', toType: 'SF' })
    const id = req.body.changeId
    expect((await api().post(`${P}/site-funding-changes`).set(auth(T.superAdmin)).send({ siteId: site.siteId, toType: 'FFM', effectiveDate: today, reason: 'a second open change' })).status).toBe(409)
    expect((await api().post(`${P}/site-funding-changes/${id}/decision`).set(auth(T.superAdmin)).send({ decision: 'Approved' })).body.error.code).toBe('MAKER_CHECKER')
    const ok = await api().post(`${P}/site-funding-changes/${id}/decision`).set(auth(T.admin)).send({ decision: 'Approved', note: 'Agreement signed' })
    expect(ok.status).toBe(200)
    expect(ok.body.status).toBe('Applied') // effective today → applied at once
    expect((await Site.findOne({ siteId: site.siteId }).lean())!.siteType).toBe('SF')
    const list = await api().get(`${P}/site-funding-changes?siteId=${site.siteId}`).set(auth(T.admin))
    expect(list.body.items[0]).toMatchObject({ changeId: id, status: 'Applied' })
  })

  it('a future-dated approved change is applied by the daily job', async () => {
    const site = (await Site.findOne({ siteType: 'BM' }).sort({ siteId: 1 }).lean())!
    const tomorrow = new Date(Date.now() + 330 * 60_000 + 86_400_000).toISOString().slice(0, 10)
    const req = await api().post(`${P}/site-funding-changes`).set(auth(T.superAdmin)).send({ siteId: site.siteId, toType: 'FFM', effectiveDate: tomorrow, reason: 'Moves to Full Funding next day' })
    expect(req.status).toBe(201)
    expect((await api().post(`${P}/site-funding-changes/${req.body.changeId}/decision`).set(auth(T.admin)).send({ decision: 'Approved' })).body.status).toBe('Approved')
    expect((await Site.findOne({ siteId: site.siteId }).lean())!.siteType).toBe('BM')
    await applyDueFundingChanges(tomorrow)
    expect((await Site.findOne({ siteId: site.siteId }).lean())!.siteType).toBe('FFM')
  })
})

describe('§17 matrix enforced on the server (no role bypass)', () => {
  it('MIS, courier writes, complaints follow the Operations matrix', async () => {
    expect((await api().get(`${P}/ops-intel/mis/categories`).set(auth(T.mis))).status).toBe(200) // MIS Team → Ops Exec mapping
    expect((await api().get(`${P}/ops-intel/mis/categories`).set(auth(T.projectHead))).status).toBe(403) // no Operations role
    // Postal / Courier: Finance Executive is View only
    const dak = { channel: 'Courier', from: 'SBI Lucknow', subject: 'Statement copy', receivedOn: daysAgo(1) }
    const fin = await api().post(`${P}/courier/inward`).set(auth(T.finance)).send(dak)
    expect(fin.status).toBe(403)
    // complaints: matrix only (+ Engineer on assigned work)
    expect((await api().get(`${P}/complaints`).set(auth(T.projectHead))).status).toBe(403)
    expect((await api().get(`${P}/complaints`).set(auth(T.eng))).status).toBe(200)
    expect((await api().get(`${P}/complaints`).set(auth(T.mis))).status).toBe(200)
  })
})

describe('complaints: Resolved → CRM verify → Closed / returned', () => {
  it('CRM returns a resolution, engineer resolves again, CRM verifies; resolver and Ops cannot close', async () => {
    const c = await api().post(`${P}/complaints`).set(auth(T.fr)).send({ atmOrSite: s.ffm, category: 'Network', subcategory: 'Router fault', priority: 'High', title: 'ATM offline after rain' })
    expect(c.status).toBe(201)
    const id = c.body.complaintId
    await api().post(`${P}/complaints/${id}/assign`).set(auth(T.crm)).send({ employeeId: 'EMP-014' })
    const r1 = await api().post(`${P}/complaints/${id}/resolve`).set(auth(T.eng)).send({ outcome: 'Resolved', note: 'Rebooted router' })
    expect(r1.body).toMatchObject({ status: 'Resolved', subStatus: 'Pending CRM verification' })
    expect((await api().post(`${P}/complaints/${id}/verify`).set(auth(T.ops)).send({ decision: 'Verified', hdValidation: true })).status).toBe(403)
    const back = await api().post(`${P}/complaints/${id}/verify`).set(auth(T.crm)).send({ decision: 'Returned', note: 'Franchise says still offline' })
    expect(back.body).toMatchObject({ status: 'Open', subStatus: 'Returned by CRM' })
    expect(back.body.crmReturns).toHaveLength(1)
    await api().post(`${P}/complaints/${id}/resolve`).set(auth(T.eng)).send({ outcome: 'Resolved', note: 'Router replaced' })
    const done = await api().post(`${P}/complaints/${id}/verify`).set(auth(T.crm)).send({ decision: 'Verified', hdValidation: true, frSignOff: true })
    expect(done.body).toMatchObject({ status: 'Closed' })
  })
})

describe('chargeback mailbox ingest + evidence from CBR / Cash Loading and EOD', () => {
  const eml = (msgId: string, rrn: string, atm: string) =>
    [`Message-ID: <${msgId}@npci.example>`, 'From: NPCI Disputes <disputes@npci.example>', 'Subject: Chargeback raised', 'Date: Fri, 21 Nov 2026 10:00:00 +0530', 'Content-Type: text/plain; charset=utf-8', '', `Case No: CB/91/2026`, `ATM ID: ${atm}`, `RRN: ${rrn}`, 'Txn Date: 2026-11-21', 'Txn Time: 19:20', 'Dispute Amount: Rs. 4,000', 'Reason: Customer claims cash not received'].join('\r\n')

  it('.eml upload: dry run, create, duplicate refused; evidence check names both sources', async () => {
    const raw = eml('m1', '633009990001', s.ffm)
    const dry = await api().post(`${P}/disputes/chargebacks/mailbox/ingest?dryRun=true`).set(auth(T.crm)).send({ raw })
    expect(dry.status).toBe(200)
    expect(dry.body.drafts[0]).toMatchObject({ errors: [], extracted: { rrn: '633009990001' } })
    const up = await api().post(`${P}/disputes/chargebacks/mailbox/ingest`).set(auth(T.crm)).attach('file', Buffer.from(raw), 'cb.eml')
    expect(up.status).toBe(201)
    expect(up.body.created).toHaveLength(1)
    const cb = await api().get(`${P}/disputes/chargebacks/${up.body.created[0]}`).set(auth(T.crm))
    expect(cb.body.intake).toMatchObject({ kind: 'Email', messageId: 'm1@npci.example' })
    expect(cb.body.intake.extractor).toBeTruthy()
    expect(cb.body).toHaveProperty('eodSource')
    const dup = await api().post(`${P}/disputes/chargebacks/mailbox/ingest`).set(auth(T.crm)).send({ raw })
    expect(dup.body.error.code).toBe('DUPLICATE_EMAIL')
    expect((await api().post(`${P}/disputes/chargebacks/mailbox/ingest`).set(auth(T.crm)).attach('file', Buffer.from(raw), 'cb.pdf')).status).toBe(400)
    expect((await api().post(`${P}/disputes/chargebacks/mailbox/ingest`).set(auth(T.fr)).send({ raw })).status).toBe(403)
  })

  it('mailbox polling is off by default; with a stub client it ingests new mail', async () => {
    expect(await pollMailbox()).toEqual({ skipped: 'disabled' })
    const cfg = await api().get(`${P}/disputes/chargebacks/mailbox/config`).set(auth(T.crm))
    expect(cfg.body).toMatchObject({ enabled: false, clientInstalled: false })
    expect((await api().put(`${P}/disputes/chargebacks/mailbox/config`).set(auth(T.crm)).send({ enabled: true })).status).toBe(403)
    const put = await api().put(`${P}/disputes/chargebacks/mailbox/config`).set(auth(T.admin)).send({ enabled: true, host: 'imap.example.test', username: 'cb@dexter.test', passwordEnv: 'CB_MAILBOX_PASSWORD', allowedSenders: ['npci.example'] })
    expect(put.status).toBe(200)
    expect(put.body).not.toHaveProperty('password')
    setMailboxFetcher(async () => [eml('m2', '633009990002', s.ffm), eml('m2', '633009990002', s.ffm)]) // no real IMAP in tests
    const r = await pollMailbox()
    expect(r).toMatchObject({ emails: 2, created: 1, duplicates: 1 })
    setMailboxFetcher(undefined)
    await api().put(`${P}/disputes/chargebacks/mailbox/config`).set(auth(T.admin)).send({ enabled: false })
  })
})

describe('server MIS', () => {
  it('paginated JSON, approved-only basis, CBR daily / monthly, CSV and Excel export', async () => {
    const cats = await api().get(`${P}/ops-intel/mis/categories`).set(auth(T.admin))
    expect(cats.body.exportFormats).toEqual(expect.arrayContaining(['csv', 'xlsx']))
    const r = await api().get(`${P}/ops-intel/mis/reports/cbr?page=1&limit=5`).set(auth(T.admin))
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ key: 'cbr', page: 1, limit: 5 })
    expect(r.body.basis).toMatch(/Approved/)
    expect(r.body.rows.length).toBeLessThanOrEqual(5)
    expect((await api().get(`${P}/ops-intel/mis/reports/monthly-eod`).set(auth(T.admin))).body.error.code).toBe('FUNDING_REQUIRED') // segregated by funding model
    for (const key of ['cbr-daily', 'cbr-monthly', 'monthly-eod?funding=Full%20Funding']) expect((await api().get(`${P}/ops-intel/mis/reports/${key}`).set(auth(T.admin))).status).toBe(200)
    const csv = await api().get(`${P}/ops-intel/mis/reports/cbr?format=csv`).set(auth(T.admin))
    expect(csv.headers['content-type']).toMatch(/csv/)
    const xlsx = await api().get(`${P}/ops-intel/mis/reports/cbr-daily?format=xlsx`).set(auth(T.admin)).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => cb(null, Buffer.concat(chunks)))
    })
    expect(xlsx.status).toBe(200)
    expect(xlsx.headers['content-type']).toMatch(/spreadsheetml/)
    expect((xlsx.body as Buffer).subarray(0, 2).toString()).toBe('PK')
    expect((await api().get(`${P}/ops-intel/mis/reports/cbr?format=xlsx`).set(auth(T.mis))).status).toBe(200) // MIS Team: Export
    const st = await api().get(`${P}/ops-intel/statuses`).set(auth(T.admin))
    expect(st.body.common).toHaveLength(13)
  })
})

describe('Monthly EOD master', () => {
  it('10:30 PM cut-off moves late entries to the next business day', () => {
    expect(businessDateOf('2026-11-10', new Date('2026-11-10T22:00:00+05:30'))).toEqual({ date: '2026-11-10', afterCutoff: false })
    expect(businessDateOf('2026-11-10', new Date('2026-11-10T22:45:00+05:30'))).toEqual({ date: '2026-11-11', afterCutoff: true })
  })
  it('refresh stores rows; the master lists them', async () => {
    const month = daysAgo(0).slice(0, 7)
    const ref = await api().post(`${P}/eod/monthly-master/refresh`).set(auth(T.admin)).send({ month })
    expect(ref.status).toBe(200)
    const list = await api().get(`${P}/eod/monthly-master?month=${month}`).set(auth(T.admin))
    expect(list.status).toBe(200)
    expect(list.body.total).toBeGreaterThan(0)
    expect(list.body.items[0]).toMatchObject({ month })
    expect((await api().post(`${P}/eod/monthly-master/refresh`).set(auth(T.fr)).send({ month })).status).toBe(403)
  })
})

describe('email templates', () => {
  it('test-send goes through the mail queue', async () => {
    const r = await api().post(`${P}/workflow/templates/TASK_OVERDUE/test-send`).set(auth(T.superAdmin)).send({ to: ['qa@dexter.test'], vars: { Task_ID: 'TSK-1' } })
    expect(r.status).toBe(201)
    expect(r.body.emailId).toBeTruthy()
    expect(r.body.subject).toMatch(/^\[TEST\]/)
    expect((await api().post(`${P}/workflow/templates/TASK_OVERDUE/test-send`).set(auth(T.mis)).send({ to: ['qa@dexter.test'] })).status).toBe(403)
  })
})

describe('franchise data entry', () => {
  it('indent / withdrawal from the franchise app fill the CBR record; used submissions are locked', async () => {
    const date = daysAgo(3)
    const sub = await api().post(`${P}/my/cash-submissions`).set(auth(T.fr)).send({ atmId: s.ffm, date, dailyIndentPaise: 50_000_000, cashWithdrawalPaise: 12_000_000 })
    expect(sub.status).toBe(201)
    expect((await api().post(`${P}/my/cash-submissions`).set(auth(T.fr)).send({ atmId: s.otherFfm, date, dailyIndentPaise: 1, cashWithdrawalPaise: 1 })).status).toBe(403)
    const pre = await api().get(`${P}/cash-submissions/prefill?atmId=${s.ffm}&date=${date}`).set(auth(T.crm))
    expect(pre.body).toMatchObject({ found: true, dailyIndentPaise: 50_000_000 })
    const rec = await api().post(`${P}/my/cbr/records`).set(auth(T.fr)).send({ atmId: s.ffm, date })
    expect(rec.status).toBe(201)
    expect(rec.body).toMatchObject({ dailyIndentPaise: 50_000_000, cashWithdrawalPaise: 12_000_000 })
    const again = await api().post(`${P}/my/cash-submissions`).set(auth(T.fr)).send({ atmId: s.ffm, date, dailyIndentPaise: 1, cashWithdrawalPaise: 1 })
    expect(again.body.error.code).toBe('SUBMISSION_USED')
    const mine = await api().get(`${P}/my/cash-submissions`).set(auth(T.fr))
    expect(mine.body.items.every((x: any) => x.frId === FR)).toBe(true)
  })

  it('Self Funding cash forecast and server business forecast', async () => {
    const sug = await api().get(`${P}/forecast/cash/suggest?kind=SF&atmId=${s.sf}&date=${daysAgo(0)}`).set(auth(T.admin))
    expect(sug.status).toBe(200)
    expect(sug.body).toMatchObject({ kind: 'SF' })
    expect((await api().get(`${P}/forecast/cash/suggest?kind=SF&atmId=${s.ffm}&date=${daysAgo(0)}`).set(auth(T.admin))).body.error.code).toBe('NOT_ELIGIBLE')
    const biz = await api().get(`${P}/forecast/business`).set(auth(T.admin))
    expect(biz.status).toBe(200)
    expect(biz.body.projection).toHaveProperty('txns')
    expect(biz.body.findings).toHaveLength(2)
  })
})

describe('real WLA / TDS file checks', () => {
  it('TDS letters are PDF only', async () => {
    const png = await upload(T.finance, 'tds.png', PNG)
    const r = await api().post(`${P}/tds-letters`).set(auth(T.finance)).send({ frId: FR, fy: '2025-26', period: 'Q4 (Jan–Mar)', docType: 'TDS Certificate (Form 16A)', fileId: png })
    expect(r.status).toBe(400)
    expect(r.body.error.code).toBe('PDF_REQUIRED')
    const ok = await api().post(`${P}/tds-letters`).set(auth(T.finance)).send({ frId: FR, fy: '2025-26', period: 'Q4 (Jan–Mar)', docType: 'TDS Certificate (Form 16A)', fileId: await upload(T.finance, 'tds.pdf') })
    expect(ok.status).toBe(201)
    expect(ok.body.checks.find((c: any) => /readable PDF/.test(c.label)).ok).toBe(true)
    expect(ok.body.checks.find((c: any) => /Financial year/.test(c.label)).ok).toBe(true)
  })
  it('WLA statement: the stored file type is really checked', async () => {
    const site = (await Site.findOne({ 'account.approval': 'Approved', frId: { $ne: FR } }).sort({ siteId: -1 }).lean())!
    const pdf = await api().post(`${P}/wla-statements`).set(auth(T.crm)).send({ site: site.siteId, period: '2026-04', fileId: await upload(T.crm, 'wla.pdf'), readable: true })
    expect(pdf.status).toBe(201)
    expect(pdf.body.checks.find((c: any) => c.key === 'fileType')).toMatchObject({ ok: true })
    expect(pdf.body.checks.find((c: any) => c.key === 'fileReadable')).toMatchObject({ ok: true })
  })
})
