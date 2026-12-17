// WhatsApp UAT 17.12.2026: ICICI SR e-mail — subject "<ATM ID>_ICICI SR_<DD.Mon.YYYY>", the client's body (SR number,
// amount, H2H recommendation), editable template ICICI_SR_MAIL inserted insert-only (an edited copy is never overwritten;
// a never-edited old default is upgraded as a new version), preview + send through the mail outbox (console provider).
import { beforeAll, describe, expect, it } from 'vitest'
import { P, api, auth, useSeededDb } from './helpers.js'
import { FR, loginAll, prepareSites, type Tokens } from './operations-a.fixtures.js'
import { ensureIciciSrTemplate, ICICI_SR_BODY, ICICI_SR_SUBJECT, ICICI_SR_TEMPLATE_CODE, srAmount, srDateLabel, upgradeTemplate } from '../src/modules/finance/iciciSr/mail.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { EmailLog, EmailTemplate } from '../src/modules/workflow/model.js'

useSeededDb()

const FR_EMAIL = 'franchisee.icici@example.com'
let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
let rec: string
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
  await Franchise.updateOne({ frId: FR }, { contactEmail: FR_EMAIL })
  const a = await api().post(`${P}/finance/icici-sr`).set(auth(t.finance)).send({ atmId: s.ffm, srDate: '2026-12-17', srNumber: 'SR-171217', requestedAmount: 125_000_00 })
  expect(a.status).toBe(201)
  rec = a.body.recordId
})

