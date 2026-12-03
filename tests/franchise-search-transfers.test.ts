import { beforeAll, describe, expect, it } from 'vitest'
import { Franchise } from '../src/modules/franchises/model.js'
import { Exit, Transfer } from '../src/modules/transfers/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let ph: string, sa: string, admin: string, ops: string
beforeAll(async () => {
  ;[ph, sa, admin, ops] = (await Promise.all([EMAIL.projectHead, EMAIL.superAdmin, EMAIL.admin, EMAIL.ops].map(async (e) => (await login(e)).token))) as [string, string, string, string]
})

describe('GET /franchises: server-side search on owner and state, state and notStatus filters', () => {
  it('q matches owner and state; state filter; notStatus', async () => {
    const f = await Franchise.findOne({ tier: 'Franchise' }).lean()
    await Franchise.updateOne({ frId: f!.frId }, { $set: { owner: 'Zebulon Quixote' } })
    const byOwner = await api().get(`${P}/franchises`).set(auth(ph)).query({ q: 'zebulon quix' })
    expect(byOwner.status).toBe(200)
    expect(byOwner.body.items.map((x: { frId: string }) => x.frId)).toEqual([f!.frId])

    const state = f!.state
    const inState = await Franchise.countDocuments({ $or: [{ state: new RegExp(state, 'i') }, { name: new RegExp(state, 'i') }, { city: new RegExp(state, 'i') }, { owner: new RegExp(state, 'i') }, { frId: new RegExp(state, 'i') }, { code: new RegExp(state, 'i') }, { partnerCode: new RegExp(state, 'i') }] })
    const byState = await api().get(`${P}/franchises`).set(auth(ph)).query({ q: state, limit: 1 })
    expect(byState.body.total).toBe(inState)
    expect(byState.body.total).toBeGreaterThanOrEqual(await Franchise.countDocuments({ state }))

    const exact = await api().get(`${P}/franchises`).set(auth(ph)).query({ state, limit: 1 })
    expect(exact.body.total).toBe(await Franchise.countDocuments({ state }))

    const notActive = await api().get(`${P}/franchises`).set(auth(ph)).query({ notStatus: 'Active', limit: 200 })
    expect(notActive.body.total).toBe(await Franchise.countDocuments({ status: { $ne: 'Active' } }))
    expect(notActive.body.items.every((x: { status: string }) => x.status !== 'Active')).toBe(true)
    expect((await api().get(`${P}/franchises`).set(auth(ph)).query({ notStatus: 'Active', status: 'Active' })).body.total).toBe(0)
    expect((await api().get(`${P}/franchises`).set(auth(ph)).query({ notStatus: 'Active', status: 'Inactive', limit: 1 })).body.total).toBe(await Franchise.countDocuments({ status: 'Inactive' }))
    expect((await api().get(`${P}/franchises`).set(auth(ph)).query({ notStatus: 'Nope' })).status).toBe(400)
  })
})

describe('transfers: SMF scope "MF" moves only the selected MFs', () => {
  it('validates memberIds and remaps only them on approval', async () => {
    // an SMF with at least two live MFs, and another SMF as the target
    const smfs = await Franchise.find({ tier: 'Super Master', status: 'Active' }).lean()
    let smf: (typeof smfs)[number] | undefined
    let mfs: { frId: string }[] = []
    for (const s of smfs) {
      mfs = await Franchise.find({ tier: 'Master', 'parent.id': s.frId, status: { $ne: 'Exited' } }, { frId: 1 }).lean()
      if (mfs.length >= 2 && !(await Transfer.exists({ subjectIds: s.frId }))) {
        smf = s
        break
      }
    }
    expect(smf).toBeTruthy()
    const target = smfs.find((s) => s.frId !== smf!.frId)!
    const otherMf = await Franchise.findOne({ tier: 'Master', 'parent.id': { $ne: smf!.frId } }).lean()
    const base = { type: 'SMF to SMF', subjectIds: [smf!.frId], scope: 'MF', next: { kind: 'SMF', id: target.frId }, reason: 'Selected MFs move', effectiveDate: '2026-12-31' }

    expect((await api().post(`${P}/transfers`).set(auth(ph)).send({ ...base, memberIds: [otherMf!.frId] })).body.error.code).toBe('INVALID_MEMBERS')
    expect((await api().post(`${P}/transfers`).set(auth(ph)).send({ ...base, scope: 'Entire Network', memberIds: [mfs[0]!.frId] })).body.error.code).toBe('INVALID_MEMBERS')
    expect((await api().post(`${P}/transfers`).set(auth(ops)).send({ ...base, memberIds: [mfs[0]!.frId] })).status).toBe(403)

    const c = await api().post(`${P}/transfers`).set(auth(ph)).send({ ...base, memberIds: [mfs[0]!.frId] })
    expect(c.status).toBe(201)
    expect(c.body.memberIds).toEqual([mfs[0]!.frId])
    const id = c.body.transferId
    await api().post(`${P}/transfers/${id}/noc`).set(auth(ph)).send({ noc: 'NOC.pdf' }).expect(200)
    await api().post(`${P}/transfers/${id}/accept`).set(auth(ph)).send({}).expect(200)
    await api().post(`${P}/transfers/${id}/verify`).set(auth(admin)).send({}).expect(200)
    const ok = await api().post(`${P}/transfers/${id}/approve`).set(auth(sa)).send({ remark: 'Approved for selected MF' })
    expect(ok.status).toBe(200)
    expect(ok.body.result.remapped).toEqual([mfs[0]!.frId])
    expect((await Franchise.findOne({ frId: mfs[0]!.frId }).lean())!.parent.id).toBe(target.frId)
    expect((await Franchise.findOne({ frId: mfs[1]!.frId }).lean())!.parent.id).toBe(smf!.frId)
  })
})

describe('exits: effective date and remark are stored', () => {
  it('POST /exits keeps effectiveDate + remark; date format validated', async () => {
    const fr = await Franchise.findOne({ tier: 'Franchise', status: 'Active', frId: { $nin: await Exit.distinct('frId') } }).lean()
    expect((await api().post(`${P}/exits`).set(auth(ph)).send({ frId: fr!.frId, reason: 'Closing shop', effectiveDate: '31-12-2026' })).status).toBe(400)
    const e = await api().post(`${P}/exits`).set(auth(ph)).send({ frId: fr!.frId, reason: 'Closing shop', effectiveDate: '2026-12-31', remark: 'Owner relocating' })
    expect(e.status).toBe(201)
    expect(e.body).toMatchObject({ frId: fr!.frId, effectiveDate: '2026-12-31', remark: 'Owner relocating', status: 'Requested' })
    expect((await api().post(`${P}/exits`).set(auth(ops)).send({ frId: fr!.frId, reason: 'x y z' })).status).toBe(403)
  })
})
