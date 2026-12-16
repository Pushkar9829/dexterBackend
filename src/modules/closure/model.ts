// Site Closure & FNF Settlement (client spec "Final Draft for Web CRM – 14.11.2026").
// One linked transaction per closed site: closure → cheque return (outward dak in Postal) → postal delivery →
// security deposit / outstanding / deductions → full & final payment → Final Approval (site permanently Closed).
import mongoose, { Schema } from 'mongoose'

/** Under Closure → Cheques Returned → FNF Pending → Closed (Cancelled = closure withdrawn before anything was sent / paid). */
export const CLOSURE_STATUSES = ['Under Closure', 'Cheques Returned', 'FNF Pending', 'Closed', 'Cancelled'] as const
export type ClosureStatus = (typeof CLOSURE_STATUSES)[number]
export const ACTIVE_STATUSES: ClosureStatus[] = ['Under Closure', 'Cheques Returned', 'FNF Pending']

export const CLOSURE_REASONS = [
  'Franchise request (voluntary exit)', 'Agreement termination', 'Low transactions / non-viable site', 'Landlord / premises issue',
  'Compliance / legal issue', 'Bank / WLA instruction', 'Site relocation', 'Other',
] as const

/** Closure formalities. `auto` items are ticked by the system (cheque delivery / FNF payment), never by hand. */
export const CHECKLIST_ITEMS = [
  { key: 'machineDeinstall', label: 'Machine de-installation', auto: false },
  { key: 'cashWithdrawal', label: 'Cash withdrawal / final CBR', auto: false },
  { key: 'documents', label: 'Closure documents collected (NOC, handover memo)', auto: false },
  { key: 'keysHandover', label: 'ATM keys / dongle / welcome kit returned', auto: false },
  { key: 'chequesReturned', label: 'Security cheques returned to FR', auto: true },
  { key: 'sdSettled', label: 'Security deposit settled (FNF paid)', auto: true },
] as const
export type ChecklistKey = (typeof CHECKLIST_ITEMS)[number]['key']
export const MANUAL_CHECKS = CHECKLIST_ITEMS.filter((c) => !c.auto).map((c) => c.key) as ChecklistKey[]

/** Return state of one cheque (mirrors LegalCheque chequeEntries[].return.status). */
export const RETURN_STATUSES = ['Return Dispatched', 'In Transit', 'Returned to FR', 'Dak Returned'] as const
export type ReturnStatus = (typeof RETURN_STATUSES)[number]
export const OUTSTANDING_HEADS = ['ALF outstanding', 'CLF outstanding', 'Indent dues', 'Payout recovery', 'Other dues'] as const
export const DEDUCTION_HEADS = ['Penalty', 'Damage', 'Missing equipment', 'Legal / notice charges', 'Other'] as const
export const FNF_PAYMENT_MODES = ['NEFT', 'RTGS', 'IMPS', 'UPI', 'Cheque', 'Adjustment', 'Nil'] as const
export const UTR_MODES: readonly string[] = ['NEFT', 'RTGS', 'IMPS', 'UPI', 'Cheque']

export type ChecklistItem = { key: ChecklistKey; label: string; auto: boolean; done: boolean; at?: Date; by?: string; remark?: string }
export type ChequeReturn = {
  returnId: string
  chequeRecordId: string
  sn: number
  chequeNumber: string
  bankName: string
  accountNumber: string
  recordSiteId: string
  dakId: string
  awb: string
  courier: string
  dispatchDate: string
  /** Employee who sent the dak (Handled By staff) + employee code. */
  sentBy: string
  sentByCode: string
  status: ReturnStatus
  deliveredOn?: string
  returnReason?: string
  at: Date
  by: string
}
export type FnfLine = { lineId: string; source: 'System' | 'Manual'; head: string; ref?: string; amountPaise: number; remark?: string }
export type FnfCalc = {
  sdReceivedPaise: number
  sdRefundedPaise: number
  sdNetPaise: number
  sdRecords: string[]
  outstanding: FnfLine[]
  deductions: FnfLine[]
  outstandingPaise: number
  deductionsPaise: number
  /** SD − outstanding − deductions: > 0 payable to the FR, < 0 recoverable from the FR. */
  netPaise: number
  direction: 'Payable to FR' | 'Recoverable from FR' | 'Nil'
  remark?: string
  calculatedBy: string
  calculatedByName: string
  calculatedAt: Date
  version: number
}
export type FnfPayment = { direction: FnfCalc['direction']; date: string; amountPaise: number; utr: string; mode: (typeof FNF_PAYMENT_MODES)[number]; proof?: { fileId: string; name: string }; remark?: string; by: string; byName: string; at: Date }
export type ClosureApproval = { status: 'Pending' | 'Approved' | 'Rejected'; requestedBy: string; requestedByName: string; requestedAt: Date; note?: string; decidedBy?: string; decidedByName?: string; decidedAt?: Date; remark?: string }
export type TimelineEvent = { at: Date; by: string; action: string; note?: string }

