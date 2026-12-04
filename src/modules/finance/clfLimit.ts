// CLF dynamic limit (Finance spec §4.5–4.7): for Self Funding sites the approved CLF is the franchise's cash-loading
// limit, linked to the Cash Loading Register. Server-calculated from APPROVED CLF only (drafts never count):
//   limit     = approved CLF for the franchise's Self Funding sites
//   utilized  = Cash Loading amounts in progress (submitted, not yet approved or rejected) on those sites
//   available = limit − utilized   (kept apart from the ATM's physical cash balance)
// Every change of a franchise's limit is written to `dynamic_limit_log` with old / new values (on CLF approval or
// correction). Over-limit = utilized > limit → alert (workflow task to Finance) and listed in /finance/clf-limits.
import { Router } from 'express'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import { sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { forbidden } from '../../lib/errors.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { CashLoadingRecord } from '../cashloading/model.js'
import { Site } from '../sites/model.js'
import { emitWorkflow } from '../workflow/service.js'
import { financeModel } from './engine.js'

type LogDoc = { frId: string; at: Date; oldLimit: number; newLimit: number; reason: string; ref?: string; by: string; byName: string }
const logSchema = new Schema<LogDoc>({ frId: { type: String, index: true }, at: Date, oldLimit: Number, newLimit: Number, reason: String, ref: String, by: String, byName: String }, { versionKey: false })
export const DynamicLimitLog = (mongoose.models.DynamicLimitLog as mongoose.Model<LogDoc>) ?? mongoose.model<LogDoc>('DynamicLimitLog', logSchema, 'dynamic_limit_log')

const IN_PROGRESS = ['Pending Verification', 'Pending Approval', 'Returned for Correction']
export const isSelfFunding = (siteType?: string) => siteType === 'SF'

export type Limit = { frId: string; limit: number; utilized: number; available: number; overLimit: boolean; sites: string[] }

/** Limits for one franchise or all franchises with Self Funding sites (amounts in paise). */
export async function dynamicLimits(frId?: string): Promise<Limit[]> {
  const sites = await Site.find({ siteType: 'SF', ...(frId ? { frId } : {}) }, { _id: 0, siteId: 1, atmId: 1, frId: 1 }, sess()).lean()
  const byFr = new Map<string, { siteIds: string[]; atmIds: string[] }>()
  for (const s of sites) {
    const e = byFr.get(s.frId) ?? { siteIds: [], atmIds: [] }
    e.siteIds.push(s.siteId)
    e.atmIds.push(s.atmId)
    byFr.set(s.frId, e)
  }
  const out: Limit[] = []
  for (const [fr, e] of byFr) {
    const clf = await financeModel<any>('clf').find({ status: 'Approved', siteId: { $in: e.siteIds } }, { data: 1 }, sess()).lean()
    const limit = clf.reduce((a, r) => a + (Number(r.data?.clfAmount) || 0), 0)
    const pending = await CashLoadingRecord.find({ atmId: { $in: e.atmIds }, status: { $in: IN_PROGRESS } }, { amountPaise: 1 }, sess()).lean()
    const utilized = pending.reduce((a, r) => a + (r.amountPaise || 0), 0)
    out.push({ frId: fr, limit, utilized, available: Math.max(0, limit - utilized), overLimit: utilized > limit, sites: e.siteIds })
  }
  return out.sort((a, b) => Number(b.overLimit) - Number(a.overLimit) || a.frId.localeCompare(b.frId))
}

/** Recalculate after a CLF approval / correction and log the old → new limit. */
/** `delta` covers the record being approved / reopened in the same transaction (not yet saved). */
export async function recordLimitChange(frId: string | undefined, reason: string, ref?: string, delta = 0) {
  if (!frId) return
  const [now] = await dynamicLimits(frId)
  if (!now) return
  const last = await DynamicLimitLog.findOne({ frId }, null, { sort: { at: -1 }, ...sess() }).lean()
  const oldLimit = last?.newLimit ?? 0
  const newLimit = now.limit + delta
  if (oldLimit === newLimit) return
  const a = currentActor()
  await DynamicLimitLog.create([{ frId, at: new Date(), oldLimit, newLimit, reason, ref, by: a.userId, byName: a.name }], sess())
}

/** Over-limit check: raises a Finance task per franchise whose in-progress loading exceeds the approved CLF. */
export async function overLimitAlerts() {
  const over = (await dynamicLimits()).filter((l) => l.overLimit)
  for (const l of over)
    await emitWorkflow({
      module: 'Finance', event: 'Submit', refId: `LIMIT-${l.frId}`, frId: l.frId,
      vars: { Current_Status: `Cash loading ₹${(l.utilized / 100).toLocaleString('en-IN')} exceeds the approved CLF limit ₹${(l.limit / 100).toLocaleString('en-IN')}` },
      nextAction: { title: `Over CLF limit: ${l.frId}`, dueHours: 24 },
    })
  return { overLimit: over.length }
}

export function clfLimitRouter() {
  const r = Router()
  r.get('/', requireRight('Finance', 'View'), validate({ query: z.object({ frId: z.string().optional() }).passthrough() }), async (req, res) => {
    const items = await dynamicLimits((req.valid.query as any).frId)
    res.json({ items, overLimit: items.filter((i) => i.overLimit).length })
  })
  r.get('/:frId/log', requireRight('Finance', 'View'), async (req, res) => {
    res.json({ items: await DynamicLimitLog.find({ frId: String(req.params.frId) }).sort({ at: -1 }).limit(200).lean() })
  })
  r.post('/check', requireRight('Finance', 'Approve'), async (req, res) => {
    if (!req.auth) throw forbidden()
    res.json(await overLimitAlerts())
  })
  return r
}
