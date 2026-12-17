import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { PayoutAlertReview } from '../src/modules/payout/alerts/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb({ withNetwork: false })

let finance: string, sub: string, fr: string, admin: string, mis: string
beforeAll(async () => {
  ;[finance, sub, fr, admin, mis] = (await Promise.all([EMAIL.finance, EMAIL.subAdmin, EMAIL.franchisee, EMAIL.admin, EMAIL.mis].map(async (e) => (await login(e)).token))) as [string, string, string, string, string]
})

const ALERT = { alertId: 'Negative net|2026-10|DX-MH-01482', type: 'Negative net', month: '2026-10', ref: 'DX-MH-01482' }

describe('payout analytics alert reviews (/payout/alert-reviews)', () => {
  it('Finance Approve / Edit reviews; stored with reviewer, note and time; audited', async () => {
    const r = await api().post(`${P}/payout/alert-reviews`).set(auth(finance)).send({ ...ALERT, status: 'Acknowledged', note: 'Checked with ops' })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(r.body).toMatchObject({ alertId: ALERT.alertId, status: 'Acknowledged', note: 'Checked with ops', reviewer: { name: 'Priya Nair' } })
    expect(r.body.at).toBeTruthy()
    expect(await PayoutAlertReview.countDocuments()).toBe(1)
    expect(await AuditLog.countDocuments({ entity: 'PayoutAlertReview', ref: ALERT.alertId, action: 'Payout alert acknowledged' })).toBe(1)
    // the payout audit view (entity /^Payout/) shows it
    const pa = await api().get(`${P}/payout/audit`).set(auth(finance)).query({ ref: ALERT.alertId })
    expect(pa.body.items.length).toBe(1)
  })

  it('one decision per alert; dismissing needs a reason', async () => {
    const again = await api().post(`${P}/payout/alert-reviews`).set(auth(admin)).send({ ...ALERT, status: 'Dismissed', note: 'Duplicate' })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('ALREADY_REVIEWED')
    const noReason = await api().post(`${P}/payout/alert-reviews`).set(auth(finance)).send({ ...ALERT, alertId: 'No plan|2026-10|DX-GJ-02187', status: 'Dismissed' })
    expect(noReason.status).toBe(400)
    const ok = await api().post(`${P}/payout/alert-reviews`).set(auth(admin)).send({ ...ALERT, alertId: 'No plan|2026-10|DX-GJ-02187', status: 'Dismissed', note: 'Plan mapped late; resolved' })
    expect(ok.status).toBe(201)
  })

  it('Finance View reads; reviewing needs Finance Approve or Edit; franchisee blocked', async () => {
    const list = await api().get(`${P}/payout/alert-reviews`).set(auth(sub))
    expect(list.status).toBe(200)
    expect(list.body.items.map((x: { alertId: string }) => x.alertId).sort()).toEqual(['Negative net|2026-10|DX-MH-01482', 'No plan|2026-10|DX-GJ-02187'])
    expect((await api().get(`${P}/payout/alert-reviews`).set(auth(sub)).query({ month: '2026-09' })).body.items).toHaveLength(0)
    // Client UAT 07.12 (commit 7b7e8f5, rbac/defaults.ts): Sub-Admin's default Finance rights now include Create / Edit,
    // so the Sub-Admin may review. MIS Team (Finance View / Create / Export, no Edit / Approve) may not.
    const subOk = await api().post(`${P}/payout/alert-reviews`).set(auth(sub)).send({ ...ALERT, alertId: 'x|y|z', status: 'Acknowledged' })
    expect(subOk.status, JSON.stringify(subOk.body)).toBe(201)
    const denied = await api().post(`${P}/payout/alert-reviews`).set(auth(mis)).send({ ...ALERT, alertId: 'x|y|w', status: 'Acknowledged' })
    expect(denied.status).toBe(403)
    expect((await api().get(`${P}/payout/alert-reviews`).set(auth(fr))).status).toBe(403)
  })
})
