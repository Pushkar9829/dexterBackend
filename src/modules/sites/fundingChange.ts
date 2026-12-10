// Funding-model change control on the Site Master (Operations spec §19.1). The site type (FFM = Full Funding,
// SF = Self Funding, BM, CRA) decides which cash register applies, so it is never edited directly: a change request
// carries the new type, an effective date and a reason, a different user approves it (maker-checker), and the change
// is applied on the effective date (immediately when that date has arrived, else by the daily job). Every step is
// audited. Existing CBR / Cash Loading records keep their own fundingModel snapshot (§19.1: history never moves).
import { Router } from 'express'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor, SYSTEM_ACTOR } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireAction, requireMasterAccess } from '../../middleware/rbac.js'
import { audit } from '../audit/service.js'
import { emitWorkflow } from '../workflow/service.js'
import { Site } from './model.js'

export const SITE_TYPES = ['FFM', 'SF', 'BM', 'CRA'] as const
export const FUNDING_LABEL: Record<string, string> = { FFM: 'Full Funding', SF: 'Self Funding', BM: 'Business Model', CRA: 'CRA' }
export const FUNDING_CHANGE_STATUSES = ['Pending Approval', 'Approved', 'Applied', 'Rejected', 'Cancelled'] as const
export type FundingChangeStatus = (typeof FUNDING_CHANGE_STATUSES)[number]

export type FundingChangeDoc = {
  changeId: string
  siteId: string
  atmId: string
  frId: string
  fromType: string
  toType: string
  effectiveDate: string
  reason: string
  status: FundingChangeStatus
  requestedBy: string
  requestedByName: string
  requestedAt: Date
  decidedBy?: string
  decidedByName?: string
  decidedAt?: Date
  decisionNote?: string
  appliedAt?: Date
  history: { at: Date; by: string; text: string }[]
}
const FundingChangeSchema = new Schema<FundingChangeDoc>(
  {
    changeId: { type: String, required: true, unique: true },
    siteId: { type: String, required: true, index: true },
    atmId: { type: String, index: true },
    frId: String,
    fromType: String,
    toType: String,
    effectiveDate: { type: String, index: true },
    reason: String,
    status: { type: String, enum: FUNDING_CHANGE_STATUSES, index: true },
    requestedBy: String,
    requestedByName: String,
    requestedAt: Date,
    decidedBy: String,
    decidedByName: String,
    decidedAt: Date,
    decisionNote: String,
    appliedAt: Date,
    history: [{ _id: false, at: Date, by: String, text: String }],
  },
  { versionKey: false, timestamps: true },
)
export const SiteFundingChange = mongoose.model<FundingChangeDoc>('SiteFundingChange', FundingChangeSchema, 'site_funding_changes')

const todayIst = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)
const label = (t: string) => `${FUNDING_LABEL[t] ?? t} (${t})`

export async function requestFundingChange(siteId: string, input: { toType: string; effectiveDate: string; reason: string }) {
  return withTransaction(async () => {
    const s = await Site.findOne({ siteId }, { siteId: 1, atmId: 1, frId: 1, siteType: 1 }, sess()).lean()
    if (!s) throw notFound('Site')
    if (s.siteType === input.toType) throw badRequest(`The site is already ${label(input.toType)}`, undefined, 'NO_CHANGE')
    if (input.effectiveDate < todayIst()) throw badRequest('The effective date cannot be in the past', undefined, 'INVALID_DATE')
    const open = await SiteFundingChange.findOne({ siteId, status: { $in: ['Pending Approval', 'Approved'] } }, { changeId: 1 }, sess()).lean()
    if (open) throw conflict(`Funding change ${open.changeId} is still open for this site`, 'CHANGE_OPEN', { changeId: open.changeId })
    const a = currentActor()
    const now = new Date()
    const changeId = await nextId('SFC', 5)
    const [doc] = await SiteFundingChange.create(
      [{
        changeId, siteId, atmId: s.atmId, frId: s.frId, fromType: s.siteType, toType: input.toType, effectiveDate: input.effectiveDate, reason: input.reason.trim(), status: 'Pending Approval',
        requestedBy: a.userId, requestedByName: a.name, requestedAt: now, history: [{ at: now, by: a.name, text: `Requested ${label(s.siteType)} → ${label(input.toType)} from ${input.effectiveDate}: ${input.reason.trim()}` }],
      }],
      sess(),
    )
    await audit({ entity: 'Site', ref: siteId, action: 'Funding model change requested', detail: `${changeId}: ${s.siteType} → ${input.toType} from ${input.effectiveDate} — ${input.reason.trim()}` })
    await emitWorkflow({ module: 'Master Data', event: 'Submit', refId: changeId, frId: s.frId, vars: { Site_ID: siteId, ATM_ID: s.atmId, Current_Status: 'Funding change pending approval' }, nextAction: { title: `Approve funding model change ${changeId} (${s.atmId}: ${s.siteType} → ${input.toType})`, dueHours: 48, priority: 'High' } })
    return doc!.toObject()
  })
}

