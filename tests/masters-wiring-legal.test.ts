// Masters wiring — Legal (docs/masters-design.md §10 §7): the BE-relaxed fields now take admin-editable master values.
// Per field: a value the admin adds is accepted on create; an inactive value is rejected on create; the record's unchanged
// stored value stays valid on edit after the admin deactivated it. Locked values the code branches on keep working.
import { beforeAll, describe, expect, it } from 'vitest'
import { masterOptions } from '../src/lib/masters.js'
import { LegalDocument } from '../src/modules/legal/model.js'
import { PvcCertificate } from '../src/modules/legal/pvcModel.js'
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let legal: string, admin: string
let siteId = ''
beforeAll(async () => {
  ;[legal, admin] = (await Promise.all([EMAIL.legal, EMAIL.admin].map(async (e) => (await login(e)).token))) as [string, string]
  siteId = (await Site.findOne({}, { siteId: 1 }).sort('siteId').lean())!.siteId
})

const add = async (key: string, label: string) => {
  const r = await api().post(`${P}/masters/${key}`).set(auth(admin)).send({ label })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.value as string
}
const setActive = async (key: string, value: string, active: boolean) => {
  const code = (await masterOptions(key)).find((o) => o.value === value)!.code
  expect((await api().patch(`${P}/masters/${key}/${code}`).set(auth(admin)).send({ active })).status).toBe(200)
}
const masterErr = (r: { status: number; body: any }) => {
  expect(r.status, JSON.stringify(r.body)).toBe(400)
  expect(r.body.error.code).toBe('MASTER_VALUE')
}

describe('legal courier directions (legalCourierDirections)', () => {
  it('added value accepted, inactive rejected; locked "To Franchise" still works', async () => {
    const d = await LegalDocument.findOne({ kind: 'AGR' }).lean()
    const v = await add('legalCourierDirections', 'To Landlord')
    const ok = await api().post(`${P}/legal/docs/${d!.docId}/couriers`).set(auth(legal)).send({ direction: v, courier: 'DTDC', awb: 'D778899' })
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    expect(ok.body.couriers.at(-1).direction).toBe(v)
    await setActive('legalCourierDirections', v, false)
    masterErr(await api().post(`${P}/legal/docs/${d!.docId}/couriers`).set(auth(legal)).send({ direction: v, courier: 'DTDC', awb: 'D778800' }))
    expect((await api().post(`${P}/legal/docs/${d!.docId}/couriers`).set(auth(legal)).send({ direction: 'To Franchise', courier: 'DTDC', awb: 'D778801' })).status).toBe(201)
  })
})

describe('cheque party types / dispatched to / document types (chequePartyTypes, chequeDispatchTo, chequeDocTypes)', () => {
  it('added values accepted, inactive rejected on create, unchanged stored values accepted on edit', async () => {
    const type = await add('chequePartyTypes', 'Contractor')
    const to = await add('chequeDispatchTo', 'SBI')
    const doc = await add('chequeDocTypes', 'Courier Receipt')
    const body = { siteId, type, dispatchedTo: to, documentType: doc, chequeEntries: [{ sn: 1, bankName: 'HDFC Bank', accountNumber: '50200012345678', chequeNumber: '654321', allottedTo: 'Hitachi' }] }
    const c = await api().post(`${P}/legal/cheques`).set(auth(legal)).send(body)
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    expect(c.body).toMatchObject({ type, dispatchedTo: to, documentType: doc })
    // defaults unchanged: no documentType → the locked 'Cheque Scan PDF', no dispatchedTo → ''
    const d = await api().post(`${P}/legal/cheques`).set(auth(legal)).send({ siteId, type: 'FR', chequeEntries: [{ ...body.chequeEntries[0], chequeNumber: '654322' }] })
    expect(d.body).toMatchObject({ documentType: 'Cheque Scan PDF', dispatchedTo: '' })
    expect((await api().get(`${P}/legal/cheques`).query({ type }).set(auth(legal))).body.items.map((x: any) => x.chequeId)).toContain(c.body.chequeId)
    for (const [k, v] of [['chequePartyTypes', type], ['chequeDispatchTo', to], ['chequeDocTypes', doc]] as const) {
      await setActive(k, v, false)
      const field = k === 'chequePartyTypes' ? 'type' : k === 'chequeDispatchTo' ? 'dispatchedTo' : 'documentType'
      masterErr(await api().post(`${P}/legal/cheques`).set(auth(legal)).send({ siteId, type: 'FR', [field]: v, chequeEntries: [{ ...body.chequeEntries[0], chequeNumber: '654323' }] }))
    }
    const same = await api().patch(`${P}/legal/cheques/${c.body.chequeId}`).set(auth(legal)).send({ type, dispatchedTo: to, documentType: doc, remark: 'edited later' })
    expect(same.status, JSON.stringify(same.body)).toBe(200)
    await setActive('chequePartyTypes', 'Vendor', false)
    masterErr(await api().patch(`${P}/legal/cheques/${c.body.chequeId}`).set(auth(legal)).send({ type: 'Vendor' }))
    await setActive('chequePartyTypes', 'Vendor', true)
  })
})

