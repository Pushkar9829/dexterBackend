// Client UAT 15.12.2026 — Operations › TXN Data: the day's figures are a card / UPI breakdown entered by the franchise
// (mobile app, own sites) or a CRM Executive (web); the Total Card & UPI rows are computed server-side.
import { beforeAll, describe, expect, it } from 'vitest'
import { Site } from '../src/modules/sites/model.js'
import { TxnRecord } from '../src/modules/txndata/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let T: Record<'crm' | 'fr' | 'finance', string>
let own: { siteId: string; atmId: string; frId: string }
let other: { siteId: string; atmId: string; frId: string }
beforeAll(async () => {
  const [crm, fr, finance] = await Promise.all([EMAIL.subAdmin, EMAIL.franchisee, EMAIL.finance].map((e) => login(e)))
  T = { crm: crm!.token, fr: fr!.token, finance: finance!.token }
  own = (await Site.findOne({ frId: 'FR-UP-00305', atmId: { $nin: [null, ''] } }).lean())!
  other = (await Site.findOne({ frId: { $ne: 'FR-UP-00305' }, atmId: { $nin: [null, ''] } }).sort({ siteId: -1 }).lean())!
})

/** The client's sample day (rupees → paise). */
const SAMPLE = {
  cardWithdrawalCount: 46, cardWithdrawalAmountPaise: 230_000_00, cardDepositCount: 8, cardDepositAmountPaise: 320_300_00,
  upiWithdrawalCount: 25, upiWithdrawalAmountPaise: 128_000_00, upiDepositCount: 4, upiDepositAmountPaise: 159_800_00, nonFinancialCount: 6,
}

