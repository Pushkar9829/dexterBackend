import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { NetworkRegistration } from '../src/modules/netreg/model.js'
import { providers, setProviders } from '../src/providers/index.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let sa: string, admin: string, ph: string, ops: string
beforeAll(async () => {
  ;[sa, admin, ph, ops] = (await Promise.all([EMAIL.superAdmin, EMAIL.admin, EMAIL.projectHead, EMAIL.ops].map(async (e) => (await login(e)).token))) as [string, string, string, string]
})
const realSms = providers.sms
const realEmail = providers.email
afterEach(() => setProviders({ sms: realSms, email: realEmail }))

const BASIC = { contactName: 'Harish Kumar', mobile: '9826012345', email: 'harish.kumar@example.in', entity: 'Individual', companyName: 'Harish Cash Point', state: 'Madhya Pradesh', district: 'Indore', parentKind: 'Company' }
const FULL = {
  ...BASIC,
  partnerCode: 'pc-mp-1234', pan: 'abcde1234f', gst: '', aadhaarLast4: '4321', address: '12 MG Road', pin: '452001',
  bankName: 'HDFC Bank', accountNo: '50100012345678', ifsc: 'HDFC0001234', agreementNo: 'AGR-2026-1', agreementDate: '2026-11-01', agreementValidTill: '2029-10-31',
  reportingManager: 'Rahul Mehta', assignedTeam: 'CRM West',
}
const DOCS = { PAN: { name: 'pan.pdf', size: 1000 }, 'KYC (Aadhaar / permitted)': { name: 'kyc.pdf', size: 2000 } }
const tokenOf = (link: string) => link.split('/activate/')[1]!

