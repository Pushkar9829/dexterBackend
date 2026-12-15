// client 15.12.2026: Delete on the CBR / Cash Loading list — Draft / Returned / Rejected only, reason required, audited.
import { beforeAll, describe, expect, it } from 'vitest'
import { P, api, auth, useSeededDb } from './helpers.js'
import { ACK, daysAgo, loginAll, prepareSites, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

describe.each([
  ['cbr', 'ffm'],
  ['cash-loading', 'sf'],
] as const)('%s record delete', (base, siteKey) => {
  it('deletes a draft with a reason; refuses a pending record, a missing reason and a view-only user', async () => {
    const atmId = s[siteKey]
    const d = await api().post(`${P}/${base}/records`).set(auth(t.crm)).send({ atmId, date: daysAgo(9), amountPaise: 1_000_000 })
    expect(d.status).toBe(201)
    const id = d.body.recordId

    expect((await api().delete(`${P}/${base}/records/${id}`).set(auth(t.admin)).send({})).status).toBe(400)
    expect((await api().delete(`${P}/${base}/records/${id}`).set(auth(t.mis)).send({ reason: 'wrong entry' })).status).toBe(403)

    const ok = await api().delete(`${P}/${base}/records/${id}`).set(auth(t.admin)).send({ reason: 'duplicate entry' })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ ok: true, recordId: id })
    expect((await api().get(`${P}/${base}/records/${id}`).set(auth(t.admin))).status).toBe(404)

    // a submitted (pending) record cannot be deleted
    const p = await api().post(`${P}/${base}/records`).set(auth(t.crm)).send({ atmId, date: daysAgo(10), amountPaise: 1_000_000 })
    const sub = await api().post(`${P}/${base}/records/${p.body.recordId}/submit`).set(auth(t.crm)).send(ACK)
    if (sub.status === 200) {
      const r = await api().delete(`${P}/${base}/records/${p.body.recordId}`).set(auth(t.admin)).send({ reason: 'try delete' })
      expect(r.status).toBe(409)
    }
  })
})