describe('ICICI SR e-mail', () => {
  it('formats the date and amount as in the sample', () => {
    expect(srDateLabel('2026-12-17')).toBe('17.Dec.2026')
    expect(srDateLabel('2026-01-05')).toBe('05.Jan.2026')
    expect(srAmount(125_000_00)).toBe('1,25,000')
    expect(srAmount(1_234_50)).toBe('1,234.50')
  })

  it('inserts the editable template (insert-only) with the client subject and body', async () => {
    const o = await api().get(`${P}/finance/icici-sr/options`).set(auth(t.finance))
    expect(o.status).toBe(200)
    expect(o.body.mailTemplate.code).toBe(ICICI_SR_TEMPLATE_CODE)
    const tpl = await EmailTemplate.findOne({ code: ICICI_SR_TEMPLATE_CODE }).lean()
    expect(tpl).toMatchObject({ subject: ICICI_SR_SUBJECT, body: ICICI_SR_BODY, version: 1, status: 'Active', module: 'Finance', event: 'Close' })
  })

  it('previews and sends the SR e-mail to the franchise contact e-mail', async () => {
    const p = await api().get(`${P}/finance/icici-sr/${rec}/mail`).set(auth(t.finance))
    expect(p.status).toBe(200)
    expect(p.body.subject).toBe(`${s.ffm}_ICICI SR_17.Dec.2026`)
    expect(p.body.body).toBe(
      `Dear Sir / Madam,\n\nSR Number of ATM ID ${s.ffm} is SR No:- SR-171217 and the amount is Rs. 1,25,000.\n\n` +
        'Due to ongoing delays in Service Request (SR) generation and the impact of high handling charges, we strongly recommend switching your settlement account to H2H (Current Account).\n\n' +
        'Transitioning to H2H will streamline your transactions and minimize the manual overhead currently affecting your account.',
    )
    expect(p.body.to).toEqual([FR_EMAIL])
    expect(p.body.sent).toEqual([])

    expect((await api().post(`${P}/finance/icici-sr/${rec}/mail`).set(auth(t.fr)).send({})).status).toBe(403)
    const sent = await api().post(`${P}/finance/icici-sr/${rec}/mail`).set(auth(t.finance)).send({})
    expect(sent.status).toBe(201)
    expect(sent.body).toMatchObject({ to: [FR_EMAIL], subject: `${s.ffm}_ICICI SR_17.Dec.2026` })
    const log = await EmailLog.findOne({ emailId: sent.body.emailId }).lean()
    expect(log).toMatchObject({ templateCode: ICICI_SR_TEMPLATE_CODE, refId: rec, to: [FR_EMAIL], subject: `${s.ffm}_ICICI SR_17.Dec.2026` })
    expect(log!.body).toContain('switching your settlement account to H2H (Current Account)')
    expect((await api().get(`${P}/finance/icici-sr/${rec}/mail`).set(auth(t.finance))).body.sent).toHaveLength(1)

    // no franchise e-mail: refused unless a To address is given; bad addresses refused
    await Franchise.updateOne({ frId: FR }, { contactEmail: '' })
    expect((await api().post(`${P}/finance/icici-sr/${rec}/mail`).set(auth(t.finance)).send({})).body.error.code).toBe('NO_RECIPIENT')
    expect((await api().post(`${P}/finance/icici-sr/${rec}/mail`).set(auth(t.finance)).send({ to: ['not-an-email'] })).body.error.code).toBe('BAD_EMAIL')
    const typed = await api().post(`${P}/finance/icici-sr/${rec}/mail`).set(auth(t.finance)).send({ to: ['Ops.Desk@Example.com'] })
    expect(typed.body.to).toEqual(['ops.desk@example.com'])
    await Franchise.updateOne({ frId: FR }, { contactEmail: FR_EMAIL })
    expect((await api().get(`${P}/finance/icici-sr/NOPE-1/mail`).set(auth(t.finance))).status).toBe(404)
  })

  it('an Admin-edited template is never overwritten; a never-edited old default is upgraded as a new version', async () => {
    const OLD = { subject: 'SR {SR_Number} for {ATM_ID}', body: 'Old default body {Amount}' }
    // admin edit (as Setup › Templates writes it)
    await EmailTemplate.updateOne({ code: ICICI_SR_TEMPLATE_CODE }, { $set: { subject: 'Edited {ATM_ID}', version: 2 }, $push: { history: { version: 2, at: new Date(), by: 'Admin User', subject: 'Edited {ATM_ID}', body: ICICI_SR_BODY, to: 'Franchise', cc: [], bcc: [] } } })
    await ensureIciciSrTemplate()
    expect(await upgradeTemplate([{ subject: 'Edited {ATM_ID}', body: ICICI_SR_BODY }])).toBe(false) // edited by a person → kept
    expect((await EmailTemplate.findOne({ code: ICICI_SR_TEMPLATE_CODE }).lean())!.subject).toBe('Edited {ATM_ID}')
    expect((await api().get(`${P}/finance/icici-sr/${rec}/mail`).set(auth(t.finance))).body.subject).toBe(`Edited ${s.ffm}`)

    // a copy still holding an old system default → upgraded to today's wording as a new version
    await EmailTemplate.deleteOne({ code: ICICI_SR_TEMPLATE_CODE })
    await EmailTemplate.create({ code: ICICI_SR_TEMPLATE_CODE, name: 'ICICI SR', module: 'Finance', event: 'Close', subject: OLD.subject, body: OLD.body, to: 'Franchise', version: 1, status: 'Active', history: [{ version: 1, at: new Date(), by: 'System', subject: OLD.subject, body: OLD.body, to: 'Franchise', cc: [], bcc: [] }], updatedBy: 'System' })
    expect(await upgradeTemplate([OLD])).toBe(true)
    const up = (await EmailTemplate.findOne({ code: ICICI_SR_TEMPLATE_CODE }).lean())!
    expect(up).toMatchObject({ subject: ICICI_SR_SUBJECT, body: ICICI_SR_BODY, version: 2 })
    expect(up.history.map((h) => h.version)).toEqual([1, 2])
    // and a never-edited copy that is not a known default is left alone
    await EmailTemplate.updateOne({ code: ICICI_SR_TEMPLATE_CODE }, { $set: { subject: 'Unknown {ATM_ID}' } })
    expect(await upgradeTemplate([OLD])).toBe(false)
  })
})
