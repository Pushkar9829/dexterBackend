// Franchise daily indent / cash withdrawal submissions (Operations spec §2.1): the franchise app submits the day's
// indent and cash withdrawal per ATM; the CBR (Full Funding) / Cash Loading (Self Funding) record for that ATM and
// date takes these values when the entry leaves them blank, and the submission is marked as used by that record.
// Staff can look up a submission (prefill) before typing the record.
import mongoose, { Schema } from 'mongoose'
import { Router, type Request } from 'express'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { conflict, forbidden, unauthorized } from '../../lib/errors.js'
import { paginate, paginationQuery } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import type { NextFunction, Response } from 'express'
import { opsAllowed } from '../opsperm/service.js'
import type { OpsAction } from '../rbac/defaults.js'
import { findSite } from './shared.js'

export type CashSubmissionDoc = {
  submissionId: string
  frId: string
  siteId: string
  atmId: string
  date: string
  funding: 'Full Funding' | 'Self Funding' | 'Other'
  dailyIndentPaise: number
  cashWithdrawalPaise: number
  note?: string
  by: string
  byName: string
  submittedAt: Date
  usedBy?: string
  usedAt?: Date
  history: { at: Date; by: string; text: string }[]
}
const CashSubmissionSchema = new Schema<CashSubmissionDoc>(
  {
    submissionId: { type: String, required: true, unique: true },
    frId: { type: String, index: true }, siteId: String, atmId: { type: String, index: true }, date: { type: String, index: true },
    funding: String, dailyIndentPaise: { type: Number, default: 0 }, cashWithdrawalPaise: { type: Number, default: 0 }, note: String,
    by: String, byName: String, submittedAt: Date, usedBy: String, usedAt: Date,
    history: [{ _id: false, at: Date, by: String, text: String }],
  },
  { timestamps: true },
)
CashSubmissionSchema.index({ atmId: 1, date: 1 }, { unique: true })
export const FranchiseCashSubmission = mongoose.model<CashSubmissionDoc>('FranchiseCashSubmission', CashSubmissionSchema, 'franchise_cash_submissions')

const fundingOf = (t?: string): CashSubmissionDoc['funding'] => (t === 'FFM' ? 'Full Funding' : t === 'SF' ? 'Self Funding' : 'Other')

/** Franchise submits / corrects the day's indent and withdrawal (until a CBR / Cash Loading record has used it). */
export async function submitCash(frId: string, i: { atmId: string; date: string; dailyIndentPaise: number; cashWithdrawalPaise: number; note?: string }) {
  return withTransaction(async () => {
    const actor = currentActor()
    const site = await findSite(i.atmId)
    if (site.frId !== frId) throw forbidden('This ATM belongs to another franchise.', 'NOT_OWN_FRANCHISE')
    const prev = await FranchiseCashSubmission.findOne({ atmId: site.atmId, date: i.date }, null, sess())
    if (prev?.usedBy) throw conflict(`The ${i.date} submission for ${site.atmId} is already in ${prev.usedBy}; ask CRM for a correction.`, 'SUBMISSION_USED', { usedBy: prev.usedBy })
    const now = new Date()
    if (prev) {
      const before = prev.toObject()
      Object.assign(prev, { dailyIndentPaise: i.dailyIndentPaise, cashWithdrawalPaise: i.cashWithdrawalPaise, note: i.note, by: actor.userId, byName: actor.name, submittedAt: now })
      prev.history.push({ at: now, by: actor.name, text: 'Resubmitted' })
      await prev.save(sess())
      await audit({ entity: 'FranchiseCashSubmission', ref: prev.submissionId, action: 'Indent / withdrawal resubmitted', before, after: prev.toObject() })
      return prev.toObject()
    }
    const submissionId = await nextId('FCS', 6)
    const [doc] = await FranchiseCashSubmission.create(
      [{ submissionId, frId, siteId: site.siteId, atmId: site.atmId, date: i.date, funding: fundingOf(site.siteType), dailyIndentPaise: i.dailyIndentPaise, cashWithdrawalPaise: i.cashWithdrawalPaise, note: i.note, by: actor.userId, byName: actor.name, submittedAt: now, history: [{ at: now, by: actor.name, text: 'Submitted from the franchise app' }] }],
      sess(),
    )
    await audit({ entity: 'FranchiseCashSubmission', ref: submissionId, action: 'Indent / withdrawal submitted', after: doc!.toObject() })
    return doc!.toObject()
  })
}

