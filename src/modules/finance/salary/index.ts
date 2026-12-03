// Staff salary register: gross / deductions / net computed server-side (integer paise).
import { z } from 'zod'
import { badRequest } from '../../../lib/errors.js'
import { zDate, zPaise } from '../../payout/common.js'
import { financeModule } from '../engine.js'
import { requireEmployee, zAcc, zEmail, zIfsc, zMobile, zText, zUtr } from '../shared.js'

export const SALARY_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] as const
const body = z.object({
  empId: z.string().trim().min(3).max(20),
  empName: zText(120).optional(),
  designation: zText(80).optional(),
  department: zText(80).optional(),
  fYear: z.string().regex(/^\d{2}-\d{2}$|^\d{4}-\d{2}$/),
  month: z.enum(SALARY_MONTHS),
  workingDays: z.number().int().min(1).max(31),
  paidDays: z.number().min(0).max(31),
  basicSalary: zPaise,
  hra: zPaise.default(0),
  specialAllowance: zPaise.default(0),
  conveyance: zPaise.default(0),
  pfDeduction: zPaise.default(0),
  esiDeduction: zPaise.default(0),
  profTax: zPaise.default(0),
  tdsDeduction: zPaise.default(0),
  otherDeductions: zPaise.default(0),
  bankName: zText(80).optional(),
  accountNumber: zAcc.optional(),
  ifscCode: zIfsc.optional(),
  paymentStatus: z.enum(['Pending', 'Paid', 'On Hold']).default('Pending'),
  paymentDate: zDate.optional(),
  utrNumber: zUtr.optional(),
  remarks: zText(500).optional(),
  // contact for this payment (who to call about it)
  contactPerson: zText(120).optional(),
  contactMobile: zMobile.or(z.literal('')).optional(), // '' clears it
  contactEmail: zEmail.or(z.literal('')).optional(),
  grossSalary: zPaise.optional(),
  totalDeductions: zPaise.optional(),
  netSalary: zPaise.optional(),
})
/** Gross = basic + HRA + special + conveyance; deductions = PF + ESI + PT + TDS + other; net = max(0, gross − deductions). */
export function salaryMaths(d: { basicSalary: number; hra: number; specialAllowance: number; conveyance: number; pfDeduction: number; esiDeduction: number; profTax: number; tdsDeduction: number; otherDeductions: number }) {
  const grossSalary = d.basicSalary + d.hra + d.specialAllowance + d.conveyance
  const totalDeductions = d.pfDeduction + d.esiDeduction + d.profTax + d.tdsDeduction + d.otherDeductions
  return { grossSalary, totalDeductions, netSalary: Math.max(0, grossSalary - totalDeductions) }
}
export const salaries = financeModule({
  key: 'salaries',
  label: 'Salary record',
  prefix: 'SAL',
  site: 'none',
  body,
  computed: ['grossSalary', 'totalDeductions', 'netSalary'],
  overridable: ['grossSalary', 'totalDeductions', 'netSalary'],
  searchFields: ['empId', 'empName', 'department'],
  filterFields: ['fYear', 'month', 'paymentStatus', 'department'],
  unique: [{ fields: ['empId', 'fYear', 'month'], message: 'A salary record for this employee and month already exists' }],
  hooks: {
    async prepare(d) {
      const e = await requireEmployee(d.empId)
      if (d.paidDays > d.workingDays) throw badRequest('Paid days cannot exceed working days')
      if (d.paymentStatus === 'Paid' && (!d.utrNumber || !d.paymentDate)) throw badRequest('Payment date and UTR are required for a paid salary', undefined, 'UTR_REQUIRED')
      return { ...d, empName: e.name, designation: e.designation, department: e.department, ...salaryMaths(d) }
    },
  },
})
