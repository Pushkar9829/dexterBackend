// Approval chains (RBAC phase 5): storage, validation, the step engine and the request-time helpers the workflow
// services call. The ACCESS_ENGINE flag applies:
//   legacy → today's route guards / service checks decide, the chain is not consulted (exactly as before);
//   shadow → today's checks decide; the chain's answer is computed too and disagreements are logged (chain:<key>);
//   new    → the chain decides who may act on each step (roles / alternatively), maker-checker, extra sign-offs and
//            amount thresholds. The workflow's own maker-checker checks are kept in every mode.
// See docs/approval-chains.md.
import { randomUUID } from 'node:crypto'
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, forbidden, notFound, unauthorized } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import type { Role } from '../../config/constants.js'
import { catalogModule, type AccessAction } from './catalog.js'
import { CHAIN_DEFS, chainDef, defaultChains, defaultSteps, type ChainDef } from './chainCatalog.js'
import { activeRoleKeys, can, engineMode, loadState, userAccessOf, type Subject } from './engine.js'
import { AccessChain, AccessChainSignoff, AccessShadowLog, type ChainStep } from './model.js'

export type ChainWho = { userId?: string; role: Role | string; employeeId?: string; name?: string; ownFranchiseOnly?: boolean; franchiseId?: string }
/** What a workflow tells the engine about the record. */
export type ChainRecord = {
  /** Record id (signature bookkeeping). */
  id: string
  amountPaise?: number | null
  /** Every earlier actor on the record (maker, submitter, verifier, …). */
  actors?: (string | null | undefined)[]
  /** Changes when the record goes round again (returned / resubmitted) — collected sign-offs are then discarded. */
  round?: string
}

const subj = (w: ChainWho): Subject => ({ userId: w.userId, role: w.role as Role, employeeId: w.employeeId })

// ── storage (cached like the access state) ──
let cache: { chains: Map<string, ChainStep[]>; at: number } | null = null
export function invalidateChainCache() {
  cache = null
}
async function loadChains() {
  if (cache && Date.now() - cache.at < 10_000) return cache.chains
  const docs = await AccessChain.find().lean()
  const m = new Map<string, ChainStep[]>()
  const stored = new Set(docs.filter((d) => chainDef(d.key) && d.steps?.length).map((d) => d.key))
  // a legacyRoles chain without a stored document follows its own store (finance_approval_chain / PVC policy)
  for (const d of CHAIN_DEFS) if (!stored.has(d.key)) m.set(d.key, d.legacyRoles ? await defaultStepsOf(d) : defaultSteps(d))
  for (const d of docs) if (chainDef(d.key) && d.steps?.length) m.set(d.key, d.steps)
  cache = { chains: m, at: Date.now() }
  return m
}
export async function getChain(key: string): Promise<ChainStep[]> {
  const def = chainDef(key)
  if (!def) throw new Error(`access: unknown approval chain ${key}`)
  return (await loadChains()).get(key) ?? defaultSteps(def)
}
/**
 * Today's stored login-role lists of a `legacyRoles` chain, per binding (null for the other chains): the Finance
 * approval chain of the register (Verify = verify, Approve = approve) or the PVC policy (Verify = verifierRoles,
 * Approve = approverRoles, Override = overrideRoles). Read live — these stores keep their own editors.
 */
