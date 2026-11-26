// §21 open finance rules — one configurable document ('default'). A null value = PENDING CLIENT DECISION; calculations
// read the document and either use the decided value or fall back to the documented provisional behaviour (flagged).
import { Router } from 'express'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import { sess, withTransaction } from '../../../db/transaction.js'
import { currentActor } from '../../../lib/context.js'
import { badRequest } from '../../../lib/errors.js'
import { validate } from '../../../lib/validate.js'
import { audit } from '../../audit/service.js'
import { canSignOffRules, canView, zPaise, zPct } from '../common.js'

export type FinanceRules = {
  tlEligibleProfitBasis: string | null
  tlShareType: 'Percentage' | 'Fixed' | 'Both' | null
  tlSharePct: number | null
  tlShareFixed: number | null // paise
  tlAllocation: 'Site-wise' | 'Consolidated' | null
  mfShareRule: string | null
  bmOwnership: 'Direct MF' | 'Super MF with MF operating' | null
  superMfBmShare: string | null
  rentAlreadyDeducted: boolean | null
  partnerShareBasis: 'Gross payout' | 'Post-rent payout' | 'Post-expense profit' | null
  staffExpenseMode: 'Direct site entry' | 'Allocation across sites' | null
  expenseAccounting: 'Accrual' | 'Cash' | 'Both' | null
  tdsRates: number[]
  negativeProfitTreatment: 'Carry forward' | 'Recover next month' | 'Write off' | 'Hold' | null
  expenseApprovalLimit: number | null // paise
  varianceTolerance: number | null // paise
  updatedAt: Date
  updatedBy: string
  history: { at: Date; by: string; changes: Record<string, { from: unknown; to: unknown }>; note?: string }[]
}
export const RULE_LABELS: Record<string, string> = {
  tlEligibleProfitBasis: '01 · Exact definition of eligible Franchise profit for TL sharing',
  tlShareType: '02 · Team Leader share type',
  tlSharePct: '02 · Team Leader share %',
  tlShareFixed: '02 · Team Leader fixed share',
  tlAllocation: '03 · TL allocation (site-wise / consolidated)',
  mfShareRule: '04 · Approved MF / Super MF commercial sharing rule',
  bmOwnership: '05 · BM site ownership',
  superMfBmShare: '06 · Super MF separate BM share',
  rentAlreadyDeducted: '07 · Rent already deducted from received payout?',
  partnerShareBasis: '08 · Partner share basis',
  staffExpenseMode: '09 · Staff expenses mode',
  expenseAccounting: '10 · Expense accounting',
  negativeProfitTreatment: '12 · Negative profit / carry-forward treatment',
  expenseApprovalLimit: '13 · Expense approval limit',
  varianceTolerance: '14 · Approved reconciliation variance tolerance',
}
/** What every calculation does while a rule is still pending (documented in docs/api/finance.md). */
export const PROVISIONAL_BEHAVIOUR: Record<string, string> = {
  tlEligibleProfitBasis: 'TL eligible profit = Σ MF revenue of the TL sites on the month payout lines (flagged PROVISIONAL).',
  tlShareType: 'Only the value on an approved TL rule is used; rules without a value are "Rule pending Finance approval".',
  tlSharePct: 'Not applied — a TL rule with value 0 computes no share.',
  tlShareFixed: 'Not applied — a TL rule with value 0 computes no share.',
  tlAllocation: 'Shares are stored per TL (consolidated over the rule sites).',
  rentAlreadyDeducted: 'Rent is deducted in BM P&L unless the BM payout records rentDeductedAtSource > 0.',
  negativeProfitTreatment: 'Lines with negative net are put On Hold at release (not paid, not carried forward).',
  expenseApprovalLimit: 'Every BM expense needs checker approval (no auto-approval limit).',
  varianceTolerance: 'Zero tolerance: any paisa difference between sources is a variance.',
}

const RulesSchema = new Schema<FinanceRules & { _id: string }>(
  {
    _id: { type: String, default: 'default' },
    tlEligibleProfitBasis: { type: String, default: null },
    tlShareType: { type: String, default: null },
    tlSharePct: { type: Number, default: null },
    tlShareFixed: { type: Number, default: null },
    tlAllocation: { type: String, default: null },
    mfShareRule: { type: String, default: null },
    bmOwnership: { type: String, default: null },
    superMfBmShare: { type: String, default: null },
    rentAlreadyDeducted: { type: Boolean, default: null },
    partnerShareBasis: { type: String, default: null },
    staffExpenseMode: { type: String, default: null },
    expenseAccounting: { type: String, default: null },
    tdsRates: { type: [Number], default: [0, 1, 2, 5, 10, 18] },
    negativeProfitTreatment: { type: String, default: null },
    expenseApprovalLimit: { type: Number, default: null },
    varianceTolerance: { type: Number, default: null },
    updatedAt: Date,
    updatedBy: String,
    history: [{ _id: false, at: Date, by: String, changes: Schema.Types.Mixed, note: String }],
  },
  { versionKey: false, minimize: false },
)
export const PayoutRules = mongoose.model('PayoutRules', RulesSchema, 'payout_rules')

