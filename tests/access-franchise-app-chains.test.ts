// RBAC follow-up (branch super-admin-rbac):
//  1. Franchise-app writes check the SAME catalogue key · action the app shows the button on (useActionAccess in
//     v2/src/mobile): RP roll request (ops.rp-rolls · Request), SF cash forecast create / fix (ops.forecasting · Create),
//     daily TXN entry (ops.txn-data · Create). legacy = today's route rule (unchanged), shadow = logged, new = grants.
//  2. Finance approval chain (finance.approval.<register>) and PVC policy roles (legal.pvc.policy) are approval
//     chains: defaults = the stored role lists (parity), a Super Admin change takes effect in 'new' only, the old
//     editors are read-only in 'new' (CHAIN_MANAGED) and keep working in legacy, versions / rollback include them.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CHAIN_DEFS } from '../src/modules/access/chainCatalog.js'
import { defaultStepsOf, eligibleForBindings, invalidateChainCache, legacyRoleLists } from '../src/modules/access/chains.js'
import { invalidateAccessCache } from '../src/modules/access/engine.js'
import { AccessChain, AccessGrant, AccessSettings, AccessShadowLog, AccessVersion } from '../src/modules/access/model.js'
import { assertStageRole, ChainModel } from '../src/modules/finance/approvalChain.js'
import { runWithContext } from '../src/lib/context.js'
import { User } from '../src/modules/users/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { daysAgo, loginAll, prepareSites, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

async function setEngine(engine: 'legacy' | 'shadow' | 'new') {
  await AccessSettings.updateOne({ _id: 'default' }, { $set: { engine } }, { upsert: true })
  invalidateAccessCache()
  invalidateChainCache()
}

let t: Tokens
let sa: string
let legal: string
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
  sa = (await login(EMAIL.superAdmin)).token
  legal = (await login(EMAIL.legal)).token
})
afterAll(async () => {
  await setEngine('legacy')
})

// ───────────────────────── 1. franchise-app writes ─────────────────────────
const APP_KEYS: [string, string][] = [['ops.rp-rolls', 'Request'], ['ops.forecasting', 'Create'], ['ops.txn-data', 'Create']]
/** Role keys whose grants a franchise user holds (login role + its default ops role). */
let frRoleKeys: string[] = []
const saved: Record<string, string[]> = {}

async function setFranchiseGrant(key: string, actions: (cur: string[]) => string[]) {
  const changes = frRoleKeys.map((roleKey) => ({ roleKey, key, actions: actions(saved[`${roleKey}|${key}`] ?? []) }))
  const r = await api().put(`${P}/access/grants`).set(auth(sa)).send({ changes, reason: 'franchise app writes test' })
  expect(r.status, JSON.stringify(r.body)).toBe(200)
  invalidateAccessCache()
}

const calls = {
  rp: (atmId: string) => api().post(`${P}/my/rp-rolls`).set(auth(t.fr)).send({ atmId, rolls: 1 }),
  forecast: () => api().post(`${P}/my/forecast/cash`).set(auth(t.fr)).send({ date: daysAgo(0), atmId: s.sf, morningBalancePaise: 30_000_000, dispensedPaise: 25_000_000, todaysIndentPaise: 50_000_000, requiredIndentPaise: 50_000_000 }),
  txn: (day: number) => api().post(`${P}/txn-data`).set(auth(t.fr)).send({ atmOrSite: s.ffm, txnDate: daysAgo(day), txnCount: 10, amountPaise: 100_000 }),
}