export async function legacyRoleLists(def: ChainDef): Promise<Record<string, string[]> | null> {
  const src = def.legacyRoles
  if (!src) return null
  if (src.store === 'finance.approval-chain') {
    const { getChain: financeChain } = await import('../finance/approvalChain.js')
    const c = await financeChain(src.register)
    return { Verify: [...c.verify], Approve: [...c.approve] }
  }
  const { getPvcPolicy } = await import('../legal/pvcService.js')
  const p = await getPvcPolicy()
  return { Verify: [...p.verifierRoles], Approve: [...p.approverRoles], Override: [...p.overrideRoles] }
}
/** Default steps; for a `legacyRoles` chain the role lists come from its store (default = exactly today's data). */
export async function defaultStepsOf(def: ChainDef): Promise<ChainStep[]> {
  return defaultSteps(def, (await legacyRoleLists(def)) ?? undefined)
}
/** Steps equal ignoring ids (a save of the unchanged default of a legacyRoles chain = "follow the store again"). */
export const sameSteps = (a: ChainStep[], b: ChainStep[]) => {
  const norm = (x: ChainStep[]) => JSON.stringify(x.map(({ id: _id, ...r }) => ({ ...r, roleKeys: [...r.roleKeys].sort(), alternatively: [...r.alternatively].map((y) => `${y.key}|${y.action}`).sort(), notify: { roles: [...r.notify.roles].sort(), levels: [...r.notify.levels].sort() }, minAmountPaise: r.minAmountPaise ?? null })))
  return norm(a) === norm(b)
}

function defOf(key: string): ChainDef {
  const d = chainDef(key)
  if (!d) throw new Error(`access: unknown approval chain ${key}`)
  return d
}
function assertBinding(def: ChainDef, binding: string) {
  if (!def.bindings.some((x) => x.step === binding)) throw new Error(`access: chain ${def.key} has no step ${binding}`)
}

/** Insert-only seed of the default chains (boot + seed). Returns the number inserted. */
export async function ensureChains(): Promise<number> {
  let n = 0
  for (const [key, steps] of Object.entries(defaultChains())) {
    const r = await AccessChain.updateOne({ key }, { $setOnInsert: { key, steps, updatedBy: 'System migration' } }, { upsert: true })
    n += r.upsertedCount
  }
  await ensureChainTemplate()
  invalidateChainCache()
  return n
}

/** Insert-only default of the "sign-off due" e-mail template (never overwrites an edited copy). */
export async function ensureChainTemplate() {
  const { EmailTemplate } = await import('../workflow/model.js')
  const { chainStepDueTemplate } = await import('../workflow/templates.js')
  const t = chainStepDueTemplate()
  await EmailTemplate.updateOne({ code: t.code }, { $setOnInsert: { ...t, updatedBy: 'System migration' } }, { upsert: true })
}

/** Current chains for snapshots (versions). */
export async function chainsSnapshot(): Promise<Record<string, ChainStep[]>> {
  const docs = await AccessChain.find({}, null, sess()).lean()
  const out: Record<string, ChainStep[]> = {}
  for (const d of docs) if (chainDef(d.key)) out[d.key] = d.steps
  return out
}
/** Rollback: restore the chains of a snapshot (versions before phase 5 had none = the defaults). */
export async function restoreChains(chains: Record<string, ChainStep[]> | undefined, by: string) {
  const target = { ...defaultChains(), ...(chains ?? {}) }
  for (const [key, steps] of Object.entries(target)) if (chainDef(key)) await AccessChain.updateOne({ key }, { $set: { steps, updatedBy: by } }, { upsert: true, ...sess() })
  // a legacyRoles chain that was not saved in that version follows its own store again
  for (const d of CHAIN_DEFS) if (d.legacyRoles && !chains?.[d.key]) await AccessChain.deleteOne({ key: d.key }, sess())
  invalidateChainCache()
}

