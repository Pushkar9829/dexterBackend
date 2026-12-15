// Client UAT 15.12.2026 (Sumit's CRM EOD form, "CBR - For Physical Cash Summary: Available & Attached"): a CRM EOD
// request can attach the CBR (Full Funding) / cash loading (Self Funding) register entry of the same ATM and EOD date.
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

const request = (over: Record<string, unknown>) => ({
  type: 'Routine', atmId: s.ffm, eodDate: daysAgo(4), category: 'Routine Clearance', slipNo: 'CS-9', slipDate: daysAgo(4), slipAmountPaise: 4_500_000, declaredCashPaise: 4_500_000, ack: ACK,
  exceptionalReason: 'Franchise app down at the site', mobileNo: '9719020867', remark: 'EOD completed successfully', ...over,
})

describe('CRM EOD request — attached CBR entry', () => {
  let cbrId = ''
  let otherDateCbrId = ''
  it('sets up CBR entries for the ATM (EOD date and another date)', async () => {
    const a = await api().post(`${P}/cbr/records`).set(auth(t.crm)).send({ atmId: s.ffm, date: daysAgo(4), amountPaise: 100000 })
    expect(a.status).toBe(201)
    cbrId = a.body.recordId
    const b = await api().post(`${P}/cbr/records`).set(auth(t.crm)).send({ atmId: s.ffm, date: daysAgo(5), amountPaise: 100000 })
    expect(b.status).toBe(201)
    otherDateCbrId = b.body.recordId
  })

  it('refuses an entry of another date or an unknown id, with a field error', async () => {
    const slip = await uploadPdf(t.crm)
    const a = await api().post(`${P}/eod/records`).set(auth(t.crm)).send(request({ slipFileId: slip, cbrRecordId: otherDateCbrId }))
    expect(a.status).toBe(400)
    expect(a.body.error.details.cbrRecordId).toContain(otherDateCbrId)
    const b = await api().post(`${P}/eod/records`).set(auth(t.crm)).send(request({ slipFileId: slip, cbrRecordId: 'CBR-NOPE-1' }))
    expect(b.status).toBe(400)
    expect(b.body.error.details.cbrRecordId).toBeTruthy()
    const c = await api().post(`${P}/eod/records`).set(auth(t.crm)).send(request({ slipFileId: slip, cbrRecordId: 'x'.repeat(41) }))
    expect(c.status).toBe(400)
  })

  it('stores the attached entry with the Sumit docket fields; readable on the record', async () => {
    const slip = await uploadPdf(t.crm)
    const counter = await uploadPdf(t.crm, 'counter.pdf')
    const r = await api().post(`${P}/eod/records`).set(auth(t.crm)).send(request({ slipFileId: slip, counterFileId: counter, cbrRecordId: cbrId }))
    expect(r.status).toBe(201)
    expect(r.body.cbrRecord).toMatchObject({ recordId: cbrId, ledger: 'CBR', date: daysAgo(4) })
    expect(r.body).toMatchObject({ mobileNo: '9719020867', remark: 'EOD completed successfully', channel: 'Web (CRM exceptional)' })
    expect(r.body.counterFile.name).toBe('counter.pdf')
    const g = await api().get(`${P}/eod/records/${r.body.eodId}`).set(auth(t.ops))
    expect(g.body.cbrRecord.recordId).toBe(cbrId)
  })

  it('stays optional (no attachment)', async () => {
    const slip = await uploadPdf(t.crm)
    const r = await api().post(`${P}/eod/records`).set(auth(t.crm)).send(request({ type: 'Cash Audit', auditReason: 'Random audit', category: 'Cash Jam', slipFileId: slip }))
    expect(r.status).toBe(201)
    expect(r.body.cbrRecord).toBeUndefined()
  })

  it('franchise (mobile app) cannot attach another ATM’s entry', async () => {
    const slip = await uploadPdf(t.fr)
    const { exceptionalReason: _x, ...body } = request({ atmId: s.sf, eodDate: daysAgo(6), slipDate: daysAgo(6), category: undefined, slipFileId: slip, cbrRecordId: cbrId })
    void _x
    const r = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(body)
    expect(r.status).toBe(400)
    expect(r.body.error.details.cbrRecordId).toBeTruthy()
  })
})
