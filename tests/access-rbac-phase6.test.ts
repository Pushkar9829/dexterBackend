// RBAC phase 6 — chain-aware UI data, 202 sign-off handling, chain notifications, parity in every flag mode.
//  - GET /access/me `chains`: legacy = today's rule (route guard, data scope, ceiling); new = the Super Admin's chain
//    (defaults → same answer as legacy for every seeded user; a chain-only role holder sees the step)
//  - 202 body: "Your approval is recorded — waiting for …" + who signs next; GET /access/chains/:key/signoffs/:refId
//    lists the collected sign-offs (staff only) and is empty once the last signer ran the transition
//  - a due step e-mails through the workflow mail path (template ACCESS_CHAIN_STEP_DUE, insert-only) + in-app
//  - parity in each flag mode: allowed() (flag-aware) === the legacy rule for every seeded user × catalogue key ×
//    action; shadow logs no mismatch with the default grants
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CATALOG, type AccessAction } from '../src/modules/access/catalog.js'
import { CHAIN_DEFS, defaultSteps } from '../src/modules/access/chainCatalog.js'
import { chainsOf, ensureChains, invalidateChainCache } from '../src/modules/access/chains.js'
import { invalidateAccessCache } from '../src/modules/access/engine.js'
import { allowed } from '../src/modules/access/enforce.js'
import { legacyCan } from '../src/modules/access/legacy.js'
import { AccessSettings, AccessShadowLog } from '../src/modules/access/model.js'
import { User } from '../src/modules/users/model.js'
import { EmailLog, EmailTemplate, Notification } from '../src/modules/workflow/model.js'
import { CHAIN_STEP_DUE_CODE } from '../src/modules/workflow/templates.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { daysAgo, loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

const MODES = ['legacy', 'shadow', 'new'] as const
async function setEngine(engine: (typeof MODES)[number]) {
  await AccessSettings.updateOne({ _id: 'default' }, { $set: { engine } }, { upsert: true })
  invalidateAccessCache()
  invalidateChainCache()
}

let t: Tokens
let sa: string
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
  sa = (await login(EMAIL.superAdmin)).token
})
afterAll(async () => {
  await setEngine('legacy')
})

async function pendingApprovalCbr(amountPaise: number, day: number) {
  const file = await uploadPdf(t.crm, 'p6-slip.pdf')
  const d = await api().post(`${P}/cbr/records`).set(auth(t.crm)).send({ atmId: s.ffm, date: daysAgo(day), amountPaise, fileIds: [file] })
  expect(d.status, JSON.stringify(d.body)).toBe(201)
  const id = d.body.recordId as string
  const fa = await api().post(`${P}/cbr/records/${id}/submit-for-approval`).set(auth(t.crm)).send({ remark: 'phase 6' })
  expect(fa.status, JSON.stringify(fa.body)).toBe(200)
  return id
}

describe('GET /access/me chains', () => {
  it('lists every chain and transition; legacy = today\'s rule (Admin approves CBR, franchise and MIS do not)', async () => {
    const me = await api().get(`${P}/access/me`).set(auth(t.admin))
    expect(me.status).toBe(200)
    expect(Object.keys(me.body.chains).sort()).toEqual(CHAIN_DEFS.map((d) => d.key).sort())
    for (const d of CHAIN_DEFS) expect(Object.keys(me.body.chains[d.key]).sort()).toEqual(d.bindings.map((b) => b.step).sort())
    expect(me.body.chains['ops.cbr.record'].Approve).toBe(true)
    const fr = await api().get(`${P}/access/me`).set(auth(t.fr))
    for (const d of CHAIN_DEFS) expect(Object.values(fr.body.chains[d.key]).some(Boolean), d.key).toBe(false)
    const mis = await api().get(`${P}/access/me`).set(auth(t.mis))
    expect(mis.body.chains['ops.cbr.record'].Approve).toBe(false)
    const root = await api().get(`${P}/access/me`).set(auth(sa))
    // the Super Admin passes every chain — except the Finance approval chain / PVC policy stages, which (as today) need
    // the role in the stored list: Finance verification = Finance Team, PVC verify = Legal Team (approval-chains.md §6)
    for (const d of CHAIN_DEFS.filter((x) => !x.legacyRoles)) expect(Object.values(root.body.chains[d.key]).every(Boolean), d.key).toBe(true)
    expect(root.body.chains['finance.approval.clf']).toEqual({ Verify: false, Approve: true })
    expect(root.body.chains['legal.pvc.policy']).toEqual({ Verify: false, Approve: true, Override: true })
  })

  it('with the default chains every seeded user gets the same answer in legacy, shadow and new mode', async () => {
    const users = await User.find({ status: 'Active' }, { userId: 1, role: 1, employeeId: 1, franchiseId: 1 }).lean()
    const per: Record<string, string> = {}
    const diff: string[] = []
    for (const mode of MODES) {
      await setEngine(mode)
      for (const u of users) {
        const got = JSON.stringify(await chainsOf({ userId: u.userId, role: u.role, employeeId: u.employeeId, franchiseId: u.franchiseId }))
        if (mode === 'legacy') per[u.userId] = got
        else if (per[u.userId] !== got) diff.push(`${mode} ${u.userId} (${u.role})`)
      }
    }
    await setEngine('legacy')
    expect(users.length).toBeGreaterThan(8)
    expect(diff).toEqual([])
  })
})

