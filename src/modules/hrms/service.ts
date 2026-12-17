import { bindFiles } from '../files/access.js'
import { assertAccess } from '../access/enforce.js'
import { assertChainStep } from '../access/chains.js'
import type { Role } from '../../config/constants.js'
import { nextSeq } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { assertMaster } from '../../lib/masters.js'
import { Employee } from '../employees/model.js'
import { isoDay } from '../projects/common.js'
import { User } from '../users/model.js'
import { assertNotOwnRecord, emitWorkflow } from '../workflow/service.js'
import { checkClaimItems, checkMonthlyCaps, ensureHeads } from './heads.js'
import { APPROVAL_STAGES, HrmsAttendance, HrmsExpenseClaim, type AttendanceDoc, type ClaimDoc, type ExpenseItem } from './model.js'

// ══════════════════════════════ Attendance ══════════════════════════════

const IST_OFFSET = 330 * 60_000
const istDay = (d = new Date()) => new Date(d.getTime() + IST_OFFSET).toISOString().slice(0, 10)
const istMinutes = (d: Date) => {
  const x = new Date(d.getTime() + IST_OFFSET)
  return x.getUTCHours() * 60 + x.getUTCMinutes()
}
/** Shift starts 09:30 IST; a punch-in after 09:45 (15 min grace) is Late. */
export const LATE_AFTER_MIN = 9 * 60 + 45

async function employeeOf(employeeId: string) {
  const e = await Employee.findOne({ employeeId }, null, sess()).lean()
  if (!e) throw badRequest(`Employee ${employeeId} not found`, undefined, 'EMPLOYEE_NOT_FOUND')
  return e
}

export async function punchIn(employeeId: string, input: { source?: AttendanceDoc['source']; location?: string; at?: Date }) {
  return withTransaction(async () => {
    const e = await employeeOf(employeeId)
    const at = input.at ?? new Date()
    const date = istDay(at)
    const existing = await HrmsAttendance.findOne({ employeeId, date }, null, sess())
    if (existing?.punchIn) throw conflict(`Already punched in at ${existing.punchIn.toISOString()}`, 'ALREADY_PUNCHED_IN')
    if (existing?.status === 'On Leave') throw conflict('Marked on leave today', 'ON_LEAVE')
    const status = istMinutes(at) > LATE_AFTER_MIN ? 'Late' : 'Present'
    const [doc] = await HrmsAttendance.create([{ attId: `ATT-${date.replace(/-/g, '')}-${employeeId}`, employeeId, empName: e.name, department: e.department, designation: e.designation, date, punchIn: at, status, source: input.source ?? 'Web', location: input.location, markedBy: currentActor().name, history: [{ at, by: currentActor().name, action: 'Punch in', detail: status }] }], sess())
    await audit({ entity: 'Attendance', ref: doc!.attId, action: 'Punch in', after: { status, punchIn: at } })
    return doc!.toObject()
  })
}

export async function punchOut(employeeId: string, at = new Date()) {
  return withTransaction(async () => {
    const date = istDay(at)
    const d = await HrmsAttendance.findOne({ employeeId, date }, null, sess())
    if (!d?.punchIn) throw conflict('Punch in first', 'NOT_PUNCHED_IN')
    if (d.punchOut) throw conflict('Already punched out', 'ALREADY_PUNCHED_OUT')
    d.punchOut = at
    d.workMinutes = Math.max(0, Math.round((at.getTime() - d.punchIn.getTime()) / 60_000))
    if (d.workMinutes < 4.5 * 60 && d.status !== 'Late') d.status = 'Half Day'
    d.history.push({ at, by: currentActor().name, action: 'Punch out', detail: `${Math.floor(d.workMinutes / 60)}h ${d.workMinutes % 60}m` })
    await d.save(sess())
    await audit({ entity: 'Attendance', ref: d.attId, action: 'Punch out', after: { punchOut: at, workMinutes: d.workMinutes, status: d.status } })
    return d.toObject()
  })
}

