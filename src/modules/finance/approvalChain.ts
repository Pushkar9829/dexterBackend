// Finance approval chain (Finance spec §3.4 / §4.4 / §5.10 / §7.1): two-stage registers (SD, CLF, GST invoices) go
//   Submitted (pending at Finance) ──verify──▶ Verified (pending at Admin) ──approve──▶ Approved
// Which roles may verify and which may give the final approval is configurable per register (Super Admin / Admin),
// stored in `finance_approval_chain`. Maker, verifier and approver are always three different people (engine).
// RBAC (approval-chains.md §6): each register is also the approval chain `finance.approval.<register>` (Verify /
// Approve). legacy / shadow → the stored role lists below decide (shadow logs a disagreement with the chain); new →
// the chain in access_chains decides. Until the Super Admin saves that chain its default IS this stored list (read
// live), so nothing differs. With engine = new this editor is read-only: "Managed in Access control › Approval chains".
import { assertAccess } from '../access/enforce.js'
import { assertChainStep, eligibleForBindings, invalidateChainCache } from '../access/chains.js'
import { engineMode } from '../access/engine.js'
import { Router } from 'express'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import { ROLES, type Role } from '../../config/constants.js'
import { sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { conflict, forbidden } from '../../lib/errors.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { audit } from '../audit/service.js'

export const TWO_STAGE_REGISTERS = ['security-deposits', 'clf', 'gst-invoices'] as const
export type TwoStageKey = (typeof TWO_STAGE_REGISTERS)[number]
export type Chain = { verify: Role[]; approve: Role[] }

export const DEFAULT_CHAIN: Chain = { verify: ['Finance Team'], approve: ['Super Admin', 'Admin'] }

type ChainDoc = { _id: string; verify: Role[]; approve: Role[]; updatedAt?: Date; updatedBy?: string; updatedByName?: string }
const schema = new Schema<ChainDoc>({ _id: String, verify: [String], approve: [String], updatedAt: Date, updatedBy: String, updatedByName: String }, { versionKey: false })
export const ChainModel = (mongoose.models.FinanceApprovalChain as mongoose.Model<ChainDoc>) ?? mongoose.model<ChainDoc>('FinanceApprovalChain', schema, 'finance_approval_chain')

export async function getChain(key: string): Promise<Chain> {
  const d = await ChainModel.findById(key, null, sess()).lean()
  return d ? { verify: d.verify as Role[], approve: d.approve as Role[] } : { ...DEFAULT_CHAIN }
}

/** Approval chain of a two-stage register (access_chains key) and the chain transition of a stage. */
export const financeChainKey = (key: string) => `finance.approval.${key}`
const bindingOf = (stage: 'verify' | 'approve') => (stage === 'verify' ? 'Verify' : 'Approve')

/** Throws unless the current user may act at this stage (flag-aware: stored role list, or the approval chain in 'new'). */
export async function assertStageRole(key: string, stage: 'verify' | 'approve', label: string) {
  const a = currentActor()
  if (a.role === 'System') return
  const role: Role = a.role
  // today's rule, verbatim (legacy / shadow)
  const legacy = async () => {
    const chain = await getChain(key)
    if (!chain[stage].includes(role)) {
      const who = chain[stage].join(', ')
      throw forbidden(
        stage === 'verify' ? `${label}: Finance verification is done by ${who}.` : `${label}: the final approval is given by ${who}, after Finance verification.`,
        'APPROVAL_STAGE',
        { stage, allowed: chain[stage] },
      )
    }
  }
  await assertChainStep(a, financeChainKey(key), bindingOf(stage), legacy, undefined, `finance ${key} ${stage}`)
}

/** May this user act at the stage? (UI hint, e.g. GET /finance/approvals canAct) — same flag as assertStageRole, no logging. */
export async function stageAllowed(who: { userId?: string; role?: string; employeeId?: string; franchiseId?: string; ownFranchiseOnly?: boolean }, key: string, stage: 'verify' | 'approve', chain?: Chain) {
  if (!who.role) return false
  if ((await engineMode().catch(() => 'legacy' as const)) === 'new') return eligibleForBindings({ ...who, role: who.role }, financeChainKey(key), [bindingOf(stage)])
  return ((chain ?? (await getChain(key)))[stage] as string[]).includes(who.role)
}

const zRoles = z.array(z.enum(ROLES)).min(1).max(ROLES.length)
const putBody = z.object({ verify: zRoles, approve: zRoles }).refine((b) => !b.verify.includes('Franchisee') && !b.approve.includes('Franchisee'), 'Franchisees cannot verify or approve')

export function approvalChainRouter() {
  const r = Router()
  r.get('/', requireRight('Finance', 'View'), async (_req, res) => {
    const items = await Promise.all(TWO_STAGE_REGISTERS.map(async (key) => ({ key, chainKey: financeChainKey(key), ...(await getChain(key)) })))
    const engine = await engineMode().catch(() => 'legacy' as const)
    // engine 'new': the approval chains decide — this list is read-only (managed in Access control › Approval chains)
    res.json({ items, defaults: DEFAULT_CHAIN, engine, managedByAccessChains: engine === 'new' })
  })
  r.put('/:key', validate({ body: putBody }), async (req, res) => {
    const key = String(req.params.key)
    await assertAccess(req.auth, 'finance.approval-chain', 'Edit', { message: 'Only Super Admin or Admin can change the approval chain' })
    if (!(TWO_STAGE_REGISTERS as readonly string[]).includes(key)) throw forbidden('This register has a single approval step')
    if ((await engineMode().catch(() => 'legacy' as const)) === 'new')
      throw conflict('Managed in Access control › Approval chains: with the new access engine the Finance approval chain is edited there (Super Admin).', 'CHAIN_MANAGED', { chain: financeChainKey(key) })
    const before = await getChain(key)
    const a = currentActor()
    const body = req.valid.body
    await ChainModel.updateOne({ _id: key }, { $set: { verify: body.verify, approve: body.approve, updatedAt: new Date(), updatedBy: a.userId, updatedByName: a.name } }, { upsert: true })
    invalidateChainCache() // the chain finance.approval.<key> follows this list until it is saved in Access control
    await audit({ entity: 'Finance:approval-chain', ref: key, action: 'Finance approval chain changed', before, after: body })
    res.json({ key, ...body })
  })
  return r
}
