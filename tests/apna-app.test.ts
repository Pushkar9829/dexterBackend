import { beforeAll, describe, expect, it } from 'vitest'
import { ApnaApp } from '../src/modules/apnaapp/model.js'
import { AuditLog } from '../src/modules/audit/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb({ withNetwork: false })

let sa: string, admin: string, sub: string, fr: string, finance: string
beforeAll(async () => {
  ;[sa, admin, sub, fr, finance] = (await Promise.all([EMAIL.superAdmin, EMAIL.admin, EMAIL.subAdmin, EMAIL.franchisee, EMAIL.finance].map(async (e) => (await login(e)).token))) as [string, string, string, string, string]
})

const REC = {
  sn: '1',
  siteLoiNumber: 'ST-MH-PUN-00124',
  atmId: 'DX-MH-01482',
  location: 'Kothrud · Paud Road, Pune',
  franchiseName: 'Shree Sai Financial Services',
  franchiseContact: '98220 41124',
  franchiseEmail: 'shreesai.fin@gmail.com',
  masterFranchise: 'Maharashtra Regional Network',
  masterContact: '98220 99881',
  masterEmail: 'mf.mh@dexter.com',
  userId: 'APNA_MH01482',
  password: 'Secret@123',
}

describe('Apna app registrations (/apna-app)', () => {
  let appId = ''
  it('creates with Franchise Create; password is hashed and never returned; audited', async () => {
    const r = await api().post(`${P}/apna-app`).set(auth(admin)).send(REC)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    appId = r.body.appId
    expect(appId).toMatch(/^APP-\d{4}$/)
    expect(r.body).not.toHaveProperty('password')
    expect(r.body).not.toHaveProperty('passwordHash')
    expect(r.body.hasPassword).toBe(true)
    const stored = await ApnaApp.findOne({ appId }).lean()
    expect(stored!.passwordHash).toMatch(/^\$2[aby]\$/)
    const a = await AuditLog.findOne({ entity: 'ApnaApp', ref: appId, action: 'Apna app registration created' }).lean()
    expect(a).toBeTruthy()
    expect(JSON.stringify(a)).not.toContain('Secret@123')
  })

  it('validates required fields, formats and duplicate S.N.', async () => {
    const bad = await api().post(`${P}/apna-app`).set(auth(admin)).send({ ...REC, sn: '2', userId: '', password: '', franchiseEmail: 'nope' })
    expect(bad.status).toBe(400)
    const paths = bad.body.error.details.map((d: { path: string }) => d.path)
    expect(paths).toEqual(expect.arrayContaining(['userId', 'password', 'franchiseEmail']))
    const dup = await api().post(`${P}/apna-app`).set(auth(admin)).send(REC)
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('DUPLICATE_SN')
  })

  it('lists with filters, paging, options and CSV export (no password)', async () => {
    await api().post(`${P}/apna-app`).set(auth(admin)).send({ ...REC, sn: '2', siteLoiNumber: 'ST-GJ-AMD-00218', atmId: 'DX-GJ-02187', location: 'Navrangpura, Ahmedabad', franchiseName: 'Patel Cash Solutions', masterFranchise: 'Gujarat ATM Master Consortium', userId: 'APNA_GJ02187' }).expect(201)
    const all = await api().get(`${P}/apna-app`).set(auth(sub))
    expect(all.status).toBe(200)
    expect(all.body.total).toBe(2)
    expect(all.body.items[0]).not.toHaveProperty('passwordHash')
    const f = await api().get(`${P}/apna-app`).set(auth(sub)).query({ masterFranchise: 'Gujarat ATM Master Consortium' })
    expect(f.body.items.map((x: { sn: string }) => x.sn)).toEqual(['2'])
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)
    expect((await api().get(`${P}/apna-app`).set(auth(sub)).query({ from: today, to: today })).body.total).toBe(2)
    expect((await api().get(`${P}/apna-app`).set(auth(sub)).query({ to: '2020-01-01' })).body.total).toBe(0)
    const pg = await api().get(`${P}/apna-app`).set(auth(sub)).query({ limit: 1, page: 2 })
    expect(pg.body.items).toHaveLength(1)
    expect(pg.body.pages).toBe(2)
    const o = await api().get(`${P}/apna-app/options`).set(auth(sub))
    expect(o.body.franchiseName).toEqual(['Patel Cash Solutions', 'Shree Sai Financial Services'])
    expect(o.body.nextSn).toBe('3')
    const csv = await api().get(`${P}/apna-app/export`).set(auth(sub)).query({ atmId: 'DX-MH-01482' })
    expect(csv.status).toBe(200)
    expect(csv.headers['content-type']).toMatch(/text\/csv/)
    expect(csv.text).toContain('APNA_MH01482')
    expect(csv.text).not.toContain('APNA_GJ02187')
    expect(csv.text).not.toMatch(/Secret|\$2[aby]\$/)
  })

  it('gets by id or S.N., edits, resets the password, keeps it when blank', async () => {
    expect((await api().get(`${P}/apna-app/${appId}`).set(auth(sub))).body.sn).toBe('1')
    expect((await api().get(`${P}/apna-app/1`).set(auth(sub))).body.appId).toBe(appId)
    const before = (await ApnaApp.findOne({ appId }).lean())!.passwordHash
    const e = await api().patch(`${P}/apna-app/${appId}`).set(auth(admin)).send({ location: 'Kothrud, Pune', password: '' })
    expect(e.status, JSON.stringify(e.body)).toBe(200)
    expect(e.body.location).toBe('Kothrud, Pune')
    expect((await ApnaApp.findOne({ appId }).lean())!.passwordHash).toBe(before)
    await api().patch(`${P}/apna-app/${appId}`).set(auth(admin)).send({ password: 'Apna@4821' }).expect(200)
    expect((await ApnaApp.findOne({ appId }).lean())!.passwordHash).not.toBe(before)
    expect(await AuditLog.countDocuments({ entity: 'ApnaApp', ref: appId, action: /password reset/ })).toBe(1)
    expect((await api().patch(`${P}/apna-app/${appId}`).set(auth(admin)).send({ sn: '2' })).body.error.code).toBe('DUPLICATE_SN')
    expect((await api().get(`${P}/apna-app/APP-9999`).set(auth(sub))).status).toBe(404)
  })

  it('rights: Franchise View / Create / Edit / Delete; franchisee blocked', async () => {
    expect((await api().get(`${P}/apna-app`).set(auth(fr))).status).toBe(403)
    expect((await api().get(`${P}/apna-app`).set(auth(finance))).status).toBe(200) // Finance Team: Franchise View only
    expect((await api().post(`${P}/apna-app`).set(auth(finance)).send({ ...REC, sn: '9' })).status).toBe(403)
    expect((await api().patch(`${P}/apna-app/${appId}`).set(auth(finance)).send({ location: 'x' })).status).toBe(403)
    expect((await api().delete(`${P}/apna-app/${appId}`).set(auth(admin))).status).toBe(403) // Admin has no Delete
    const d = await api().delete(`${P}/apna-app/${appId}`).set(auth(sa))
    expect(d.status).toBe(200)
    expect(await ApnaApp.countDocuments({ appId })).toBe(0)
    expect(await AuditLog.countDocuments({ entity: 'ApnaApp', ref: appId, action: 'Apna app registration deleted' })).toBe(1)
  })
})
