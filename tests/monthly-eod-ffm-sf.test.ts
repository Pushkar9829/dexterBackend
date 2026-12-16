// Monthly EOD — Sumit's FFM / SF "EOD Consolidated Report" records (client UAT 14.12.2026):
// balance positions saved per site + month, the FFM / SF list filter, delete, validation, rights and the verified lock.
import { beforeAll, describe, expect, it } from 'vitest'
import { P, api, auth, useSeededDb } from './helpers.js'
import { loginAll, prepareSites, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

const month = '2026-09'
// overages are physical − DMS (computed by the server since client UAT 16.12.2026)
const rec = { state: 'Uttar Pradesh', openDms: 50_000_000, openPhys: 49_500_000, openOverage: -500_000, hpyFund: 15_000_000, frLoading: 20_000_000, apnaDispense: 18_000_000, actualMachine: 48_000_000, closeDms: 48_000_000, closePhys: 47_950_000, closeOverage: -50_000 }

describe('Monthly EOD FFM / SF records', () => {
  it('saves the balance positions of an FFM site (Operations) and returns them on the row', async () => {
    const r = await api().post(`${P}/eod/monthly/${s.ffm}/${month}/balances`).set(auth(t.ops)).send(rec)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ atmId: s.ffm, funding: 'Full Funding' })
    expect(r.body.meta.balances).toMatchObject({ ...rec, byName: expect.any(String) })
  })

  it('validates the body (integer paise, no unknown fields) and the role', async () => {
    expect((await api().post(`${P}/eod/monthly/${s.ffm}/${month}/balances`).set(auth(t.ops)).send({ openDms: 12.5 })).status).toBe(400)
    expect((await api().post(`${P}/eod/monthly/${s.ffm}/${month}/balances`).set(auth(t.ops)).send({ fundingType: 'SF' })).status).toBe(400)
    expect((await api().post(`${P}/eod/monthly/${s.ffm}/${month}/balances`).set(auth(t.mis)).send(rec)).status).toBe(403)
    expect((await api().delete(`${P}/eod/monthly/${s.ffm}/${month}/balances`).set(auth(t.mis))).status).toBe(403)
    // non FFM / SF sites have no Monthly EOD (since client UAT 16.12.2026 every machine type on FFM / SF has one: CRM or ATM)
    expect((await api().post(`${P}/eod/monthly/${s.bm}/${month}/balances`).set(auth(t.ops)).send(rec)).body.error.code).toBe('MONTHLY_NOT_APPLICABLE')
  })

  it('lists FFM and SF sites separately (funding filter) and keeps the unfiltered list', async () => {
    await api().post(`${P}/eod/monthly/${s.sf}/${month}/balances`).set(auth(t.finance)).send({ ...rec, closePhys: 47_000_000 }).expect(200)
    const ffm = await api().get(`${P}/eod/monthly`).query({ month, funding: 'Full Funding', limit: 200 }).set(auth(t.mis))
    expect(ffm.status).toBe(200)
    expect(ffm.body.items.length).toBeGreaterThan(0)
    expect(ffm.body.items.every((x: any) => x.funding === 'Full Funding')).toBe(true)
    expect(ffm.body.items.find((x: any) => x.atmId === s.ffm)?.meta.balances.openDms).toBe(rec.openDms)
    const sf = await api().get(`${P}/eod/monthly`).query({ month, funding: 'Self Funding', limit: 200 }).set(auth(t.mis))
    expect(sf.body.items.every((x: any) => x.funding === 'Self Funding')).toBe(true)
    expect(sf.body.items.find((x: any) => x.atmId === s.sf)?.meta.balances.closePhys).toBe(47_000_000)
    const all = await api().get(`${P}/eod/monthly`).query({ month, limit: 1 }).set(auth(t.mis))
    expect(all.body.total).toBe(ffm.body.total + sf.body.total)
    expect((await api().get(`${P}/eod/monthly`).query({ month, funding: 'BM' }).set(auth(t.mis))).status).toBe(400)
  })

  it('deletes the record (balances only); a second delete is 404', async () => {
    const d = await api().delete(`${P}/eod/monthly/${s.sf}/${month}/balances`).set(auth(t.finance))
    expect(d.status).toBe(200)
    expect(d.body.meta.balances).toBeUndefined()
    expect((await api().delete(`${P}/eod/monthly/${s.sf}/${month}/balances`).set(auth(t.finance))).status).toBe(404)
  })
})