// ── validation of an edit ──
export type StepInput = Omit<ChainStep, 'id'> & { id?: string }
export async function validateSteps(key: string, input: StepInput[]): Promise<ChainStep[]> {
  const def = chainDef(key)
  if (!def) throw notFound(`Approval chain ${key}`)
  if (!input.length) throw badRequest('A chain needs at least one step', undefined, 'CHAIN_EMPTY')
  const order = def.bindings.map((x) => x.step)
  const { AccessRole } = await import('./model.js')
  const roles = new Set((await AccessRole.find({}, { key: 1 }).lean()).map((r) => r.key))
  let last = -1
  const seen = new Set<string>()
  const out: ChainStep[] = []
  for (const [i, s] of input.entries()) {
    const at = order.indexOf(s.step)
    const bind = def.bindings[at]
    if (!bind) throw badRequest(`Step ${i + 1}: ${def.label} has no step "${s.step}" (allowed: ${order.join(', ')})`, undefined, 'CHAIN_STEP_UNKNOWN')
    if (at < last) throw badRequest(`Step ${i + 1} (${s.step}) is out of order: the workflow runs ${order.join(' → ')}`, undefined, 'CHAIN_ORDER')
    const sameBinding = input.slice(0, i).filter((x) => x.step === s.step).length
    if (sameBinding && !bind.multiSign) throw badRequest(`${bind.label} takes one sign-off only (the workflow decides it in bulk or without the record)`, undefined, 'CHAIN_SINGLE_SIGN')
    if (s.minAmountPaise != null) {
      if (!def.amount) throw badRequest(`${def.label} has no amount: thresholds are not available`, undefined, 'CHAIN_NO_AMOUNT')
      if (!sameBinding) throw badRequest(`Step ${i + 1}: the first ${bind.label} step cannot have a threshold (it must always apply)`, undefined, 'CHAIN_THRESHOLD_FIRST')
      if (!Number.isInteger(s.minAmountPaise) || s.minAmountPaise < 0) throw badRequest('Threshold must be whole paise', undefined, 'CHAIN_THRESHOLD')
    }
    if (!s.roleKeys.length && !s.alternatively.length) throw badRequest(`Step ${i + 1} (${s.label}): name at least one role or a permission`, undefined, 'CHAIN_NOBODY')
    for (const r of [...s.roleKeys, ...s.notify.roles]) if (!roles.has(r)) throw badRequest(`Role ${r} not found`, undefined, 'ROLE_NOT_FOUND')
    for (const a of s.alternatively) {
      const m = catalogModule(a.key)
      if (!m || !m.actions.includes(a.action as AccessAction)) throw badRequest(`Unknown permission ${a.key} · ${a.action}`, undefined, 'UNKNOWN_KEY')
    }
    if (s.notify.levels.some((l) => !Number.isInteger(l) || l < 1 || l > 5)) throw badRequest('Notify levels are L1–L5', undefined, 'CHAIN_LEVEL')
    const id = s.id && !seen.has(s.id) ? s.id : `stp-${randomUUID().slice(0, 8)}`
    seen.add(id)
    last = at
    out.push({
      id,
      step: s.step,
      label: s.label.trim() || bind.label,
      roleKeys: [...new Set(s.roleKeys)],
      alternatively: s.alternatively.filter((a, j, all) => all.findIndex((x) => x.key === a.key && x.action === a.action) === j),
      // the workflow's own maker-checker is a safety rail: it cannot be switched off from here
      minDistinctFromPrevious: bind.builtInMakerChecker || !!s.minDistinctFromPrevious,
      minAmountPaise: s.minAmountPaise ?? null,
      notify: { roles: [...new Set(s.notify.roles)], levels: [...new Set(s.notify.levels)].sort() },
    })
  }
  for (const x of def.bindings) if (!out.some((s) => s.step === x.step)) throw badRequest(`${x.label} needs at least one step`, undefined, 'CHAIN_STEP_MISSING')
  return out
}

