// HRMS leave requests (apply → approve / reject / cancel, balance per leave type and financial year) and attendance
// regularisation requests (an employee asks to correct a past day; HR approves → the attendance row is corrected).
import mongoose, { Schema } from 'mongoose'
import { nextSeq } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { istDayOf, zIstDateTime } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { emitWorkflow } from '../workflow/service.js'
import { HrmsAttendance } from './model.js'

// ── models ───────────────────────────────────────────────────────────────
/** Annual entitlement per financial year (April–March). LWP (leave without pay) has no limit. */
export const LEAVE_TYPES = ['Casual Leave', 'Sick Leave', 'Earned Leave', 'Leave Without Pay'] as const
export type LeaveType = (typeof LEAVE_TYPES)[number]
export const LEAVE_ENTITLEMENT: Record<LeaveType, number | null> = { 'Casual Leave': 12, 'Sick Leave': 12, 'Earned Leave': 15, 'Leave Without Pay': null }
export const REQUEST_STATUSES = ['Pending', 'Approved', 'Rejected', 'Cancelled'] as const
export type RequestStatus = (typeof REQUEST_STATUSES)[number]
type Hist = { at: Date; by: string; action: string; detail?: string }

export type LeaveDoc = {
  leaveId: string
  employeeId: string
  empName: string
  department: string
  userId: string
  type: LeaveType
  from: string
  to: string
  halfDay: boolean
  days: number
  fy: string
  reason: string
  status: RequestStatus
  decidedBy?: string
  decidedByName?: string
  decidedAt?: Date
  remark?: string
  history: Hist[]
  createdAt: Date
  updatedAt: Date
}
const hist = [{ _id: false, at: Date, by: String, action: String, detail: String }]
const LeaveSchema = new Schema<LeaveDoc>(
  {
    leaveId: { type: String, required: true, unique: true },
    employeeId: { type: String, required: true, index: true },
    empName: String,
    department: String,
    userId: { type: String, index: true },
    type: { type: String, enum: LEAVE_TYPES, required: true },
    from: { type: String, required: true },
    to: { type: String, required: true },
    halfDay: { type: Boolean, default: false },
    days: Number,
    fy: { type: String, index: true },
    reason: String,
    status: { type: String, enum: REQUEST_STATUSES, default: 'Pending', index: true },
    decidedBy: String,
    decidedByName: String,
    decidedAt: Date,
    remark: String,
    history: hist,
  },
  { versionKey: false, timestamps: true },
)
export const HrmsLeave = mongoose.model<LeaveDoc>('HrmsLeave', LeaveSchema, 'hrms_leaves')

export type RegularisationDoc = {
  regId: string
  employeeId: string
  empName: string
  department: string
  userId: string
  date: string
  punchIn: Date
  punchOut: Date
  requestedStatus: 'Present' | 'Half Day'
  reason: string
  previous?: { status?: string; punchIn?: Date; punchOut?: Date }
  status: RequestStatus
  decidedBy?: string
  decidedByName?: string
  decidedAt?: Date
  remark?: string
  history: Hist[]
  createdAt: Date
  updatedAt: Date
}
const RegSchema = new Schema<RegularisationDoc>(
  {
    regId: { type: String, required: true, unique: true },
    employeeId: { type: String, required: true, index: true },
    empName: String,
    department: String,
    userId: { type: String, index: true },
    date: { type: String, required: true },
    punchIn: Date,
    punchOut: Date,
    requestedStatus: { type: String, enum: ['Present', 'Half Day'] },
    reason: String,
    previous: { type: Schema.Types.Mixed },
    status: { type: String, enum: REQUEST_STATUSES, default: 'Pending', index: true },
    decidedBy: String,
    decidedByName: String,
    decidedAt: Date,
    remark: String,
    history: hist,
  },
  { versionKey: false, timestamps: true },
)
export const HrmsRegularisation = mongoose.model<RegularisationDoc>('HrmsRegularisation', RegSchema, 'hrms_regularisations')

// ── helpers ──────────────────────────────────────────────────────────────
const IST_OFFSET = 330 * 60_000
const todayIst = () => new Date(Date.now() + IST_OFFSET).toISOString().slice(0, 10)
export const fyOfDate = (d: string) => {
  const [y, m] = d.split('-').map(Number) as [number, number]
  const s = m >= 4 ? y : y - 1
  return `${s}-${String((s + 1) % 100).padStart(2, '0')}`
}
/** Calendar days from..to except Sundays (weekly off). */
export function leaveDates(from: string, to: string) {
  const out: string[] = []
  const d = new Date(`${from}T00:00:00Z`)
  const end = new Date(`${to}T00:00:00Z`)
  while (d <= end) {
    if (d.getUTCDay() !== 0) out.push(d.toISOString().slice(0, 10))
    d.setUTCDate(d.getUTCDate() + 1)
  }
  return out
}
async function employee(employeeId: string) {
  const e = await Employee.findOne({ employeeId }, null, sess()).lean()
  if (!e) throw badRequest(`Employee ${employeeId} not found`, undefined, 'EMPLOYEE_NOT_FOUND')
  return e
}
const h = (action: string, detail?: string): Hist => ({ at: new Date(), by: currentActor().name, action, detail })
const pad = (n: number) => String(n).padStart(5, '0')

