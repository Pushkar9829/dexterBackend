// RBAC phase 5 — configurable approval chains (maker / checker / approver) per module.
//  - defaults = today's behaviour: for every chain, every step and every seeded user, the chain's answer in 'new'
//    mode equals today's legacy rule (route guard + data scope + ceiling)
//  - legacy mode: the chain is not consulted; a Super Admin edit changes nothing until the engine is 'new'
//  - Super Admin edits a chain (CBR approval by a custom "Finance Executive" role + a second approver above ₹5 lakh):
//    effective in new mode only, maker-checker still enforced, shadow logs the disagreement
//  - validation, Super-Admin-only edits, versions + rollback
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CHAIN_DEFS, defaultSteps } from '../src/modules/access/chainCatalog.js'
import { assertChainStep, chainStep, defaultStepsOf, invalidateChainCache, legacyRoleLists, stepEligible } from '../src/modules/access/chains.js'
import { invalidateAccessCache } from '../src/modules/access/engine.js'
import { ownFranchiseOnly } from '../src/modules/access/enforce.js'
import { legacyCan } from '../src/modules/access/legacy.js'
import type { AccessAction } from '../src/modules/access/catalog.js'
import { AccessChain, AccessSettings, AccessShadowLog, AccessVersion } from '../src/modules/access/model.js'
import { User } from '../src/modules/users/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { daysAgo, loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

async function setEngine(engine: 'legacy' | 'shadow' | 'new') {
  await AccessSettings.updateOne({ _id: 'default' }, { $set: { engine } }, { upsert: true })
  invalidateAccessCache()
  invalidateChainCache()
}

let t: Tokens
let sa: string
let s: Awaited<ReturnType<typeof prepareSites>>
let financeUserId: string
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
  sa = (await login(EMAIL.superAdmin)).token
  // (a second login would end the first session: user ids come from the users collection)
  financeUserId = (await User.findOne({ email: EMAIL.finance }).lean())!.userId
})
afterAll(async () => {
  await setEngine('legacy')
})

describe('chain registry + defaults', () => {
  it('every wired chain is seeded insert-only with the default steps', async () => {
    const docs = await AccessChain.find().lean()
    // the Finance approval chain / PVC policy chains are not seeded: they follow their own stores (approval-chains.md §6)
    const seeded = CHAIN_DEFS.filter((d) => !d.legacyRoles)
    expect(docs.map((d) => d.key).sort()).toEqual(seeded.map((d) => d.key).sort())
    for (const d of seeded) expect(docs.find((x) => x.key === d.key)!.steps).toEqual(defaultSteps(d))
    const r = await api().get(`${P}/access/chains`).set(auth(t.admin))
    expect(r.status).toBe(200)
    expect(r.body.items.length).toBe(CHAIN_DEFS.length)
    expect(r.body.items.find((i: { key: string }) => i.key === 'ops.cbr.record').steps.map((x: { step: string }) => x.step)).toEqual(['Submit', 'Verify', 'Approve'])
  })

  it('defaults parity: chain answer in new mode = today\'s rule, every seeded user × chain × step', async () => {
    const users = await User.find({ status: 'Active' }, { userId: 1, role: 1, employeeId: 1, franchiseId: 1 }).lean()
    expect(users.length).toBeGreaterThan(8)
    await setEngine('new')
    const mismatches: string[] = []
    let n = 0
    for (const def of CHAIN_DEFS) {
      const lists = await legacyRoleLists(def)
      for (const step of await defaultStepsOf(def)) {
        const bind = def.bindings.find((b) => b.step === step.step)!
        for (const u of users) {
          const who = { userId: u.userId, role: u.role, employeeId: u.employeeId, franchiseId: u.franchiseId }
          let legacy = !!lists?.[step.step]?.includes(u.role) // Finance approval chain / PVC policy: the stored role list
          for (const a of bind.alternatively) if (await legacyCan(u, a.key, a.action as AccessAction)) legacy = true
          if (legacy && bind.ceiling) legacy = await legacyCan(u, 'identity.baseline-actions', bind.ceiling as AccessAction)
          if (def.staffOnly && u.role === 'Franchisee') legacy = false
          if (def.key === 'ops.complaints.crm-check' && u.role === 'Engineer') legacy = false
          const engine = await stepEligible({ ...who, ownFranchiseOnly: await ownFranchiseOnly(who) }, def, step)
          n++
          if (engine !== legacy) mismatches.push(`${def.key}/${step.step} ${u.userId} (${u.role}): legacy ${legacy} engine ${engine}`)
        }
      }
    }
    await setEngine('legacy')
    expect(n).toBeGreaterThan(300)
    expect(mismatches).toEqual([])
  })

  it('legacy mode runs only the legacy check; new mode does not call it', async () => {
    let calls = 0
    const legacy = async () => {
      calls++
    }
    const who = { userId: 'USR-X', role: 'MIS Team' }
    await assertChainStep(who, 'ops.cbr.record', 'Approve', legacy)
    expect(calls).toBe(1)
    await setEngine('new')
    await expect(assertChainStep(who, 'ops.cbr.record', 'Approve', legacy)).rejects.toMatchObject({ code: 'CHAIN_STEP_FORBIDDEN' })
    expect(calls).toBe(1)
    await setEngine('legacy')
  })
})