// ── the engine ──
/** May this user act on this step (roles / alternatively), ignoring maker-checker and thresholds? */
export async function stepEligible(w: ChainWho, def: ChainDef, s: ChainStep): Promise<boolean> {
  if (def.staffOnly && (w.ownFranchiseOnly ?? w.role === 'Franchisee')) return false
  if (def.key === 'ops.complaints.crm-check') {
    const { assignedComplaintsOnly } = await import('./enforce.js')
    if (await assignedComplaintsOnly(w)) return false
  }
  // legacyRoles chains: the stored role list decides, the Super Admin included (today's rule)
  if (w.role === 'Super Admin' && !def.legacyRoles) return true
  const sj = subj(w)
  if (s.roleKeys.length) {
    const keys = activeRoleKeys(await loadState(), sj, await userAccessOf(sj))
    if (s.roleKeys.some((r) => keys.includes(r))) return true
  }
  const bind = def.bindings.find((x) => x.step === s.step)
  for (const a of s.alternatively) {
    if (!(await can(sj, a.key, a.action as AccessAction))) continue
    if (bind?.ceiling && (await loadState()).ceiling && !(await can(sj, 'identity.baseline-actions', bind.ceiling as AccessAction))) continue
    return true
  }
  return false
}

const applies = (s: ChainStep, amount: number | null | undefined) => s.minAmountPaise == null || Math.abs(amount ?? 0) >= s.minAmountPaise

/**
 * The step of `binding` that is due on the record: who may act (roles, alternatively), the users excluded by
 * maker-checker, the sign-offs already collected and how many remain.
 */
export async function chainStep(chainKey: string, binding: string, record?: ChainRecord) {
  const def = defOf(chainKey)
  assertBinding(def, binding)
  const steps = await getChain(chainKey)
  const due = steps.map((s, index) => ({ s, index })).filter((x) => x.s.step === binding && applies(x.s, record?.amountPaise))
  const so = record ? await AccessChainSignoff.findOne({ chainKey, refId: record.id, binding }).lean() : null
  const signed = so && so.round === (record?.round ?? '') ? so.signed : []
  const next = due.find((x) => !signed.some((g) => g.stepId === x.s.id)) ?? due[due.length - 1]!
  return {
    chain: def,
    index: next.index,
    step: next.s,
    roleKeys: next.s.roleKeys,
    alternatively: next.s.alternatively,
    excludedUserIds: next.s.minDistinctFromPrevious ? [...new Set([...(record?.actors ?? []), ...signed.map((g) => g.userId)].filter(Boolean) as string[])] : [],
    signed,
    remaining: due.filter((x) => x.index > next.index).map((x) => ({ index: x.index, label: x.s.label })),
  }
}

/** Throws 403 unless `user` may act on step `stepIndex` of the chain for `record` (role / permission + maker-checker). */
export async function assertChainActor(user: ChainWho, chainKey: string, stepIndex: number, record?: ChainRecord, signedIds: string[] = []) {
  const def = defOf(chainKey)
  const s = (await getChain(chainKey))[stepIndex]
  if (!s) throw notFound(`Step ${stepIndex + 1} of ${def.label}`)
  if (!(await stepEligible(user, def, s))) throw forbidden(`${def.label}: you are not an approver for "${s.label}".`, 'CHAIN_STEP_FORBIDDEN', { chain: chainKey, step: s.label })
  if (s.minDistinctFromPrevious && user.userId && [...(record?.actors ?? []), ...signedIds].includes(user.userId))
    throw forbidden(`Maker-checker: you already acted on this record, someone else must sign "${s.label}".`, 'MAKER_CHECKER', { chain: chainKey, step: s.label })
}

/** Eligible for ANY step bound to one of `bindings` (route-level check, before the record is loaded). */
export async function eligibleForBindings(w: ChainWho, chainKey: string, bindings: string[]) {
  const def = defOf(chainKey)
  for (const s of await getChain(chainKey)) if (bindings.includes(s.step) && (await stepEligible(w, def, s))) return true
  return false
}

async function logShadow(w: ChainWho, chainKey: string, bindings: string[], legacy: boolean, engine: boolean, source: string) {
  logger.warn({ userId: w.userId, role: w.role, chain: chainKey, bindings, legacy, engine, source }, 'access engine shadow mismatch (approval chain)')
  await AccessShadowLog.create({ userId: w.userId, role: String(w.role), key: `chain:${chainKey}`, action: bindings.join('|'), legacy, engine, source }).catch(() => undefined)
}