export type SiteClosureDoc = {
  closureId: string
  siteId: string
  atmId: string
  frId: string
  franchiseName: string
  location: string
  state: string
  district: string
  siteType: string
  /** Lifecycle status of the site when the closure was initiated (shown in history). */
  priorLifecycle?: string
  reason: string
  reasonDetail: string
  closureDate: string
  remarks: string
  status: ClosureStatus
  checklist: ChecklistItem[]
  chequeReturns: ChequeReturn[]
  /** No security cheque is to be returned (none received / retained by order) — with the reason. */
  noChequesReason?: string
  fnf?: FnfCalc
  payment?: FnfPayment
  approval?: ClosureApproval
  closedAt?: Date
  cancelReason?: string
  timeline: TimelineEvent[]
  createdBy: string
  createdByName: string
  createdAt: Date
  updatedAt: Date
}

const LineSchema = new Schema<FnfLine>({ lineId: String, source: { type: String, enum: ['System', 'Manual'] }, head: String, ref: String, amountPaise: { type: Number, min: 0 }, remark: String }, { _id: false })
const SiteClosureSchema = new Schema<SiteClosureDoc>(
  {
    closureId: { type: String, required: true, unique: true },
    siteId: { type: String, required: true, index: true },
    atmId: { type: String, index: true },
    frId: { type: String, index: true },
    franchiseName: String,
    location: String,
    state: String,
    district: String,
    siteType: String,
    priorLifecycle: String,
    reason: String,
    reasonDetail: { type: String, default: '' },
    closureDate: { type: String, index: true },
    remarks: { type: String, default: '' },
    status: { type: String, enum: CLOSURE_STATUSES, default: 'Under Closure', index: true },
    checklist: [{ _id: false, key: String, label: String, auto: Boolean, done: Boolean, at: Date, by: String, remark: String }],
    chequeReturns: [
      {
        _id: false, returnId: String, chequeRecordId: String, sn: Number, chequeNumber: String, bankName: String, accountNumber: String, recordSiteId: String,
        dakId: { type: String, index: true }, awb: String, courier: String, dispatchDate: String, sentBy: String, sentByCode: String,
        status: { type: String, enum: RETURN_STATUSES }, deliveredOn: String, returnReason: String, at: Date, by: String,
      },
    ],
    noChequesReason: String,
    fnf: new Schema<FnfCalc>(
      {
        sdReceivedPaise: Number, sdRefundedPaise: Number, sdNetPaise: Number, sdRecords: [String], outstanding: [LineSchema], deductions: [LineSchema],
        outstandingPaise: Number, deductionsPaise: Number, netPaise: Number, direction: String, remark: String, calculatedBy: String, calculatedByName: String, calculatedAt: Date, version: Number,
      },
      { _id: false },
    ),
    payment: new Schema<FnfPayment>(
      { direction: String, date: String, amountPaise: Number, utr: String, mode: { type: String, enum: FNF_PAYMENT_MODES }, proof: { fileId: String, name: String }, remark: String, by: String, byName: String, at: Date },
      { _id: false },
    ),
    approval: new Schema<ClosureApproval>(
      { status: { type: String, enum: ['Pending', 'Approved', 'Rejected'] }, requestedBy: String, requestedByName: String, requestedAt: Date, note: String, decidedBy: String, decidedByName: String, decidedAt: Date, remark: String },
      { _id: false },
    ),
    closedAt: Date,
    cancelReason: String,
    timeline: [{ _id: false, at: Date, by: String, action: String, note: String }],
    createdBy: String,
    createdByName: String,
  },
  { versionKey: false, timestamps: true },
)
export const SiteClosure = mongoose.model<SiteClosureDoc>('SiteClosure', SiteClosureSchema, 'site_closures')

/** Cheque stage complete: every return dak delivered to the FR (at least one), or no cheque to return (with reason). */
export function chequesDone(c: Pick<SiteClosureDoc, 'chequeReturns' | 'noChequesReason'>) {
  if (!c.chequeReturns.length) return !!c.noChequesReason
  return [...latestReturns(c.chequeReturns).values()].every((r) => r.status === 'Returned to FR')
}
/** A cheque whose dak came back can be sent again: only its latest return counts. */
export function latestReturns(list: ChequeReturn[]) {
  const m = new Map<string, ChequeReturn>()
  for (const r of list) m.set(`${r.chequeRecordId}#${r.sn}`, r)
  return m
}

/** Status from the facts — Closed / Cancelled are terminal and set only by approval / cancel. */
export function deriveStatus(c: Pick<SiteClosureDoc, 'status' | 'chequeReturns' | 'noChequesReason' | 'fnf'>): ClosureStatus {
  if (c.status === 'Closed' || c.status === 'Cancelled') return c.status
  if (!chequesDone(c)) return 'Under Closure'
  return c.fnf ? 'FNF Pending' : 'Cheques Returned'
}

/** Keep the auto checklist items and the status in step with the facts (call before every save). */
export function refreshDerived(c: SiteClosureDoc, by: string) {
  const tick = (key: ChecklistKey, done: boolean, remark: string) => {
    const it = c.checklist.find((x) => x.key === key)
    if (!it || it.done === done) return
    it.done = done
    it.at = done ? new Date() : undefined
    it.by = done ? by : undefined
    it.remark = done ? remark : undefined
  }
  tick('chequesReturned', chequesDone(c), c.chequeReturns.length ? 'All return daks delivered to the FR' : `No cheque to return: ${c.noChequesReason ?? ''}`)
  tick('sdSettled', !!c.payment, c.payment ? `${c.payment.mode} ${c.payment.utr || ''} on ${c.payment.date}`.trim() : '')
  c.status = deriveStatus(c)
}

export const istDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10)
