// Client UAT process sheet 14.12.2026: SF Cash Forecast and RP Rolls are done by "Mobile App + CRM Executive".
// The franchise app saves to the same records the CRM web pages use (/my/forecast/cash, /my/rp-rolls).
import { beforeAll, describe, expect, it } from 'vitest'
import { P, api, auth, useSeededDb } from './helpers.js'
import { FR, daysAgo, loginAll, prepareSites, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

describe('SF cash forecast from the franchise app', () => {
  const base = () => ({ date: daysAgo(0), atmId: s.sf, morningBalancePaise: 30_000_000, dispensedPaise: 25_000_000, todaysIndentPaise: 50_000_000, requiredIndentPaise: 50_000_000 })
  let id = ''

  it('own Self Funding ATMs only, kind forced to SF', async () => {
    expect((await api().post(`${P}/my/forecast/cash`).set(auth(t.fr)).send({ ...base(), atmId: s.ffm })).body.error.code).toBe('NOT_ELIGIBLE')
    expect((await api().post(`${P}/my/forecast/cash`).set(auth(t.fr)).send({ ...base(), atmId: s.otherSf })).body.error.code).toBe('NOT_YOUR_SITE')
    expect((await api().post(`${P}/my/forecast/cash`).set(auth(t.fr)).send({ ...base(), kind: 'BM' })).status).toBe(400) // strict body: no kind
    expect((await api().post(`${P}/my/forecast/cash`).set(auth(t.fr)).send({ ...base(), requiredIndentPaise: 60_000_000 })).body.error.code).toBe('REASON_REQUIRED')
    const r = await api().post(`${P}/my/forecast/cash`).set(auth(t.fr)).send({ ...base(), submit: true })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ kind: 'SF', atmId: s.sf, frId: FR, status: 'Submitted' })
    id = r.body.forecastId
    expect((await api().post(`${P}/my/forecast/cash`).set(auth(t.fr)).send(base())).body.error.code).toBe('DUPLICATE_FORECAST')
  })

  it('staff routes stay closed to the franchise; the CRM SF page and the franchise list show the same record', async () => {
    expect((await api().post(`${P}/forecast/cash`).set(auth(t.fr)).send({ ...base(), kind: 'SF' })).status).toBe(403)
    const mine = await api().get(`${P}/my/forecast/cash`).query({ kind: 'SF' }).set(auth(t.fr))
    expect(mine.status).toBe(200)
    expect(mine.body.items.map((x: { forecastId: string }) => x.forecastId)).toContain(id)
    expect(mine.body.items.every((x: { frId: string }) => x.frId === FR)).toBe(true)
    const web = await api().get(`${P}/forecast/cash`).query({ kind: 'SF', date: daysAgo(0) }).set(auth(t.crm))
    expect(web.body.items.map((x: { forecastId: string }) => x.forecastId)).toContain(id)
  })

  it('rejected forecast can be corrected and resubmitted from the app; submitted is locked', async () => {
    expect((await api().patch(`${P}/my/forecast/cash/${id}`).set(auth(t.fr)).send({ requiredIndentPaise: 40_000_000, reason: 'Lower demand' })).body.error.code).toBe('NOT_EDITABLE')
    const rej = await api().post(`${P}/forecast/cash/reject`).set(auth(t.admin)).send({ ids: [id] })
    expect(rej.body.updated).toEqual([id])
    const fix = await api().patch(`${P}/my/forecast/cash/${id}`).set(auth(t.fr)).send({ requiredIndentPaise: 40_000_000, reason: 'Lower demand', submit: true })
    expect(fix.status).toBe(200)
    expect(fix.body).toMatchObject({ status: 'Submitted', requiredIndentPaise: 40_000_000 })
    // another franchise's / non-SF forecast reads as not found
    const other = await api().post(`${P}/forecast/cash`).set(auth(t.finance)).send({ kind: 'SF', date: daysAgo(0), atmId: s.otherSf, morningBalancePaise: 1, dispensedPaise: 1, todaysIndentPaise: 5_000_000, requiredIndentPaise: 5_000_000 })
    expect(other.status).toBe(201)
    expect((await api().patch(`${P}/my/forecast/cash/${other.body.forecastId}`).set(auth(t.fr)).send({ requiredIndentPaise: 1 })).status).toBe(404)
    const sug = await api().get(`${P}/my/forecast/cash/suggest`).query({ atmId: s.sf, date: daysAgo(0) }).set(auth(t.fr))
    expect(sug.status).toBe(200)
    expect(sug.body).toMatchObject({ kind: 'SF', atmId: s.sf })
  })
})

describe('RP rolls request from the franchise app', () => {
  let rpId = ''
  it('franchise requests rolls for its own ATM; one open request per ATM', async () => {
    expect((await api().post(`${P}/my/rp-rolls`).set(auth(t.fr)).send({ atmId: s.otherFfm, rolls: 2 })).body.error.code).toBe('NOT_YOUR_SITE')
    expect((await api().post(`${P}/my/rp-rolls`).set(auth(t.fr)).send({ atmId: s.ffm, rolls: 0 })).status).toBe(400)
    const r = await api().post(`${P}/my/rp-rolls`).set(auth(t.fr)).send({ atmId: s.ffm, rolls: 3, note: 'Last roll in the machine' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ atmId: s.ffm, frId: FR, rolls: 3, deliveryStatus: 'Pending', source: 'Franchise App', requestNote: 'Last roll in the machine', docketNo: '' })
    rpId = r.body.rpId
    expect((await api().post(`${P}/my/rp-rolls`).set(auth(t.fr)).send({ atmId: s.ffm })).body.error.code).toBe('RP_REQUEST_OPEN')
    // staff cannot use the franchise route; the franchise cannot use the register
    expect((await api().post(`${P}/my/rp-rolls`).set(auth(t.crm)).send({ atmId: s.ffm })).status).toBe(403)
    expect((await api().get(`${P}/ops-intel/rp-rolls`).set(auth(t.fr))).status).toBe(403)
  })

  it('the CRM register shows the request; the dak desk dispatches it and the franchise sees the status', async () => {
    const web = await api().get(`${P}/ops-intel/rp-rolls`).query({ atmId: s.ffm, limit: 100 }).set(auth(t.crm))
    expect(web.body.items.map((x: { rpId: string }) => x.rpId)).toContain(rpId)
    const d = await api().patch(`${P}/ops-intel/rp-rolls/${rpId}`).set(auth(t.crm)).send({ despatchChallanNo: 'CH-77', courierName: 'Blue Dart', docketNo: 'BD123456', dispatchDate: daysAgo(0), deliveryStatus: 'Dispatched' })
    expect(d.status).toBe(200)
    const mine = await api().get(`${P}/my/rp-rolls`).set(auth(t.fr))
    expect(mine.status).toBe(200)
    expect(mine.body.items.every((x: { frId: string }) => x.frId === FR)).toBe(true)
    expect(mine.body.items.find((x: { rpId: string }) => x.rpId === rpId)).toMatchObject({ deliveryStatus: 'Dispatched', docketNo: 'BD123456', courierName: 'Blue Dart', despatchChallanNo: 'CH-77' })
    // dispatched → a new request for the same ATM is allowed again
    expect((await api().post(`${P}/my/rp-rolls`).set(auth(t.fr)).send({ atmId: s.ffm })).status).toBe(201)
  })
})