describe('other document categories / notice types (legalOtherCategories, noticeTypes)', () => {
  it('added values accepted, inactive rejected on create, unchanged stored values accepted on edit', async () => {
    const cat = await add('legalOtherCategories', 'Lease Deed')
    const nt = await add('noticeTypes', 'Recovery Notice')
    const o = await api().post(`${P}/legal/other-docs`).set(auth(legal)).send({ siteId, category: cat, docTitle: 'Shop lease deed' })
    expect(o.status, JSON.stringify(o.body)).toBe(201)
    const n = await api().post(`${P}/legal/other-docs`).set(auth(legal)).send({ siteId, category: 'Legal Notice', noticeType: nt, docTitle: 'Recovery notice from bank' })
    expect(n.status, JSON.stringify(n.body)).toBe(201)
    expect(n.body.noticeType).toBe(nt)
    expect((await api().get(`${P}/legal/other-docs`).query({ category: cat }).set(auth(legal))).body.items.length).toBeGreaterThan(0)
    await setActive('legalOtherCategories', cat, false)
    await setActive('noticeTypes', nt, false)
    masterErr(await api().post(`${P}/legal/other-docs`).set(auth(legal)).send({ siteId, category: cat, docTitle: 'Another lease' }))
    masterErr(await api().post(`${P}/legal/other-docs`).set(auth(legal)).send({ siteId, category: 'Legal Notice', noticeType: nt, docTitle: 'Another notice' }))
    expect((await api().patch(`${P}/legal/other-docs/${o.body.otherId}`).set(auth(legal)).send({ category: cat, docTitle: 'Shop lease deed (v2)' })).status).toBe(200)
    expect((await api().patch(`${P}/legal/other-docs/${n.body.otherId}`).set(auth(legal)).send({ noticeType: nt, remark: 'reply sent' })).status).toBe(200)
    masterErr(await api().patch(`${P}/legal/other-docs/${o.body.otherId}`).set(auth(legal)).send({ category: 'Nope category' }))
  })
})

describe('PVC modification reasons (pvcModificationReasons)', () => {
  it('inactive code rejected, added code accepted', async () => {
    const c = await PvcCertificate.findOne({}).lean()
    expect(c).toBeTruthy()
    await PvcCertificate.updateOne({ certId: c!.certId }, { status: 'Approved' })
    const B = `${P}/legal/pvc-compliance`
    await setActive('pvcModificationReasons', 'WRONG_PERSON', false)
    masterErr(await api().post(`${B}/certificates/${c!.certId}/request-modification`).set(auth(admin)).send({ code: 'WRONG_PERSON', remark: 'Certificate is of another person' }))
    const v = await add('pvcModificationReasons', 'Photo mismatch')
    const ok = await api().post(`${B}/certificates/${c!.certId}/request-modification`).set(auth(admin)).send({ code: v, remark: 'Photo does not match the person' })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body.modificationCode).toBe(v)
  })
})
