import { beforeAll, describe, expect, it } from 'vitest'
import { EmailLog } from '../src/modules/workflow/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { ACK, FR, daysAgo, loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

describe('ALF (Additional Loading Fund)', () => {
  let id = ''
  let clId = ''
  it('franchise requests ALF on its Self Funding site only', async () => {
    const bad = await api().post(`${P}/my/alf/records`).set(auth(t.fr)).send({ atmId: s.ffm, requestDate: daysAgo(3), requestedAmountPaise: 20_000_000, purpose: 'Salary-day demand' })
    expect(bad.status).toBe(400)
    expect(bad.body.error.message).toMatch(/Self Funding/)
    const r = await api().post(`${P}/my/alf/records`).set(auth(t.fr)).send({ atmId: s.sf, requestDate: daysAgo(3), requestedAmountPaise: 20_000_000, purpose: 'Salary-day demand', submit: true })
    expect(r.status).toBe(201)
    id = r.body.alfId
    expect(r.body).toMatchObject({ status: 'Submitted', frId: FR, channel: 'Franchise App' })
    // staff may raise on behalf (CRM / Admin) only with a reason; roles without ALF Request/Verify/Approve cannot
    expect((await api().post(`${P}/alf/records`).set(auth(t.crm)).send({ atmId: s.sf, requestDate: daysAgo(3), requestedAmountPaise: 1_000_000, purpose: 'Other' })).body.error.code).toBe('ON_BEHALF_REASON_REQUIRED')
    expect((await api().post(`${P}/alf/records`).set(auth(t.ops)).send({ atmId: s.sf, requestDate: daysAgo(3), requestedAmountPaise: 1_000_000, purpose: 'Other', onBehalfReason: 'Franchise app down' })).status).toBe(403)
  })

  it('verify (CRM) → submit for email (once) → Admin approval with disbursement', async () => {
    expect((await api().post(`${P}/alf/records/${id}/submit-email`).set(auth(t.crm))).body.error.code).toBe('INVALID_STATE')
    const v = await api().post(`${P}/alf/records/${id}/verify`).set(auth(t.crm)).send({ remark: 'checked cassette level' })
    expect(v.body.status).toBe('Verified')
    const e = await api().post(`${P}/alf/records/${id}/submit-email`).set(auth(t.finance))
    expect(e.status).toBe(200)
    expect((await EmailLog.findOne({ emailId: e.body.emailRef }).lean())!.templateCode).toBe('ALF_VERIFY')
    expect((await api().post(`${P}/alf/records/${id}/submit-email`).set(auth(t.finance))).body.error.code).toBe('ALREADY_EMAILED')
    const over = await api().post(`${P}/alf/records/${id}/approve`).set(auth(t.admin)).send({ approvedAmountPaise: 30_000_000, disbursementDate: daysAgo(2), expectedRecoveryDate: daysAgo(-5) })
    expect(over.body.error.code).toBe('AMOUNT_EXCEEDS_REQUEST')
    expect((await api().post(`${P}/alf/records/${id}/approve`).set(auth(t.crm)).send({ approvedAmountPaise: 15_000_000, disbursementDate: daysAgo(2), expectedRecoveryDate: daysAgo(-5) })).status).toBe(403)
    const a = await api().post(`${P}/alf/records/${id}/approve`).set(auth(t.admin)).send({ approvedAmountPaise: 15_000_000, disbursementDate: daysAgo(2), disbursementRef: 'UTR123', expectedRecoveryDate: daysAgo(-5) })
    expect(a.status).toBe(200)
    expect(a.body).toMatchObject({ status: 'Approved', approvedAmountPaise: 15_000_000, disbursementRef: 'UTR123' })
  })

  it('maps Cash Loading records of the same ATM only', async () => {
    const fileId = await uploadPdf(t.fr)
    const cl = await api().post(`${P}/my/cash-loading/records`).set(auth(t.fr)).send({ atmId: s.sf, date: daysAgo(2), amountPaise: 15_000_000, fileIds: [fileId] })
    clId = cl.body.recordId
    await api().post(`${P}/my/cash-loading/records/${clId}/submit`).set(auth(t.fr)).send(ACK).expect(200)
    const other = await api().get(`${P}/cash-loading/records`).query({ status: 'Approved' }).set(auth(t.crm))
    const foreign = other.body.items.find((x: any) => x.atmId !== s.sf)
    expect((await api().post(`${P}/alf/records/${id}/cash-loading`).set(auth(t.crm)).send({ clIds: [foreign.recordId] })).body.error.code).toBe('CL_MISMATCH')
    const m = await api().post(`${P}/alf/records/${id}/cash-loading`).set(auth(t.crm)).send({ clIds: [clId] })
    expect(m.body.clRefs).toEqual([clId])
  })

  it('recovery / adjustment → outstanding → Recovered → Closed; KPIs', async () => {
    expect((await api().post(`${P}/alf/records/${id}/recoveries`).set(auth(t.crm)).send({ date: daysAgo(1), amountPaise: 99_000_000, mode: 'Recovery' })).body.error.code).toBe('EXCEEDS_OUTSTANDING')
    const p = await api().post(`${P}/alf/records/${id}/recoveries`).set(auth(t.crm)).send({ date: daysAgo(1), amountPaise: 5_000_000, mode: 'Adjustment', clRef: clId, remarks: 'Adjusted against loading' })
    expect(p.status).toBe(201)
    const one = await api().get(`${P}/alf/records/${id}`).set(auth(t.finance))
    expect(one.body).toMatchObject({ recoveredPaise: 5_000_000, outstandingPaise: 10_000_000 })
    const out = await api().get(`${P}/alf/outstanding`).set(auth(t.ops))
    expect(out.body.items.some((x: any) => x.alfId === id)).toBe(true)
    expect((await api().post(`${P}/alf/records/${id}/close`).set(auth(t.admin))).body.error.code).toBe('INVALID_STATE')
    const full = await api().post(`${P}/alf/records/${id}/recoveries`).set(auth(t.finance)).send({ date: daysAgo(0), amountPaise: 10_000_000, mode: 'Recovery' })
    expect(full.body.status).toBe('Recovered')
    const c = await api().post(`${P}/alf/records/${id}/close`).set(auth(t.admin))
    expect(c.body.status).toBe('Closed')
    const k = await api().get(`${P}/alf/kpis`).set(auth(t.finance))
    expect(k.body.total).toBeGreaterThanOrEqual(11)
    expect(k.body.recoveredPaise).toBeGreaterThanOrEqual(15_000_000)
    const mine = await api().get(`${P}/my/alf/records`).set(auth(t.fr))
    expect(mine.body.items.every((x: any) => x.frId === FR)).toBe(true)
    expect(mine.body.items.find((x: any) => x.alfId === id).status).toBe('Closed')
  })

  it('maker-checker on ALF: a requester cannot verify their own request', async () => {
    // grant the CRM user the Request right, raise a request, then try to verify it
    // RBAC phase 1 (intentional change): permission edits are Super Admin only (was Admin)
    const sa = (await login(EMAIL.superAdmin)).token
    const o = await api().post(`${P}/ops-permissions/overrides`).set(auth(sa)).send({ employeeId: 'EMP-010', module: 'ALF', action: 'Request', effect: 'Grant', reason: 'Raise on behalf' })
    expect(o.status).toBe(201)
    const r = await api().post(`${P}/alf/records`).set(auth(t.crm)).send({ atmId: s.otherSf, requestDate: daysAgo(1), requestedAmountPaise: 5_000_000, purpose: 'Other', submit: true, onBehalfReason: 'Franchise app unavailable' })
    expect(r.status).toBe(201)
    const v = await api().post(`${P}/alf/records/${r.body.alfId}/verify`).set(auth(t.crm)).send({})
    expect(v.body.error.code).toBe('MAKER_CHECKER')
  })
})