describe('franchise-app writes use the app\'s catalogue key · action', () => {
  it('finds the franchise user\'s role keys and current grants', async () => {
    const me = await api().get(`${P}/access/me`).set(auth(t.fr))
    expect(me.status).toBe(200)
    frRoleKeys = (me.body.roles as { key: string }[] | string[] | undefined)?.map((r) => (typeof r === 'string' ? r : r.key)) ?? ['Franchisee']
    if (!frRoleKeys.includes('Franchisee')) frRoleKeys.push('Franchisee')
    for (const g of await AccessGrant.find({ roleKey: { $in: frRoleKeys }, key: { $in: APP_KEYS.map((x) => x[0]) } }).lean()) saved[`${g.roleKey}|${g.key}`] = g.actions
  })

  it('legacy: today\'s rule unchanged — the franchise passes the three guards even with the app keys revoked', async () => {
    await setEngine('legacy')
    for (const [key, action] of APP_KEYS) await setFranchiseGrant(key, (cur) => cur.filter((a) => a !== action && !(key !== 'ops.rp-rolls' && a === 'View Own')))
    const rp = await calls.rp(s.ffm)
    expect(rp.status, JSON.stringify(rp.body)).toBe(201)
    const fc = await calls.forecast()
    expect(fc.status, JSON.stringify(fc.body)).toBe(201)
    const tx = await calls.txn(1)
    expect(tx.status, JSON.stringify(tx.body)).not.toBe(403)
  })

  it('shadow: still today\'s rule, the disagreement with the engine is logged per key', async () => {
    await setEngine('shadow')
    await AccessShadowLog.deleteMany({})
    expect((await calls.rp(s.ffm)).status).not.toBe(403) // 409 duplicate open request = passed the guard
    expect((await calls.forecast()).status).not.toBe(403)
    expect((await calls.txn(2)).status).not.toBe(403)
    const logs = await AccessShadowLog.find({ key: { $in: APP_KEYS.map((x) => x[0]) } }).lean()
    for (const [key, action] of APP_KEYS) expect(logs.some((l) => l.key === key && l.action === action && l.legacy === true && l.engine === false), key).toBe(true)
  })

  it('new: revoked → 403 on each route; granted → allowed (same key · action as the app button)', async () => {
    await setEngine('new')
    const rp = await calls.rp(s.ncr)
    expect(rp.status).toBe(403)
    expect(rp.body.error.details).toMatchObject({ key: 'ops.rp-rolls', action: 'Request' })
    const fc = await calls.forecast()
    expect(fc.status).toBe(403)
    expect(fc.body.error.details).toMatchObject({ key: 'ops.forecasting', action: 'Create' })
    const tx = await calls.txn(3)
    expect(tx.status).toBe(403)
    expect(tx.body.error.details).toMatchObject({ key: 'ops.txn-data', action: 'Create' })
    const patch = await api().patch(`${P}/my/forecast/cash/FC-NONE`).set(auth(t.fr)).send({ requiredIndentPaise: 1 })
    expect(patch.status).toBe(403)

    for (const [key, action] of APP_KEYS) await setFranchiseGrant(key, (cur) => [...new Set([...cur, action])])
    expect((await calls.rp(s.ffm)).status).not.toBe(403)
    expect((await calls.forecast()).status).not.toBe(403)
    expect((await calls.txn(4)).status).not.toBe(403)
    // View Own alone no longer creates in 'new' (the app shows the button on Create only)
    await setFranchiseGrant('ops.forecasting', () => ['View Own'])
    expect((await calls.forecast()).status).toBe(403)
    // staff routes stay closed to the franchise
    expect((await api().post(`${P}/forecast/cash`).set(auth(t.fr)).send({ kind: 'SF', date: daysAgo(0), atmId: s.sf, morningBalancePaise: 1, dispensedPaise: 1, todaysIndentPaise: 1, requiredIndentPaise: 1 })).status).toBe(403)
  })

  it('restores the grants', async () => {
    await setEngine('legacy')
    for (const [key] of APP_KEYS) await setFranchiseGrant(key, (cur) => cur)
  })
})

// ───────────────────────── 2. Finance approval chain + PVC policy as approval chains ─────────────────────────
const FIN_KEYS = ['security-deposits', 'clf', 'gst-invoices']
const asActor = (u: { userId: string; name: string; role: string; employeeId?: string }, fn: () => Promise<unknown>) =>
  runWithContext({ requestId: 'test', actor: { userId: u.userId, name: u.name, role: u.role as never, employeeId: u.employeeId } }, fn)
const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'error')