/** HR marks / corrects a day (leave, half day, regularisation) — history kept. */
export async function markAttendance(input: { employeeId: string; date: string; status: AttendanceDoc['status']; punchIn?: string; punchOut?: string; remark: string }) {
  return withTransaction(async () => {
    const e = await employeeOf(input.employeeId)
    const a = currentActor()
    let d = await HrmsAttendance.findOne({ employeeId: input.employeeId, date: input.date }, null, sess())
    const before = d?.toObject()
    if (!d) d = new HrmsAttendance({ attId: `ATT-${input.date.replace(/-/g, '')}-${input.employeeId}`, employeeId: e.employeeId, empName: e.name, department: e.department, designation: e.designation, date: input.date, status: input.status, source: 'Admin', markedBy: a.name, history: [] })
    d.status = input.status
    if (input.punchIn) d.punchIn = new Date(input.punchIn)
    if (input.punchOut) d.punchOut = new Date(input.punchOut)
    if (input.status === 'On Leave') {
      d.punchIn = undefined
      d.punchOut = undefined
    }
    d.workMinutes = d.punchIn && d.punchOut ? Math.max(0, Math.round((d.punchOut.getTime() - d.punchIn.getTime()) / 60_000)) : 0
    d.remark = input.remark
    d.markedBy = a.name
    d.history.push({ at: new Date(), by: a.name, action: before ? 'Corrected by HR' : 'Marked by HR', detail: `${input.status}: ${input.remark}` })
    await d.save(sess())
    await audit({ entity: 'Attendance', ref: d.attId, action: before ? 'Attendance corrected' : 'Attendance marked', detail: input.remark, before, after: d.toObject() })
    return d.toObject()
  })
}

export async function attendanceStats(filter: Record<string, unknown>) {
  const rows = await HrmsAttendance.aggregate([{ $match: filter }, { $group: { _id: '$status', n: { $sum: 1 }, minutes: { $sum: '$workMinutes' } } }])
  const by = Object.fromEntries(rows.map((r) => [r._id, r.n]))
  const total = rows.reduce((s, r) => s + r.n, 0)
  return { total, present: by.Present ?? 0, late: by.Late ?? 0, onLeave: by['On Leave'] ?? 0, halfDay: by['Half Day'] ?? 0, avgWorkMinutes: total ? Math.round(rows.reduce((s, r) => s + r.minutes, 0) / Math.max(1, total - (by['On Leave'] ?? 0))) : 0 }
}

// ══════════════════════════════ Expense claims ══════════════════════════════

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
async function nextClaimNo(d = new Date()) {
  return `CLM-${MONTHS[d.getUTCMonth()]}-${String(await nextSeq('HRMSCLAIM', 1000)).padStart(5, '0')}`
}
const total = (items: Pick<ExpenseItem, 'amountPaise'>[]) => items.reduce((s, i) => s + i.amountPaise, 0)

async function claimantOf(userId: string) {
  const u = await User.findOne({ userId }, { name: 1, employeeId: 1 }, sess()).lean()
  const e = u?.employeeId ? await Employee.findOne({ employeeId: u.employeeId }, { name: 1, department: 1, employeeId: 1 }, sess()).lean() : null
  return { empName: e?.name ?? u?.name ?? 'Unknown', empCode: e?.employeeId ?? userId, employeeId: e?.employeeId, department: e?.department ?? 'General' }
}

export type ClaimInput = { segment: ClaimDoc['segment']; items: Omit<ExpenseItem, 'itemId'>[]; submit?: boolean }
/** Masters: each line's payment mode is an active 'paymentModes' value; on edit the claim's stored modes stay valid. */
async function claimPaymentModes<T extends Pick<ExpenseItem, 'paymentMode'>>(items: T[], stored: Pick<ExpenseItem, 'paymentMode'>[] = []): Promise<T[]> {
  const was = stored.map((i) => i.paymentMode)
  const out: T[] = []
  for (const i of items) out.push({ ...i, paymentMode: (await assertMaster('paymentModes', i.paymentMode, { allowStored: was, field: 'paymentMode' }))! })
  return out
}