// ── leave ────────────────────────────────────────────────────────────────
/** Balance per type for one employee and financial year: entitled, used (approved), pending, available. */
export async function leaveBalance(employeeId: string, fy = fyOfDate(todayIst())) {
  const rows = await HrmsLeave.find({ employeeId, fy, status: { $in: ['Pending', 'Approved'] } }, { type: 1, days: 1, status: 1 }, sess()).lean()
  return {
    employeeId,
    fy,
    types: LEAVE_TYPES.map((type) => {
      const used = rows.filter((r) => r.type === type && r.status === 'Approved').reduce((s, r) => s + r.days, 0)
      const pending = rows.filter((r) => r.type === type && r.status === 'Pending').reduce((s, r) => s + r.days, 0)
      const entitled = LEAVE_ENTITLEMENT[type]
      return { type, entitled, used, pending, available: entitled === null ? null : entitled - used - pending }
    }),
  }
}

export async function applyLeave(employeeId: string, input: { type: LeaveType; from: string; to: string; halfDay?: boolean; reason: string }) {
  return withTransaction(async () => {
    if (input.to < input.from) throw badRequest('"to" must be on or after "from"', undefined, 'INVALID_RANGE')
    if (input.halfDay && input.from !== input.to) throw badRequest('A half day is a single date', undefined, 'INVALID_RANGE')
    if (fyOfDate(input.from) !== fyOfDate(input.to)) throw badRequest('A leave request cannot span two financial years — split it', undefined, 'INVALID_RANGE')
    const dates = leaveDates(input.from, input.to)
    if (!dates.length) throw badRequest('The selected range has no working days', undefined, 'NO_WORKING_DAYS')
    const days = input.halfDay ? 0.5 : dates.length
    const e = await employee(employeeId)
    const clash = await HrmsLeave.findOne({ employeeId, status: { $in: ['Pending', 'Approved'] }, from: { $lte: input.to }, to: { $gte: input.from } }, null, sess()).lean()
    if (clash) throw conflict(`Overlaps leave ${clash.leaveId} (${clash.from} – ${clash.to}, ${clash.status})`, 'LEAVE_OVERLAP')
    const fy = fyOfDate(input.from)
    const bal = (await leaveBalance(employeeId, fy)).types.find((t) => t.type === input.type)!
    if (bal.available !== null && days > bal.available) throw conflict(`Only ${bal.available} day(s) of ${input.type} available in FY ${fy}`, 'INSUFFICIENT_BALANCE', { available: bal.available, requested: days })
    const a = currentActor()
    const leaveId = `LV-${fy.slice(0, 4)}-${pad(await nextSeq('HRLEAVE'))}`
    const [doc] = await HrmsLeave.create([{ leaveId, employeeId, empName: e.name, department: e.department, userId: a.userId, type: input.type, from: input.from, to: input.to, halfDay: !!input.halfDay, days, fy, reason: input.reason, status: 'Pending', history: [h('Applied', `${days} day(s) ${input.type}`)] }], sess())
    await audit({ entity: 'HrmsLeave', ref: leaveId, action: 'Leave applied', after: doc!.toObject() })
    await emitWorkflow({ module: 'HRMS', event: 'Submit', refId: leaveId, vars: { Record_ID: leaveId, Current_Status: 'Pending', Pending_Action: `Approve ${input.type} for ${e.name} (${input.from} – ${input.to})` }, nextAction: { title: `Leave request ${leaveId} – ${e.name}`, dueHours: 24 } })
    return doc!.toObject()
  })
}