describe('Finance approval chain + PVC policy roles as approval chains', () => {
  it('registered, not seeded (follow their stores), listed with followsStore and defaults = the stored role lists', async () => {
    for (const k of [...FIN_KEYS.map((x) => `finance.approval.${x}`), 'legal.pvc.policy']) {
      expect(CHAIN_DEFS.find((d) => d.key === k)?.legacyRoles, k).toBeTruthy()
      expect(await AccessChain.exists({ key: k })).toBeNull()
    }
    const r = await api().get(`${P}/access/chains`).set(auth(sa))
    expect(r.status).toBe(200)
    const clf = r.body.items.find((i: { key: string }) => i.key === 'finance.approval.clf')
    expect(clf.followsStore).toBe(true)
    expect(clf.steps.map((x: { step: string; roleKeys: string[] }) => [x.step, x.roleKeys])).toEqual([['Verify', ['Finance Team']], ['Approve', ['Super Admin', 'Admin']]])
    const pvc = r.body.items.find((i: { key: string }) => i.key === 'legal.pvc.policy')
    const pol = (await api().get(`${P}/legal/pvc-compliance/policy`).set(auth(sa))).body
    expect(pvc.steps.map((x: { roleKeys: string[] }) => x.roleKeys)).toEqual([pol.verifierRoles, pol.approverRoles, pol.overrideRoles])
  })

  it('parity: legacy (stored lists) = new (chains with defaults) for every user × register / PVC × stage', async () => {
    const users = await User.find({ status: 'Active' }, { userId: 1, role: 1, employeeId: 1, franchiseId: 1 }).lean()
    const defs = CHAIN_DEFS.filter((d) => d.legacyRoles)
    const answers = async () => {
      const out: string[] = []
      for (const def of defs)
        for (const b of def.bindings)
          for (const u of users) {
            const lists = (await legacyRoleLists(def))!
            const legacyAnswer = (lists[b.step] ?? []).includes(u.role) && u.role !== 'Franchisee'
            const engine = await eligibleForBindings({ userId: u.userId, role: u.role, employeeId: u.employeeId, franchiseId: u.franchiseId }, def.key, [b.step])
            out.push(`${def.key}/${b.step} ${u.userId} legacy=${legacyAnswer} new=${engine}`)
          }
      return out
    }
    await setEngine('new')
    const rows = await answers()
    await setEngine('legacy')
    const mismatches = rows.filter((x) => !x.match(/legacy=(\w+) new=\1$/))
    expect(rows.length).toBeGreaterThan(80)
    expect(mismatches).toEqual([])
    // the service check: same outcome in legacy and new for each user (assertStageRole)
    const svc = async () => {
      const out: string[] = []
      for (const u of users) for (const k of FIN_KEYS) for (const st of ['verify', 'approve'] as const) out.push(`${u.userId} ${k} ${st} ${(await outcome(asActor({ ...u, name: u.userId }, () => assertStageRole(k, st, k)))) === 'ok'}`)
      return out
    }
    const legacyOut = await svc()
    await setEngine('new')
    const newOut = await svc()
    await setEngine('legacy')
    expect(newOut).toEqual(legacyOut)
  })

  let v0 = 0
  it('Super Admin moves CLF verification to Admin: effective in new only; shadow logs; versioned', async () => {
    v0 = (await AccessVersion.findOne().sort({ version: -1 }).lean())!.version
    const def = CHAIN_DEFS.find((d) => d.key === 'finance.approval.clf')!
    const steps = (await defaultStepsOf(def)).map((x) => (x.step === 'Verify' ? { ...x, roleKeys: ['Admin'] } : x))
    expect((await api().put(`${P}/access/chains/finance.approval.clf`).set(auth(t.admin)).send({ steps, reason: 'not SA' })).status).toBe(403)
    const r = await api().put(`${P}/access/chains/finance.approval.clf`).set(auth(sa)).send({ steps, reason: 'Admin verifies CLF' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    invalidateChainCache()
    const v = await AccessVersion.findOne({ version: r.body.version }).lean()
    expect(v!.kind).toBe('chains')
    expect(v!.changes.some((c) => c.type === 'chain' && c.ref === 'finance.approval.clf')).toBe(true)

    const admin = (await User.findOne({ email: EMAIL.admin }).lean())!
    const fin = (await User.findOne({ email: EMAIL.finance }).lean())!
    const check = (u: typeof admin) => outcome(asActor({ userId: u.userId, name: u.name, role: u.role, employeeId: u.employeeId }, () => assertStageRole('clf', 'verify', 'CLF')))
    await setEngine('legacy')
    expect(await check(admin)).toBe('APPROVAL_STAGE')
    expect(await check(fin)).toBe('ok')
    await setEngine('shadow')
    await AccessShadowLog.deleteMany({})
    expect(await check(fin)).toBe('ok')
    expect(await AccessShadowLog.exists({ key: 'chain:finance.approval.clf', legacy: true, engine: false })).toBeTruthy()
    await setEngine('new')
    expect(await check(admin)).toBe('ok')
    expect(await check(fin)).toBe('CHAIN_STEP_FORBIDDEN')
    // the other registers are untouched
    expect(await outcome(asActor({ userId: fin.userId, name: fin.name, role: fin.role }, () => assertStageRole('gst-invoices', 'verify', 'GST')))).toBe('ok')
    // GET /access/me follows the mode
    const me = await api().get(`${P}/access/me`).set(auth(t.admin))
    expect(me.body.chains['finance.approval.clf'].Verify).toBe(true)
    await setEngine('legacy')
    const me2 = await api().get(`${P}/access/me`).set(auth(t.admin))
    expect(me2.body.chains['finance.approval.clf'].Verify).toBe(false)
  })

  it('old editors: read-only in new (CHAIN_MANAGED), working in legacy; an un-saved chain follows the legacy edit', async () => {
    await setEngine('new')
    const fe = await api().get(`${P}/finance/approval-chain`).set(auth(t.admin))
    expect(fe.body.managedByAccessChains).toBe(true)
    const put = await api().put(`${P}/finance/approval-chain/gst-invoices`).set(auth(t.admin)).send({ verify: ['Finance Team', 'Sub-Admin'], approve: ['Super Admin', 'Admin'] })
    expect(put.status).toBe(409)
    expect(put.body.error.code).toBe('CHAIN_MANAGED')
    const pvcRoles = await api().put(`${P}/legal/pvc-compliance/policy`).set(auth(t.admin)).send({ overrideRoles: ['Super Admin', 'Admin', 'Legal Team'] })
    expect(pvcRoles.status).toBe(409)
    expect(pvcRoles.body.error.code).toBe('CHAIN_MANAGED')
    const pvcOther = await api().put(`${P}/legal/pvc-compliance/policy`).set(auth(t.admin)).send({ expiringSoonDays: 31 })
    expect(pvcOther.status, JSON.stringify(pvcOther.body)).toBe(200)

    await setEngine('legacy')
    expect((await api().get(`${P}/finance/approval-chain`).set(auth(t.admin))).body.managedByAccessChains).toBe(false)
    const ok = await api().put(`${P}/finance/approval-chain/gst-invoices`).set(auth(t.admin)).send({ verify: ['Finance Team', 'Sub-Admin'], approve: ['Super Admin', 'Admin'] })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    const list = await api().get(`${P}/access/chains`).set(auth(sa))
    const gst = list.body.items.find((i: { key: string }) => i.key === 'finance.approval.gst-invoices')
    expect(gst.followsStore).toBe(true)
    expect(gst.steps[0].roleKeys).toEqual(['Finance Team', 'Sub-Admin'])
    const sub = (await User.findOne({ email: EMAIL.subAdmin }).lean())!
    await setEngine('new')
    expect(await outcome(asActor({ userId: sub.userId, name: sub.name, role: sub.role }, () => assertStageRole('gst-invoices', 'verify', 'GST')))).toBe('ok')
    await setEngine('legacy')
    await ChainModel.deleteOne({ _id: 'gst-invoices' })
    invalidateChainCache()
  })

  it('PVC: Super Admin gives overrides to Legal Team — new mode only (revoke route: 404 = passed the role check)', async () => {
    const def = CHAIN_DEFS.find((d) => d.key === 'legal.pvc.policy')!
    const steps = (await defaultStepsOf(def)).map((x) => (x.step === 'Override' ? { ...x, roleKeys: ['Legal Team'] } : x))
    const r = await api().put(`${P}/access/chains/legal.pvc.policy`).set(auth(sa)).send({ steps, reason: 'Legal Team grants PVC overrides' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const revoke = (tok: string) => api().post(`${P}/legal/pvc-compliance/overrides/PVO-NONE/revoke`).set(auth(tok)).send({ reason: 'chain test' })
    await setEngine('legacy')
    expect((await revoke(legal)).body.error.code).toBe('PVC_ROLE')
    expect((await revoke(t.admin)).status).toBe(404)
    await setEngine('new')
    expect((await revoke(legal)).status).toBe(404)
    const adm = await revoke(t.admin)
    expect(adm.status).toBe(403)
    expect(adm.body.error.code).toBe('CHAIN_STEP_FORBIDDEN')
    await setEngine('legacy')
  })

  it('rollback to the version before: both chains follow their stores again (documents removed)', async () => {
    const r = await api().post(`${P}/access/versions/${v0}/rollback`).set(auth(sa)).send({ reason: 'back to the stored lists' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await AccessChain.exists({ key: 'finance.approval.clf' })).toBeNull()
    expect(await AccessChain.exists({ key: 'legal.pvc.policy' })).toBeNull()
    const v = await AccessVersion.findOne({ version: r.body.version }).lean()
    expect(v!.changes.filter((c) => c.type === 'chain').map((c) => c.ref).sort()).toEqual(['finance.approval.clf', 'legal.pvc.policy'])
    invalidateChainCache()
    await setEngine('new')
    const fin = (await User.findOne({ email: EMAIL.finance }).lean())!
    expect(await outcome(asActor({ userId: fin.userId, name: fin.name, role: fin.role }, () => assertStageRole('clf', 'verify', 'CLF')))).toBe('ok')
    await setEngine('legacy')
  })

  it('saving the unchanged default of a store-following chain keeps it following (no document)', async () => {
    const def = CHAIN_DEFS.find((d) => d.key === 'finance.approval.security-deposits')!
    const r = await api().put(`${P}/access/chains/${def.key}`).set(auth(sa)).send({ steps: await defaultStepsOf(def), reason: 'reset' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await AccessChain.exists({ key: def.key })).toBeNull()
  })
})
