import mongoose, { Schema } from 'mongoose'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { assertMaster } from '../../lib/masters.js'
import { HrmsExpenseClaim, type ExpenseItem } from './model.js'

// Expense heads master (v2 people/hrms/ExpenseMaster): name, category, per-line limit, monthly cap, receipt rule and
// active flag. Expense claims (POST / PATCH /hrms/expenses) must use an active head; the receipt rule and the per-line
// limit are enforced on every line, the monthly cap per employee when a claim is submitted (checkMonthlyCaps).

export const HEAD_CATEGORIES = ['Travel & field', 'Office administration', 'Staff welfare', 'Other'] as const
export const APPLICABLE_TO = ['All employees', 'Office staff', 'Field staff', 'Other staff'] as const
export type HeadDoc = {
  headId: string
  name: string
  nameKey: string
  /** Masters: 'expenseHeadCategories' (admin-editable; HEAD_CATEGORIES is its seed, 'Other' reserved). */
  category: string
  /** Per-line limit in paise; null = no limit. */
  singleLimitPaise: number | null
  /** Monthly cap per employee in paise; null = no cap. Enforced on submit (checkMonthlyCaps), drafts may exceed it. */
  monthlyCapPaise: number | null
  receiptMandatory: boolean
  active: boolean
  applicableTo: (typeof APPLICABLE_TO)[number]
  notes?: string
  standard: boolean
  createdBy: string
  updatedBy?: string
  createdAt: Date
  updatedAt: Date
}
const HeadSchema = new Schema<HeadDoc>(
  {
    headId: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    nameKey: { type: String, required: true, unique: true },
    category: { type: String, default: 'Other' },
    singleLimitPaise: { type: Number, default: null, validate: (v: number | null) => v === null || (Number.isInteger(v) && v > 0) },
    monthlyCapPaise: { type: Number, default: null, validate: (v: number | null) => v === null || (Number.isInteger(v) && v > 0) },
    receiptMandatory: { type: Boolean, default: false },
    active: { type: Boolean, default: true, index: true },
    applicableTo: { type: String, enum: APPLICABLE_TO, default: 'All employees' },
    notes: String,
    standard: { type: Boolean, default: false },
    createdBy: String,
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const HrmsExpenseHead = mongoose.model<HeadDoc>('HrmsExpenseHead', HeadSchema, 'hrms_expense_heads')

const key = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase()

/** The 24 standard heads (same list as v2 people/hrms/expenseTypes.ts EXPENSE_HEADS). */
export const STANDARD_HEADS: { name: string; category: HeadDoc['category'] }[] = [
  { name: 'Accommodation Expenses', category: 'Travel & field' },
  { name: 'Client Meeting Expenses', category: 'Other' },
  { name: 'Courier & Postage Expenses', category: 'Office administration' },
  { name: 'Field Miscellaneous Expenses', category: 'Travel & field' },
  { name: 'Field Refreshments', category: 'Travel & field' },
  { name: 'Field Visit Conveyance', category: 'Travel & field' },
  { name: 'Fuel & Vehicle Running Expenses', category: 'Travel & field' },
  { name: 'Hospitality Expenses', category: 'Staff welfare' },
  { name: 'Incentive', category: 'Staff welfare' },
  { name: 'Local Transportation (Auto/Taxi/Bus)', category: 'Travel & field' },
  { name: 'Office Utilities', category: 'Office administration' },
  { name: 'Office Stationery', category: 'Office administration' },
  { name: 'Speed Post', category: 'Office administration' },
  { name: 'Recharge (Mobile/Internet)', category: 'Office administration' },
  { name: 'Office Supplies', category: 'Office administration' },
  { name: 'ATM Hardware Maintenance', category: 'Other' },
  { name: 'Toll & Parking Charges', category: 'Travel & field' },
  { name: 'Vehicle Repair & Service', category: 'Travel & field' },
  { name: 'Staff Welfare & Tea', category: 'Staff welfare' },
  { name: 'Printing & Photocopying', category: 'Office administration' },
  { name: 'Bank & Demand Draft Charges', category: 'Office administration' },
  { name: 'Legal Notarization & Stamp Fees', category: 'Other' },
  { name: 'Emergency Site Consumables', category: 'Other' },
  { name: 'Other Operational Expenses', category: 'Other' },
]

/**
 * Insert any missing standard head (idempotent; existing heads keep their settings unless `reactivate`). Runs outside
 * any transaction on purpose: a duplicate-key race with a concurrent first read must not abort the caller's transaction.
 */
async function upsertStandard(reactivate = false) {
  const existing = new Set((await HrmsExpenseHead.find({ nameKey: { $in: STANDARD_HEADS.map((h) => key(h.name)) } }, { nameKey: 1 }).lean()).map((h) => h.nameKey))
  let added = 0
  for (const h of STANDARD_HEADS) {
    if (existing.has(key(h.name))) continue
    try {
      await HrmsExpenseHead.create([{ headId: await nextId('EXH', 4), name: h.name, nameKey: key(h.name), category: h.category, singleLimitPaise: null, monthlyCapPaise: null, receiptMandatory: false, active: true, applicableTo: 'All employees', standard: true, createdBy: 'SYSTEM' }])
      added++
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e // a concurrent first read inserted it
    }
  }
  let reactivated = 0
  if (reactivate) reactivated = (await HrmsExpenseHead.updateMany({ nameKey: { $in: STANDARD_HEADS.map((h) => key(h.name)) }, active: false }, { $set: { active: true } })).modifiedCount
  return { added, reactivated }
}

/** Seed the standard heads on first use (empty master). Call it before opening a transaction (see upsertStandard). */
export async function ensureHeads() {
  if (await HrmsExpenseHead.countDocuments({})) return
  await upsertStandard()
}

export async function listHeads(f: { active?: boolean; category?: string; q?: string }) {
  await ensureHeads()
  const filter: Record<string, unknown> = {}
  if (f.active !== undefined) filter.active = f.active
  if (f.category) filter.category = f.category
  if (f.q) filter.nameKey = { $regex: key(f.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
  return HrmsExpenseHead.find(filter).sort('name').lean()
}

export type HeadInput = Partial<Pick<HeadDoc, 'name' | 'category' | 'singleLimitPaise' | 'monthlyCapPaise' | 'receiptMandatory' | 'active' | 'applicableTo' | 'notes'>>

function checkLimits(h: Pick<HeadDoc, 'singleLimitPaise' | 'monthlyCapPaise'>) {
  if (h.singleLimitPaise && h.monthlyCapPaise && h.singleLimitPaise > h.monthlyCapPaise) throw badRequest('The per-line limit cannot be above the monthly cap', { singleLimitPaise: 'Above the monthly cap' }, 'LIMIT_ABOVE_CAP')
}

export async function createHead(input: HeadInput & { name: string }) {
  await ensureHeads()
  return withTransaction(async () => {
    const name = input.name.trim().replace(/\s+/g, ' ')
    if (await HrmsExpenseHead.findOne({ nameKey: key(name) }, { _id: 1 }, sess()).lean()) throw conflict(`Expense head "${name}" already exists`, 'DUPLICATE_HEAD')
    if (input.category !== undefined) input = { ...input, category: await assertMaster('expenseHeadCategories', input.category, { field: 'category' }) }
    const doc = { singleLimitPaise: null, monthlyCapPaise: null, receiptMandatory: false, active: true, applicableTo: 'All employees' as const, category: 'Other' as const, ...input, name, nameKey: key(name), headId: await nextId('EXH', 4), standard: false, createdBy: currentActor().userId }
    checkLimits(doc)
    const [h] = await HrmsExpenseHead.create([doc], sess())
    await audit({ entity: 'HrmsExpenseHead', ref: h!.headId, action: `Expense head "${name}" added`, after: h!.toObject() })
    return h!.toObject()
  })
}

export async function updateHead(headId: string, patch: HeadInput) {
  return withTransaction(async () => {
    const h = await HrmsExpenseHead.findOne({ headId }, null, sess())
    if (!h) throw notFound('Expense head')
    const before = h.toObject()
    if (patch.category !== undefined) patch = { ...patch, category: await assertMaster('expenseHeadCategories', patch.category, { allowStored: before.category, field: 'category' }) }
    if (patch.name !== undefined) {
      const name = patch.name.trim().replace(/\s+/g, ' ')
      const dup = await HrmsExpenseHead.findOne({ nameKey: key(name), headId: { $ne: headId } }, { _id: 1 }, sess()).lean()
      if (dup) throw conflict(`Expense head "${name}" already exists`, 'DUPLICATE_HEAD')
      patch = { ...patch, name }
      h.nameKey = key(name)
    }
    Object.assign(h, patch, { updatedBy: currentActor().userId })
    checkLimits(h)
    await h.save(sess())
    await audit({ entity: 'HrmsExpenseHead', ref: headId, action: `Expense head "${h.name}" updated`, before, after: h.toObject() })
    return h.toObject()
  })
}

export async function deleteHead(headId: string) {
  return withTransaction(async () => {
    const h = await HrmsExpenseHead.findOne({ headId }, null, sess())
    if (!h) throw notFound('Expense head')
    await HrmsExpenseHead.deleteOne({ headId }, sess())
    await audit({ entity: 'HrmsExpenseHead', ref: headId, action: `Expense head "${h.name}" deleted`, before: h.toObject() })
    return { deleted: true }
  })
}

/** Restore the standard heads: add the missing ones and reactivate deactivated ones (custom heads are kept). */
export async function restoreStandardHeads() {
  const r = await upsertStandard(true)
  await audit({ entity: 'HrmsExpenseHead', ref: 'STANDARD', action: 'Standard expense heads restored', detail: `${r.added} added, ${r.reactivated} reactivated` })
  return r
}

const rupees = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/**
 * Validate claim lines against the master: the head must exist and be active, a receipt is needed where the head
 * says so (checked when the claim is submitted, so a draft can wait for the bill), and no line may exceed the head's
 * per-line limit. Returns the lines with the head's canonical name.
 * Call ensureHeads() before the transaction this runs in.
 */
export async function checkClaimItems<T extends Pick<ExpenseItem, 'category' | 'amountPaise' | 'receiptName' | 'receiptFileId'>>(items: T[], opts: { submit: boolean }): Promise<T[]> {
  const heads = await HrmsExpenseHead.find({ nameKey: { $in: items.map((i) => key(i.category)) } }, null, sess()).lean()
  const byKey = new Map(heads.map((h) => [h.nameKey, h]))
  const errors: Record<string, string> = {}
  const messages: string[] = []
  const out = items.map((it, i) => {
    const h = byKey.get(key(it.category))
    const n = `Line ${i + 1}`
    if (!h || !h.active) {
      errors[`items.${i}.category`] = h ? 'This expense head is inactive' : 'Not an expense head'
      messages.push(h ? `${n}: "${h.name}" is inactive` : `${n}: "${it.category}" is not an expense head`)
      return it
    }
    if (opts.submit && h.receiptMandatory && !it.receiptFileId && !it.receiptName?.trim()) {
      errors[`items.${i}.receipt`] = `A receipt is mandatory for ${h.name}`
      messages.push(`${n}: a receipt is mandatory for ${h.name}`)
    }
    if (h.singleLimitPaise && it.amountPaise > h.singleLimitPaise) {
      errors[`items.${i}.amountPaise`] = `Above the ${rupees(h.singleLimitPaise)} per-line limit for ${h.name}`
      messages.push(`${n}: ${rupees(it.amountPaise)} is above the ${rupees(h.singleLimitPaise)} per-line limit for ${h.name}`)
    }
    return { ...it, category: h.name }
  })
  if (messages.length) {
    const code = Object.keys(errors).some((k) => k.endsWith('.category')) ? 'INVALID_EXPENSE_HEAD' : Object.keys(errors).some((k) => k.endsWith('.receipt')) ? 'RECEIPT_REQUIRED' : 'OVER_HEAD_LIMIT'
    throw badRequest(messages.join('; '), errors, code)
  }
  return out
}

/** Claim statuses whose lines count towards a monthly cap (submitted / pending / approved; not Draft or Rejected). */
export const CAP_COUNTED_STATUSES = ['Pending', 'Approved'] as const

/**
 * Monthly cap per employee and head, checked when a claim is submitted (drafts may exceed it). For every head with a
 * cap > 0: the claimant's lines of that head in the same month (the line's date month) on their other submitted /
 * approved claims, plus this claim's lines, must not exceed the cap. Each line that takes the running total over the
 * cap is reported as "Line N: …" with details key `items.<n>.amountPaise` (OVER_MONTHLY_CAP).
 * `items` must already carry the heads' canonical names (the output of checkClaimItems).
 */
export async function checkMonthlyCaps(items: Pick<ExpenseItem, 'category' | 'amountPaise' | 'date'>[], who: { claimantUserId?: string; employeeId?: string; claimMonth: string; excludeClaimNo?: string }) {
  const heads = await HrmsExpenseHead.find({ nameKey: { $in: items.map((i) => key(i.category)) }, monthlyCapPaise: { $gt: 0 } }, null, sess()).lean()
  if (!heads.length) return
  const byKey = new Map(heads.map((h) => [h.nameKey, h]))
  const monthOf = (it: { date?: string }) => (/^\d{4}-\d{2}/.test(it.date ?? '') ? it.date!.slice(0, 7) : who.claimMonth)
  const capped = items.map((it, i) => ({ it, i, h: byKey.get(key(it.category)), month: monthOf(it) })).filter((x) => x.h)
  if (!capped.length) return
  const whoQ = [...(who.claimantUserId ? [{ claimantUserId: who.claimantUserId }] : []), ...(who.employeeId ? [{ employeeId: who.employeeId }] : [])]
  if (!whoQ.length) return
  const others = await HrmsExpenseClaim.find(
    { $or: whoQ, status: { $in: CAP_COUNTED_STATUSES }, ...(who.excludeClaimNo ? { claimNo: { $ne: who.excludeClaimNo } } : {}), 'items.category': { $in: heads.map((h) => h.name) } },
    { items: 1, month: 1 },
    sess(),
  ).lean()
  const used = new Map<string, number>() // `${nameKey}|${month}` → paise already claimed
  for (const c of others) for (const it of c.items ?? []) {
    const k = `${key(it.category)}|${/^\d{4}-\d{2}/.test(it.date ?? '') ? it.date.slice(0, 7) : c.month}`
    used.set(k, (used.get(k) ?? 0) + (it.amountPaise ?? 0))
  }
  const errors: Record<string, string> = {}
  const messages: string[] = []
  const running = new Map<string, number>()
  for (const { it, i, h, month } of capped) {
    const k = `${h!.nameKey}|${month}`
    const before = running.get(k) ?? used.get(k) ?? 0
    const after = before + it.amountPaise
    running.set(k, after)
    if (after > h!.monthlyCapPaise!) {
      const left = Math.max(0, h!.monthlyCapPaise! - before)
      errors[`items.${i}.amountPaise`] = `Over the ${rupees(h!.monthlyCapPaise!)} monthly cap for ${h!.name} (${rupees(left)} left for ${month})`
      messages.push(`Line ${i + 1}: ${rupees(it.amountPaise)} takes ${h!.name} for ${month} to ${rupees(after)}, above the ${rupees(h!.monthlyCapPaise!)} monthly cap (${rupees(used.get(k) ?? 0)} already claimed)`)
    }
  }
  if (messages.length) throw badRequest(messages.join('; '), errors, 'OVER_MONTHLY_CAP')
}