/**
 * Inline step check (services / handlers). `legacy` = today's check (throws when refused). legacy → runs it; shadow →
 * runs it and logs a disagreement with the chain; new → the chain decides (and, with a record, maker-checker).
 */
export async function assertChainStep(w: ChainWho | undefined, chainKey: string, binding: string | string[], legacy: () => Promise<unknown>, record?: ChainRecord, source = chainKey) {
  if (!w) throw unauthorized()
  const bindings = Array.isArray(binding) ? binding : [binding]
  const def = defOf(chainKey)
  for (const x of bindings) assertBinding(def, x)
  const mode = await engineMode().catch(() => 'legacy' as const)
  if (mode === 'legacy') return void (await legacy())
  if (mode === 'shadow') {
    let err: unknown = null
    try {
      await legacy()
    } catch (e) {
      err = e
    }
    const engine = await eligibleForBindings(w, chainKey, bindings)
    if (engine !== !err) await logShadow(w, chainKey, bindings, !err, engine, source)
    if (err) throw err
    return
  }
  if (!(await eligibleForBindings(w, chainKey, bindings))) {
    const labels = def.bindings.filter((x) => bindings.includes(x.step)).map((x) => x.label)
    throw forbidden(`${def.label}: your access does not include ${labels.join(' / ')}.`, 'CHAIN_STEP_FORBIDDEN', { chain: chainKey, steps: bindings })
  }
  if (record && bindings.length === 1) {
    const due = await chainStep(chainKey, bindings[0]!, record)
    await assertChainActor(w, chainKey, due.index, record, due.signed.map((g) => g.userId))
  }
}

/** Runs express guards and reports whether they passed (the error they threw otherwise). */
async function runGuards(guards: RequestHandler[], req: Request, res: Response): Promise<unknown | null> {
  for (const g of guards) {
    let passed = false
    try {
      await g(req, res, ((e?: unknown) => {
        if (e) throw e
        passed = true
      }) as NextFunction)
    } catch (e) {
      return e
    }
    if (!passed) return forbidden()
  }
  return null
}

/**
 * Route guard for a chain step: chainGuard('ops.cbr.record', 'Approve', requireOps('CBR', 'Approve')).
 * The legacy guard(s) are today's guard, run unchanged in legacy / shadow mode; in new mode the chain decides.
 */
export function chainGuard(chainKey: string, binding: string | string[], ...legacyGuards: RequestHandler[]): RequestHandler {
  const def = defOf(chainKey)
  for (const x of Array.isArray(binding) ? binding : [binding]) assertBinding(def, x)
  return async (req, res, next) => {
    await assertChainStep(
      req.auth,
      chainKey,
      binding,
      async () => {
        const e = await runGuards(legacyGuards, req, res)
        if (e) throw e
      },
      undefined,
      `${req.method} ${req.baseUrl}${req.route?.path ?? ''}`,
    )
    next()
  }
}

export type SignoffResult =
  | { proceed: true; signed: { label: string; name: string }[] }
  | { proceed: false; pending: { chain: string; refId: string; signed: { label: string; name: string; at: Date }[]; next: string; nextWho: string[]; remaining: number } }

/**
 * Multi-sign bindings, called by the handler once the record is loaded and before the transition runs. Outside the
 * new engine → proceed (today's single sign-off). New engine → the due step is checked (role / permission +
 * maker-checker against the record's actors and the earlier sign-offs); when more applicable steps remain the
 * signature is stored and the caller answers 202 without running the transition; the last signer runs it.
 */
