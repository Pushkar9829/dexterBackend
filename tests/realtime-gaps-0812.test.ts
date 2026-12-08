// 08.12.2026 follow-up: gaps found while running the full franchise → site flow in the browser, and the real-time feed.
//  - an approved Franchisee beneficiary account for an ATM maps that site's payout account (Site Master)
//  - Apna App registration (after the first transaction, UAT §7.6) never blocks the installation submission
//  - GET /live/stream announces every successful write to signed-in staff (no record data in the event)
import type { AddressInfo } from 'node:net'
import { beforeAll, describe, expect, it } from 'vitest'
import { stageCounts } from '../src/modules/projects/service.js'
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, app, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let fin: string
let adm: string
beforeAll(async () => {
  ;[fin, adm] = await Promise.all([EMAIL.finance, EMAIL.admin].map(async (e) => (await login(e)).token)) as [string, string]
})

describe('payout beneficiary → Site Master payout mapping', () => {
  it('approving a Franchisee account for an ATM maps the site payout account', async () => {
    const site = (await Site.findOne({ siteType: { $ne: 'BM' }, frId: { $exists: true, $ne: '' }, atmId: { $exists: true } }).lean())!
    const body = { beneficiaryType: 'Franchisee', beneficiaryId: site.frId, atmId: site.atmId, pan: 'ABCDE1234F', bank: 'Axis Bank', holder: 'Payout Holder', accountNo: '771122334455', ifsc: 'UTIB0001234', accountType: 'Current', effectiveFrom: '2026-12-01' }
    const n = await api().post(`${P}/payout/beneficiaries`).set(auth(fin)).send(body)
    expect(n.status, JSON.stringify(n.body)).toBe(201)
    // not mapped while pending
    expect((await Site.findOne({ siteId: site.siteId }).lean())!.payout?.accountNo).not.toBe('771122334455')
    const ok = await api().post(`${P}/payout/beneficiaries/${n.body.accountId}/approve`).set(auth(adm)).send({ kycVerified: true })
    expect(ok.body.status).toBe('Active')
    const after = (await Site.findOne({ siteId: site.siteId }).lean())!
    expect(after.payout).toMatchObject({ accountNo: '771122334455', ifsc: 'UTIB0001234', bank: 'Axis Bank', status: 'Mapped' })
    // SD / CLF account-mapping gate reads the same account
    const acc = await api().get(`${P}/finance/site-accounts`).query({ siteId: site.siteId }).set(auth(fin))
    if (acc.status === 200) expect(acc.body.payout?.accountNo).toBe('771122334455')
  })
})

describe('installation documentation stage — Apna App after the first transaction (UAT §7.6)', () => {
  const entry = (status: string) => ({ status, crmReview: 'Not Reviewed' as const })
  const cfg = { readiness: [], equipment: [] } as never
  it('a pending Apna App row is not counted; once done it counts', () => {
    const documentation = { loi: entry('Complete'), affidavit: entry('Complete'), agreement: entry('Complete'), apnaApp: entry('Pending'), wla: entry('Complete'), payout: entry('Complete'), gst: entry('N/A') }
    const c = stageCounts({ documentation } as never, 'documentation', cfg)
    expect(c.done).toBe(c.total)
    expect(c.pct).toBe(100)
    const c2 = stageCounts({ documentation: { ...documentation, apnaApp: entry('Complete') } } as never, 'documentation', cfg)
    expect(c2.total).toBe(c.total + 1)
    expect(c2.done).toBe(c2.total)
    const c3 = stageCounts({ documentation: { ...documentation, wla: entry('Pending') } } as never, 'documentation', cfg)
    expect(c3.done).toBeLessThan(c3.total)
  })
})

describe('live change feed', () => {
  it('needs a session, then streams a change event for a write', async () => {
    expect((await api().get(`${P}/live/stream`)).status).toBe(401)
    const server = app.listen(0)
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${P}`
    const ctl = new AbortController()
    try {
      const res = await fetch(`${base}/live/stream`, { headers: auth(adm), signal: ctl.signal })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
      let buf = ''
      const until = async (re: RegExp) => {
        const end = Date.now() + 5000
        while (!re.test(buf) && Date.now() < end) {
          const { value, done } = await reader.read()
          if (done) break
          buf += value
        }
        return re.test(buf)
      }
      expect(await until(/event: hello/)).toBe(true)
      const w = await fetch(`${base}/payout/beneficiaries`, { method: 'POST', headers: { ...auth(fin), 'Content-Type': 'application/json' }, body: JSON.stringify({ beneficiaryType: 'Other', beneficiaryId: 'OTH-LIVE-1', name: 'Live Test Vendor', pan: 'ABCDE1234F', bank: 'HDFC Bank', holder: 'Live Test Vendor', accountNo: '660011223344', ifsc: 'HDFC0001234', accountType: 'Current', effectiveFrom: '2026-12-01' }) })
      expect(w.status, await w.clone().text()).toBe(201)
      expect(await until(/event: change\ndata: .*"area":"payout\/beneficiaries"/)).toBe(true)
      const data = JSON.parse(buf.split('event: change\ndata: ').pop()!.split('\n')[0]!)
      expect(data).toMatchObject({ method: 'POST', area: 'payout/beneficiaries', path: '/payout/beneficiaries' })
      expect(Object.keys(data).sort()).toEqual(['area', 'at', 'by', 'byName', 'id', 'method', 'path'])
    } finally {
      ctl.abort()
      server.close()
    }
  })
})