/** Apply one approved change whose effective date has arrived (inside the caller's transaction). */
async function applyChange(c: mongoose.HydratedDocument<FundingChangeDoc>, by: string) {
  const s = await Site.findOne({ siteId: c.siteId }, null, sess())
  if (!s) throw notFound('Site')
  const before = s.siteType
  s.siteType = c.toType
  s.siteTypeDefaulted = false
  await s.save(sess())
  c.status = 'Applied'
  c.appliedAt = new Date()
  c.history.push({ at: c.appliedAt, by, text: `Applied: site type ${label(before)} → ${label(c.toType)} (effective ${c.effectiveDate})` })
  await c.save(sess())
  await audit({ entity: 'Site', ref: c.siteId, action: 'Funding model changed', detail: `${c.changeId} effective ${c.effectiveDate}`, before: { siteType: before }, after: { siteType: c.toType } })
}

export async function decideFundingChange(changeId: string, decision: 'Approved' | 'Rejected', note?: string) {
  return withTransaction(async () => {
    const c = await SiteFundingChange.findOne({ changeId }, null, sess())
    if (!c) throw notFound('Funding change')
    if (c.status !== 'Pending Approval') throw conflict(`Funding change is ${c.status}`, 'INVALID_STATE')
    const a = currentActor()
    if (c.requestedBy === a.userId) throw forbidden('Maker-checker: the requester cannot approve or reject this change.', 'MAKER_CHECKER')
    if (decision === 'Rejected' && !(note ?? '').trim()) throw badRequest('A reason is mandatory to reject', undefined, 'REASON_REQUIRED')
    c.status = decision
    c.decidedBy = a.userId
    c.decidedByName = a.name
    c.decidedAt = new Date()
    c.decisionNote = note?.trim() || undefined
    c.history.push({ at: c.decidedAt, by: a.name, text: `${decision}${note ? `: ${note.trim()}` : ''}` })
    await c.save(sess())
    await audit({ entity: 'Site', ref: c.siteId, action: `Funding model change ${decision.toLowerCase()}`, detail: `${c.changeId}${note ? ` — ${note}` : ''}` })
    if (decision === 'Approved' && c.effectiveDate <= todayIst()) await applyChange(c, a.name)
    await emitWorkflow({ module: 'Master Data', event: decision === 'Approved' ? 'Approve' : 'Reject', refId: c.changeId, frId: c.frId, vars: { Site_ID: c.siteId, ATM_ID: c.atmId, Current_Status: c.status } })
    return c.toObject()
  })
}

export async function cancelFundingChange(changeId: string, reason: string) {
  return withTransaction(async () => {
    const c = await SiteFundingChange.findOne({ changeId }, null, sess())
    if (!c) throw notFound('Funding change')
    if (c.status !== 'Pending Approval' && c.status !== 'Approved') throw conflict(`Funding change is ${c.status}`, 'INVALID_STATE')
    const a = currentActor()
    c.status = 'Cancelled'
    c.history.push({ at: new Date(), by: a.name, text: `Cancelled: ${reason}` })
    await c.save(sess())
    await audit({ entity: 'Site', ref: c.siteId, action: 'Funding model change cancelled', detail: `${c.changeId} — ${reason}` })
    return c.toObject()
  })
}

/** Daily job: apply approved changes whose effective date has arrived. Idempotent. */
export async function applyDueFundingChanges(today = todayIst()) {
  const due = await SiteFundingChange.find({ status: 'Approved', effectiveDate: { $lte: today } }, { changeId: 1 }).lean()
  let applied = 0
  for (const { changeId } of due) {
    try {
      await withTransaction(async () => {
        const c = await SiteFundingChange.findOne({ changeId, status: 'Approved' }, null, sess())
        if (!c) return
        await applyChange(c, SYSTEM_ACTOR.name)
      })
      applied++
    } catch (err) {
      logger.error({ err, changeId }, 'funding change apply failed')
    }
  }
  return { due: due.length, applied }
}

// ── Routes (mounted at /site-funding-changes) ──
export const fundingChangeRouter = Router()
const zIso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
fundingChangeRouter.get('/', requireMasterAccess('project', 'finance'), validate({ query: paginationQuery.extend({ siteId: z.string().optional(), atmId: z.string().toUpperCase().optional(), status: z.enum(FUNDING_CHANGE_STATUSES).optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(SiteFundingChange, { ...pickFilters(q, ['siteId', 'atmId', 'status']), ...textFilter(q.q, ['changeId', 'siteId', 'atmId', 'reason']) }, q, { defaultSort: '-requestedAt', projection: { _id: 0 } }))
})
fundingChangeRouter.post('/', requireMasterAccess('project'), requireAction('Edit'), validate({ body: z.object({ siteId: z.string().trim().min(1), toType: z.enum(SITE_TYPES), effectiveDate: zIso, reason: z.string().trim().min(5).max(500) }) }), async (req, res) => {
  const { siteId, ...b } = req.valid.body
  res.status(201).json(await requestFundingChange(siteId, b))
})
fundingChangeRouter.post('/:id/decision', requireMasterAccess('project'), requireAction('Approve'), validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), note: z.string().trim().max(500).optional() }) }), async (req, res) => {
  res.json(await decideFundingChange(String(req.params.id), req.valid.body.decision, req.valid.body.note))
})
fundingChangeRouter.post('/:id/cancel', requireMasterAccess('project'), requireAction('Edit'), validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await cancelFundingChange(String(req.params.id), req.valid.body.reason))
})
