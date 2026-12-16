// Client UAT 16.12.2026 (CRM EOD Request for Docket Number): purpose list, EOD data table, Counter 1 / Counter 2, Site Type
// FFM / SF dropdown; the CRM form no longer sends counter-slip no. / date / amount, declared cash, EOD category, the "why CRM"
// reason or the acknowledgement (that stays on the franchise app).
import { beforeAll, describe, expect, it } from 'vitest'
import { P, api, auth, useSeededDb } from './helpers.js'
import { ACK, daysAgo, loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

const eodData = {
  at: `${daysAgo(2)}T21:30`,
  rows: [
    { denom: 100, openingPaise: 1_000_000, rejectBinPaise: 10_000, cassettePaise: 900_000, loadingPaise: 500_000, closingPaise: 1_400_000, overagePaise: 0, shortagePaise: 0 },
    { denom: 200, openingPaise: 2_000_000, closingPaise: 2_500_000 },
    { denom: 500, openingPaise: 5_000_000, closingPaise: 6_000_000, shortagePaise: 50_000 },
  ],
}

describe('CRM EOD request — client UAT 16.12.2026', () => {
  let id = ''
  it('creates a CRM EOD with purpose, EOD data and both counters, without slip / declared cash / category / ack', async () => {
    const [slip, c1, c2] = await Promise.all([uploadPdf(t.crm), uploadPdf(t.crm, 'counter1.pdf'), uploadPdf(t.crm, 'counter2.pdf')])
    const r = await api().post(`${P}/eod/records`).set(auth(t.crm)).send({
      purpose: 'Remote Support', atmId: s.ffm, eodDate: daysAgo(2), slipFileId: slip, counterFileId: c1, counter2FileId: c2, eodData, mobileNo: '9719020867', remark: 'Remote support EOD',
    })
    expect(r.status).toBe(201)
    id = r.body.eodId
    expect(id).toMatch(/^EOD-RT-/)
    expect(r.body).toMatchObject({ type: 'Routine', purpose: 'Remote Support', channel: 'Web (CRM exceptional)', funding: 'Full Funding', stage: 'Pending Verification' })
    expect(r.body.counterFile.name).toBe('counter1.pdf')
    expect(r.body.counter2File.name).toBe('counter2.pdf')
    expect(r.body.eodData.rows.map((x: { denom: number }) => x.denom)).toEqual([100, 200, 500])
    expect(r.body.eodData.rows[1].rejectBinPaise).toBe(0)
    expect(r.body.eodData.totals).toMatchObject({ openingPaise: 8_000_000, closingPaise: 9_900_000, shortagePaise: 50_000, loadingPaise: 500_000 })
    expect(r.body.eodData.at).toBe(`${daysAgo(2)}T21:30`)
    // ₹40,000 rule cannot be evaluated without a slip amount → skipped for the CRM channel
    expect(r.body.rule).toMatchObject({ passed: true, skipped: true })
    expect(r.body.counterSlip.slipNo).toBeUndefined()
    expect(r.body.declaredCashPaise).toBeUndefined()
    expect(r.body.trail.acknowledgement).toBeUndefined()
  })

  it('maps cash-audit purposes to the Cash Audit workflow (audit reason still required) and Site Type may be changed', async () => {
    const slip = await uploadPdf(t.crm)
    const bad = await api().post(`${P}/eod/records`).set(auth(t.crm)).send({ purpose: 'High-Priority Cash Audit', atmId: s.ffm, eodDate: daysAgo(2), slipFileId: slip })
    expect(bad.status).toBe(400)
    expect(bad.body.error.details.auditReason).toBeTruthy()
    const r = await api().post(`${P}/eod/records`).set(auth(t.crm)).send({ purpose: 'High-Priority Cash Audit', auditReason: 'Cash balance difference', atmId: s.ffm, eodDate: daysAgo(2), slipFileId: slip, siteFunding: 'SF' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ type: 'Cash Audit', purpose: 'High-Priority Cash Audit', funding: 'Self Funding' })
    expect(r.body.eodId).toMatch(/^EOD-CA-/)
    // type that contradicts the purpose is refused; one request per ATM, date and purpose
    const slip2 = await uploadPdf(t.crm)
    const mismatch = await api().post(`${P}/eod/records`).set(auth(t.crm)).send({ type: 'Routine', purpose: 'Cash Audit', auditReason: 'Random audit', atmId: s.ffm, eodDate: daysAgo(2), slipFileId: slip2 })
    expect(mismatch.status).toBe(400)
    const dup = await api().post(`${P}/eod/records`).set(auth(t.crm)).send({ purpose: 'Remote Support', atmId: s.ffm, eodDate: daysAgo(2), slipFileId: slip2 })
    expect(dup.body.error.details.eodDate).toMatch(/already exists/)
    // a different routine-type purpose on the same day is its own request
    const other = await api().post(`${P}/eod/records`).set(auth(t.crm)).send({ purpose: 'Lock Activation Request', atmId: s.ffm, eodDate: daysAgo(2), slipFileId: slip2 })
    expect(other.status).toBe(201)
    expect(other.body.type).toBe('Routine')
  })

  it('a CRM request that still sends a slip amount keeps the ₹40,000 rule', async () => {
    const slip = await uploadPdf(t.crm)
    const r = await api().post(`${P}/eod/records`).set(auth(t.crm)).send({ purpose: 'Cash Loading', atmId: s.ffm, eodDate: daysAgo(3), slipFileId: slip, slipAmountPaise: 3_000_000 })
    expect(r.status).toBe(201)
    expect(r.body.stage).toBe('Exception Review')
    expect(r.body.rule.skipped).toBe(false)
  })

  it('lists the new fields and filters by purpose', async () => {
    const l = await api().get(`${P}/eod/records`).query({ purpose: 'Remote Support', limit: 50 }).set(auth(t.ops))
    expect(l.status).toBe(200)
    const row = l.body.items.find((x: { eodId: string }) => x.eodId === id)
    expect(row).toMatchObject({ purpose: 'Remote Support', mobileNo: '9719020867', remark: 'Remote support EOD' })
    expect(row.eodData.totals.closingPaise).toBe(9_900_000)
    expect(l.body.items.every((x: { purpose: string }) => x.purpose === 'Remote Support')).toBe(true)
    const meta = await api().get(`${P}/eod/meta`).set(auth(t.ops))
    expect(meta.body.purposes).toHaveLength(16)
    expect(meta.body.purposes[0]).toEqual({ purpose: 'Cash Audit', type: 'Cash Audit' })
  })

  it('franchise app still requires the counter-slip details and the acknowledgement; Random EOD still works', async () => {
    const slip = await uploadPdf(t.fr)
    const noAck = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send({ type: 'Routine', atmId: s.sf, eodDate: daysAgo(2), slipFileId: slip, slipNo: 'CS-1', slipDate: daysAgo(2), slipAmountPaise: 4_500_000, declaredCashPaise: 4_500_000 })
    expect(noAck.status).toBe(400)
    const noSlip = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send({ type: 'Routine', atmId: s.sf, eodDate: daysAgo(2), slipFileId: slip, ack: ACK })
    expect(noSlip.status).toBe(400)
    // the CRM-only Site Type override is not accepted from the app
    const override = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send({ type: 'Routine', atmId: s.sf, eodDate: daysAgo(2), slipFileId: slip, slipNo: 'CS-1', slipDate: daysAgo(2), slipAmountPaise: 4_500_000, declaredCashPaise: 4_500_000, ack: ACK, siteFunding: 'FFM' })
    expect(override.status).toBe(400)
    const random = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send({ type: 'Cash Audit', auditReason: 'Random audit', atmId: s.sf, eodDate: daysAgo(2), slipFileId: slip, slipNo: 'CS-1', slipDate: daysAgo(2), slipAmountPaise: 4_500_000, declaredCashPaise: 4_500_000, ack: ACK })
    expect(random.status).toBe(201)
    expect(random.body).toMatchObject({ type: 'Cash Audit', purpose: 'Cash Audit', auditReason: 'Random audit', channel: 'Mobile App' })
    expect(random.body.trail.acknowledgement.version).toBe('ACK-v1.0')
    const slip2 = await uploadPdf(t.fr)
    const withPurpose = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send({ purpose: 'Date & Time Error', atmId: s.sf, eodDate: daysAgo(2), slipFileId: slip2, slipNo: 'CS-2', slipDate: daysAgo(2), slipAmountPaise: 4_500_000, declaredCashPaise: 4_500_000, ack: ACK })
    expect(withPurpose.status).toBe(201)
    expect(withPurpose.body).toMatchObject({ type: 'Routine', purpose: 'Date & Time Error' })
  })
})