/** The franchise app submission for an ATM / date (inside the caller's transaction). */
export async function findCashSubmission(atmId: string, date: string) {
  return FranchiseCashSubmission.findOne({ atmId: atmId.trim().toUpperCase(), date }, null, sess()).lean()
}

/** Mark the submission as used by a record (CBR / Cash Loading draft) — called inside the record's transaction. */
export async function markSubmissionUsed(submissionId: string, recordId: string) {
  const at = new Date()
  await FranchiseCashSubmission.updateOne({ submissionId }, { $set: { usedBy: recordId, usedAt: at }, $push: { history: { at, by: currentActor().name, text: `Used in ${recordId}` } } }, sess())
}

const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const zPaise = z.number().int().min(0).max(1e12)
const submitBody = z.object({ atmId: z.string().trim().min(1).max(40), date: zDate, dailyIndentPaise: zPaise, cashWithdrawalPaise: zPaise, note: z.string().trim().max(500).optional() })
const listQ = paginationQuery.extend({ atmId: z.string().max(40).optional(), date: zDate.optional(), from: zDate.optional(), to: zDate.optional(), frId: z.string().max(40).optional(), used: z.enum(['yes', 'no']).optional() })
type ListQ = z.infer<typeof listQ>
async function list(q: ListQ, scope: Record<string, unknown>) {
  const f: Record<string, unknown> = { ...scope }
  if (q.atmId) f.atmId = q.atmId.toUpperCase()
  if (q.frId && !scope.frId) f.frId = q.frId
  if (q.date) f.date = q.date
  else if (q.from || q.to) f.date = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  if (q.used) f.usedBy = q.used === 'yes' ? { $exists: true } : { $exists: false }
  return paginate(FranchiseCashSubmission, f, q, { defaultSort: '-date' })
}

/** Either cash register (CBR for Full Funding, Cash Loading for Self Funding) grants the action. */
const cashOps = (...acts: OpsAction[]) => async (req: Request, _res: Response, next: NextFunction) => {
  const a = req.auth
  if (!a) throw unauthorized()
  for (const m of ['CBR', 'Cash Loading'] as const) for (const act of acts) if (await opsAllowed({ role: a.role, employeeId: a.employeeId }, m, act)) return next()
  throw forbidden(`Your Operations role cannot ${acts.join(' / ').toLowerCase()} in CBR / Cash Loading.`, 'OPS_FORBIDDEN', { module: 'CBR', actions: acts })
}

/** /my/cash-submissions — franchise app (Raise rights on either cash register: CBR or Cash Loading Create). */
export const cashSubmissionSelfRouter = Router()
const frOf = (req: Request) => req.auth!.franchiseId ?? '__none__'
cashSubmissionSelfRouter.get('/', cashOps('View Own', 'Create'), validate({ query: listQ }), async (req, res) => res.json(await list(req.valid.query, { frId: frOf(req) })))
cashSubmissionSelfRouter.post('/', cashOps('Create'), validate({ body: submitBody }), async (req, res) => res.status(201).json(await submitCash(frOf(req), req.valid.body)))

/** /cash-submissions — staff view and prefill (CBR View). */
export const cashSubmissionRouter = Router()
cashSubmissionRouter.get('/', cashOps('View'), validate({ query: listQ }), async (req, res) => res.json(await list(req.valid.query, {})))
cashSubmissionRouter.get('/prefill', cashOps('View'), validate({ query: z.object({ atmId: z.string().trim().min(1).max(40), date: zDate }) }), async (req, res) => {
  const s = await findCashSubmission(req.valid.query.atmId, req.valid.query.date)
  res.json(s ? { found: true, submissionId: s.submissionId, dailyIndentPaise: s.dailyIndentPaise, cashWithdrawalPaise: s.cashWithdrawalPaise, submittedAt: s.submittedAt, byName: s.byName, usedBy: s.usedBy } : { found: false })
})
