// Finance approval chain (Finance spec §3.4 / §4.4 / §5.10 / §7.1): two-stage registers (SD, CLF, GST invoices) go
//   Submitted (pending at Finance) ──verify──▶ Verified (pending at Admin) ──approve──▶ Approved
// Which roles may verify and which may give the final approval is configurable per register (Super Admin / Admin),
// stored in `finance_approval_chain`. Maker, verifier and approver are always three different people (engine).
import { assertAccess } from '../access/enforce.js'
import { Router } from 'express'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import { ROLES, type Role } from '../../config/constants.js'
import { sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { forbidden } from '../../lib/errors.js'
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

/** Throws unless the current user's role is allowed at this stage. */
export async function assertStageRole(key: string, stage: 'verify' | 'approve', label: string) {
  const a = currentActor()
  if (a.role === 'System') return
  const chain = await getChain(key)
  if (!chain[stage].includes(a.role)) {
    const who = chain[stage].join(', ')
    throw forbidden(
      stage === 'verify' ? `${label}: Finance verification is done by ${who}.` : `${label}: the final approval is given by ${who}, after Finance verification.`,
      'APPROVAL_STAGE',
      { stage, allowed: chain[stage] },
    )
  }
}

const zRoles = z.array(z.enum(ROLES)).min(1).max(ROLES.length)
const putBody = z.object({ verify: zRoles, approve: zRoles }).refine((b) => !b.verify.includes('Franchisee') && !b.approve.includes('Franchisee'), 'Franchisees cannot verify or approve')

export function approvalChainRouter() {
  const r = Router()
  r.get('/', requireRight('Finance', 'View'), async (_req, res) => {
    const items = await Promise.all(TWO_STAGE_REGISTERS.map(async (key) => ({ key, ...(await getChain(key)) })))
    res.json({ items, defaults: DEFAULT_CHAIN })
  })
  r.put('/:key', validate({ body: putBody }), async (req, res) => {
    const key = String(req.params.key)
    await assertAccess(req.auth, 'finance.approval-chain', 'Edit', { message: 'Only Super Admin or Admin can change the approval chain' })
    if (!(TWO_STAGE_REGISTERS as readonly string[]).includes(key)) throw forbidden('This register has a single approval step')
    const before = await getChain(key)
    const a = currentActor()
    const body = req.valid.body
    await ChainModel.updateOne({ _id: key }, { $set: { verify: body.verify, approve: body.approve, updatedAt: new Date(), updatedBy: a.userId, updatedByName: a.name } }, { upsert: true })
    await audit({ entity: 'Finance:approval-chain', ref: key, action: 'Finance approval chain changed', before, after: body })
    res.json({ key, ...body })
  })
  return r
}