describe('Forecasting', () => {
  it('BM / FFM cash forecast: eligibility, revised-indent reason, duplicate, maker-checker approval', async () => {
    const base = { kind: 'FFM', date: daysAgo(0), atmId: s.ffm, morningBalancePaise: 50_000_000, dispensedPaise: 40_000_000, todaysIndentPaise: 0, requiredIndentPaise: 100_000_000 }
    expect((await api().post(`${P}/forecast/cash`).set(auth(t.ops)).send({ ...base, reason: 'x' })).status).toBe(403) // Ops: View only
    expect((await api().post(`${P}/forecast/cash`).set(auth(t.finance)).send({ ...base, atmId: s.sf, reason: 'x' })).body.error.code).toBe('NOT_ELIGIBLE')
    expect((await api().post(`${P}/forecast/cash`).set(auth(t.finance)).send(base)).body.error.code).toBe('REASON_REQUIRED')
    const c = await api().post(`${P}/forecast/cash`).set(auth(t.finance)).send({ ...base, reason: 'Weekend demand' })
    expect(c.status).toBe(201)
    expect(c.body).toMatchObject({ status: 'Draft', kind: 'FFM', requiredIndentPaise: 100_000_000 })
    expect((await api().post(`${P}/forecast/cash`).set(auth(t.finance)).send({ ...base, reason: 'again' })).body.error.code).toBe('DUPLICATE_FORECAST')
    const sub = await api().post(`${P}/forecast/cash/submit`).set(auth(t.finance)).send({ ids: [c.body.forecastId] })
    expect(sub.body.updated).toEqual([c.body.forecastId])
    expect((await api().patch(`${P}/forecast/cash/${c.body.forecastId}`).set(auth(t.finance)).send({ requiredIndentPaise: 1 })).body.error.code).toBe('NOT_EDITABLE')
    const ap = await api().post(`${P}/forecast/cash/approve`).set(auth(t.admin)).send({ ids: [c.body.forecastId] })
    expect(ap.body.updated).toEqual([c.body.forecastId])
    const list = await api().get(`${P}/forecast/cash`).query({ kind: 'FFM', date: daysAgo(0) }).set(auth(t.crm))
    expect(list.body.kpi.requiredIndentPaise).toBe(100_000_000)
    const bm = await api().get(`${P}/forecast/cash`).query({ kind: 'BM' }).set(auth(t.crm))
    expect(bm.body.items.length).toBeGreaterThan(0)
    const sug = await api().get(`${P}/forecast/cash/suggest`).query({ kind: 'FFM', atmId: s.ffm, date: daysAgo(0) }).set(auth(t.finance))
    expect(sug.status).toBe(200)
    expect(sug.body.suggestedRequiredIndentPaise % 1_000_000).toBe(0)
  })

  it('maker cannot approve own forecast', async () => {
    const r = await api().post(`${P}/forecast/cash`).set(auth(t.admin)).send({ kind: 'BM', date: daysAgo(0), atmId: s.bm, morningBalancePaise: 1, dispensedPaise: 1, todaysIndentPaise: 5_000_000, requiredIndentPaise: 5_000_000 })
    expect(r.status).toBe(201)
    await api().post(`${P}/forecast/cash/submit`).set(auth(t.admin)).send({ ids: [r.body.forecastId] }).expect(200)
    const ap = await api().post(`${P}/forecast/cash/approve`).set(auth(t.admin)).send({ ids: [r.body.forecastId] })
    expect(ap.body.updated).toEqual([])
    expect(ap.body.skipped[0].reason).toMatch(/Maker-checker/)
  })

  it('ALF forecast: period limits, overlap, approve, reverse', async () => {
    const start = daysAgo(-30)
    const bad = await api().post(`${P}/forecast/alf`).set(auth(t.finance)).send({ atmId: s.sf, type: 'Weekly', start, reversal: daysAgo(-40), amountPaise: 1_000_000, purpose: 'Weekly ALF' })
    expect(bad.body.error.code).toBe('PERIOD_TOO_LONG')
    const a = await api().post(`${P}/forecast/alf`).set(auth(t.finance)).send({ atmId: s.sf, type: 'Weekly', start, reversal: daysAgo(-35), amountPaise: 1_000_000, purpose: 'Weekly ALF' })
    expect(a.status).toBe(201)
    const clash = await api().post(`${P}/forecast/alf`).set(auth(t.finance)).send({ atmId: s.sf, type: 'Monthly', start: daysAgo(-33), reversal: daysAgo(-50), amountPaise: 1_000_000, purpose: 'Monthly ALF' })
    expect(clash.body.error.code).toBe('ALF_OVERLAP')
    await api().post(`${P}/forecast/alf/submit`).set(auth(t.finance)).send({ ids: [a.body.alfFcId] }).expect(200)
    expect((await api().post(`${P}/forecast/alf/approve`).set(auth(t.admin)).send({ ids: [a.body.alfFcId] })).body.updated).toEqual([a.body.alfFcId])
    expect((await api().post(`${P}/forecast/alf/reverse`).set(auth(t.admin)).send({ ids: [a.body.alfFcId] })).body.updated).toEqual([a.body.alfFcId])
    const mine = await api().get(`${P}/my/forecast/alf`).set(auth(t.fr))
    expect(mine.body.items.every((x: any) => x.frId === FR)).toBe(true)
    expect(mine.body.items.some((x: any) => x.alfFcId === a.body.alfFcId && x.status === 'Reversed')).toBe(true)
  })
})
