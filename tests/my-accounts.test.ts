// GET /my/accounts: a franchisee sees its own settlement / WLA and payout mappings, account numbers masked.
import { beforeAll, describe, expect, it } from 'vitest'
import { Site } from '../src/modules/sites/model.js'
import { P, api, auth, useSeededDb } from './helpers.js'
import { FR, loginAll, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
beforeAll(async () => {
  t = await loginAll()
})

describe('my accounts', () => {
  it('lists only the franchise’s own sites with masked account numbers', async () => {
    const r = await api().get(`${P}/my/accounts`).set(auth(t.fr))
    expect(r.status).toBe(200)
    const own = await Site.find({ frId: FR }, { siteId: 1, account: 1, payout: 1 }).lean()
    expect(r.body.items.map((x: { siteId: string }) => x.siteId).sort()).toEqual(own.map((s) => s.siteId).sort())
    for (const item of r.body.items) {
      const site = own.find((s) => s.siteId === item.siteId)!
      if (site.account?.accountNo) {
        expect(item.account.accountNo.endsWith(site.account.accountNo.slice(-4))).toBe(true)
        expect(item.account.accountNo).not.toContain(site.account.accountNo.slice(0, -4) || '#')
        expect(item.account.bank).toBe(site.account.bank)
        expect(item.account.approval).toBe(site.account.approval)
      } else expect(item.account).toBeNull()
      if (site.payout?.accountNo) expect(item.payout.accountNo).toMatch(/^•+\d{4}$/)
    }
    expect(r.body.items.some((x: { account: unknown }) => x.account)).toBe(true)
  })

  it('is for franchise users only', async () => {
    const r = await api().get(`${P}/my/accounts`).set(auth(t.finance))
    expect(r.status).toBe(403)
  })
})
