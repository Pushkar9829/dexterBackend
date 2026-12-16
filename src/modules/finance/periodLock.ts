// Closed-period lock (Finance spec §8 / §9): once a month is closed, finance records dated in it cannot be created,
// edited or corrected. Super Admin / Admin close a month; only Super Admin reopens it, with a reason. Audited.
import { assertAccess } from '../access/enforce.js'
import { Router } from 'express'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import { sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { conflict } from '../../lib/errors.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { audit } from '../audit/service.js'

type LockDoc = { _id: string; closed: boolean; closedAt?: Date; closedBy?: string; closedByName?: string; reopenedAt?: Date; reopenedBy?: string; reason?: string }
const schema = new Schema<LockDoc>({ _id: String, closed: Boolean, closedAt: Date, closedBy: String, closedByName: String, reopenedAt: Date, reopenedBy: String, reason: String }, { versionKey: false })
export const PeriodLockModel = (mongoose.models.FinancePeriodLock as mongoose.Model<LockDoc>) ?? mongoose.model<LockDoc>('FinancePeriodLock', schema, 'finance_period_locks')

const YM = /^\d{4}-\d{2}$/
export const monthOf = (date: string) => date.slice(0, 7)

/** Throws PERIOD_CLOSED when the month of `date` (YYYY-MM or YYYY-MM-DD) is closed. */
export async function assertPeriodOpen(date: string, label: string) {
  const ym = monthOf(date)
  if (!YM.test(ym)) return
  const d = await PeriodLockModel.findById(ym, null, sess()).lean()
  if (d?.closed) throw conflict(`${label}: ${ym} is a closed finance period — ask a Super Admin to reopen it first`, 'PERIOD_CLOSED', { period: ym })
}

export function periodLockRouter() {
  const r = Router()
  r.get('/', requireRight('Finance', 'View'), async (_req, res) => {
    res.json({ items: await PeriodLockModel.find({}).sort({ _id: -1 }).lean() })
  })
  r.post('/:period/close', requireRight('Finance', 'Approve'), validate({ body: z.object({ reason: z.string().trim().max(300).optional() }) }), async (req, res) => {
    const ym = String(req.params.period)
    if (!YM.test(ym)) throw conflict('Period must be YYYY-MM', 'BAD_PERIOD')
    await assertAccess(req.auth, 'finance.period-lock', 'Close', { message: 'Only Super Admin or Admin can close a finance period' })
    const a = currentActor()
    await PeriodLockModel.updateOne({ _id: ym }, { $set: { closed: true, closedAt: new Date(), closedBy: a.userId, closedByName: a.name, reason: req.valid.body.reason } }, { upsert: true })
    await audit({ entity: 'Finance:period', ref: ym, action: 'Finance period closed', detail: req.valid.body.reason })
    res.json({ period: ym, closed: true })
  })
  r.post('/:period/reopen', validate({ body: z.object({ reason: z.string().trim().min(5).max(300) }) }), async (req, res) => {
    const ym = String(req.params.period)
    await assertAccess(req.auth, 'finance.period-lock', 'Control', { message: 'Only Super Admin can reopen a closed finance period' })
    const a = currentActor()
    await PeriodLockModel.updateOne({ _id: ym }, { $set: { closed: false, reopenedAt: new Date(), reopenedBy: a.userId, reason: req.valid.body.reason } }, { upsert: true })
    await audit({ entity: 'Finance:period', ref: ym, action: 'Finance period reopened', detail: req.valid.body.reason })
    res.json({ period: ym, closed: false })
  })
  return r
}
