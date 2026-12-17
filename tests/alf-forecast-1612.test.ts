// Client UAT 16.12.2026: "SF Forecast" renamed "ALF Forecast" and merged with the ALF register tile. ALF form:
// ATM ID (FR name / mobile from the Site Master), ALF Type Monthly / Weekend, Requested To HPY / Bank, requested amount,
// funding / reversal date, purpose, issued / received fund. Save (Draft) → View → Submit → Email (status on the record).
import { beforeAll, describe, expect, it } from 'vitest'
import { Franchise } from '../src/modules/franchises/model.js'
import { EmailLog } from '../src/modules/workflow/model.js'
import { P, api, auth, sleep, useSeededDb } from './helpers.js'
import { FR, daysAgo, loginAll, prepareSites, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

describe('ALF Forecast (UAT 16.12.2026)', () => {
  const body = () => ({ atmId: s.sf, type: 'Weekend', requestedTo: 'HPY', start: daysAgo(-60), reversal: daysAgo(-62), amountPaise: 2_500_000_00, purpose: 'Weekend demand', issuedFundPaise: 2_000_000_00, receivedFundPaise: 0 })
  let id = ''

  it('validates ALF Type (Monthly / Weekend) and Requested To (HPY / Bank)', async () => {
    const badType = await api().post(`${P}/forecast/alf`).set(auth(t.finance)).send({ ...body(), type: 'Daily' })
    expect(badType.status).toBe(400)
    expect(badType.body.error.code).toBe('VALIDATION_ERROR')
    const badTo = await api().post(`${P}/forecast/alf`).set(auth(t.finance)).send({ ...body(), requestedTo: 'Other' })
    expect(badTo.status).toBe(400)
    expect(badTo.body.error.code).toBe('MASTER_VALUE') // Requested To = admin-editable master 'alfRequestedTo'
    expect((await api().post(`${P}/forecast/alf`).set(auth(t.finance)).send({ ...body(), issuedFundPaise: -1 })).status).toBe(400)
    const meta = await api().get(`${P}/forecast/meta`).set(auth(t.finance))
    expect(meta.body.alf.types).toEqual(expect.arrayContaining(['Monthly', 'Weekend']))
    expect(meta.body.alf.requestedTo).toEqual(['HPY', 'Bank'])
  })

  it('Save creates a Draft with FR name / mobile from the Site Master and email "Not sent"', async () => {
    const fr = await Franchise.findOne({ frId: FR }).lean()
    // form auto-fill on ATM ID
    const info = await api().get(`${P}/forecast/alf/site-info`).query({ atmId: s.sf.toLowerCase() }).set(auth(t.crm))
    expect(info.body).toMatchObject({ atmId: s.sf, frId: FR, frName: fr!.name, mobile: fr!.contactMobile ?? '' })
    expect((await api().get(`${P}/forecast/alf/site-info`).query({ atmId: 'NOPE0000' }).set(auth(t.crm))).status).toBe(404)
    const r = await api().post(`${P}/forecast/alf`).set(auth(t.finance)).send(body())
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ atmId: s.sf, frId: FR, type: 'Weekend', requestedTo: 'HPY', issuedFundPaise: 2_000_000_00, receivedFundPaise: 0, status: 'Draft', emailStatus: 'Not sent', frName: fr!.name })
    id = r.body.alfFcId
    // View step reads the saved record back
    const v = await api().get(`${P}/forecast/alf/${id}`).set(auth(t.crm))
    expect(v.status).toBe(200)
    expect(v.body).toMatchObject({ alfFcId: id, frName: fr!.name, mobile: fr!.contactMobile ?? '', requestedTo: 'HPY', amountPaise: 2_500_000_00 })
    // Back to edit (Draft stays editable)
    const e = await api().patch(`${P}/forecast/alf/${id}`).set(auth(t.finance)).send({ requestedTo: 'Bank', receivedFundPaise: 50_000_00 })
    expect(e.status).toBe(200)
    expect(e.body).toMatchObject({ requestedTo: 'Bank', receivedFundPaise: 50_000_00, status: 'Draft' })
  })

  it('Submit sends the email and records the email status', async () => {
    const r = await api().post(`${P}/forecast/alf/${id}/submit`).set(auth(t.finance))
    expect(r.status).toBe(200)
    expect(r.body.status).toBe('Submitted')
    expect(['Pending', 'Sent']).toContain(r.body.emailStatus)
    expect(r.body.emailRef).toMatch(/^EML/)
    const mail = await EmailLog.findOne({ emailId: r.body.emailRef }).lean()
    expect(mail).toMatchObject({ module: 'ALF', refId: id, event: 'Submit' })
    // submitted records are locked and cannot be submitted again
    expect((await api().post(`${P}/forecast/alf/${id}/submit`).set(auth(t.finance))).body.error.code).toBe('INVALID_STATE')
    expect((await api().patch(`${P}/forecast/alf/${id}`).set(auth(t.finance)).send({ purpose: 'x' })).body.error.code).toBe('NOT_EDITABLE')
    await sleep(50)
    const after = await api().get(`${P}/forecast/alf/${id}`).set(auth(t.finance))
    const log = await EmailLog.findOne({ emailId: r.body.emailRef }).lean()
    expect(after.body.emailStatus).toBe(log!.status)
  })

  it('the merged list shows the UAT columns, plus older SF forecasts with the new fields blank', async () => {
    const sf = await api().post(`${P}/forecast/cash`).set(auth(t.finance)).send({ kind: 'SF', date: daysAgo(0), atmId: s.sf, morningBalancePaise: 1_000_00, dispensedPaise: 1_000_00, todaysIndentPaise: 5_000_000, requiredIndentPaise: 5_000_000 })
    expect(sf.status).toBe(201)
    const list = await api().get(`${P}/forecast/alf/sheet`).set(auth(t.crm))
    expect(list.status).toBe(200)
    const row = list.body.items.find((x: { id: string }) => x.id === id)
    expect(row).toMatchObject({ source: 'ALF', atmId: s.sf, frId: FR, type: 'Weekend', requestedTo: 'Bank', requestedAmountPaise: 2_500_000_00, fundingDate: daysAgo(-60), reversalDate: daysAgo(-62), purpose: 'Weekend demand', issuedFundPaise: 2_000_000_00, receivedFundPaise: 50_000_00, status: 'Submitted' })
    expect(row.frName).toBeTruthy()
    expect(['Pending', 'Sent']).toContain(row.emailStatus)
    const legacy = list.body.items.find((x: { id: string }) => x.id === sf.body.forecastId)
    expect(legacy).toMatchObject({ source: 'SF forecast', atmId: s.sf, type: '', requestedTo: '', requestedAmountPaise: 5_000_000, fundingDate: daysAgo(0), reversalDate: '', issuedFundPaise: null, receivedFundPaise: null, emailStatus: '' })
    const only = await api().get(`${P}/forecast/alf/sheet`).query({ legacy: 'false' }).set(auth(t.crm))
    expect(only.body.items.every((x: { source: string }) => x.source === 'ALF')).toBe(true)
    // franchise stays out of the staff list
    expect((await api().get(`${P}/forecast/alf/sheet`).set(auth(t.fr))).status).toBe(403)
  })

  it('older clients (no new fields, type Weekly) keep working; bulk submit also emails', async () => {
    const r = await api().post(`${P}/forecast/alf`).set(auth(t.finance)).send({ atmId: s.sf, type: 'Weekly', start: daysAgo(-80), reversal: daysAgo(-84), amountPaise: 1_000_000, purpose: 'Weekly ALF' })
    expect(r.status).toBe(201)
    expect(r.body.requestedTo).toBeUndefined()
    const sub = await api().post(`${P}/forecast/alf/submit`).set(auth(t.finance)).send({ ids: [r.body.alfFcId] })
    expect(sub.body.updated).toEqual([r.body.alfFcId])
    expect(await EmailLog.countDocuments({ refId: r.body.alfFcId, module: 'ALF', event: 'Submit' })).toBe(1)
  })
})
