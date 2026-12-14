// Client 14.12.2026: the add form (Sumit's layout) saves Send Status, documents and a custom Nature of Incident.
import { beforeAll, describe, expect, it } from 'vitest'
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()
let crm: string
beforeAll(async () => {
  crm = (await login(EMAIL.subAdmin)).token
})
const PDF = Buffer.from('%PDF-1.4\n%test\n%%EOF\n', 'latin1')

describe('chargeback add form: send status, documents, added options', () => {
  it('saves Send Status, a custom nature of incident and attached documents (no duplicates)', async () => {
    const site = (await Site.findOne({ siteType: 'FFM' }).lean())!
    const text = `ATM ID: ${site.atmId}\nRRN: 633009991414\nTxn Date: 2026-11-21\nTxn Time: 10:20\nDispute Amount: Rs. 400\nReason: Cash not received`
    const c = await api().post(`${P}/disputes/chargebacks/intake`).set(auth(crm)).send({ text, kind: 'Manual' })
    expect(c.status).toBe(201)
    const id = c.body.created[0]
    const f = await api().post(`${P}/files`).set(auth(crm)).field('purpose', 'chargeback-evidence').attach('file', PDF, 'ej_log.pdf')
    expect(f.status).toBe(201)
    const docs = [{ fileId: f.body.fileId, name: 'ej_log.pdf' }]
    const r = await api().post(`${P}/disputes/chargebacks/${id}/communication`).set(auth(crm)).send({ sendStatus: 'DONE', natureOfIncident: 'Representment Filed', wlaoRemark: 'Done', documents: docs })
    expect(r.status).toBe(200)
    const g = await api().get(`${P}/disputes/chargebacks/${id}`).set(auth(crm))
    const rec = g.body.data ?? g.body
    expect(rec.sendStatus).toBe('DONE')
    expect(rec.natureOfIncident).toBe('Representment Filed')
    expect(rec.documents).toHaveLength(1)
    await api().post(`${P}/disputes/chargebacks/${id}/communication`).set(auth(crm)).send({ documents: docs })
    const g2 = await api().get(`${P}/disputes/chargebacks/${id}`).set(auth(crm))
    expect((g2.body.data ?? g2.body).documents).toHaveLength(1)
    expect((await api().post(`${P}/disputes/chargebacks/${id}/communication`).set(auth(crm)).send({ sendStatus: 'Maybe' })).status).toBe(400)
  })
})
