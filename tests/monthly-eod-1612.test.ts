// Monthly EOD — client UAT 16.12.2026: Funding Type "FFM - CRM / FFM - ATM / SF - CRM / SF - ATM" (machine type stored),
// the HPY DMS fund movements + Cash in Hand, auto overage / shortage, the previous month's closing carried into the opening
// position, the section E remarks / attachment / "Counter" file and the per-ATM history ("click on ATM ID").
import { beforeAll, describe, expect, it } from 'vitest'
import { P, api, auth, useSeededDb } from './helpers.js'
import { loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

const prev = '2026-06'
const month = '2026-07'
const bal = (site: string, m: string) => `${P}/eod/monthly/${site}/${m}/balances`

describe('Monthly EOD record (client UAT 16.12.2026)', () => {
  it('saves the new fund movements, Cash in Hand, files; overage = physical − DMS; machine type from the Site Master', async () => {
    const counter = await uploadPdf(t.ops, 'counter.pdf')
    const attach = await uploadPdf(t.ops, 'eod-sheet.pdf')
    const r = await api().post(bal(s.ffm, prev)).set(auth(t.ops)).send({
      state: 'Uttar Pradesh', openDms: 40_000_000, openPhys: 40_100_000, openOverage: 999,
      hpyFund: 10_000_000, icdDeposit: 500_000, dmsDispense: 9_000_000, reconSwitch: 20_000, customerDispute: 10_000, refundAmount: 5_000, closeDms: 41_000_000,
      closePhys: 40_950_000, frLoading: 8_000_000, cashInHand: 300_000,
      remarks: 'Counter reading attached', counterFileId: counter, attachmentFileId: attach,
    })
    expect(r.status).toBe(200)
    expect(r.body.machineType).toBe('CRM')
    expect(r.body.meta.balances).toMatchObject({
      machineType: 'CRM', openOverage: 100_000, closeOverage: -50_000, icdDeposit: 500_000, dmsDispense: 9_000_000, reconSwitch: 20_000, customerDispute: 10_000,
      refundAmount: 5_000, cashInHand: 300_000, frLoading: 8_000_000, remarks: 'Counter reading attached',
      counterFileId: counter, counterFileName: 'counter.pdf', attachmentFileId: attach, attachmentFileName: 'eod-sheet.pdf',
    })
    // the files are bound to Monthly EOD: other Monthly EOD viewers can open them
    expect((await api().get(`${P}/files/${counter}`).set(auth(t.mis))).status).toBe(200)
  })

  it('carries the previous month closing into the opening position when it is not sent', async () => {
    const r = await api().post(bal(s.ffm, month)).set(auth(t.ops)).send({ state: 'Uttar Pradesh', hpyFund: 1_000_000, closeDms: 42_000_000, closePhys: 42_000_000 })
    expect(r.status).toBe(200)
    expect(r.body.meta.balances).toMatchObject({ openDms: 41_000_000, openPhys: 40_950_000, openOverage: -50_000, closeOverage: 0 })
    // a value sent by the form wins over the carry
    const own = await api().post(bal(s.ffm, month)).set(auth(t.ops)).send({ openDms: 1_000, openPhys: 1_500 })
    expect(own.body.meta.balances).toMatchObject({ openDms: 1_000, openPhys: 1_500, openOverage: 500 })
    // no previous record → nothing to carry
    const none = await api().post(bal(s.sf, month)).set(auth(t.ops)).send({ hpyFund: 1 })
    expect(none.body.meta.balances.openDms).toBeUndefined()
    await api().post(bal(s.ffm, month)).set(auth(t.ops)).send({ hpyFund: 1_000_000, closeDms: 42_000_000, closePhys: 42_000_000 }).expect(200)
  })

  it('non-CRM machines on FFM / SF are "ATM"; the machine type can be chosen; validation', async () => {
    const atm = await api().post(bal(s.ncr, month)).set(auth(t.ops)).send({ openDms: 100, openPhys: 100 })
    expect(atm.status).toBe(200)
    expect(atm.body).toMatchObject({ machineType: 'ATM', funding: 'Full Funding' })
    expect(atm.body.meta.balances.machineType).toBe('ATM')
    const chosen = await api().post(bal(s.ncr, month)).set(auth(t.ops)).send({ machineType: 'CRM', openDms: 100, openPhys: 100 })
    expect(chosen.body.machineType).toBe('CRM')
    expect((await api().post(bal(s.ncr, month)).set(auth(t.ops)).send({ machineType: 'POS' })).status).toBe(400)
    expect((await api().post(bal(s.ncr, month)).set(auth(t.ops)).send({ counterFileId: 'FILE-NOPE' })).body.error.code).toBe('FILE_NOT_FOUND')
    expect((await api().post(bal(s.ncr, month)).set(auth(t.ops)).send({ cashInHand: 1.5 })).status).toBe(400)
    await api().post(bal(s.ncr, month)).set(auth(t.ops)).send({ openDms: 100, openPhys: 100 }).expect(200)
    // list: machine filter (Site Master machine type)
    const atms = await api().get(`${P}/eod/monthly`).query({ month, funding: 'Full Funding', machine: 'ATM', limit: 200 }).set(auth(t.mis))
    expect(atms.status).toBe(200)
    expect(atms.body.items.some((x: any) => x.atmId === s.ncr)).toBe(true)
    expect(atms.body.items.some((x: any) => x.atmId === s.ffm)).toBe(false)
    expect((await api().get(`${P}/eod/monthly`).query({ month, machine: 'POS' }).set(auth(t.mis))).status).toBe(400)
  })

  it('ATM history: every saved month newest first; franchise sees its own sites only', async () => {
    const h = await api().get(`${P}/eod/monthly-history/${s.ffm}`).set(auth(t.mis))
    expect(h.status).toBe(200)
    expect(h.body).toMatchObject({ atmId: s.ffm, funding: 'Full Funding', machineType: 'CRM' })
    const months = h.body.items.map((x: any) => x.month)
    expect(months.slice(0, 2)).toEqual([month, prev])
    expect([...months].sort().reverse()).toEqual(months)
    expect(h.body.items.find((x: any) => x.month === prev).balances).toMatchObject({ counterFileName: 'counter.pdf', cashInHand: 300_000 })
    const mine = await api().get(`${P}/my/eod/monthly-history/${s.ffm}`).set(auth(t.fr))
    expect(mine.status).toBe(200)
    expect(mine.body.items.length).toBe(h.body.items.length)
    expect((await api().get(`${P}/my/eod/monthly-history/${s.otherFfm}`).set(auth(t.fr))).status).toBe(404)
    expect((await api().get(`${P}/eod/monthly-history/${s.bm}`).set(auth(t.mis))).body.error.code).toBe('MONTHLY_NOT_APPLICABLE')
    expect((await api().get(`${P}/eod/monthly-history/NOPE-123`).set(auth(t.mis))).status).toBe(404)
  })
})
