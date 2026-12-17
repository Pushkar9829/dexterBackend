// Masters wiring — Franchise (§3): franchise dossier ATM-table site type and Site Closure FNF heads read admin-editable
// masters. Per field: a value the admin added is accepted; an inactive value is rejected; the record's unchanged
// inactive value is accepted on edit (another inactive value is not).
import { beforeAll, describe, expect, it } from 'vitest'
import { Franchise } from '../src/modules/franchises/model.js'
import { KycCase } from '../src/modules/onboarding/model.js'
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()
let admin = ''
let fin = ''

async function add(key: string, label: string) {
  const r = await api().post(`${P}/masters/${key}`).set(auth(admin)).send({ label })
  expect(r.status, `${key} add: ${JSON.stringify(r.body)}`).toBe(201)
  return { value: r.body.value as string, code: r.body.code as string }
}
async function deactivate(key: string, code: string) {
  const r = await api().patch(`${P}/masters/${key}/${code}`).set(auth(admin)).send({ active: false })
  expect(r.status, `${key} deactivate: ${JSON.stringify(r.body)}`).toBe(200)
}
async function pair(key: string, tag: string) {
  const a = await add(key, `Wired ${tag} A`)
  const b = await add(key, `Wired ${tag} B`)
  await deactivate(key, b.code)
  return { a, b }
}
const masterErr = (r: { status: number; body: { error?: { code?: string } } }) => {
  expect(r.status, JSON.stringify(r.body)).toBe(400)
  expect(r.body.error?.code).toBe('MASTER_VALUE')
}

beforeAll(async () => {
  ;[admin, fin] = await Promise.all([login(EMAIL.admin), login(EMAIL.finance)]).then((x) => x.map((l) => l!.token))
})

describe('franchise dossier: ATM tables › site type (atmLocationTypes)', () => {
  it('added value accepted, inactive rejected, stored inactive value kept on edit; seeded values and "" still work', async () => {
    const fr = (await Franchise.findOne({ tier: 'Franchise', status: { $ne: 'Exited' } }).lean())!
    const url = `${P}/franchises/${fr.frId}`
    const st = await pair('atmLocationTypes', 'site type')
    const row = (siteType: string) => ({ atmId: 'SBI777', bank: 'SBI', siteType, distance: '0.5', direction: 'East', avgTxn: '90' })

    const ok = await api().patch(url).set(auth(admin)).send({ dossier: { nearestAtms: [row(st.a.value), row('')], hitachiAtms: [row('Onsite')] } })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect((await Franchise.findOne({ frId: fr.frId }).lean())!.dossier?.nearestAtms?.[0]).toMatchObject({ siteType: st.a.value })
    masterErr(await api().patch(url).set(auth(admin)).send({ dossier: { nearestAtms: [row(st.b.value)] } }))
    masterErr(await api().patch(url).set(auth(admin)).send({ dossier: { hitachiAtms: [row('Roof')] } }))

    await deactivate('atmLocationTypes', st.a.code)
    const keep = await api().patch(url).set(auth(admin)).send({ dossier: { nearestAtms: [{ ...row(st.a.value), avgTxn: '95' }, row('Offsite')] } })
    expect(keep.status, JSON.stringify(keep.body)).toBe(200)
    masterErr(await api().patch(url).set(auth(admin)).send({ dossier: { nearestAtms: [row(st.a.value), row(st.b.value)] } }))
  })
})

describe('site closure FNF: outstanding / deduction heads', () => {
  it('added heads accepted, inactive rejected, heads already on the saved FNF kept on re-save; meta serves the masters', async () => {
    const site = (await Site.findOne({ status: { $nin: ['Closed'] } }).sort('-siteId').lean())!
    const c = await api().post(`${P}/site-closures`).set(auth(admin)).send({ ref: site.siteId, reason: 'Site relocation', closureDate: '2026-12-11' })
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    const id = c.body.closureId
    expect((await api().post(`${P}/site-closures/${id}/no-cheques`).set(auth(admin)).send({ reason: 'No security cheque was collected' })).status).toBe(200)

    const out = await pair('fnfOutstandingHeads', 'outstanding')
    const ded = await pair('fnfDeductionHeads', 'deduction')
    const meta = (await api().get(`${P}/site-closures/meta`).set(auth(fin))).body
    expect(meta.outstandingHeads).toContain(out.a.value)
    expect(meta.outstandingHeads).not.toContain(out.b.value)
    expect(meta.deductionHeads).toContain(ded.a.value)

    const body = (o: string, d: string) => ({ outstanding: [{ head: o, amountPaise: 1000 }], deductions: [{ head: d, amountPaise: 500, remark: 'Damage to signage' }] })
    masterErr(await api().post(`${P}/site-closures/${id}/fnf`).set(auth(fin)).send(body(out.b.value, ded.a.value)))
    masterErr(await api().post(`${P}/site-closures/${id}/fnf`).set(auth(fin)).send(body(out.a.value, ded.b.value)))
    const r = await api().post(`${P}/site-closures/${id}/fnf`).set(auth(fin)).send(body(out.a.value, ded.a.value))
    expect(r.status, JSON.stringify(r.body)).toBe(200)

    await deactivate('fnfOutstandingHeads', out.a.code)
    await deactivate('fnfDeductionHeads', ded.a.code)
    const again = await api().post(`${P}/site-closures/${id}/fnf`).set(auth(fin)).send(body(out.a.value, ded.a.value))
    expect(again.status, JSON.stringify(again.body)).toBe(200)
    masterErr(await api().post(`${P}/site-closures/${id}/fnf`).set(auth(fin)).send(body(out.b.value, ded.a.value)))
    // the reserved 'ALF outstanding' head always works
    expect((await api().post(`${P}/site-closures/${id}/fnf`).set(auth(fin)).send(body('ALF outstanding', ded.a.value))).status).toBe(200)
  })
})

describe('KYC case › entity type (kycEntityTypes, separate from franchiseEntityTypes)', () => {
  it('HUF / added values accepted, inactive rejected on open and on change, stored value kept on edit', async () => {
    const free = async () => (await Franchise.findOne({ tier: 'Franchise', frId: { $nin: await KycCase.distinct('franchiseId') } }).lean())!.frId
    const fields = (entityType: string) => ({ pan: 'PQRSX6789L', entityType, nameOnPan: 'Test Owner', dob: '1980-01-01', aadhaarLast4: '4321', address: 'Main Road, Pune' })
    const open = async (entityType: string) => api().post(`${P}/onboarding/kyc`).set(auth(admin)).send({ franchiseId: await free(), fields: fields(entityType) })
    const huf = await open('HUF')
    expect(huf.status, JSON.stringify(huf.body)).toBe(201)
    const t = await pair('kycEntityTypes', 'entity')
    const c = await open(t.a.value)
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    masterErr(await open(t.b.value))
    await deactivate('kycEntityTypes', t.a.code)
    const id = c.body.caseId as string
    const same = await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(admin)).send({ fields: { entityType: t.a.value, address: '12 MG Road, Pune' } })
    expect(same.status, JSON.stringify(same.body)).toBe(200)
    masterErr(await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(admin)).send({ fields: { entityType: t.b.value } }))
    expect((await api().patch(`${P}/onboarding/kyc/${id}`).set(auth(admin)).send({ fields: { entityType: 'Other' } })).body.fields.entityType).toBe('Other')
  })
})