export async function chainSignoff(w: ChainWho | undefined, chainKey: string, binding: string, record: ChainRecord): Promise<SignoffResult> {
  if (!w) throw unauthorized()
  const mode = await engineMode().catch(() => 'legacy' as const)
  if (mode !== 'new') return { proceed: true, signed: [] }
  const due = await chainStep(chainKey, binding, record)
  await assertChainActor(w, chainKey, due.index, record, due.signed.map((g) => g.userId))
  const name = w.name ?? currentActor().name
  const signed = [...due.signed, { stepId: due.step.id, label: due.step.label, userId: w.userId ?? '', name, at: new Date() }]
  if (!due.remaining.length) {
    await AccessChainSignoff.deleteOne({ chainKey, refId: record.id, binding })
    return { proceed: true, signed: signed.map((g) => ({ label: g.label, name: g.name })) }
  }
  await AccessChainSignoff.updateOne({ chainKey, refId: record.id, binding }, { $set: { round: record.round ?? '', signed } }, { upsert: true })
  const steps = await getChain(chainKey)
  const nextStep = steps[due.remaining[0]!.index]!
  const nextWho = await stepWho(nextStep)
  await notifyStep(chainKey, nextStep, record, w, signed, nextWho).catch((err) => logger.error({ err }, 'approval chain notification failed'))
  return { proceed: false, pending: { chain: chainKey, refId: record.id, signed, next: nextStep.label, nextWho, remaining: due.remaining.length } }
}
/** 202 body for a stored (not final) sign-off. */
export const pendingBody = (r: Extract<SignoffResult, { proceed: false }>) => ({
  pendingApproval: true,
  ...r.pending,
  message: `Your approval is recorded — waiting for "${r.pending.next}"${r.pending.nextWho.length ? ` (${r.pending.nextWho.join(', ')})` : ''}.`,
})

/** Who may sign a step, in words: role names, then "Module · Action" alternatives (202 bodies, sign-off card, e-mails). */
export async function stepWho(s: ChainStep): Promise<string[]> {
  const st = await loadState()
  return [...s.roleKeys.map((k) => st.roles.get(k)?.name ?? k), ...s.alternatively.map((a) => `${catalogModule(a.key)?.label ?? a.key} · ${a.action}`)]
}

/**
 * GET /access/me `chains`: per chain and transition, may the user act on some step of it? Computed for the flag mode:
 * new → the Super Admin's chain (stepEligible: role lists ∪ alternatively, own-franchise / assigned-only rules);
 * legacy / shadow → today's rule: the transition's route guard (legacyCan on its default catalogue key · action) and
 * the legacy data-scope rules (Franchisee never on staff steps, Engineer never verifies complaints). No shadow logging
 * here (it is a UI hint; the server decides each request). Record rules (maker-checker, thresholds) are not included.
 */
export async function chainsOf(w: ChainWho): Promise<Record<string, Record<string, boolean>>> {
  const mode = await engineMode().catch(() => 'legacy' as const)
  const out: Record<string, Record<string, boolean>> = {}
  let who = w
  if (mode === 'new' && w.ownFranchiseOnly === undefined) {
    const { ownFranchiseOnly } = await import('./enforce.js')
    who = { ...w, ownFranchiseOnly: await ownFranchiseOnly(w) }
  }
  const { legacyCan } = await import('./legacy.js')
  for (const def of CHAIN_DEFS) {
    const row: Record<string, boolean> = Object.fromEntries(def.bindings.map((x) => [x.step, false]))
    if (mode === 'new') {
      for (const st of await getChain(def.key)) if (!row[st.step] && (await stepEligible(who, def, st))) row[st.step] = true
    } else if (def.legacyRoles) {
      // today: the stored login-role list of the stage (Super Admin only when listed; never a franchise user)
      const lists = (await legacyRoleLists(def)) ?? {}
      if (!(def.staffOnly && w.role === 'Franchisee')) for (const x of def.bindings) row[x.step] = (lists[x.step] ?? []).includes(String(w.role))
    } else if (w.role === 'Super Admin') {
      for (const x of def.bindings) row[x.step] = true
    } else if (!(def.staffOnly && w.role === 'Franchisee') && !(def.key === 'ops.complaints.crm-check' && w.role === 'Engineer')) {
      const u = { role: w.role as Role, employeeId: w.employeeId }
      for (const x of def.bindings) {
        for (const a of x.alternatively) if (await legacyCan(u, a.key, a.action as AccessAction)) row[x.step] = true
        // payouts: the legacy guard also needs the baseline (global) action right
        if (row[x.step] && x.ceiling) row[x.step] = await legacyCan(u, 'identity.baseline-actions', x.ceiling as AccessAction)
      }
    }
    out[def.key] = row
  }
  return out
}