describe('chain-only approver, 202 sign-off, sign-offs list, notification e-mail', () => {
  const LAKH5 = 5_00_000_00
  let financeUserId: string
  it('Super Admin puts a custom role on CBR approval + a second sign-off with notify', async () => {
    financeUserId = (await User.findOne({ email: EMAIL.finance }).lean())!.userId
    const role = await api().post(`${P}/access/roles`).set(auth(sa)).send({ name: 'P6 Approver', reason: 'phase 6 test' })
    expect(role.status, JSON.stringify(role.body)).toBe(201)
    expect((await api().put(`${P}/access/users/${financeUserId}/roles`).set(auth(sa)).send({ roles: ['custom:p6-approver'], reason: 'phase 6 test' })).status).toBe(200)
    const def = CHAIN_DEFS.find((d) => d.key === 'ops.cbr.record')!
    const steps = defaultSteps(def).flatMap((x): Record<string, unknown>[] =>
      x.step === 'Approve'
        ? [
            { ...x, label: 'P6 first approval', roleKeys: ['custom:p6-approver'], alternatively: [] },
            { ...x, id: undefined, label: 'Admin second approval', roleKeys: ['Admin'], alternatively: [], minAmountPaise: LAKH5, notify: { roles: ['Admin'], levels: [] } },
          ]
        : [x],
    )
    const put = await api().put(`${P}/access/chains/ops.cbr.record`).set(auth(sa)).send({ steps, reason: 'phase 6 test' })
    expect(put.status, JSON.stringify(put.body)).toBe(200)

    // legacy: the finance user (no CBR Approve grant) does not see the button; new: the chain role shows it
    expect((await api().get(`${P}/access/me`).set(auth(t.finance))).body.chains['ops.cbr.record'].Approve).toBe(false)
    await setEngine('new')
    expect((await api().get(`${P}/access/me`).set(auth(t.finance))).body.chains['ops.cbr.record'].Approve).toBe(true)
    // Admin is the second approver (a step of Approve) → still true; MIS → false
    expect((await api().get(`${P}/access/me`).set(auth(t.admin))).body.chains['ops.cbr.record'].Approve).toBe(true)
    expect((await api().get(`${P}/access/me`).set(auth(t.mis))).body.chains['ops.cbr.record'].Approve).toBe(false)
  })

  it('202 says who signs next; sign-offs are listed (staff only), e-mailed via the template, cleared by the last signer', async () => {
    await EmailTemplate.deleteOne({ code: CHAIN_STEP_DUE_CODE })
    const id = await pendingApprovalCbr(LAKH5 + 1, 30)
    expect((await api().get(`${P}/access/chains/ops.cbr.record/signoffs/${id}`).set(auth(t.admin))).body.items).toEqual([])

    const s1 = await api().post(`${P}/cbr/records/${id}/approve`).set(auth(t.finance)).send({})
    expect(s1.status, JSON.stringify(s1.body)).toBe(202)
    expect(s1.body).toMatchObject({ pendingApproval: true, refId: id, next: 'Admin second approval', nextWho: ['Admin'], remaining: 1 })
    expect(s1.body.message).toBe('Your approval is recorded — waiting for "Admin second approval" (Admin).')

    const so = await api().get(`${P}/access/chains/ops.cbr.record/signoffs/${id}`).set(auth(t.admin))
    expect(so.status).toBe(200)
    expect(so.body.items).toHaveLength(1)
    expect(so.body.items[0]).toMatchObject({ binding: 'Approve', waitingFor: { label: 'Admin second approval', who: ['Admin'] } })
    expect(so.body.items[0].signed.map((g: { label: string }) => g.label)).toEqual(['P6 first approval'])
    // per requesting user: the Admin has not signed and may sign next (Approve button stays)
    expect(so.body.items[0]).toMatchObject({ mySigned: false, canSignNext: true })
    // the finance user signed the first step and is not on the Admin step → button hidden
    const mine = await api().get(`${P}/access/chains/ops.cbr.record/signoffs/${id}`).set(auth(t.finance))
    expect(mine.status, JSON.stringify(mine.body)).toBe(200)
    expect(mine.body.items[0]).toMatchObject({ mySigned: true, canSignNext: false })
    // Super Admin: not signed, eligible for every step
    expect((await api().get(`${P}/access/chains/ops.cbr.record/signoffs/${id}`).set(auth(sa))).body.items[0]).toMatchObject({ mySigned: false, canSignNext: true })
    expect((await api().get(`${P}/access/chains/ops.cbr.record/signoffs/${id}`).set(auth(t.fr))).status).toBe(403)
    expect((await api().get(`${P}/access/chains/nope/signoffs/${id}`).set(auth(t.admin))).status).toBe(404)

    // e-mail through the workflow path (template re-inserted on use), plus in-app for the Admin
    const tpl = await EmailTemplate.findOne({ code: CHAIN_STEP_DUE_CODE }).lean()
    expect(tpl?.status).toBe('Active')
    const mail = await EmailLog.findOne({ templateCode: CHAIN_STEP_DUE_CODE, refId: id }).lean()
    expect(mail, 'chain e-mail logged').toBeTruthy()
    expect(mail!.to).toContain(EMAIL.admin)
    expect(mail!.subject).toContain('Admin second approval')
    expect(await Notification.countDocuments({ refId: id, to: EMAIL.admin })).toBeGreaterThan(0)

    const s2 = await api().post(`${P}/cbr/records/${id}/approve`).set(auth(t.admin)).send({})
    expect(s2.status, JSON.stringify(s2.body)).toBe(200)
    expect(s2.body.status).toBe('Approved')
    expect((await api().get(`${P}/access/chains/ops.cbr.record/signoffs/${id}`).set(auth(t.admin))).body.items).toEqual([])
  })

  it('the template default is insert-only (an edited copy is kept by ensureChains)', async () => {
    await EmailTemplate.updateOne({ code: CHAIN_STEP_DUE_CODE }, { $set: { subject: 'Edited by admin' } })
    await ensureChains()
    expect((await EmailTemplate.findOne({ code: CHAIN_STEP_DUE_CODE }).lean())!.subject).toBe('Edited by admin')
    await setEngine('legacy')
  })
})

