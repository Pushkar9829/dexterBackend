// UAT 14.12.2026 (Cash Loading Register / CBR Register / CBR - CRM): approved entries are e-mailed to the franchise once
// a day (one mail per franchise), approved CBR entries also to the designated e-mail IDs; a record never goes out twice.
import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { CashLoadingRecord } from '../src/modules/cashloading/model.js'
import { CashDigestRun, runCashDailyDigest } from '../src/modules/cbr/dailyDigest.js'
import { CbrRecord } from '../src/modules/cbr/model.js'
import { updateRecipients } from '../src/modules/setupcfg/service.js'
import { EmailLog } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, useSeededDb } from './helpers.js'
import { ACK, FR, daysAgo, loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

const DESIGNATED = ['wla.ops@example.com', 'cbr.desk@example.com']

/** Franchise enters + submits, CRM verifies, Admin approves; returns the record id. */
async function approved(kind: 'cbr' | 'cash-loading', body: Record<string, unknown>) {
  const fileId = await uploadPdf(t.fr)
  const d = await api().post(`${P}/my/${kind}/records`).set(auth(t.fr)).send({ ...body, fileIds: [fileId] })
  expect(d.status, JSON.stringify(d.body)).toBe(201)
  const id = d.body.recordId as string
  expect((await api().post(`${P}/my/${kind}/records/${id}/submit`).set(auth(t.fr)).send(ACK)).status).toBe(200)
  expect((await api().post(`${P}/${kind}/records/${id}/verify`).set(auth(t.crm)).send({ remark: 'Slip OK' })).status).toBe(200)
  const a = await api().post(`${P}/${kind}/records/${id}/approve`).set(auth(t.admin)).send({ remark: 'ok' })
  expect(a.body.status).toBe('Approved')
  return id
}

describe('daily approved CBR / Cash Loading digest', () => {
  let cbrId = ''
  let clId = ''
  it('designated recipients are kept in Setup › Notifications (read only over the API; stored + audited by the service)', async () => {
    const list = await api().get(`${P}/setup-config/notification-recipients`).set(auth(t.ops))
    expect(list.status).toBe(200)
    expect(list.body.items).toEqual([expect.objectContaining({ key: 'cbr_daily_recipients', emails: [] })])
    // client 17.12.2026: Setup settings are final — no write API
    const put = await api().put(`${P}/setup-config/notification-recipients/cbr_daily_recipients`).set(auth(t.admin)).send({ emails: DESIGNATED })
    expect(put.status).toBe(404)
    expect(put.body.error.code).toBe('ROUTE_NOT_FOUND')
    // the designated IDs the digest job reads are put in place through the service
    await expect(updateRecipients('cbr_daily_recipients', ['not-an-email'])).rejects.toMatchObject({ status: 400, code: 'INVALID_ADDRESS' })
    const ok = await updateRecipients('cbr_daily_recipients', [...DESIGNATED, ' WLA.OPS@example.com '])
    expect(ok.emails).toEqual(DESIGNATED)
    expect(await AuditLog.countDocuments({ entity: 'NotificationRecipients', ref: 'cbr_daily_recipients' })).toBe(1)
  })

  it('one mail per franchise with its approved entries; CBR also to the designated IDs', async () => {
    cbrId = await approved('cbr', { atmId: s.ffm, date: daysAgo(1), amountPaise: 1_250_000, cashWithdrawalPaise: 400_000, eodTime: '18:30', closingBalancePaise: 2_000_000, boxOpeningBalancePaise: 1_150_000, boxType: 'WLA Account' })
    clId = await approved('cash-loading', { atmId: s.sf, date: daysAgo(1), amountPaise: 3_000_000, openingBalancePaise: 500_000, cashWithdrawalPaise: 2_000_000 })
    const run = await runCashDailyDigest()
    expect(run.cbr).toBeGreaterThanOrEqual(1)
    expect(run.cashLoading).toBeGreaterThanOrEqual(1)

    const mails = await EmailLog.find({ refId: run.runId, templateCode: 'CASH_DAILY_DIGEST' }).lean()
    const ours = mails.filter((m) => m.body.includes(`(${FR})`))
    expect(ours).toHaveLength(1) // one e-mail for the franchise, with both kinds
    const m = ours[0]!
    expect(m.to).toContain(EMAIL.franchisee)
    expect(m.body).toContain(cbrId)
    expect(m.body).toContain(clId)
    expect(m.body).toContain(`ATM ${s.ffm}`)
    expect(m.body).toContain('CBR time 18:30')
    expect(m.body).toMatch(/Opening Rs 11,500\.00 · Dispense Rs 4,000\.00 · Injection Rs 12,500\.00 · Closing Rs 20,000\.00/)
    expect(m.body).toMatch(/Opening Rs 5,000\.00 · Dispense Rs 20,000\.00 · Loading Rs 30,000\.00 · Closing Rs 15,000\.00/) // CL balance
    // every franchise gets exactly one mail
    expect(new Set(run.mails.map((x) => x.frId)).size).toBe(run.mails.length)

    const des = await EmailLog.find({ refId: run.runId, templateCode: 'CBR_DAILY_DIGEST' }).lean()
    expect(des).toHaveLength(1)
    expect(des[0]!.to).toEqual(DESIGNATED)
    expect(des[0]!.body).toContain(cbrId)
    expect(des[0]!.body).not.toContain(clId) // Cash Loading goes to the franchise only

    expect((await CbrRecord.findOne({ recordId: cbrId }).lean())!.dailyMailRun).toBe(run.runId)
    expect((await CashLoadingRecord.findOne({ recordId: clId }).lean())!.dailyMailAt).toBeInstanceOf(Date)
    expect(await CashDigestRun.countDocuments({ runId: run.runId })).toBe(1)
    expect(await AuditLog.countDocuments({ entity: 'CashDailyDigest', ref: run.runId })).toBe(1)
  })

  it('a second run sends nothing; concurrent runs never send a record twice', async () => {
    const again = await runCashDailyDigest()
    expect(again).toMatchObject({ cbr: 0, cashLoading: 0, mails: [] })
    expect(again.designated).toBeUndefined()
    expect(await EmailLog.countDocuments({ refId: again.runId })).toBe(0)
    expect(await AuditLog.countDocuments({ entity: 'CashDailyDigest', ref: again.runId })).toBe(1) // the run is still logged

    const next = await approved('cbr', { atmId: s.ncr, date: daysAgo(1), amountPaise: 900_000 })
    const runs = await Promise.all([runCashDailyDigest(), runCashDailyDigest()])
    expect(runs.map((r) => r.cbr).sort()).toEqual([0, 1])
    const DIGESTS = { templateCode: { $in: ['CASH_DAILY_DIGEST', 'CBR_DAILY_DIGEST'] } }
    const logs = await EmailLog.find({ ...DIGESTS, body: { $regex: next } }).lean()
    expect(logs.map((l) => l.templateCode).sort()).toEqual(['CASH_DAILY_DIGEST', 'CBR_DAILY_DIGEST'])
    expect(await EmailLog.countDocuments({ ...DIGESTS, body: { $regex: cbrId } })).toBe(2) // still only the first run's two mails
  })

  it('records approved long before the first run are history and are never mailed', async () => {
    const old = await approved('cbr', { atmId: s.ffm, date: daysAgo(5), amountPaise: 700_000 })
    await CbrRecord.updateOne({ recordId: old }, { $set: { 'trail.approvedAt': new Date(Date.now() - 30 * 86_400_000) } })
    const r = await runCashDailyDigest()
    expect(r.cbr).toBe(0)
    expect((await CbrRecord.findOne({ recordId: old }).lean())!.dailyMailAt).toBeUndefined()
  })
})
