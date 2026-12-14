// client 14.12.2026: TDS letters are uploaded per ATM + Month (no Quarter field). FY and quarter are derived from
// the month; monthly letters are unique per franchise + ATM + month; old fy + period uploads keep working.
import { beforeAll, describe, expect, it } from 'vitest'
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

const PDF = Buffer.from('%PDF-1.4\n%test\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1')
async function upload(token: string, name: string) {
  const r = await api().post(`${P}/files`).set(auth(token)).attach('file', PDF, name)
  expect(r.status).toBe(201)
  return r.body.fileId as string
}

const FR = 'FR-UP-00305'
let finance = ''
let atmId = ''
beforeAll(async () => {
  finance = (await login(EMAIL.finance)).token
  atmId = (await Site.findOne({ frId: FR, atmId: { $nin: [null, ''] } }).lean())!.atmId
})

describe('TDS letters by month (client 14.12.2026)', () => {
  it('derives FY + quarter from the month, keys duplicates on ATM + month, filters by month', async () => {
    const base = { frId: FR, docType: 'TDS Deduction Letter', atmId }
    const oct = await api().post(`${P}/tds-letters`).set(auth(finance)).send({ ...base, month: '2026-10', fileId: await upload(finance, 'oct.pdf') })
    expect(oct.status).toBe(201)
    expect(oct.body).toMatchObject({ month: '2026-10', fy: '2026-27', period: 'Q3 (Oct–Dec)', atmId })

    // another month of the same quarter is not a duplicate any more
    const nov = await api().post(`${P}/tds-letters`).set(auth(finance)).send({ ...base, month: '2026-11', fileId: await upload(finance, 'nov.pdf') })
    expect(nov.status).toBe(201)
    expect(nov.body.period).toBe('Q3 (Oct–Dec)')

    // the same ATM + month is, until it is uploaded as a replacement
    const dup = await api().post(`${P}/tds-letters`).set(auth(finance)).send({ ...base, month: '2026-10', fileId: await upload(finance, 'oct2.pdf') })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('DUPLICATE_TDS')
    const rep = await api().post(`${P}/tds-letters`).set(auth(finance)).send({ ...base, month: '2026-10', fileId: await upload(finance, 'oct3.pdf'), replacingId: oct.body.tdsId })
    expect(rep.status).toBe(201)
    expect(rep.body).toMatchObject({ version: 2, replaces: oct.body.tdsId, month: '2026-10' })

    const list = await api().get(`${P}/tds-letters?month=2026-10&atmId=${atmId}`).set(auth(finance))
    expect(list.status).toBe(200)
    expect(list.body.items.map((d: any) => d.tdsId).sort()).toEqual([oct.body.tdsId, rep.body.tdsId].sort())
  })

  it('rejects a month that contradicts the given FY / quarter, and needs a month or fy + period', async () => {
    const fileId = await upload(finance, 'bad.pdf')
    const bad = await api().post(`${P}/tds-letters`).set(auth(finance)).send({ frId: FR, docType: 'TDS Deduction Letter', month: '2027-01', period: 'Q3 (Oct–Dec)', fileId })
    expect(bad.status).toBe(400)
    const none = await api().post(`${P}/tds-letters`).set(auth(finance)).send({ frId: FR, docType: 'TDS Deduction Letter', fileId })
    expect(none.status).toBe(400)
  })

  it('older clients that send fy + period still upload (no month stored)', async () => {
    const r = await api().post(`${P}/tds-letters`).set(auth(finance)).send({ frId: FR, fy: '2025-26', period: 'Q4 (Jan–Mar)', docType: 'TDS Deduction Letter', fileId: await upload(finance, 'legacy.pdf') })
    expect(r.status).toBe(201)
    expect(r.body.month).toBeUndefined()
    expect(r.body.fy).toBe('2025-26')
  })
})