/**
 * Sign-offs collected on a record (GET /access/chains/:key/signoffs/:refId): per transition with stored signatures,
 * who signed and the next step that must sign (with who may sign it). Empty when nothing is pending — always outside
 * the new engine, and after the last signer ran the transition (the record is then deleted). With `who` each item also
 * says whether that user already signed it (`mySigned`) and may sign the step it is waiting for (`canSignNext`).
 */
export async function signoffsOf(chainKey: string, refId: string, who?: ChainWho) {
  const def = chainDef(chainKey)
  if (!def) throw notFound(`Approval chain ${chainKey}`)
  const steps = await getChain(chainKey)
  const items = []
  let me = who
  if (me && me.ownFranchiseOnly === undefined) {
    const { ownFranchiseOnly } = await import('./enforce.js')
    me = { ...me, ownFranchiseOnly: await ownFranchiseOnly(me) }
  }
  for (const d of await AccessChainSignoff.find({ chainKey, refId }).sort({ binding: 1 }).lean()) {
    const next = steps.find((x) => x.step === d.binding && !d.signed.some((g) => g.stepId === x.id))
    // for the requesting user: already signed this transition? may they sign the next step (role / permission, and
    // maker-checker against the collected signatures — the record's own actors are checked again by the server)?
    const mySigned = !!me?.userId && d.signed.some((g) => g.userId === me!.userId)
    const canSignNext = !!me && !!next && !(next.minDistinctFromPrevious && mySigned) && (await stepEligible(me, def, next))
    items.push({
      mySigned,
      canSignNext,
      binding: d.binding,
      label: def.bindings.find((x) => x.step === d.binding)?.label ?? d.binding,
      round: d.round,
      signed: d.signed.map((g) => ({ stepId: g.stepId, label: g.label, name: g.name, at: g.at })),
      waitingFor: next ? { label: next.label, who: await stepWho(next) } : null,
      updatedAt: d.updatedAt,
    })
  }
  return { chain: chainKey, label: def.label, refId, items }
}

/**
 * A sign-off is due: e-mail through the workflow mail path (template ACCESS_CHAIN_STEP_DUE, email log + provider after
 * commit) plus the in-app notification queueEmail writes for each address, to the step's notify roles and L1–L5 of the
 * signer's reporting line. Recipients without an e-mail address get the in-app notification only. If the template was
 * switched off (status ≠ Active) only the in-app notifications are sent.
 */
