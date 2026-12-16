// Finance staff data scope (Finance spec §9 "staff see only their assigned sites / PAN groups"). A Super Admin or
// Admin can restrict a staff user to franchises, PAN groups or sites; users without a scope keep the company-wide
// view (today's behaviour). Applied to every finance register list and record read (engine) and to the summaries.
import { assertAccess } from '../access/enforce.js'
import { Router, type Request } from 'express'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import { sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { audit } from '../audit/service.js'
import { FranchiseGroup } from './groups.js'

type ScopeDoc = { _id: string; userName?: string; frIds: string[]; groupIds: string[]; siteIds: string[]; updatedAt?: Date; updatedBy?: string }
const schema = new Schema<ScopeDoc>({ _id: String, userName: String, frIds: [String], groupIds: [String], siteIds: [String], updatedAt: Date, updatedBy: String }, { versionKey: false })
export const FinanceScope = (mongoose.models.FinanceScope as mongoose.Model<ScopeDoc>) ?? mongoose.model<ScopeDoc>('FinanceScope', schema, 'finance_user_scope')

/** Mongo filter on finance records for the current user ({} = no restriction). */
export async function financeScopeFilter(userId?: string): Promise<Record<string, unknown>> {
  if (!userId || userId === 'SYSTEM') return {}
  const s = await FinanceScope.findById(userId, null, sess()).lean()
  if (!s || (!s.frIds.length && !s.groupIds.length && !s.siteIds.length)) return {}
  const fromGroups = s.groupIds.length ? (await FranchiseGroup.find({ groupId: { $in: s.groupIds } }, { members: 1 }, sess()).lean()).flatMap((g) => g.members) : []
  const frIds = [...new Set([...s.frIds, ...fromGroups])]
  const or: Record<string, unknown>[] = []
  if (frIds.length) or.push({ frId: { $in: frIds } })
  if (s.siteIds.length) or.push({ siteId: { $in: s.siteIds } })
  return { $or: or }
}
export const scopeOfReq = (req: Request) => financeScopeFilter(req.auth?.userId ?? currentActor().userId)

export function financeScopeRouter() {
  const r = Router()
  // phase 4: catalogue key finance.data-scopes (legacy: Super Admin / Admin)
  const admin = (req: Request, action: 'View' | 'Edit') => assertAccess(req.auth, 'finance.data-scopes', action, { message: 'Only Super Admin or Admin can set finance data scopes' })
  r.get('/', requireRight('Finance', 'View'), async (req, res) => {
    await admin(req, 'View')
    res.json({ items: await FinanceScope.find({}).lean() })
  })
  r.put('/:userId', validate({ body: z.object({ userName: z.string().max(120).optional(), frIds: z.array(z.string()).default([]), groupIds: z.array(z.string()).default([]), siteIds: z.array(z.string()).default([]) }) }), async (req, res) => {
    await admin(req, 'Edit')
    const id = String(req.params.userId)
    const before = await FinanceScope.findById(id).lean()
    const b = req.valid.body
    await FinanceScope.updateOne({ _id: id }, { $set: { ...b, updatedAt: new Date(), updatedBy: currentActor().userId } }, { upsert: true })
    await audit({ entity: 'Finance:scope', ref: id, action: 'Finance data scope changed', before, after: b })
    res.json({ userId: id, ...b })
  })
  return r
}