/** Approver decision (HRMS Approve; never on one's own request). Approval marks the dates "On Leave" in attendance. */
export async function decideLeave(leaveId: string, decision: 'Approved' | 'Rejected', remark?: string) {
  return withTransaction(async () => {
    const l = await HrmsLeave.findOne({ leaveId }, null, sess())
    if (!l) throw notFound('Leave request')
    if (l.status !== 'Pending') throw conflict(`Leave request is ${l.status}`, 'INVALID_STATE')
    const a = currentActor()
    if (l.userId === a.userId || (a.employeeId && a.employeeId === l.employeeId)) throw forbidden('Maker-checker: you cannot decide your own leave request.', 'MAKER_CHECKER')
    if (decision === 'Rejected' && !remark?.trim()) throw badRequest('A rejection remark is required', undefined, 'REASON_REQUIRED')
    if (decision === 'Approved') {
      for (const date of l.halfDay ? [l.from] : leaveDates(l.from, l.to)) {
        const att = await HrmsAttendance.findOne({ employeeId: l.employeeId, date }, null, sess())
        if (att?.punchIn) throw conflict(`${l.empName} has punched in on ${date} — correct attendance first`, 'ATTENDANCE_EXISTS', { date })
        if (att) {
          att.status = l.halfDay ? 'Half Day' : 'On Leave'
          att.remark = `${l.type} ${leaveId}`
          att.history.push(h('Leave approved', leaveId))
          await att.save(sess())
        } else
          await HrmsAttendance.create([{ attId: `ATT-${date.replace(/-/g, '')}-${l.employeeId}`, employeeId: l.employeeId, empName: l.empName, department: l.department, designation: '', date, status: l.halfDay ? 'Half Day' : 'On Leave', source: 'Admin', remark: `${l.type} ${leaveId}`, markedBy: a.name, history: [h('Leave approved', leaveId)] }], sess())
      }
    }
    l.status = decision
    l.decidedBy = a.userId
    l.decidedByName = a.name
    l.decidedAt = new Date()
    l.remark = remark
    l.history.push(h(decision, remark))
    await l.save(sess())
    await audit({ entity: 'HrmsLeave', ref: leaveId, action: `Leave ${decision.toLowerCase()}`, detail: remark, before: { status: 'Pending' }, after: { status: decision } })
    await emitWorkflow({ module: 'HRMS', event: decision === 'Approved' ? 'Approve' : 'Reject', refId: leaveId, vars: { Record_ID: leaveId, Current_Status: decision, Approver_Name: a.name } })
    return l.toObject()
  })
}

/** The applicant cancels a pending request, or an approved one that has not started; attendance rows it created are reset. */
export async function cancelLeave(leaveId: string, reason: string) {
  return withTransaction(async () => {
    const l = await HrmsLeave.findOne({ leaveId }, null, sess())
    if (!l) throw notFound('Leave request')
    if (l.userId !== currentActor().userId) throw forbidden('Only the applicant can cancel a leave request', 'NOT_OWNER')
    if (!['Pending', 'Approved'].includes(l.status)) throw conflict(`Leave request is ${l.status}`, 'INVALID_STATE')
    if (l.status === 'Approved') {
      if (l.from <= todayIst()) throw conflict('An approved leave that has started cannot be cancelled — ask HR to correct attendance', 'LEAVE_STARTED')
      await HrmsAttendance.deleteMany({ employeeId: l.employeeId, date: { $gte: l.from, $lte: l.to }, punchIn: null, remark: `${l.type} ${leaveId}` }, sess())
    }
    const before = l.status
    l.status = 'Cancelled'
    l.history.push(h('Cancelled', reason))
    await l.save(sess())
    await audit({ entity: 'HrmsLeave', ref: leaveId, action: 'Leave cancelled', detail: reason, before: { status: before }, after: { status: 'Cancelled' } })
    return l.toObject()
  })
}

// ── attendance regularisation ────────────────────────────────────────────
/**
 * punchIn / punchOut: a Date, or an ISO string with any offset ("Z", "+05:30"), or an IST wall-clock "YYYY-MM-DDTHH:mm"
 * (route-level zIstDateTime already normalises to UTC). Both must fall on the regularised IST day, out > in.
 */
