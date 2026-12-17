// Masters wiring — Projects (§4): Edit project › Site category reads the admin-editable 'rbiCategories' master.
// A value the admin added is accepted; an inactive value is rejected; the project's unchanged inactive value is accepted
// on edit (another inactive value is not); '' clears.
import { beforeAll, describe, expect, it } from 'vitest'
import { BizProject } from '../src/modules/projects/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()
let admin = ''
let ph = ''

async function add(key: string, label: string) {
  const r = await api().post(`${P}/masters/${key}`).set(auth(admin)).send({ label })
  expect(r.status, `${key} add: ${JSON.stringify(r.body)}`).toBe(201)
  return { value: r.body.value as string, code: r.body.code as string }
}
async function deactivate(key: string, code: string) {
  const r = await api().patch(`${P}/masters/${key}/${code}`).set(auth(admin)).send({ active: false })
  expect(r.status, `${key} deactivate: ${JSON.stringify(r.body)}`).toBe(200)
}
const masterErr = (r: { status: number; body: { error?: { code?: string } } }) => {
  expect(r.status, JSON.stringify(r.body)).toBe(400)
  expect(r.body.error?.code).toBe('MASTER_VALUE')
}

beforeAll(async () => {
  ;[admin, ph] = await Promise.all([login(EMAIL.admin), login(EMAIL.projectHead)]).then((x) => x.map((l) => l!.token))
})

describe('project › site category (rbiCategories)', () => {
  it('added value accepted, inactive rejected, stored inactive kept on edit', async () => {
    const [a, b] = await BizProject.find().sort('siteId').limit(2).lean()
    const A = await add('rbiCategories', 'Wired Peri-Urban')
    const B = await add('rbiCategories', 'Wired Hill Area')
    await deactivate('rbiCategories', B.code)

    const ok = await api().patch(`${P}/projects/${a!.siteId}`).set(auth(ph)).send({ siteCategory: A.value })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body.siteCategory).toBe(A.value)
    masterErr(await api().patch(`${P}/projects/${b!.siteId}`).set(auth(ph)).send({ siteCategory: B.value }))
    masterErr(await api().patch(`${P}/projects/${b!.siteId}`).set(auth(ph)).send({ siteCategory: 'Moon Base' }))
    // seeded values (both spellings) still work
    expect((await api().patch(`${P}/projects/${b!.siteId}`).set(auth(ph)).send({ siteCategory: 'Semi-Urban' })).status).toBe(200)

    await deactivate('rbiCategories', A.code)
    const keep = await api().patch(`${P}/projects/${a!.siteId}`).set(auth(ph)).send({ siteCategory: A.value, siteName: 'Wired site name' })
    expect(keep.status, JSON.stringify(keep.body)).toBe(200)
    masterErr(await api().patch(`${P}/projects/${a!.siteId}`).set(auth(ph)).send({ siteCategory: B.value }))
    expect((await api().patch(`${P}/projects/${a!.siteId}`).set(auth(ph)).send({ siteCategory: '' })).status).toBe(200)
  })
})