async function pendingApprovalCbr(amountPaise: number, day: number) {
  const file = await uploadPdf(t.crm, 'chain-slip.pdf')
  const d = await api().post(`${P}/cbr/records`).set(auth(t.crm)).send({ atmId: s.ffm, date: daysAgo(day), amountPaise, fileIds: [file] })
  expect(d.status, JSON.stringify(d.body)).toBe(201)
  const id = d.body.recordId as string
  const fa = await api().post(`${P}/cbr/records/${id}/submit-for-approval`).set(auth(t.crm)).send({ remark: 'chain test' })
  expect(fa.status, JSON.stringify(fa.body)).toBe(200)
  expect(fa.body.status).toBe('Pending Approval')
  return id
}

describe('Super Admin edits a chain (CBR approval)', () => {
  const LAKH5 = 5_00_000_00 // ₹5,00,000 in paise
  let version0: number

  it('only the Super Admin can edit; validation guards the workflow shape', async () => {
    const steps = defaultSteps(CHAIN_DEFS.find((d) => d.key === 'ops.cbr.record')!)
    expect((await api().put(`${P}/access/chains/ops.cbr.record`).set(auth(t.admin)).send({ steps, reason: 'admin try' })).status).toBe(403)
    // threshold on the first approval step / on a chain without amount / extra sign-off on a single-sign binding / bad order
    const bad1 = await api().put(`${P}/access/chains/ops.cbr.record`).set(auth(sa)).send({ steps: steps.map((x) => (x.step === 'Approve' ? { ...x, minAmountPaise: 100 } : x)), reason: 'bad' })
    expect(bad1.body.error.code).toBe('CHAIN_THRESHOLD_FIRST')
    const pen = defaultSteps(CHAIN_DEFS.find((d) => d.key === 'ops.penalty.decision')!)
    expect((await api().put(`${P}/access/chains/ops.penalty.decision`).set(auth(sa)).send({ steps: [...pen, { ...pen[0]!, id: undefined, label: 'Second' }], reason: 'bad' })).body.error.code).toBe('CHAIN_SINGLE_SIGN')
    expect((await api().put(`${P}/access/chains/ops.cbr.record`).set(auth(sa)).send({ steps: [...steps].reverse(), reason: 'bad' })).body.error.code).toBe('CHAIN_ORDER')
    expect((await api().put(`${P}/access/chains/ops.cbr.record`).set(auth(sa)).send({ steps: steps.filter((x) => x.step !== 'Verify'), reason: 'bad' })).body.error.code).toBe('CHAIN_STEP_MISSING')
    // the built-in maker-checker cannot be switched off
    const off = await api().post(`${P}/access/chains/ops.cbr.record/preview`).set(auth(sa)).send({ steps: steps.map((x) => ({ ...x, minDistinctFromPrevious: false })) })
    expect(off.status).toBe(200)
  })

  it('custom "Finance Executive" approves CBR; a second approver above ₹5 lakh — new mode only', async () => {
    version0 = (await AccessVersion.findOne().sort({ version: -1 }).lean())!.version
    // custom role, given to the Finance Team user
    const role = await api().post(`${P}/access/roles`).set(auth(sa)).send({ name: 'Finance Executive', reason: 'phase 5 test' })
    expect(role.status).toBe(201)
    expect((await api().put(`${P}/access/users/${financeUserId}/roles`).set(auth(sa)).send({ roles: ['custom:finance-executive'], reason: 'phase 5 test' })).status).toBe(200)
    const def = CHAIN_DEFS.find((d) => d.key === 'ops.cbr.record')!
    const steps = defaultSteps(def).flatMap((x): Record<string, unknown>[] =>
      x.step === 'Approve'
        ? [
            { ...x, label: 'Finance Executive approval', roleKeys: ['custom:finance-executive'], alternatively: [] },
            { ...x, id: undefined, label: 'Admin second approval (above ₹5 lakh)', roleKeys: ['Admin', 'custom:finance-executive'], alternatively: [], minAmountPaise: LAKH5, notify: { roles: ['Admin'], levels: [] } },
          ]
        : [x],
    )
    const put = await api().put(`${P}/access/chains/ops.cbr.record`).set(auth(sa)).send({ steps, reason: 'CBR approval by Finance Executive, Admin also above 5 lakh' })
    expect(put.status, JSON.stringify(put.body)).toBe(200)
    expect(put.body.version).toBeGreaterThan(version0)
    expect(put.body.steps).toHaveLength(4)
    const v = await AccessVersion.findOne({ version: put.body.version }).lean()
    expect(v!.kind).toBe('chains')
    expect(v!.changes.some((c) => c.type === 'chain' && c.ref === 'ops.cbr.record')).toBe(true)

    // preview: who acts at each step
    const pv = await api().get(`${P}/access/chains/ops.cbr.record/preview`).set(auth(t.admin))
    expect(pv.body.steps[2].users.map((u: { userId: string }) => u.userId)).toContain(financeUserId)

    // legacy mode: nothing changed — Finance cannot approve, Admin can
    const small = await pendingApprovalCbr(1_000_000, 20)
    expect((await api().post(`${P}/cbr/records/${small}/approve`).set(auth(t.finance)).send({})).status).toBe(403)
    const big0 = await pendingApprovalCbr(LAKH5 + 100, 21)
    const ap0 = await api().post(`${P}/cbr/records/${big0}/approve`).set(auth(t.admin)).send({})
    expect(ap0.status).toBe(200)
    expect(ap0.body.status).toBe('Approved')

    // shadow: legacy still decides, the disagreement is logged
    await setEngine('shadow')
    await AccessShadowLog.deleteMany({})
    expect((await api().post(`${P}/cbr/records/${small}/approve`).set(auth(t.finance)).send({})).status).toBe(403)
    expect(await AccessShadowLog.countDocuments({ key: 'chain:ops.cbr.record', legacy: false, engine: true })).toBeGreaterThan(0)

    // new mode: the chain decides
    await setEngine('new')
    // Admin is no longer the first approver
    expect((await api().post(`${P}/cbr/records/${small}/approve`).set(auth(t.admin)).send({})).body.error.code).toBe('CHAIN_STEP_FORBIDDEN')
    const ok = await api().post(`${P}/cbr/records/${small}/approve`).set(auth(t.finance)).send({})
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body.status).toBe('Approved')

    // above ₹5 lakh: Finance Executive signs → 202 pending; the same user cannot sign again (maker-checker); Admin completes
    const big = await pendingApprovalCbr(LAKH5, 22)
    const s1 = await api().post(`${P}/cbr/records/${big}/approve`).set(auth(t.finance)).send({})
    expect(s1.status, JSON.stringify(s1.body)).toBe(202)
    expect(s1.body).toMatchObject({ pendingApproval: true, next: 'Admin second approval (above ₹5 lakh)', remaining: 1 })
    expect((await api().get(`${P}/cbr/records/${big}`).set(auth(t.admin))).body.status).toBe('Pending Approval')
    const again = await api().post(`${P}/cbr/records/${big}/approve`).set(auth(t.finance)).send({})
    expect(again.status).toBe(403)
    expect(again.body.error.code).toBe('MAKER_CHECKER')
    const s2 = await api().post(`${P}/cbr/records/${big}/approve`).set(auth(t.admin)).send({})
    expect(s2.status, JSON.stringify(s2.body)).toBe(200)
    expect(s2.body).toMatchObject({ status: 'Approved', locked: true })

    // maker-checker of the workflow is kept: the CRM who verified cannot approve even when given the role
    const crmUser = (await User.findOne({ email: EMAIL.subAdmin }).lean())!.userId
    expect((await api().put(`${P}/access/users/${crmUser}/roles`).set(auth(sa)).send({ roles: ['custom:finance-executive'], reason: 'phase 5 test' })).status).toBe(200)
    const third = await pendingApprovalCbr(2_000_000, 23)
    const mc = await api().post(`${P}/cbr/records/${third}/approve`).set(auth(t.crm)).send({})
    expect(mc.status).toBe(403)
    expect(mc.body.error.code).toBe('MAKER_CHECKER')
    await setEngine('legacy')
  })

  it('rollback restores the default chain (versioned through access_versions)', async () => {
    const before = await chainStep('ops.cbr.record', 'Approve')
    expect(before.step.roleKeys).toEqual(['custom:finance-executive'])
    const rb = await api().post(`${P}/access/versions/${version0}/rollback`).set(auth(sa)).send({ reason: 'undo phase 5 test' })
    expect(rb.status, JSON.stringify(rb.body)).toBe(200)
    invalidateChainCache()
    const after = await api().get(`${P}/access/chains`).set(auth(t.admin))
    const cbr = after.body.items.find((i: { key: string }) => i.key === 'ops.cbr.record')
    expect(cbr.steps).toEqual(defaultSteps(CHAIN_DEFS.find((d) => d.key === 'ops.cbr.record')!))
    const v = await AccessVersion.findOne({ version: rb.body.version }).lean()
    expect(v!.changes.some((c) => c.type === 'chain' && c.ref === 'ops.cbr.record')).toBe(true)
    // new mode after rollback: Admin approves again (defaults)
    await setEngine('new')
    const id = await pendingApprovalCbr(1_500_000, 24)
    expect((await api().post(`${P}/cbr/records/${id}/approve`).set(auth(t.admin)).send({})).status).toBe(200)
    await setEngine('legacy')
  })
})