export async function createClaim(input: ClaimInput) {
  await ensureHeads()
  return withTransaction(async () => {
    const a = currentActor()
    if (!input.items.length) throw badRequest('Add at least one expense line', undefined, 'NO_ITEMS')
    const lines = await checkClaimItems(await claimPaymentModes(input.items), { submit: !!input.submit })
    const who = await claimantOf(a.userId)
    if (input.submit) await checkMonthlyCaps(lines, { claimantUserId: a.userId, employeeId: who.employeeId, claimMonth: isoDay().slice(0, 7) })
    const claimNo = await nextClaimNo()
    const items = lines.map((i, n) => ({ ...i, itemId: `${claimNo}-${n + 1}` }))
    await bindFiles(items.map((i) => i.receiptFileId), 'HrmsExpense', claimNo)
    const [c] = await HrmsExpenseClaim.create([{ claimNo, segment: input.segment, source: 'Self', ...who, claimantUserId: a.userId, month: isoDay().slice(0, 7), items, amountPaise: total(items), stage: 'Senior', status: input.submit ? 'Pending' : 'Draft', approvals: [], submittedAt: input.submit ? new Date() : undefined, createdBy: a.userId }], sess())
    await audit({ entity: 'HrmsExpenseClaim', ref: claimNo, action: input.submit ? 'Expense claim submitted' : 'Expense claim drafted', after: c!.toObject() })
    if (input.submit) await emitSubmit(c!.toObject())
    return c!.toObject()
  })
}

async function emitSubmit(c: Pick<ClaimDoc, 'claimNo' | 'amountPaise' | 'stage'>) {
  await emitWorkflow({ module: 'HRMS', event: 'Submit', refId: c.claimNo, vars: { Record_ID: c.claimNo, Current_Status: 'Pending', Pending_Action: `Expense approval (${c.stage})` }, nextAction: { title: `Approve expense claim ${c.claimNo} (₹${(c.amountPaise / 100).toFixed(2)})` } })
}

async function loadClaim(claimNo: string) {
  const c = await HrmsExpenseClaim.findOne({ claimNo }, null, sess())
  if (!c) throw notFound('Expense claim')
  return c
}

/** Edit a draft / rejected claim (own claims only); optional resubmission restarts the approval chain. */
export async function updateClaim(claimNo: string, patch: { items?: Omit<ExpenseItem, 'itemId'>[]; submit?: boolean }) {
  await ensureHeads()
  return withTransaction(async () => {
    const c = await loadClaim(claimNo)
    const a = currentActor()
    if (c.claimantUserId !== a.userId && c.createdBy !== a.userId) throw forbidden('Only the claimant can edit this claim', 'NOT_OWNER')
    if (c.status !== 'Draft' && c.status !== 'Rejected') throw conflict(`Claim is ${c.status} and locked`, 'LOCKED')
    const before = c.toObject()
    if (patch.items) {
      if (!patch.items.length) throw badRequest('Add at least one expense line', undefined, 'NO_ITEMS')
      c.items = (await checkClaimItems(await claimPaymentModes(patch.items, before.items), { submit: !!patch.submit })).map((i, n) => ({ ...i, itemId: `${claimNo}-${n + 1}` }))
      await bindFiles(c.items.map((i) => i.receiptFileId), 'HrmsExpense', claimNo)
      c.amountPaise = total(c.items)
    } else if (patch.submit && c.source === 'Self') {
      // a resubmission without new lines re-checks the existing ones (a head may have been deactivated or capped since)
      await checkClaimItems(c.items, { submit: true })
    }
    // the monthly cap per head counts this claim's lines with the claimant's other submitted / approved claims
    if (patch.submit) await checkMonthlyCaps(c.items, { claimantUserId: c.claimantUserId, employeeId: c.employeeId, claimMonth: c.month, excludeClaimNo: c.claimNo })
    if (patch.submit) {
      c.status = 'Pending'
      c.stage = 'Senior'
      c.submittedAt = new Date()
      c.decidedAt = undefined
      c.decidedBy = undefined
    }
    await c.save(sess())
    await audit({ entity: 'HrmsExpenseClaim', ref: claimNo, action: patch.submit ? 'Expense claim (re)submitted' : 'Expense claim edited', before, after: c.toObject() })
    if (patch.submit) await emitSubmit(c)
    return c.toObject()
  })
}

const STAGE_ROLES: Partial<Record<(typeof APPROVAL_STAGES)[number], Role[]>> = { Admin: ['Super Admin', 'Admin'], Finance: ['Super Admin', 'Admin', 'Finance Team'] }
/** Phase 4: stage sign-off rights are catalogue keys (legacy rule = STAGE_ROLES, kept for the message). */
const STAGE_KEYS: Partial<Record<(typeof APPROVAL_STAGES)[number], string>> = { Admin: 'hr.expense-admin-stage', Finance: 'hr.expense-finance-stage' }

/**
 * Stage-wise approval Senior → HR → Admin → Finance. The claimant can never approve (maker-checker) and one person
 * cannot sign two stages. The Admin stage needs an Admin; the Finance stage Finance / Admin. A rejection ends the chain.
 */
