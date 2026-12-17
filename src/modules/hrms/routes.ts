import { Router, type Request } from 'express'
import { moduleRight } from '../access/enforce.js'
import { z } from 'zod'
import { badRequest, forbidden, notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate, zIstDateTime } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { sendCsv } from '../projects/common.js'
import { APPROVAL_STAGES, ATTENDANCE_STATUSES, CLAIM_STATUSES, EXPENSE_SEGMENTS, EXPENSE_SOURCES, HrmsAttendance, HrmsExpenseClaim } from './model.js'
import { zMaster } from '../../lib/masters.js'
import * as heads from './heads.js'
import * as leave from './leave.js'
import * as svc from './service.js'

/** HRMS: attendance + expense claims. Rights: right(HRMS, …). */
export const hrmsRouter = Router()
const p = (v: unknown) => String(v)

// ── Attendance ──
const attQ = paginationQuery.extend({ date: zIsoDate.optional(), from: zIsoDate.optional(), to: zIsoDate.optional(), department: z.string().optional(), status: z.enum(ATTENDANCE_STATUSES).optional(), employeeId: z.string().optional(), mine: z.enum(['true', 'false']).optional() })
async function attFilter(req: Request) {
  const q = req.valid.query
  const filter: Record<string, unknown> = { ...pickFilters(q, ['date', 'department', 'status', 'employeeId']), ...textFilter(q.q, ['empName', 'employeeId', 'department']) }
  if (q.from || q.to) filter.date = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  // roles without HRMS Edit see their own attendance only
  if (q.mine === 'true' || !(await moduleRight(req.auth!, 'HRMS', 'Edit'))) filter.employeeId = req.auth!.employeeId ?? '__none__'
  return filter
}
hrmsRouter.get('/attendance', requireRight('HRMS', 'View'), validate({ query: attQ }), async (req, res) => {
  const filter = await attFilter(req)
  res.json({ ...(await paginate(HrmsAttendance, filter, req.valid.query, { defaultSort: '-date' })), stats: await svc.attendanceStats(filter) })
})
hrmsRouter.get('/attendance/export.csv', requireRight('HRMS', 'Export'), validate({ query: attQ }), async (req, res) => {
  const rows = await HrmsAttendance.find(await attFilter(req)).sort('-date').limit(20000).lean()
  sendCsv(res, 'attendance', ['Date', 'Employee ID', 'Name', 'Department', 'Designation', 'Shift', 'Punch in', 'Punch out', 'Work minutes', 'Status', 'Source'], rows.map((r) => [r.date, r.employeeId, r.empName, r.department, r.designation, r.shift, r.punchIn, r.punchOut, r.workMinutes, r.status, r.source]))
})
const self = (req: Request) => {
  if (!req.auth!.employeeId) throw badRequest('Your account is not linked to an employee record', undefined, 'NO_EMPLOYEE')
  return req.auth!.employeeId
}
hrmsRouter.post('/attendance/punch-in', requireRight('HRMS', 'Create'), validate({ body: z.object({ source: z.enum(['Web', 'Mobile']).default('Web'), location: z.string().max(120).optional() }) }), async (req, res) => {
  res.status(201).json(await svc.punchIn(self(req), req.valid.body))
})
hrmsRouter.post('/attendance/punch-out', requireRight('HRMS', 'Create'), async (req, res) => {
  res.json(await svc.punchOut(self(req)))
})
hrmsRouter.post('/attendance/mark', requireRight('HRMS', 'Edit'), validate({ body: z.object({ employeeId: z.string().min(3).max(40), date: zIsoDate, status: z.enum(ATTENDANCE_STATUSES), punchIn: z.string().datetime().optional(), punchOut: z.string().datetime().optional(), remark: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.markAttendance(req.valid.body))
})

// ── Expense claims ──
const item = z.object({ date: z.string().max(10), category: z.string().trim().min(2).max(80), purpose: z.string().trim().min(2).max(300), vendorRef: z.string().max(60).default('N/A'), amountPaise: z.number().int().positive().max(100_000_000), paymentMode: zMaster('paymentModes').default('UPI'), receiptName: z.string().max(200).default(''), receiptFileId: z.string().max(40).optional(), remarks: z.string().max(300).default(''), route: z.string().max(200).optional(), travelMode: z.string().max(40).optional(), km: z.number().min(0).max(10_000).optional() })
const claimQ = paginationQuery.extend({ status: z.enum(CLAIM_STATUSES).optional(), stage: z.enum(APPROVAL_STAGES).optional(), segment: z.enum(EXPENSE_SEGMENTS).optional(), source: z.enum(EXPENSE_SOURCES).optional(), month: z.string().regex(/^\d{4}-\d{2}$/).optional(), mine: z.enum(['true', 'false']).optional() })
async function claimFilter(req: Request) {
  const q = req.valid.query
  const filter: Record<string, unknown> = { ...pickFilters(q, ['status', 'stage', 'segment', 'source', 'month']), ...textFilter(q.q, ['claimNo', 'empName', 'empCode', 'department', 'refId']) }
  // approvers see every claim; everyone else only their own
  if (q.mine === 'true' || !(await moduleRight(req.auth!, 'HRMS', 'Approve'))) filter.claimantUserId = req.auth!.userId
  return filter
}
hrmsRouter.get('/expenses', requireRight('HRMS', 'View'), validate({ query: claimQ }), async (req, res) => {
  res.json(await paginate(HrmsExpenseClaim, await claimFilter(req), req.valid.query, { defaultSort: '-createdAt' }))
})
/** Summary by head; extra filters: from / to (claim date, YYYY-MM-DD, inclusive) and department. */
hrmsRouter.get('/expenses/summary', requireRight('HRMS', 'View'), validate({ query: claimQ.extend({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), department: z.string().trim().max(80).optional() }) }), async (req, res) => {
  const q = req.valid.query as { from?: string; to?: string; department?: string }
  const f = await claimFilter(req)
  if (q.department) f.department = q.department
  if (q.from || q.to) f.createdAt = { ...(q.from ? { $gte: new Date(`${q.from}T00:00:00+05:30`) } : {}), ...(q.to ? { $lte: new Date(`${q.to}T23:59:59.999+05:30`) } : {}) }
  res.json({ ...(await svc.expenseSummary(f)), filters: { from: q.from ?? null, to: q.to ?? null, department: q.department ?? null } })
})
hrmsRouter.get('/expenses/export.csv', requireRight('HRMS', 'Export'), validate({ query: claimQ }), async (req, res) => {
  const rows = await HrmsExpenseClaim.find(await claimFilter(req)).sort('-createdAt').limit(20000).lean()
  sendCsv(res, 'expense-claims', ['Claim No', 'Employee', 'Code', 'Department', 'Type', 'Source', 'Ref', 'Items', 'Amount (INR)', 'Stage', 'Status', 'Submitted', 'Decided by'], rows.map((c) => [c.claimNo, c.empName, c.empCode, c.department, c.segment, c.source, c.refId, c.items.length, (c.amountPaise / 100).toFixed(2), c.stage, c.status, c.submittedAt, c.decidedBy]))
})
hrmsRouter.get('/expenses/:claimNo', requireRight('HRMS', 'View'), async (req, res) => {
  const c = await HrmsExpenseClaim.findOne({ claimNo: p(req.params.claimNo), ...(await moduleRight(req.auth!, 'HRMS', 'Approve') ? {} : { claimantUserId: req.auth!.userId }) }).lean()
  if (!c) throw notFound('Expense claim')
  res.json(c)
})
hrmsRouter.post('/expenses', requireRight('HRMS', 'Create'), validate({ body: z.object({ segment: z.enum(EXPENSE_SEGMENTS), items: z.array(item).min(1).max(50), submit: z.boolean().default(true) }) }), async (req, res) => {
  res.status(201).json(await svc.createClaim(req.valid.body))
})
hrmsRouter.patch('/expenses/:claimNo', requireRight('HRMS', 'Create'), validate({ body: z.object({ items: z.array(item).min(1).max(50).optional(), submit: z.boolean().optional() }).strict() }), async (req, res) => {
  res.json(await svc.updateClaim(p(req.params.claimNo), req.valid.body))
})
hrmsRouter.post('/expenses/:claimNo/decision', requireRight('HRMS', 'Approve'), validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), remark: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await svc.decideClaim(p(req.params.claimNo), req.valid.body.decision, req.valid.body.remark))
})