describe('network registrations — Method B (full form)', () => {
  it('creates a draft, masks the list, validates the full form on submit, maker-checker on approve, creates the franchise', async () => {
    const c = await api().post(`${P}/netreg`).set(auth(admin)).send({ tier: 'Franchise', method: 'B', form: { contactName: 'Draft Only' } })
    expect(c.status).toBe(201)
    expect(c.body).toMatchObject({ method: 'B', stage: 'Draft', locked: false, createdByName: expect.any(String) })
    const id = c.body.regId as string
    expect(id).toMatch(/^REG-\d{4}-\d{4}$/)

    // incomplete → 400 with field errors
    const bad = await api().post(`${P}/netreg/${id}/submit`).set(auth(admin))
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('REGISTRATION_INCOMPLETE')
    expect(bad.body.error.details.fields).toHaveProperty('pan')

    // full Aadhaar never accepted (unknown key / wrong format)
    expect((await api().patch(`${P}/netreg/${id}`).set(auth(admin)).send({ form: { aadhaar: '123412341234' } })).status).toBe(400)
    expect((await api().patch(`${P}/netreg/${id}`).set(auth(admin)).send({ form: { aadhaarLast4: '123412341234' } })).status).toBe(400)

    const u = await api().patch(`${P}/netreg/${id}`).set(auth(admin)).send({ form: FULL, docs: DOCS })
    expect(u.status).toBe(200)
    // response masked: PAN partial, account last 4, Aadhaar last 4
    expect(u.body.form.pan).toBe('AB•••••34F')
    expect(u.body.form.accountNo).toBe('XXXXXXXXXX5678')
    expect(u.body.form.aadhaarLast4).toBe('XXXX XXXX 4321')
    expect(u.body.form.partnerCode).toBe('PC-MP-1234')
    const stored = await NetworkRegistration.findOne({ regId: id }).lean()
    expect(stored!.form.pan).toBe('ABCDE1234F')
    expect(stored!.form.accountNo).toBe('50100012345678')
    expect(JSON.stringify(stored)).not.toContain('123412341234')

    // echoing the masked values back keeps the stored ones
    await api().patch(`${P}/netreg/${id}`).set(auth(admin)).send({ form: { pan: 'AB•••••34F', accountNo: 'XXXXXXXXXX5678', aadhaarLast4: 'XXXX XXXX 4321' } }).expect(200)
    const kept = await NetworkRegistration.findOne({ regId: id }).lean()
    expect(kept!.form).toMatchObject({ pan: 'ABCDE1234F', accountNo: '50100012345678', aadhaarLast4: '4321' })

    // unmask: Edit right only, audited
    const full = await api().get(`${P}/netreg/${id}?unmask=1`).set(auth(admin))
    expect(full.body.form.pan).toBe('ABCDE1234F')
    expect(full.body.form.aadhaarLast4).toBe('XXXX XXXX 4321')
    expect((await api().get(`${P}/netreg/${id}?unmask=1`).set(auth(ops))).status).toBe(403)
    expect((await api().get(`${P}/netreg/${id}`).set(auth(ops))).body.form.pan).toBe('AB•••••34F')
    expect(await AuditLog.countDocuments({ ref: id, action: /Sensitive registration fields viewed/ })).toBe(1)

    // list: masked + counts + filters
    const list = await api().get(`${P}/netreg?tab=in-progress&tier=Franchise&method=B&q=harish`).set(auth(ops))
    expect(list.status).toBe(200)
    const row = list.body.items.find((r: { regId: string }) => r.regId === id)
    expect(row.form.pan).toBe('AB•••••34F')
    expect(row.form.accountNo).toMatch(/^X+5678$/)
    expect(row).not.toHaveProperty('activation.token')
    expect(list.body.counts.byTab['in-progress']).toBeGreaterThanOrEqual(1)
    expect(list.body.counts.byStage.Draft).toBeGreaterThanOrEqual(1)

    // View-only role cannot create / edit
    expect((await api().post(`${P}/netreg`).set(auth(ops)).send({ tier: 'Franchise', method: 'B', form: { contactName: 'X' } })).status).toBe(403)
    expect((await api().patch(`${P}/netreg/${id}`).set(auth(ops)).send({ form: { address: 'X' } })).status).toBe(403)

    const s = await api().post(`${P}/netreg/${id}/submit`).set(auth(admin))
    expect(s.status).toBe(200)
    expect(s.body).toMatchObject({ stage: 'Pending Approval', locked: true, submittedByName: expect.any(String) })
    expect(s.body.frId).toBeUndefined() // franchise only on approval
    // locked: no edits
    expect((await api().patch(`${P}/netreg/${id}`).set(auth(admin)).send({ form: { address: 'New' } })).status).toBe(409)

    // maker-checker: the submitter (Admin) cannot approve; Project Head has the right but not the role
    expect((await api().post(`${P}/netreg/${id}/approve`).set(auth(admin)).send({})).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/netreg/${id}/approve`).set(auth(ph)).send({})).status).toBe(403)

    const before = await Franchise.countDocuments()
    const ok = await api().post(`${P}/netreg/${id}/approve`).set(auth(sa)).send({ remark: 'All good' })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ stage: 'Approved', access: 'Unlocked', decision: { action: 'Approved', reason: 'All good' } })
    expect(ok.body.frId).toMatch(/^FR-MP-\d{5}$/)
    expect(ok.body.code).toMatch(/^FR-\d+$/)
    expect(await Franchise.countDocuments()).toBe(before + 1)
    const fr = await Franchise.findOne({ frId: ok.body.frId }).lean()
    expect(fr).toMatchObject({ name: 'Harish Cash Point', tier: 'Franchise', state: 'Madhya Pradesh', city: 'Indore', status: 'Active', kyc: 'Verified', partnerCode: 'PC-MP-1234', owner: 'Harish Kumar', contactMobile: '9826012345', agreementNo: 'AGR-2026-1', parent: { kind: 'Company' } })
    expect(fr!.statusHistory.at(-1)).toMatchObject({ from: 'Pending Approval', to: 'Active' })
    // profile extras copied to the franchise (account number select: false on the franchise)
    const frFull = await Franchise.findOne({ frId: ok.body.frId }).select('+bank.accountNo').lean()
    expect(frFull).toMatchObject({ pan: 'ABCDE1234F', registeredAddress: '12 MG Road', pin: '452001', bank: { name: 'HDFC Bank', ifsc: 'HDFC0001234', accountNo: '50100012345678' } })
    expect(ok.body.steps.every((x: { done: boolean }) => x.done)).toBe(true)
    // a decided registration cannot be decided again
    expect((await api().post(`${P}/netreg/${id}/reject`).set(auth(sa)).send({ reason: 'Too late now' })).status).toBe(409)
    // audited
    expect(await AuditLog.countDocuments({ entity: 'NetworkRegistration', ref: id })).toBeGreaterThanOrEqual(5)
    expect(await AuditLog.countDocuments({ entity: 'Franchise', ref: ok.body.frId, action: 'Franchise created' })).toBe(1)
  })

  it('return needs a reason, the CRM corrects and resubmits; reject needs a reason', async () => {
    const c = await api().post(`${P}/netreg`).set(auth(ph)).send({ tier: 'Master', method: 'B', form: { ...FULL, companyName: 'Kulkarni Financial', state: 'Maharashtra', district: 'Pune' }, docs: DOCS })
    expect(c.status).toBe(201)
    const id = c.body.regId as string
    await api().post(`${P}/netreg/${id}/submit`).set(auth(ph)).expect(200)
    expect((await api().post(`${P}/netreg/${id}/return`).set(auth(admin)).send({ remark: 'no' })).status).toBe(400)
    const r = await api().post(`${P}/netreg/${id}/return`).set(auth(admin)).send({ remark: 'Fix the agreement date' })
    expect(r.body).toMatchObject({ stage: 'Returned', locked: false, returnedCount: 1, decision: { action: 'Returned', reason: 'Fix the agreement date' } })
    expect(r.body.frId).toBeUndefined()
    // correct & resubmit directly (Method B)
    await api().patch(`${P}/netreg/${id}`).set(auth(ph)).send({ form: { agreementDate: '2026-10-01' } }).expect(200)
    await api().post(`${P}/netreg/${id}/submit`).set(auth(ph)).expect(200)
    expect((await api().post(`${P}/netreg/${id}/reject`).set(auth(admin)).send({ reason: '' })).status).toBe(400)
    const rj = await api().post(`${P}/netreg/${id}/reject`).set(auth(admin)).send({ reason: 'Duplicate partner' })
    expect(rj.body).toMatchObject({ stage: 'Rejected', locked: true })
    expect(await Franchise.countDocuments({ name: 'Kulkarni Financial' })).toBe(0)
    const l = await api().get(`${P}/netreg?tab=rejected`).set(auth(admin))
    expect(l.body.items.map((x: { regId: string }) => x.regId)).toContain(id)
  })

  it('exports CSV with masked values (Export right)', async () => {
    const r = await api().get(`${P}/netreg/export.csv?tier=Franchise`).set(auth(admin))
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toMatch(/text\/csv/)
    expect(r.text).toContain('Registration,Code,Franchise ID')
    expect(r.text).not.toContain('ABCDE1234F')
    expect(r.text).not.toContain('50100012345678')
    expect((await api().get(`${P}/netreg/export.csv`).set(auth(ops))).status).toBe(403) // Franchise › View only
  })
})

describe('network registrations — Method A (activation link)', () => {
  it('basic info → single-use expiring link → honest send → KYC → verify → submit → approve', async () => {
    expect((await api().post(`${P}/netreg`).set(auth(admin)).send({ tier: 'Franchise', method: 'A', form: { contactName: 'Only name' } })).status).toBe(400)
    const c = await api().post(`${P}/netreg`).set(auth(admin)).send({ tier: 'Franchise', method: 'A', form: BASIC })
    expect(c.status).toBe(201)
    const id = c.body.regId as string
    expect(c.body.steps.map((s: { key: string }) => s.key)).toEqual(['basic', 'link', 'send', 'kyc', 'verify', 'submit', 'approval'])

    // send before generating → 409
    expect((await api().post(`${P}/netreg/${id}/activation/send`).set(auth(admin)).send({ channel: 'SMS' })).status).toBe(409)
    const g = await api().post(`${P}/netreg/${id}/activation`).set(auth(admin))
    expect(g.status).toBe(200)
    expect(g.body.link).toMatch(/\/activate\/[A-Za-z0-9_-]{20,}$/)
    expect(g.body.registration).toMatchObject({ stage: 'Link Generated', activation: { active: true } })
    expect(JSON.stringify(g.body.registration)).not.toContain(tokenOf(g.body.link))
    const stored = await NetworkRegistration.findOne({ regId: id }).lean()
    expect(stored!.activation!.token).toBeUndefined() // select: false

    // console providers (dev / test) → reported as NOT sent, stage unchanged
    const dev = await api().post(`${P}/netreg/${id}/activation/send`).set(auth(admin)).send({ channel: 'SMS' })
    expect(dev.status).toBe(200)
    expect(dev.body.delivery).toMatchObject({ sent: false, provider: 'console' })
    expect(dev.body.delivery.message).toMatch(/no SMS provider/i)
    expect(dev.body.registration.stage).toBe('Link Generated')
    expect(dev.body.registration.sentVia).toEqual([])

    // a real provider: sent
    const outbox: { to: string; text: string }[] = []
    setProviders({ email: { name: 'test-mail', send: async (m: { to: string[]; text: string }) => (outbox.push({ to: m.to[0]!, text: m.text }), { ok: true, providerId: 'm-1' }) } as never })
    const sent = await api().post(`${P}/netreg/${id}/activation/send`).set(auth(admin)).send({ channel: 'Email' })
    expect(sent.body.delivery).toMatchObject({ sent: true, provider: 'test-mail', channel: 'Email' })
    expect(sent.body.registration).toMatchObject({ stage: 'Link Sent', sentVia: ['Email'] })
    expect(outbox[0]!.to).toBe('harish.kumar@example.in')
    expect(outbox[0]!.text).toContain(g.body.link)
    // a failing provider: not sent, error surfaced
    setProviders({ sms: { name: 'test-sms', send: async () => ({ ok: false, error: 'DLT template missing' }) } as never })
    const fail = await api().post(`${P}/netreg/${id}/activation/send`).set(auth(admin)).send({ channel: 'SMS' })
    expect(fail.body.delivery).toMatchObject({ sent: false })
    expect(fail.body.delivery.message).toContain('DLT template missing')

    // public link: peek + single-use redeem
    const token = tokenOf(g.body.link)
    const peek = await api().get(`${P}/netreg/activation/${token}`)
    expect(peek.status).toBe(200)
    expect(peek.body).toMatchObject({ regId: id, valid: true, used: false })
    expect(peek.body).not.toHaveProperty('mobile')
    expect((await api().post(`${P}/netreg/activation/${token}/redeem`)).status).toBe(200)
    expect((await api().post(`${P}/netreg/activation/${token}/redeem`)).status).toBe(410)
    expect((await api().get(`${P}/netreg/activation/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`)).status).toBe(404)

    // regenerate → old link dead
    const g2 = await api().post(`${P}/netreg/${id}/activation`).set(auth(admin))
    expect((await api().get(`${P}/netreg/activation/${token}`)).status).toBe(404)
    // expired link
    await NetworkRegistration.updateOne({ regId: id }, { $set: { 'activation.expiresAt': new Date(Date.now() - 1000) } })
    expect((await api().post(`${P}/netreg/activation/${tokenOf(g2.body.link)}/redeem`)).status).toBe(410)
    expect((await api().post(`${P}/netreg/${id}/activation/send`).set(auth(admin)).send({ channel: 'Email' })).body.error.code).toBe('ACTIVATION_EXPIRED')

    // KYC → verify → submit
    expect((await api().post(`${P}/netreg/${id}/verify-docs`).set(auth(admin))).status).toBe(409)
    expect((await api().post(`${P}/netreg/${id}/kyc`).set(auth(admin)).send({ docs: { PAN: { name: 'pan.pdf', size: 10 } } })).status).toBe(400)
    const k = await api().post(`${P}/netreg/${id}/kyc`).set(auth(admin)).send({ docs: DOCS })
    expect(k.body).toMatchObject({ stage: 'KYC Uploaded', kycFromApp: true })
    expect((await api().post(`${P}/netreg/${id}/submit`).set(auth(admin))).body.error.code).toBe('DOCS_NOT_VERIFIED')
    expect((await api().post(`${P}/netreg/${id}/verify-docs`).set(auth(admin))).body.stage).toBe('Documents Verified')
    await api().post(`${P}/netreg/${id}/submit`).set(auth(admin)).expect(200)

    // return → reopen required for Method A → KYC verified again
    await api().post(`${P}/netreg/${id}/return`).set(auth(sa)).send({ remark: 'PAN image unreadable' }).expect(200)
    expect((await api().post(`${P}/netreg/${id}/submit`).set(auth(admin))).body.error.code).toBe('REOPEN_REQUIRED')
    const ro = await api().post(`${P}/netreg/${id}/reopen`).set(auth(admin))
    expect(ro.body).toMatchObject({ stage: 'KYC Uploaded', docsVerified: false })
    await api().post(`${P}/netreg/${id}/verify-docs`).set(auth(admin)).expect(200)
    await api().post(`${P}/netreg/${id}/submit`).set(auth(admin)).expect(200)
    const ok = await api().post(`${P}/netreg/${id}/approve`).set(auth(sa)).send({})
    expect(ok.status).toBe(200)
    expect(ok.body.frId).toBeTruthy()
    expect(ok.body.log.map((l: { text: string }) => l.text).join('\n')).toMatch(/Activation link NOT sent via SMS/)
  })

  it('validates the parent against the tier and rejects a missing parent at submit', async () => {
    const c = await api().post(`${P}/netreg`).set(auth(admin)).send({ tier: 'Franchise', method: 'B', form: { ...FULL, parentKind: 'MF', parentId: 'FR-XX-00000' }, docs: DOCS })
    const r = await api().post(`${P}/netreg/${c.body.regId}/submit`).set(auth(admin))
    expect(r.status).toBe(400)
    expect(r.body.error.code).toBe('INVALID_PARENT')
    const mf = await Franchise.findOne({ tier: 'Master', status: 'Active' }).lean()
    await api().patch(`${P}/netreg/${c.body.regId}`).set(auth(admin)).send({ form: { parentId: mf!.frId } }).expect(200)
    await api().post(`${P}/netreg/${c.body.regId}/submit`).set(auth(admin)).expect(200)
    const ok = await api().post(`${P}/netreg/${c.body.regId}/approve`).set(auth(sa)).send({})
    expect((await Franchise.findOne({ frId: ok.body.frId }).lean())!.parent).toMatchObject({ kind: 'MF', id: mf!.frId })
  })
})
