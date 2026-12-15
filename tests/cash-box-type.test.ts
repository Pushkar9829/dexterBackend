// UAT 15.12.2026: daily CBR / Cash Loading form upper box — Axis Indent Based | WLA Account Based (opening balance,
// given settlement, closing balance; the closing balance is the ATM's next-day opening balance, auto-fetched).
import { beforeAll, describe, expect, it } from 'vitest'
import { Site } from '../src/modules/sites/model.js'
import { P, api, auth, useSeededDb } from './helpers.js'
import { daysAgo, loginAll, prepareSites, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

const setAccountType = (atmId: string, type: string | null) =>
  Site.updateOne({ atmId }, type ? { $set: { account: { type, bank: 'Axis Bank', holder: 'T', accountNo: '917020000111', ifsc: 'UTIB0000001', branch: '', mappedOn: '2026-01-01', approval: 'Approved', settlement: 'Active' } } } : { $unset: { account: 1 } })

describe.each([
  ['cbr', 'ffm'],
  ['cash-loading', 'sf'],
] as const)('%s upper box type', (base, siteKey) => {
  it('saves an Axis Indent Based entry (default, backward compatible) and a WLA Account Based entry', async () => {
    const atmId = s[siteKey]
    await setAccountType(atmId, 'AXIS')
    // no boxType sent → defaulted from the site (AXIS → Axis Indent); no form / last date / cash withdrawal needed
    const a = await api().post(`${P}/${base}/records`).set(auth(t.crm)).send({ atmId, date: daysAgo(6), amountPaise: 1_000_000 })
    expect(a.status).toBe(201)
    expect(a.body.boxType).toBe('Axis Indent')
    expect(a.body.closingBalancePaise).toBeUndefined()

    const w = await api().post(`${P}/${base}/records`).set(auth(t.crm)).send({
      atmId, date: daysAgo(5), amountPaise: 2_000_000, boxType: 'WLA Account',
      boxOpeningBalancePaise: 500_000, givenSettlementPaise: 300_000, withdrawalIndent: 'IND-1', closingBalancePaise: 750_000,
    })
    expect(w.status).toBe(201)
    expect(w.body).toMatchObject({ boxType: 'WLA Account', boxOpeningBalancePaise: 500_000, givenSettlementPaise: 300_000, closingBalancePaise: 750_000 })

    // PATCH (draft edit) switches / clears the WLA fields
    const p = await api().patch(`${P}/${base}/records/${w.body.recordId}`).set(auth(t.crm)).send({ closingBalancePaise: 800_000, givenSettlementPaise: null })
    expect(p.status).toBe(200)
    expect(p.body.closingBalancePaise).toBe(800_000)
    expect(p.body.givenSettlementPaise).toBeUndefined()
    const g = await api().get(`${P}/${base}/records/${w.body.recordId}`).set(auth(t.crm))
    expect(g.body).toMatchObject({ boxType: 'WLA Account', boxOpeningBalancePaise: 500_000, closingBalancePaise: 800_000 })

    // zod: unknown box type / negative amounts are refused
    expect((await api().post(`${P}/${base}/records`).set(auth(t.crm)).send({ atmId, date: daysAgo(4), boxType: 'ICICI' })).status).toBe(400)
    expect((await api().post(`${P}/${base}/records`).set(auth(t.crm)).send({ atmId, date: daysAgo(4), closingBalancePaise: -1 })).status).toBe(400)
  })

  it('next-day opening balance = the previous entry closing balance; default box type from the site account', async () => {
    const atmId = s[siteKey]
    await setAccountType(atmId, 'WLA')
    const o = await api().get(`${P}/${base}/opening-balance`).set(auth(t.crm)).query({ atmId, date: daysAgo(4) })
    expect(o.status).toBe(200)
    expect(o.body).toMatchObject({ atmId, boxType: 'WLA Account', openingBalancePaise: 800_000, fromDate: daysAgo(5) })
    // the day of the closing entry itself looks further back (no earlier closing → null)
    const none = await api().get(`${P}/${base}/opening-balance`).set(auth(t.crm)).query({ atmId, date: daysAgo(5) })
    expect(none.body.openingBalancePaise).toBeNull()
    // a new entry without boxType now defaults to WLA Account (site mapping)
    const n = await api().post(`${P}/${base}/records`).set(auth(t.crm)).send({ atmId, date: daysAgo(4), amountPaise: 100_000, boxOpeningBalancePaise: o.body.openingBalancePaise })
    expect(n.status).toBe(201)
    expect(n.body).toMatchObject({ boxType: 'WLA Account', boxOpeningBalancePaise: 800_000 })
    // validation + funding separation
    expect((await api().get(`${P}/${base}/opening-balance`).set(auth(t.crm)).query({ atmId })).status).toBe(400)
    const wrong = siteKey === 'ffm' ? s.sf : s.ffm
    expect((await api().get(`${P}/${base}/opening-balance`).set(auth(t.crm)).query({ atmId: wrong, date: daysAgo(1) })).body.error.code).toBe('FUNDING_MISMATCH')
    // franchise self-service gets the same auto-fetch for its own ATM
    const my = await api().get(`${P}/my/${base}/opening-balance`).set(auth(t.fr)).query({ atmId, date: daysAgo(4) })
    expect(my.status).toBe(200)
    expect(my.body.openingBalancePaise).toBe(800_000)
    await setAccountType(atmId, null)
  })
})