describe('TXN data card / UPI breakdown (15.12.2026)', () => {
  it('CRM saves on behalf of a franchise: totals computed from card + UPI', async () => {
    const r = await api().post(`${P}/txn-data`).set(auth(T.crm)).send({ atmOrSite: other.atmId, txnDate: '2025-03-01', ...SAMPLE, issuedIndentPaise: 500_000_00, loadedAmountPaise: 480_000_00 })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(r.body).toMatchObject({
      ...SAMPLE, withdrawalCount: 71, depositCount: 12, amountPaise: 358_000_00, depositAmountPaise: 480_100_00, txnCount: 71 + 12 + 6,
      issuedIndentPaise: 500_000_00, loadedAmountPaise: 480_000_00, entryMode: 'Manual', verification: 'Pending Verification',
    })
    // client totals sent alongside are ignored: the breakdown wins
    const r2 = await api().post(`${P}/txn-data`).set(auth(T.crm)).send({ atmOrSite: other.atmId, txnDate: '2025-03-02', ...SAMPLE, txnCount: 1, amountPaise: 1 })
    expect(r2.status).toBe(201)
    expect(r2.body).toMatchObject({ txnCount: 89, amountPaise: 358_000_00 })
  })

  it('franchise saves for its own site from the app; other sites and other roles are refused', async () => {
    const r = await api().post(`${P}/txn-data`).set(auth(T.fr)).send({ atmOrSite: own.atmId, txnDate: '2025-03-01', ...SAMPLE })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(r.body).toMatchObject({ frId: 'FR-UP-00305', withdrawalCount: 71, depositCount: 12, amountPaise: 358_000_00, depositAmountPaise: 480_100_00, sourceRef: 'Daily TXN entry (franchise app)' })
    // same ATM-day again → duplicate
    expect((await api().post(`${P}/txn-data`).set(auth(T.fr)).send({ atmOrSite: own.atmId, txnDate: '2025-03-01', ...SAMPLE })).status).toBe(409)
    // shows in the franchise's own list and in the CRM list
    const mine = await api().get(`${P}/txn-data?atmId=${own.atmId}&from=2025-03-01&to=2025-03-01`).set(auth(T.fr))
    expect(mine.body.items[0]).toMatchObject({ cardWithdrawalCount: 46, upiDepositAmountPaise: 159_800_00 })
    const crmView = await api().get(`${P}/txn-data?atmId=${own.atmId}&from=2025-03-01&to=2025-03-01`).set(auth(T.crm))
    expect(crmView.body.items[0].txnId).toBe(r.body.txnId)
    // not their site
    const x = await api().post(`${P}/txn-data`).set(auth(T.fr)).send({ atmOrSite: other.atmId, txnDate: '2025-03-03', ...SAMPLE })
    expect(x.status).toBe(403)
    expect(x.body.error.code).toBe('NOT_YOUR_SITE')
    // Finance views only
    expect((await api().post(`${P}/txn-data`).set(auth(T.finance)).send({ atmOrSite: other.atmId, txnDate: '2025-03-04', ...SAMPLE })).status).toBe(403)
    // franchise still cannot edit / import / verify
    expect((await api().patch(`${P}/txn-data/${r.body.txnId}`).set(auth(T.fr)).send({ cardDepositCount: 9, reason: 'typo fix' })).status).toBe(403)
  })

  it('validation: negative / fractional values, no breakdown and no totals', async () => {
    const bad = async (body: Record<string, unknown>) => (await api().post(`${P}/txn-data`).set(auth(T.crm)).send({ atmOrSite: other.atmId, txnDate: '2025-03-05', ...body })).status
    expect(await bad({ ...SAMPLE, cardWithdrawalCount: -1 })).toBe(400)
    expect(await bad({ ...SAMPLE, upiDepositCount: 1.5 })).toBe(400)
    expect(await bad({ ...SAMPLE, cardDepositAmountPaise: '100' })).toBe(400)
    expect(await bad({})).toBe(400) // neither breakdown nor totals
    expect(await bad({ txnCount: 10 })).toBe(400) // totals without amount
    expect(await bad({ ...SAMPLE, cardWithdrawalCount: 0, upiWithdrawalCount: 0 })).toBe(400) // amount dispensed but no cash withdrawals
    expect(await bad({ ...SAMPLE, txnDate: '2999-01-01' })).toBe(400)
  })

  it('edit recomputes totals; old total-only records stay valid', async () => {
    const r = await api().post(`${P}/txn-data`).set(auth(T.crm)).send({ atmOrSite: other.atmId, txnDate: '2025-03-06', ...SAMPLE })
    const e = await api().patch(`${P}/txn-data/${r.body.txnId}`).set(auth(T.crm)).send({ upiWithdrawalCount: 30, upiWithdrawalAmountPaise: 150_000_00, reason: 'UPI switch figure corrected' })
    expect(e.status, JSON.stringify(e.body)).toBe(200)
    expect(e.body).toMatchObject({ withdrawalCount: 76, amountPaise: 380_000_00, txnCount: 76 + 12 + 6, cardWithdrawalCount: 46 })
    const v = (await TxnRecord.findOne({ txnId: r.body.txnId }).lean())!
    expect(v.versions.at(-1)!.before).toMatchObject({ upiWithdrawalCount: 25, withdrawalCount: 71, amountPaise: 358_000_00 })

    // legacy record (totals only) still saves and edits; breakdown stays blank
    const old = await api().post(`${P}/txn-data`).set(auth(T.crm)).send({ atmOrSite: other.atmId, txnDate: '2025-03-07', txnCount: 100, withdrawalCount: 80, depositCount: 10, amountPaise: 150_000_00 })
    expect(old.status).toBe(201)
    expect(old.body.cardWithdrawalCount).toBeUndefined()
    const oe = await api().patch(`${P}/txn-data/${old.body.txnId}`).set(auth(T.crm)).send({ amountPaise: 160_000_00, reason: 'Switch report corrected' })
    expect(oe.status).toBe(200)
    expect(oe.body).toMatchObject({ amountPaise: 160_000_00, txnCount: 100, nonFinancialCount: 10 })
  })

  it('CSV export carries the breakdown columns', async () => {
    const csv = await api().get(`${P}/txn-data/export.csv?from=2025-03-01&to=2025-03-01`).set(auth(T.crm))
    expect(csv.status).toBe(200)
    expect(csv.text).toMatch(/Card withdrawal cash count/)
    expect(csv.text).toMatch(/UPI deposit amount \(INR\)/)
    expect(csv.text).toMatch(/230000\.00/)
  })
})
