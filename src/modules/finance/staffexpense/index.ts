// Staff expense claims with bills; reimbursement computed server-side.
import { z } from 'zod'
import { badRequest } from '../../../lib/errors.js'
import { zDate, zPaise } from '../../payout/common.js'
import { financeModule } from '../engine.js'
import { assertMaster, zMaster } from '../../../lib/masters.js'
import { requireEmployee, requireFiles, zAcc, zEmail, zIfsc, zMobile, zText, zUtr } from '../shared.js'

export const EXPENSE_CATEGORIES = ['Travel & Conveyance', 'Food & Meals', 'Lodging & Hotel', 'Fuel & Mileage', 'Office Supplies', 'Client Entertainment', 'Mobile & Internet', 'Miscellaneous'] as const
const body = z.object({
  empId: z.string().trim().min(3).max(20),
  empName: zText(120).optional(),
  department: zText(80).optional(),
  /** Masters: 'staffExpenseCategories' (admin-editable; EXPENSE_CATEGORIES is its seed). */
  category: zMaster('staffExpenseCategories'),
  claimDate: zDate,
  expenseDate: zDate,
  billNumber: zText(60).min(1),
  billAmount: zPaise.refine((n) => n > 0, 'Bill amount must be greater than 0'),
  approvedAmount: zPaise.optional(),
  taxAmount: zPaise.default(0),
  deductionAmount: zPaise.default(0),
  description: zText(500).default(''),
  billFileId: z.string().optional(),
  bankName: zText(80).optional(),
  accountNumber: zAcc.optional(),
  ifscCode: zIfsc.optional(),
  paymentStatus: z.enum(['Pending', 'Approved', 'Paid', 'Rejected']).default('Pending'),
  paymentDate: zDate.optional(),
  utrNumber: zUtr.optional(),
  remarks: zText(500).optional(),
  // contact for this payment (who to call about it)
  contactPerson: zText(120).optional(),
  contactMobile: zMobile.or(z.literal('')).optional(), // '' clears it
  contactEmail: zEmail.or(z.literal('')).optional(),
  reimbursementAmount: zPaise.optional(),
})
/** Approved defaults to the bill amount and may not exceed it; reimbursement = max(0, approved − deduction). */
export const staffExpenses = financeModule({
  key: 'staff-expenses',
  label: 'Staff expense claim',
  prefix: 'EXP',
  site: 'none',
  body,
  computed: ['reimbursementAmount'],
  overridable: ['reimbursementAmount'],
  searchFields: ['empId', 'empName', 'billNumber'],
  filterFields: ['category', 'paymentStatus', 'department'],
  unique: [{ fields: ['empId', 'billNumber'], message: 'This bill number is already claimed by the employee' }],
  hooks: {
    async prepare(d, { existing }) {
      d.category = (await assertMaster('staffExpenseCategories', d.category, { allowStored: existing?.data.category, field: 'category' }))!
      const e = await requireEmployee(d.empId)
      if (d.expenseDate > d.claimDate) throw badRequest('Expense date cannot be after the claim date')
      const approved = d.approvedAmount ?? d.billAmount
      if (approved > d.billAmount) throw badRequest('Approved amount cannot exceed the bill amount', undefined, 'OVER_BILL')
      if (d.paymentStatus === 'Paid' && !d.utrNumber) throw badRequest('UTR is required for a paid claim', undefined, 'UTR_REQUIRED')
      await requireFiles([d.billFileId])
      return { ...d, empName: e.name, department: e.department, approvedAmount: approved, reimbursementAmount: Math.max(0, approved - d.deductionAmount) }
    },
    beforeApprove(rec) {
      if (!rec.data.billFileId) throw badRequest('Attach the bill before approval', undefined, 'BILL_REQUIRED')
    },
    approvedData: (d) => ({ ...d, paymentStatus: d.paymentStatus === 'Paid' ? ('Paid' as const) : ('Approved' as const) }),
  },
})