describe('parity in every flag mode (allowed() vs the legacy rule)', () => {
  it('every seeded user × catalogue key × action answers like legacy in legacy, shadow and new; shadow logs nothing', async () => {
    // undo the phase-6 test role so the new engine runs on the default grants only
    const financeUserId = (await User.findOne({ email: EMAIL.finance }).lean())!.userId
    expect((await api().put(`${P}/access/users/${financeUserId}/roles`).set(auth(sa)).send({ roles: [], reason: 'phase 6 cleanup' })).status).toBe(200)
    const users = await User.find({ status: 'Active' }, { userId: 1, role: 1, employeeId: 1, franchiseId: 1 }).lean()
    const legacy = new Map<string, boolean>()
    for (const u of users) for (const m of CATALOG) for (const a of m.actions) legacy.set(`${u.userId}|${m.key}|${a}`, await legacyCan(u, m.key, a as AccessAction))
    for (const mode of MODES) {
      await setEngine(mode)
      await AccessShadowLog.deleteMany({})
      const bad: string[] = []
      for (const u of users)
        for (const m of CATALOG)
          for (const a of m.actions) {
            const got = await allowed({ userId: u.userId, role: u.role, employeeId: u.employeeId, franchiseId: u.franchiseId }, m.key, a as AccessAction, 'phase6 parity')
            if (got !== legacy.get(`${u.userId}|${m.key}|${a}`)) bad.push(`${mode} ${u.userId} (${u.role}) ${m.key} · ${a}: ${got}`)
          }
      expect(bad.slice(0, 20), `${mode}: ${bad.length} mismatches`).toEqual([])
      if (mode === 'shadow') expect(await AccessShadowLog.countDocuments({ source: 'phase6 parity' })).toBe(0)
    }
    await setEngine('legacy')
    expect(legacy.size).toBeGreaterThan(1000)
  })
})