// ── Expense heads master ── read: every HRMS user (claim form); write: HRMS Edit (HR / Admin).
const zMoney = z.number().int().positive().max(100_000_000).nullable()
const headBody = z.object({ name: z.string().trim().min(2).max(80), category: zMaster('expenseHeadCategories'), singleLimitPaise: zMoney, monthlyCapPaise: zMoney, receiptMandatory: z.boolean(), active: z.boolean(), applicableTo: z.enum(heads.APPLICABLE_TO), notes: z.string().trim().max(300) })
hrmsRouter.get('/expense-heads', requireRight('HRMS', 'View'), validate({ query: z.object({ active: z.enum(['true', 'false']).optional(), category: z.string().trim().max(120).optional(), q: z.string().trim().max(80).optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json({ items: await heads.listHeads({ active: q.active === undefined ? undefined : q.active === 'true', category: q.category, q: q.q }) })
})
hrmsRouter.post('/expense-heads', requireRight('HRMS', 'Edit'), validate({ body: headBody.partial().required({ name: true }) }), async (req, res) => {
  res.status(201).json(await heads.createHead(req.valid.body))
})
hrmsRouter.post('/expense-heads/restore-standard', requireRight('HRMS', 'Edit'), async (_req, res) => {
  res.json(await heads.restoreStandardHeads())
})
hrmsRouter.patch('/expense-heads/:headId', requireRight('HRMS', 'Edit'), validate({ body: headBody.partial().strict() }), async (req, res) => {
  res.json(await heads.updateHead(p(req.params.headId), req.valid.body))
})
hrmsRouter.delete('/expense-heads/:headId', requireRight('HRMS', 'Edit'), async (req, res) => {
  res.json(await heads.deleteHead(p(req.params.headId)))
})

// ── Leave requests ──
const zLeaveType = z.enum(leave.LEAVE_TYPES)
const reqQ = paginationQuery.extend({ status: z.enum(leave.REQUEST_STATUSES).optional(), employeeId: z.string().optional(), mine: z.enum(['true', 'false']).optional() })
/** Approvers (HRMS Approve) see everyone's requests; everyone else only their own. */
async function requestFilter(req: Request, extra: string[] = []) {
  const q = req.valid.query
  const filter: Record<string, unknown> = { ...pickFilters(q, ['status', 'employeeId', ...extra]), ...textFilter(q.q, ['empName', 'employeeId', 'department']) }
  if (q.mine === 'true' || !(await moduleRight(req.auth!, 'HRMS', 'Approve'))) filter.userId = req.auth!.userId
  return filter
}
hrmsRouter.get('/leaves', requireRight('HRMS', 'View'), validate({ query: reqQ.extend({ type: zLeaveType.optional(), fy: z.string().optional() }) }), async (req, res) => {
  res.json(await paginate(leave.HrmsLeave, await requestFilter(req, ['type', 'fy']), req.valid.query, { defaultSort: '-createdAt' }))
})
hrmsRouter.get('/leaves/balance', requireRight('HRMS', 'View'), validate({ query: z.object({ employeeId: z.string().optional(), fy: z.string().regex(/^\d{4}-\d{2}$/).optional() }) }), async (req, res) => {
  const q = req.valid.query
  const other = q.employeeId && q.employeeId !== req.auth!.employeeId
  if (other && !(await moduleRight(req.auth!, 'HRMS', 'Approve')) && !(await moduleRight(req.auth!, 'HRMS', 'Edit'))) throw forbidden('You can only see your own leave balance', 'FORBIDDEN')
  res.json(await leave.leaveBalance(other ? q.employeeId! : self(req), q.fy))
})
hrmsRouter.get('/leaves/:leaveId', requireRight('HRMS', 'View'), async (req, res) => {
  const l = await leave.HrmsLeave.findOne({ leaveId: p(req.params.leaveId), ...((await moduleRight(req.auth!, 'HRMS', 'Approve')) ? {} : { userId: req.auth!.userId }) }).lean()
  if (!l) throw notFound('Leave request')
  res.json(l)
})
hrmsRouter.post('/leaves', requireRight('HRMS', 'Create'), validate({ body: z.object({ type: zLeaveType, from: zIsoDate, to: zIsoDate, halfDay: z.boolean().default(false), reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  const b = req.valid.body
  res.status(201).json(await leave.applyLeave(self(req), { ...b, from: b.from.slice(0, 10), to: b.to.slice(0, 10) }))
})
hrmsRouter.post('/leaves/:leaveId/decision', requireRight('HRMS', 'Approve'), validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), remark: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await leave.decideLeave(p(req.params.leaveId), req.valid.body.decision, req.valid.body.remark))
})
hrmsRouter.post('/leaves/:leaveId/cancel', requireRight('HRMS', 'Create'), validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await leave.cancelLeave(p(req.params.leaveId), req.valid.body.reason))
})

// ── Attendance regularisation ──
hrmsRouter.get('/attendance/regularisations', requireRight('HRMS', 'View'), validate({ query: reqQ }), async (req, res) => {
  res.json(await paginate(leave.HrmsRegularisation, await requestFilter(req), req.valid.query, { defaultSort: '-createdAt' }))
})
hrmsRouter.post('/attendance/regularisations', requireRight('HRMS', 'Create'), validate({ body: z.object({ date: zIsoDate, punchIn: zIstDateTime, punchOut: zIstDateTime, requestedStatus: z.enum(['Present', 'Half Day']).optional(), reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  const b = req.valid.body
  res.status(201).json(await leave.requestRegularisation(self(req), { ...b, date: b.date.slice(0, 10) }))
})
hrmsRouter.post('/attendance/regularisations/:regId/decision', requireRight('HRMS', 'Approve'), validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), remark: z.string().max(500).optional() }) }), async (req, res) => {
  res.json(await leave.decideRegularisation(p(req.params.regId), req.valid.body.decision, req.valid.body.remark))
})
hrmsRouter.post('/attendance/regularisations/:regId/cancel', requireRight('HRMS', 'Create'), async (req, res) => {
  res.json(await leave.cancelRegularisation(p(req.params.regId)))
})