export async function requestRegularisation(employeeId: string, input: { date: string; punchIn: string | Date; punchOut: string | Date; requestedStatus?: 'Present' | 'Half Day'; reason: string }) {
  return withTransaction(async () => {
    if (input.date >= todayIst()) throw badRequest('Regularisation is for past days only', undefined, 'NOT_PAST')
    const toDate = (v: string | Date) => (v instanceof Date ? v : zIstDateTime.safeParse(v).data)
    const pin = toDate(input.punchIn)
    const pout = toDate(input.punchOut)
    if (!pin || !pout || Number.isNaN(pin.getTime()) || Number.isNaN(pout.getTime())) throw badRequest('Invalid punch time', undefined, 'INVALID_RANGE')
    if (!(pout > pin)) throw badRequest('Punch out must be after punch in', { punchOut: 'Must be after punch in' }, 'INVALID_RANGE')
    if (istDayOf(pin) !== input.date) throw badRequest('Punch in must be on the requested date (IST)', { punchIn: `Must be on ${input.date} (IST)` }, 'INVALID_RANGE')
    if (istDayOf(pout) !== input.date) throw badRequest('Punch out must be on the same IST day as the regularised date', { punchOut: `Must be on ${input.date} (IST)` }, 'INVALID_RANGE')
    const e = await employee(employeeId)
    if (await HrmsRegularisation.exists({ employeeId, date: input.date, status: 'Pending' }).session(sess().session ?? null)) throw conflict('A regularisation for this day is already pending', 'PENDING_EXISTS')
    const att = await HrmsAttendance.findOne({ employeeId, date: input.date }, null, sess()).lean()
    if (att?.status === 'On Leave') throw conflict('The day is marked as leave — cancel / correct the leave instead', 'ON_LEAVE')
    const workMin = Math.round((pout.getTime() - pin.getTime()) / 60_000)
    const a = currentActor()
    const regId = `REG-${input.date.slice(0, 4)}-${pad(await nextSeq('HRREG'))}`
    const [doc] = await HrmsRegularisation.create([{ regId, employeeId, empName: e.name, department: e.department, userId: a.userId, date: input.date, punchIn: pin, punchOut: pout, requestedStatus: input.requestedStatus ?? (workMin < 270 ? 'Half Day' : 'Present'), reason: input.reason, previous: att ? { status: att.status, punchIn: att.punchIn, punchOut: att.punchOut } : undefined, status: 'Pending', history: [h('Requested')] }], sess())
    await audit({ entity: 'HrmsRegularisation', ref: regId, action: 'Attendance regularisation requested', after: doc!.toObject() })
    await emitWorkflow({ module: 'HRMS', event: 'Submit', refId: regId, vars: { Record_ID: regId, Current_Status: 'Pending', Pending_Action: `Regularise ${input.date} for ${e.name}` }, nextAction: { title: `Attendance regularisation ${regId} – ${e.name}`, dueHours: 48 } })
    return doc!.toObject()
  })
}

export async function decideRegularisation(regId: string, decision: 'Approved' | 'Rejected', remark?: string) {
  return withTransaction(async () => {
    const r = await HrmsRegularisation.findOne({ regId }, null, sess())
    if (!r) throw notFound('Regularisation request')
    if (r.status !== 'Pending') throw conflict(`Request is ${r.status}`, 'INVALID_STATE')
    const a = currentActor()
    if (r.userId === a.userId || (a.employeeId && a.employeeId === r.employeeId)) throw forbidden('Maker-checker: you cannot decide your own regularisation.', 'MAKER_CHECKER')
    if (decision === 'Rejected' && !remark?.trim()) throw badRequest('A rejection remark is required', undefined, 'REASON_REQUIRED')
    if (decision === 'Approved') {
      let att = await HrmsAttendance.findOne({ employeeId: r.employeeId, date: r.date }, null, sess())
      if (!att) att = new HrmsAttendance({ attId: `ATT-${r.date.replace(/-/g, '')}-${r.employeeId}`, employeeId: r.employeeId, empName: r.empName, department: r.department, designation: '', date: r.date, status: r.requestedStatus, source: 'Admin', markedBy: a.name, history: [] })
      att.punchIn = r.punchIn
      att.punchOut = r.punchOut
      att.workMinutes = Math.max(0, Math.round((r.punchOut.getTime() - r.punchIn.getTime()) / 60_000))
      att.status = r.requestedStatus
      att.remark = `Regularised (${regId}): ${r.reason}`
      att.markedBy = a.name
      att.history.push(h('Regularised', regId))
      await att.save(sess())
    }
    r.status = decision
    r.decidedBy = a.userId
    r.decidedByName = a.name
    r.decidedAt = new Date()
    r.remark = remark
    r.history.push(h(decision, remark))
    await r.save(sess())
    await audit({ entity: 'HrmsRegularisation', ref: regId, action: `Attendance regularisation ${decision.toLowerCase()}`, detail: remark, before: { status: 'Pending' }, after: { status: decision } })
    await emitWorkflow({ module: 'HRMS', event: decision === 'Approved' ? 'Approve' : 'Reject', refId: regId, vars: { Record_ID: regId, Current_Status: decision, Approver_Name: a.name } })
    return r.toObject()
  })
}

export async function cancelRegularisation(regId: string) {
  return withTransaction(async () => {
    const r = await HrmsRegularisation.findOne({ regId }, null, sess())
    if (!r) throw notFound('Regularisation request')
    if (r.userId !== currentActor().userId) throw forbidden('Only the requester can cancel', 'NOT_OWNER')
    if (r.status !== 'Pending') throw conflict(`Request is ${r.status}`, 'INVALID_STATE')
    r.status = 'Cancelled'
    r.history.push(h('Cancelled'))
    await r.save(sess())
    await audit({ entity: 'HrmsRegularisation', ref: regId, action: 'Attendance regularisation cancelled', after: { status: 'Cancelled' } })
    return r.toObject()
  })
}
