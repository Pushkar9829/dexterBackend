// Contract (owned by the Business build): add an expense claim to HRMS (e.g. courier charges from Postal & Courier).
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { logger } from '../../lib/logger.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { isoDay } from '../projects/common.js'
import { User } from '../users/model.js'
import { emitWorkflow } from '../workflow/service.js'
import { HrmsExpenseClaim } from './model.js'
import { nextSeq } from '../../db/counter.js'

export type HrmsExpenseInput = { source: 'Courier' | 'Field' | 'Office' | 'Other'; refId: string; amountPaise: number; description: string; department?: string; claimant?: string }

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']

/**
 * Add a pending expense claim (one line) to HRMS and fire the HRMS 'Submit' workflow event.
 * Idempotent per (source, refId): a second call returns the existing claim number.
 * Joins the caller's transaction when there is one. Returns the claim number, or null for invalid input
 * (non-positive / non-integer amount, empty refId) — it never throws for bad input so it cannot abort the caller.
 */
export async function addHrmsExpense(input: HrmsExpenseInput): Promise<string | null> {
  const refId = String(input.refId ?? '').trim()
  if (!refId || !Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    logger.warn({ source: input.source, refId, amountPaise: input.amountPaise }, 'addHrmsExpense: invalid input ignored')
    return null
  }
  return withTransaction(async () => {
    const dup = await HrmsExpenseClaim.findOne({ source: input.source, refId }, { claimNo: 1 }, sess()).lean()
    if (dup) return dup.claimNo
    const a = currentActor()
    // claimant: explicit name / employee id, else the acting user's employee record
    const u = a.userId !== 'SYSTEM' ? await User.findOne({ userId: a.userId }, { employeeId: 1, name: 1 }, sess()).lean() : null
    const e = input.claimant
      ? await Employee.findOne({ $or: [{ employeeId: input.claimant }, { name: input.claimant }] }, null, sess()).lean()
      : u?.employeeId ? await Employee.findOne({ employeeId: u.employeeId }, null, sess()).lean() : null
    const now = new Date()
    const claimNo = `CLM-${MONTHS[now.getUTCMonth()]}-${String(await nextSeq('HRMSCLAIM', 1000)).padStart(5, '0')}`
    const segment = input.source === 'Field' ? 'Field' : input.source === 'Other' ? 'Other' : 'Office'
    const category = input.source === 'Courier' ? 'Courier & Postage' : input.source === 'Field' ? 'Field Expense' : input.source === 'Office' ? 'Office Expense' : 'Other'
    const [c] = await HrmsExpenseClaim.create(
      [{
        claimNo, segment, source: input.source, refId, empName: e?.name ?? input.claimant ?? a.name, empCode: e?.employeeId ?? a.userId, employeeId: e?.employeeId, claimantUserId: e?.userId ?? (a.userId !== 'SYSTEM' ? a.userId : undefined),
        department: input.department ?? e?.department ?? 'Administration', month: isoDay(now).slice(0, 7),
        items: [{ itemId: `${claimNo}-1`, date: isoDay(now), category, purpose: input.description, vendorRef: refId, amountPaise: input.amountPaise, paymentMode: 'UPI', receiptName: 'Receipt_voucher.pdf', remarks: `${input.source} ref ${refId}` }],
        amountPaise: input.amountPaise, stage: 'Senior', status: 'Pending', approvals: [], submittedAt: now, createdBy: a.userId,
      }],
      sess(),
    )
    await audit({ entity: 'HrmsExpenseClaim', ref: claimNo, action: `Expense claim raised from ${input.source}`, detail: refId, after: c!.toObject() })
    await emitWorkflow({ module: 'HRMS', event: 'Submit', refId: claimNo, vars: { Record_ID: claimNo, Current_Status: 'Pending', Pending_Action: 'Expense approval' }, nextAction: { title: `Approve expense claim ${claimNo} (₹${(input.amountPaise / 100).toFixed(2)})` } })
    return claimNo
  })
}
