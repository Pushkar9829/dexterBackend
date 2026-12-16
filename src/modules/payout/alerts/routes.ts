import { Router, type NextFunction, type Request, type Response } from 'express'
import { moduleRight } from '../../access/enforce.js'
import { z } from 'zod'
import { sess, withTransaction } from '../../../db/transaction.js'
import { currentActor } from '../../../lib/context.js'
import { conflict, forbidden, unauthorized } from '../../../lib/errors.js'
import { validate } from '../../../lib/validate.js'
import { requireRight } from '../../../middleware/rbac.js'
import { audit } from '../../audit/service.js'
import { ALERT_REVIEW_STATUSES, PayoutAlertReview } from './model.js'

/**
 * /payout/alert-reviews — server copy of the acknowledge / dismiss decisions on the payout analytics alerts.
 * Read: Finance View. Review: Finance Approve OR Finance Edit (the current page's `can('Approve') || can('Edit')`).
 * A review is final (one decision per alert id); dismissing needs a reason. Every review is audited.
 */
export const alertReviewsRouter = Router()
const HIDE = { _id: 0 } as const

async function canReview(req: Request, _res: Response, next: NextFunction) {
  const role = req.auth?.role
  if (!role) throw unauthorized()
  if (!(await moduleRight(req.auth!, 'Finance', 'Approve')) && !(await moduleRight(req.auth!, 'Finance', 'Edit'))) throw forbidden(`Your role (${role}) cannot review payout alerts (needs Finance Approve or Edit).`, 'FORBIDDEN', { module: 'Finance', action: 'Approve|Edit' })
  next()
}

alertReviewsRouter.get('/', requireRight('Finance', 'View'), validate({ query: z.object({ month: z.string().max(20).optional() }) }), async (req, res) => {
  const q = req.valid.query as { month?: string }
  const items = await PayoutAlertReview.find(q.month ? { month: q.month } : {}, HIDE).sort({ at: -1 }).limit(10_000).lean()
  res.json({ items })
})

const reviewBody = z
  .object({
    alertId: z.string().trim().min(3).max(300),
    status: z.enum(ALERT_REVIEW_STATUSES),
    note: z.string().trim().max(300).default(''),
    type: z.string().trim().max(80).default(''),
    month: z.string().trim().max(20).default(''),
    ref: z.string().trim().max(200).default(''),
  })
  .strict()
  .refine((b) => b.status !== 'Dismissed' || b.note.length >= 3, { path: ['note'], message: 'A reason is required to dismiss an alert' })

alertReviewsRouter.post('/', canReview, validate({ body: reviewBody }), async (req, res) => {
  const b = req.valid.body as z.infer<typeof reviewBody>
  const a = currentActor()
  const out = await withTransaction(async () => {
    const existing = await PayoutAlertReview.findOne({ alertId: b.alertId }, HIDE, sess()).lean()
    if (existing) throw conflict(`This alert was already ${existing.status.toLowerCase()} by ${existing.reviewer.name}`, 'ALREADY_REVIEWED', { review: existing })
    const [d] = await PayoutAlertReview.create([{ ...b, note: b.note || undefined, reviewer: { userId: a.userId, name: a.name }, at: new Date() }], sess())
    const { _id, ...plain } = d!.toObject()
    void _id
    await audit({ entity: 'PayoutAlertReview', ref: b.alertId, action: `Payout alert ${b.status.toLowerCase()}`, detail: [b.type, b.ref, b.note].filter(Boolean).join(' · ') || undefined, before: { status: 'Open' }, after: plain })
    return plain
  })
  res.status(201).json(out)
})
