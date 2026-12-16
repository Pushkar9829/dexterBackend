// Client UAT 16.12.2026: RP Rolls entry form (POD Number = old challan field, logistics company free text, machine type
// from the Site Master) and list (mobile column); HAMP report list carries the franchise mobile.
import { beforeAll, describe, expect, it } from 'vitest'
import { P, api, auth, useSeededDb } from './helpers.js'
import { FR, daysAgo, loginAll, prepareSites, type Tokens } from './operations-a.fixtures.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { RpRoll } from '../src/modules/opsintel/model.js'

useSeededDb()

const MOBILE = '9876500016'
let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
  await Franchise.updateOne({ frId: FR }, { contactMobile: MOBILE })
})

describe('RP rolls — POD number, logistics company, machine type, mobile', () => {
  const base = () => ({ atmOrSite: s.ncr, courierName: 'Ekart Logistics', docketNo: 'EK123456', dispatchDate: daysAgo(1) })

  it('POD number is stored in the challan field; machine type defaults from the Site Master; mobile from the franchise', async () => {
    const r = await api().post(`${P}/ops-intel/rp-rolls`).set(auth(t.ops)).send({ ...base(), podNumber: 'POD-1612' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ despatchChallanNo: 'POD-1612', podNumber: 'POD-1612', courierName: 'Ekart Logistics', machineType: 'NCR', mobile: MOBILE })
    const one = await api().get(`${P}/ops-intel/rp-rolls/${r.body.rpId}`).set(auth(t.mis))
    expect(one.status).toBe(200)
    expect(one.body).toMatchObject({ rpId: r.body.rpId, podNumber: 'POD-1612', machineType: 'NCR', mobile: MOBILE })
  })

  it('explicit machine type wins; POD is optional; bad machine type is rejected', async () => {
    const r = await api().post(`${P}/ops-intel/rp-rolls`).set(auth(t.ops)).send({ ...base(), machineType: 'Perto', frNumber: '9000000001' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ machineType: 'Perto', despatchChallanNo: '', mobile: '9000000001' })
    expect((await api().post(`${P}/ops-intel/rp-rolls`).set(auth(t.ops)).send({ ...base(), machineType: 'Diebold' })).status).toBe(400)
    // old clients still send despatchChallanNo
    const old = await api().post(`${P}/ops-intel/rp-rolls`).set(auth(t.ops)).send({ ...base(), despatchChallanNo: 'DC/OLD' })
    expect(old.body).toMatchObject({ despatchChallanNo: 'DC/OLD', podNumber: 'DC/OLD' })
  })

  it('edit form: PATCH podNumber / machineType / address; list filters by machine type and returns the new fields', async () => {
    const r = await api().post(`${P}/ops-intel/rp-rolls`).set(auth(t.ops)).send({ ...base(), atmOrSite: s.ffm, podNumber: 'P-1' })
    expect(r.body.machineType).toBe('CRM')
    const p = await api().patch(`${P}/ops-intel/rp-rolls/${r.body.rpId}`).set(auth(t.ops)).send({ podNumber: 'P-2', machineType: 'NCR', courierName: 'India Post', frAddressWithPin: 'New address 226001', deliveryStatus: 'Delivered', deliveryStatusDate: daysAgo(0) })
    expect(p.status).toBe(200)
    expect(p.body).toMatchObject({ despatchChallanNo: 'P-2', podNumber: 'P-2', machineType: 'NCR', courierName: 'India Post', frAddressWithPin: 'New address 226001', deliveryStatus: 'Delivered', mobile: MOBILE })
    expect((await api().patch(`${P}/ops-intel/rp-rolls/${r.body.rpId}`).set(auth(t.ops)).send({ machineType: 'X' })).status).toBe(400)
    const list = await api().get(`${P}/ops-intel/rp-rolls`).query({ machineType: 'NCR', limit: 200 }).set(auth(t.mis))
    expect(list.status).toBe(200)
    expect(list.body.items.every((x: { machineType: string }) => x.machineType === 'NCR')).toBe(true)
    expect(list.body.items.find((x: { rpId: string }) => x.rpId === r.body.rpId)).toMatchObject({ podNumber: 'P-2', mobile: MOBILE })
  })

  it('old records without machineType read it from the Site Master', async () => {
    const r = await api().post(`${P}/ops-intel/rp-rolls`).set(auth(t.ops)).send({ ...base(), atmOrSite: s.sf })
    await RpRoll.updateOne({ rpId: r.body.rpId }, { $unset: { machineType: 1 } })
    const one = await api().get(`${P}/ops-intel/rp-rolls/${r.body.rpId}`).set(auth(t.mis))
    expect(one.body.machineType).toBe('CRM')
    const opts = await api().get(`${P}/ops-intel/rp-rolls/options`).set(auth(t.mis))
    expect(opts.body.couriers).toEqual(expect.arrayContaining(['DTDC', 'Blue Dart', 'Delhivery', 'India Post', 'Ekart', 'Other']))
    expect(opts.body.machineTypes).toEqual(['NCR', 'CRM', 'Perto'])
  })

  it('bulk upload accepts podNumber and machineType', async () => {
    const r = await api().post(`${P}/ops-intel/rp-rolls/bulk`).set(auth(t.ops)).send({ fileName: 'x.csv', rows: [{ ...base(), podNumber: 'B-1', machineType: 'CRM' }, { ...base(), machineType: 'bad' }] })
    expect(r.status).toBe(201)
    expect(r.body.created).toHaveLength(1)
    expect(r.body.errors[0].line).toBe(3)
    const row = await RpRoll.findOne({ rpId: r.body.created[0] }).lean()
    expect(row).toMatchObject({ despatchChallanNo: 'B-1', machineType: 'CRM' })
  })
})

describe('HAMP report — franchise mobile', () => {
  it('list, create and update rows carry the franchise mobile', async () => {
    const h = await api().post(`${P}/ops-intel/hamp`).set(auth(t.ops)).send({ type: 'CRM', spoc: 'Harsh', atmOrSite: s.ffm, cbrDate: '15.12.2026', counterDate: '14.12.2026', status: 'Hamp Updated', date: daysAgo(0) })
    expect(h.status).toBe(201)
    expect(h.body).toMatchObject({ type: 'CRM', frId: FR, mobile: MOBILE })
    const list = await api().get(`${P}/ops-intel/hamp`).query({ type: 'CRM', q: s.ffm, limit: 100 }).set(auth(t.mis))
    expect(list.status).toBe(200)
    expect(list.body.items.find((x: { hampId: string }) => x.hampId === h.body.hampId)).toMatchObject({ mobile: MOBILE, cbrDate: '15.12.2026', counterDate: '14.12.2026' })
    const p = await api().patch(`${P}/ops-intel/hamp/${h.body.hampId}`).set(auth(t.ops)).send({ counterDate: '16.12.2026', status: 'Counter Not Received' })
    expect(p.body).toMatchObject({ counterDate: '16.12.2026', status: 'Counter Not Received', mobile: MOBILE })
  })
})