async function notifyStep(chainKey: string, s: ChainStep, record: ChainRecord, signer: ChainWho, signed: { label: string; name: string }[] = [], nextWho: string[] = []) {
  if (!s.notify.roles.length && !s.notify.levels.length) return
  const { User } = await import('../users/model.js')
  const { AccessUser } = await import('./model.js')
  const extra = s.notify.roles.length ? (await AccessUser.find({ roles: { $in: s.notify.roles } }, { userId: 1 }).lean()).map((u) => u.userId) : []
  const users = s.notify.roles.length ? await User.find({ status: { $ne: 'Disabled' }, $or: [{ role: { $in: s.notify.roles } }, { userId: { $in: extra } }] }, { userId: 1, email: 1 }).lean() : []
  const recipients: { email?: string; userId?: string }[] = users.filter((u) => u.userId !== signer.userId).map((u) => ({ userId: u.userId, email: u.email }))
  if (s.notify.levels.length && signer.employeeId) {
    const { chainFor } = await import('../workflow/service.js')
    const line = await chainFor(signer.employeeId)
    for (const l of s.notify.levels) {
      const e = line[l]
      if (e?.email && !recipients.some((r) => r.email === e.email)) recipients.push({ email: e.email, userId: (e as { userId?: string }).userId })
    }
  }
  if (!recipients.length) return
  const def = defOf(chainKey)
  const text = `${def.label} ${record.id}: "${s.label}" is due.`
  const noEmail = recipients.filter((r) => !r.email)
  const withEmail = recipients.filter((r) => r.email)
  const { withTransaction } = await import('../../db/transaction.js')
  const { EmailTemplate } = await import('../workflow/model.js')
  const { CHAIN_STEP_DUE_CODE } = await import('../workflow/templates.js')
  const { notifyRecipients } = await import('../projects/common.js')
  let tpl = await EmailTemplate.findOne({ code: CHAIN_STEP_DUE_CODE }).lean()
  if (!tpl) {
    await ensureChainTemplate()
    tpl = await EmailTemplate.findOne({ code: CHAIN_STEP_DUE_CODE }).lean()
  }
  await withTransaction(async () => {
    if (tpl && tpl.status === 'Active' && withEmail.length) {
      const { env } = await import('../../config/env.js')
      const { fillTemplate, queueEmail } = await import('../workflow/service.js')
      const last = signed[signed.length - 1]
      const vars: Record<string, string> = {
        Module_Name: def.label, Record_ID: record.id, Pending_Action: s.label, Current_Status: 'Awaiting sign-off', Employee_Name: signer.name ?? last?.name ?? '—',
        Signed_Step: last?.label ?? '—', Signed_List: signed.map((g) => `${g.label} — ${g.name}`).join('; ') || '—', Waiting_For: nextWho.join(', ') || s.label,
        Submission_Date: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }), Portal_Link: `${env.PORTAL_URL}/`,
      }
      type Rcpt = Parameters<typeof queueEmail>[0]['recipients'][number]
      await queueEmail({ tpl, module: def.label, refId: record.id, event: 'Pending', subject: fillTemplate(tpl.subject, vars), body: fillTemplate(tpl.body, vars), recipients: withEmail.map((r) => ({ email: r.email, userId: r.userId }) as unknown as Rcpt) })
    } else if (withEmail.length) await notifyRecipients({ module: def.label, refId: record.id, text, recipients: withEmail })
    if (noEmail.length) await notifyRecipients({ module: def.label, refId: record.id, text, recipients: noEmail })
  })
}

/** "Who acts at each step": eligible users (sample) per step, for the editor preview. */
export async function previewChain(chainKey: string, steps?: ChainStep[]) {
  const def = chainDef(chainKey)
  if (!def) throw notFound(`Approval chain ${chainKey}`)
  const list = steps ?? (await getChain(chainKey))
  const { User } = await import('../users/model.js')
  const users = await User.find({ status: 'Active' }, { userId: 1, name: 1, role: 1, employeeId: 1, franchiseId: 1 }).sort({ userId: 1 }).limit(2000).lean()
  const { ownFranchiseOnly } = await import('./enforce.js')
  const out = []
  for (const s of list) {
    const who: { userId: string; name: string; role: string }[] = []
    for (const u of users) {
      const w = { userId: u.userId, role: u.role, employeeId: u.employeeId, franchiseId: u.franchiseId }
      if (await stepEligible({ ...w, ownFranchiseOnly: await ownFranchiseOnly(w) }, def, s)) who.push({ userId: u.userId, name: u.name, role: u.role })
    }
    out.push({ id: s.id, label: s.label, step: s.step, count: who.length, users: who.slice(0, 12) })
  }
  return { chain: chainKey, steps: out, engine: await engineMode() }
}
