import mongoose, { Schema } from 'mongoose'

// HRMS: attendance (frontend pages/hrms/HrmsAttendance.tsx) and expense claims (data/hrmsExpenses.ts, expensesData.ts).

export const ATTENDANCE_STATUSES = ['Present', 'Late', 'On Leave', 'Half Day'] as const
export type AttendanceDoc = {
  attId: string
  employeeId: string
  empName: string
  department: string
  designation: string
  shift: string
  date: string
  punchIn?: Date
  punchOut?: Date
  workMinutes: number
  status: (typeof ATTENDANCE_STATUSES)[number]
  source: 'Web' | 'Mobile' | 'Admin'
  location?: string
  remark?: string
  markedBy: string
  history: { at: Date; by: string; action: string; detail?: string }[]
  createdAt: Date
  updatedAt: Date
}
const AttendanceSchema = new Schema<AttendanceDoc>(
  {
    attId: { type: String, required: true, unique: true },
    employeeId: { type: String, required: true, index: true },
    empName: String,
    department: { type: String, index: true },
    designation: String,
    shift: { type: String, default: 'General (09:30 - 18:30)' },
    date: { type: String, required: true, index: true },
    punchIn: Date,
    punchOut: Date,
    workMinutes: { type: Number, default: 0 },
    status: { type: String, enum: ATTENDANCE_STATUSES, required: true },
    source: { type: String, enum: ['Web', 'Mobile', 'Admin'], default: 'Web' },
    location: String,
    remark: String,
    markedBy: String,
    history: [{ _id: false, at: Date, by: String, action: String, detail: String }],
  },
  { versionKey: false, timestamps: true },
)
AttendanceSchema.index({ employeeId: 1, date: 1 }, { unique: true })
export const HrmsAttendance = mongoose.model<AttendanceDoc>('HrmsAttendance', AttendanceSchema, 'hrms_attendance')

export const EXPENSE_SEGMENTS = ['Office', 'Field', 'Other'] as const
export const EXPENSE_SOURCES = ['Self', 'Courier', 'Field', 'Office', 'Other'] as const
export const APPROVAL_STAGES = ['Senior', 'HR', 'Admin', 'Finance'] as const
export type ApprovalStage = (typeof APPROVAL_STAGES)[number]
export const CLAIM_STATUSES = ['Draft', 'Pending', 'Approved', 'Rejected'] as const
export const PAYMENT_MODES = ['UPI', 'Cash', 'Card', 'Net Banking'] as const
export type ExpenseItem = { itemId: string; date: string; category: string; purpose: string; vendorRef: string; amountPaise: number; /** Masters: 'paymentModes' (admin-editable; PAYMENT_MODES is part of its seed, 'UPI' reserved) */ paymentMode: string; receiptName: string; receiptFileId?: string; remarks: string; route?: string; travelMode?: string; km?: number }
export type ClaimDoc = {
  claimNo: string
  segment: (typeof EXPENSE_SEGMENTS)[number]
  source: (typeof EXPENSE_SOURCES)[number]
  refId?: string
  empName: string
  empCode: string
  employeeId?: string
  claimantUserId?: string
  department: string
  month: string
  items: ExpenseItem[]
  amountPaise: number
  stage: ApprovalStage
  status: (typeof CLAIM_STATUSES)[number]
  approvals: { stage: ApprovalStage; decision: 'Approved' | 'Rejected'; by: string; byUserId: string; at: Date; remark?: string }[]
  submittedAt?: Date
  decidedBy?: string
  decidedAt?: Date
  createdBy: string
  createdAt: Date
  updatedAt: Date
}
const ClaimSchema = new Schema<ClaimDoc>(
  {
    claimNo: { type: String, required: true, unique: true },
    segment: { type: String, enum: EXPENSE_SEGMENTS, required: true, index: true },
    source: { type: String, enum: EXPENSE_SOURCES, default: 'Self', index: true },
    refId: String,
    empName: String,
    empCode: String,
    employeeId: { type: String, index: true },
    claimantUserId: { type: String, index: true },
    department: String,
    month: { type: String, index: true },
    items: [{ _id: false, itemId: String, date: String, category: String, purpose: String, vendorRef: String, amountPaise: { type: Number, validate: Number.isInteger }, paymentMode: String, receiptName: String, receiptFileId: String, remarks: String, route: String, travelMode: String, km: Number }],
    amountPaise: { type: Number, required: true, validate: Number.isInteger },
    stage: { type: String, enum: APPROVAL_STAGES, default: 'Senior' },
    status: { type: String, enum: CLAIM_STATUSES, default: 'Draft', index: true },
    approvals: [{ _id: false, stage: String, decision: String, by: String, byUserId: String, at: Date, remark: String }],
    submittedAt: Date,
    decidedBy: String,
    decidedAt: Date,
    createdBy: String,
  },
  { versionKey: false, timestamps: true },
)
// dedupe for claims raised by other modules (addHrmsExpense contract)
ClaimSchema.index({ source: 1, refId: 1 }, { unique: true, partialFilterExpression: { refId: { $type: 'string' } } })
export const HrmsExpenseClaim = mongoose.model<ClaimDoc>('HrmsExpenseClaim', ClaimSchema, 'hrms_expense_claims')