export async function decideClaim(claimNo: string, decision: 'Approved' | 'Rejected', remark?: string) {
  return withTransaction(async () => {
    const c = await loadClaim(claimNo)
    if (c.status !== 'Pending') throw conflict(`Claim is ${c.status}`, 'INVALID_STATE')
    const a = currentActor()
    assertNotOwnRecord({ createdBy: c.createdBy, submittedBy: c.claimantUserId }, 'an expense claim')
    if (c.approvals.some((x) => x.byUserId === a.userId)) throw forbidden('You already signed an earlier stage of this claim', 'MAKER_CHECKER')
    const roles = STAGE_ROLES[c.stage]
    const stageKey = STAGE_KEYS[c.stage]
    // RBAC phase 5: the stage is a step of the approval chain hr.expenses.claim (legacy = the stage key below; the
    // HRMS · Approve route guard still applies in every mode)
    await assertChainStep(
      a,
      'hr.expenses.claim',
      c.stage,
      async () => {
        if (roles && stageKey) await assertAccess(a, stageKey, 'Approve', { message: `The ${c.stage} stage must be decided by ${roles.join(' / ')}`, code: 'ROLE_REQUIRED', details: { roles } })
      },
      { id: c.claimNo, amountPaise: c.amountPaise, actors: [c.createdBy, c.claimantUserId, ...c.approvals.map((x) => x.byUserId)] },
    )
    if (decision === 'Rejected' && !remark?.trim()) throw badRequest('A rejection remark is required', undefined, 'REASON_REQUIRED')
    const before = { status: c.status, stage: c.stage }
    c.approvals.push({ stage: c.stage, decision, by: a.name, byUserId: a.userId, at: new Date(), remark })
    const idx = APPROVAL_STAGES.indexOf(c.stage)
    const final = decision === 'Rejected' || idx === APPROVAL_STAGES.length - 1
    if (decision === 'Rejected') c.status = 'Rejected'
    else if (final) c.status = 'Approved'
    else c.stage = APPROVAL_STAGES[idx + 1]!
    if (final) {
      c.decidedBy = a.name
      c.decidedAt = new Date()
    }
    await c.save(sess())
    await audit({ entity: 'HrmsExpenseClaim', ref: claimNo, action: `Expense claim ${decision.toLowerCase()} at ${before.stage}`, detail: remark, before, after: { status: c.status, stage: c.stage } })
    await emitWorkflow({
      module: 'HRMS', event: decision === 'Approved' ? (final ? 'Approve' : 'Verify') : 'Reject', refId: claimNo,
      vars: { Record_ID: claimNo, Current_Status: final ? c.status : `Pending (${c.stage})`, Approver_Name: a.name, Pending_Action: final ? (c.status === 'Approved' ? 'Payment processing' : 'Clarification / resubmission') : `${c.stage} approval` },
      nextAction: final ? undefined : { title: `${c.stage} approval – expense claim ${claimNo}` },
    })
    return c.toObject()
  })
}

/** Expense summary by head (office / field / other) — amounts in paise. */
export async function expenseSummary(filter: Record<string, unknown>) {
  const rows = await HrmsExpenseClaim.aggregate([
    { $match: filter },
    { $unwind: '$items' },
    { $group: { _id: { head: '$items.category', segment: '$segment' }, amountPaise: { $sum: '$items.amountPaise' }, claims: { $addToSet: '$claimNo' } } },
  ])
  const heads = new Map<string, { head: string; officePaise: number; fieldPaise: number; otherPaise: number; totalPaise: number; claims: number }>()
  for (const r of rows) {
    const h = heads.get(r._id.head) ?? { head: r._id.head, officePaise: 0, fieldPaise: 0, otherPaise: 0, totalPaise: 0, claims: 0 }
    if (r._id.segment === 'Office') h.officePaise += r.amountPaise
    else if (r._id.segment === 'Field') h.fieldPaise += r.amountPaise
    else h.otherPaise += r.amountPaise
    h.totalPaise += r.amountPaise
    h.claims += r.claims.length
    heads.set(r._id.head, h)
  }
  const list = [...heads.values()].sort((a, b) => b.totalPaise - a.totalPaise)
  return { heads: list, totalPaise: list.reduce((s, h) => s + h.totalPaise, 0) }
}