const DEFAULTS = { tdsRates: [0, 1, 2, 5, 10, 18], updatedBy: 'System', history: [] }
export async function getRules(): Promise<FinanceRules> {
  const r = await PayoutRules.findById('default', null, sess()).lean()
  if (r) return r as unknown as FinanceRules
  await PayoutRules.updateOne({ _id: 'default' }, { $setOnInsert: { ...DEFAULTS, updatedAt: new Date('2026-11-04T10:00:00.000Z') } }, { upsert: true })
  return (await PayoutRules.findById('default').lean()) as unknown as FinanceRules
}
export const pendingRules = (r: FinanceRules) => Object.keys(RULE_LABELS).filter((k) => (r as any)[k] === null || (r as any)[k] === undefined)
export function rulesView(r: FinanceRules) {
  const pending = pendingRules(r)
  return {
    rules: { ...r, _id: undefined },
    pendingDecisions: pending.map((k) => ({ key: k, label: RULE_LABELS[k], provisional: PROVISIONAL_BEHAVIOUR[k] ?? 'No calculation reads this rule yet; stored for sign-off.' })),
    pendingCount: pending.length,
  }
}

const patchBody = z
  .object({
    tlEligibleProfitBasis: z.string().trim().min(3).max(300).nullable(),
    tlShareType: z.enum(['Percentage', 'Fixed', 'Both']).nullable(),
    tlSharePct: zPct(100).nullable(),
    tlShareFixed: zPaise.nullable(),
    tlAllocation: z.enum(['Site-wise', 'Consolidated']).nullable(),
    mfShareRule: z.string().trim().min(3).max(300).nullable(),
    bmOwnership: z.enum(['Direct MF', 'Super MF with MF operating']).nullable(),
    superMfBmShare: z.string().trim().min(1).max(300).nullable(),
    rentAlreadyDeducted: z.boolean().nullable(),
    partnerShareBasis: z.enum(['Gross payout', 'Post-rent payout', 'Post-expense profit']).nullable(),
    staffExpenseMode: z.enum(['Direct site entry', 'Allocation across sites']).nullable(),
    expenseAccounting: z.enum(['Accrual', 'Cash', 'Both']).nullable(),
    tdsRates: z.array(zPct(30)).min(1).max(20),
    negativeProfitTreatment: z.enum(['Carry forward', 'Recover next month', 'Write off', 'Hold']).nullable(),
    expenseApprovalLimit: zPaise.nullable(),
    varianceTolerance: zPaise.nullable(),
  })
  .partial()
  .strict()
  .extend({ note: z.string().trim().max(300).optional() })

export async function updateRules(patch: z.infer<typeof patchBody>) {
  return withTransaction(async () => {
    const { note, ...fields } = patch
    if (!Object.keys(fields).length) throw badRequest('Nothing to change')
    const before = await getRules()
    const changes: Record<string, { from: unknown; to: unknown }> = {}
    for (const [k, v] of Object.entries(fields)) if (JSON.stringify((before as any)[k]) !== JSON.stringify(v)) changes[k] = { from: (before as any)[k], to: v }
    const a = currentActor()
    if (fields.tdsRates) fields.tdsRates = [...new Set(fields.tdsRates)].sort((x, y) => x - y)
    await PayoutRules.updateOne({ _id: 'default' }, { $set: { ...fields, updatedAt: new Date(), updatedBy: a.name }, $push: { history: { at: new Date(), by: a.name, changes, note } } }, sess())
    const after = await getRules()
    await audit({ entity: 'PayoutRules', ref: 'default', action: 'Finance rules (§21) updated', detail: Object.keys(changes).join(', '), before: { ...before, history: undefined }, after: { ...after, history: undefined } })
    return after
  })
}

export const rulesRouter = Router()
rulesRouter.get('/', canView, async (_req, res) => {
  res.json(rulesView(await getRules()))
})
rulesRouter.patch('/', canSignOffRules, validate({ body: patchBody }), async (req, res) => {
  res.json(rulesView(await updateRules(req.valid.body)))
})
