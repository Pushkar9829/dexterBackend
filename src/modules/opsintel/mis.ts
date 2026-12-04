// Operations MIS (spec §16 / §19): server reports in four categories with the funding-model filter. Reports read
// ONLY approved / locked master data — Draft, pending, returned and rejected rows are left out:
//   CBR / Cash Loading: status Approved (locked) · EOD: status Locked · ALF: Approved / Recovered / Closed
//   Transaction data: Verified · WLA: Accepted / Processed · TDS: Active · Field disputes: not Draft
//   Monthly EOD reconciliation: the stored Monthly EOD master (eod_monthly_rows).
// Case trackers (chargebacks, complaints, dak, tasks) report every workflow state, since the state is the point.
// Results are paginated / aggregated in MongoDB (no in-memory cap); exports (CSV / Excel) stream up to EXPORT_CAP rows.
import ExcelJS from 'exceljs'
import type { Response } from 'express'
import type { FilterQuery, Model, PipelineStage } from 'mongoose'
import { AlfRecord } from '../alf/model.js'
import { CashLoadingRecord } from '../cashloading/model.js'
import { CbrRecord } from '../cbr/model.js'
import { Complaint } from '../complaints/model.js'
import { InwardDak, OutwardDak } from '../courier/model.js'
import { Chargeback, FailedTxnDispute } from '../disputes/model.js'
import { EodRecord, MonthlyEodRow } from '../eod/model.js'
import { TdsDoc } from '../tds/model.js'
import { TxnRecord } from '../txndata/model.js'
import { Task } from '../workflow/model.js'
import { WlaStatement } from '../wla/model.js'
import { toCsv, type Col, type FundingModel } from './shared.js'
import { statusGroupOf } from './statuses.js'

export const EXPORT_CAP = 200_000
export type Ctx = { from?: string; to?: string; funding?: FundingModel }
export type Page = { skip: number; limit: number }
export type ReportResult = { rows: Record<string, unknown>[]; total: number; totals?: Record<string, unknown> }
export type ReportDef = { key: string; name: string; category: 1 | 2 | 3 | 4; module: string; funding?: FundingModel; fundingFilter?: boolean; basis: string; cols: Col[]; run: (c: Ctx, p: Page) => Promise<ReportResult> }

export const MIS_CATEGORIES = [
  { id: 1, title: 'CBR / Full Funding Reports', sub: 'CBR, CBR Daily, CBR Monthly, Full Funding EOD, Monthly EOD Reconciliation' },
  { id: 2, title: 'Cash Loading / Self Funding Reports', sub: 'Cash Loading Register, Self Funding EOD, ALF, Monthly EOD Reconciliation' },
  { id: 3, title: 'Transaction & Dispute Reports', sub: 'Transaction Data, Field Transaction Dispute, Chargeback Dispute' },
  { id: 4, title: 'Operations & Compliance Reports', sub: 'Complaint, WLA Statement, TDS, Postal & Courier, Task / SLA' },
]

const rs = (p?: number | null) => (typeof p === 'number' ? (p / 100).toFixed(2) : '')
const range = (field: string, c: Ctx) => (c.from || c.to ? { [field]: { ...(c.from ? { $gte: c.from } : {}), ...(c.to ? { $lte: c.to } : {}) } } : {})
const rangeD = (field: string, c: Ctx) => (c.from || c.to ? { [field]: { ...(c.from ? { $gte: new Date(`${c.from}T00:00:00+05:30`) } : {}), ...(c.to ? { $lte: new Date(`${c.to}T23:59:59+05:30`) } : {}) } } : {})

/** find() report: count + one page (or the export cap). */
function finder<T>(model: Model<T>, filter: (c: Ctx) => FilterQuery<T>, sort: string, map: (d: any) => Record<string, unknown>) {
  return async (c: Ctx, p: Page): Promise<ReportResult> => {
    const f = filter(c)
    const [total, docs] = await Promise.all([model.countDocuments(f), model.find(f, { _id: 0 }).sort(sort).skip(p.skip).limit(p.limit).lean()])
    return { total, rows: (docs as any[]).map(map) }
  }
}
/** aggregate() report: $facet gives the page and the total in one round trip. */
function aggregator<T>(model: Model<T>, pipeline: (c: Ctx) => PipelineStage[], map: (d: any) => Record<string, unknown>) {
  return async (c: Ctx, p: Page): Promise<ReportResult> => {
    const [out] = await model.aggregate<{ rows: any[]; total: { n: number }[] }>([...pipeline(c), { $facet: { rows: [{ $skip: p.skip }, { $limit: p.limit }], total: [{ $count: 'n' }] } }]).allowDiskUse(true)
    return { total: out?.total[0]?.n ?? 0, rows: (out?.rows ?? []).map(map) }
  }
}

const CASH_COLS: Col[] = [
  { key: 'ref', label: 'Record ID' }, { key: 'date', label: 'Date' }, { key: 'atm', label: 'ATM ID' }, { key: 'site', label: 'Site ID' }, { key: 'fr', label: 'Franchise' }, { key: 'funding', label: 'Funding Model' },
  { key: 'amount', label: 'Amount (INR)' }, { key: 'indent', label: 'Daily Indent (INR)' }, { key: 'withdrawal', label: 'Cash Withdrawal (INR)' }, { key: 'status', label: 'Status' }, { key: 'common', label: 'Common Status' }, { key: 'approvedBy', label: 'Approved by' },
]
const cashRow = (d: any) => ({ ref: d.recordId, date: d.date, atm: d.atmId, site: d.siteId, fr: d.franchiseName, funding: d.fundingModel, amount: rs(d.amountPaise), indent: rs(d.dailyIndentPaise), withdrawal: rs(d.cashWithdrawalPaise), status: d.locked ? 'Approved (locked)' : d.status, common: statusGroupOf('CBR', d.status, { locked: d.locked }), approvedBy: d.trail?.approvedByName ?? '' })
const APPROVED_CASH = { status: 'Approved' }

const EOD_COLS: Col[] = [{ key: 'ref', label: 'EOD ID' }, { key: 'date', label: 'EOD Date' }, { key: 'type', label: 'Type' }, { key: 'atm', label: 'ATM ID' }, { key: 'site', label: 'Site ID' }, { key: 'fr', label: 'Franchise' }, { key: 'funding', label: 'Funding Model' }, { key: 'cash', label: 'Cash Acknowledged (INR)' }, { key: 'status', label: 'Status' }]
const eodRow = (d: any) => ({ ref: d.eodId, date: d.eodDate, type: d.type, atm: d.atmId, site: d.siteId, fr: d.franchiseName ?? d.frId, funding: d.funding, cash: rs(d.cash?.amountPaise), status: d.status })

const sumCashPipeline = (by: Record<string, unknown>) => ({ $group: { _id: by, records: { $sum: 1 }, atms: { $addToSet: '$atmId' }, amount: { $sum: '$amountPaise' }, indent: { $sum: '$dailyIndentPaise' }, withdrawal: { $sum: '$cashWithdrawalPaise' } } })

export const REPORTS: ReportDef[] = [
  { key: 'cbr', name: 'CBR / Cash Replacement Register', category: 1, module: 'CBR', funding: 'Full Funding', basis: 'Approved (locked) CBR Master records', cols: CASH_COLS, run: finder(CbrRecord, (c) => ({ ...APPROVED_CASH, ...range('date', c) }), '-date', cashRow) },
  {
    key: 'cbr-daily', name: 'CBR Daily Report', category: 1, module: 'CBR', funding: 'Full Funding', basis: 'Approved CBR records, totals per business date',
    cols: [{ key: 'date', label: 'Date' }, { key: 'records', label: 'CBR Records' }, { key: 'atms', label: 'ATMs' }, { key: 'amount', label: 'Injection (INR)' }, { key: 'indent', label: 'Daily Indent (INR)' }, { key: 'withdrawal', label: 'Cash Withdrawal (INR)' }],
    run: aggregator(CbrRecord, (c) => [{ $match: { ...APPROVED_CASH, ...range('date', c) } }, sumCashPipeline({ date: '$date' }), { $sort: { '_id.date': -1 } }], (d) => ({ date: d._id.date, records: d.records, atms: d.atms.length, amount: rs(d.amount), indent: rs(d.indent), withdrawal: rs(d.withdrawal) })),
  },
  {
    key: 'cbr-monthly', name: 'CBR Monthly Report', category: 1, module: 'CBR', funding: 'Full Funding', basis: 'Approved CBR records, totals per month and ATM',
    cols: [{ key: 'month', label: 'Month' }, { key: 'atm', label: 'ATM ID' }, { key: 'fr', label: 'Franchise' }, { key: 'records', label: 'CBR Records' }, { key: 'amount', label: 'Injection (INR)' }, { key: 'indent', label: 'Daily Indent (INR)' }, { key: 'withdrawal', label: 'Cash Withdrawal (INR)' }],
    run: aggregator(CbrRecord, (c) => [
      { $match: { ...APPROVED_CASH, ...range('date', c) } },
      { $group: { _id: { month: { $substrBytes: ['$date', 0, 7] }, atm: '$atmId' }, fr: { $first: '$franchiseName' }, records: { $sum: 1 }, amount: { $sum: '$amountPaise' }, indent: { $sum: '$dailyIndentPaise' }, withdrawal: { $sum: '$cashWithdrawalPaise' } } },
      { $sort: { '_id.month': -1, '_id.atm': 1 } },
    ], (d) => ({ month: d._id.month, atm: d._id.atm, fr: d.fr, records: d.records, amount: rs(d.amount), indent: rs(d.indent), withdrawal: rs(d.withdrawal) })),
  },
  { key: 'eod-ff', name: 'EOD Report (Full Funding)', category: 1, module: 'Routine EOD', funding: 'Full Funding', basis: 'Locked (approved) EOD records', cols: EOD_COLS, run: finder(EodRecord, (c) => ({ funding: 'Full Funding', status: 'Locked', ...range('eodDate', c) }), '-eodDate', eodRow) },
  {
    key: 'monthly-eod', name: 'Monthly EOD Reconciliation', category: 1, module: 'Monthly EOD', fundingFilter: true, basis: 'Stored Monthly EOD master (approved CBR / Cash Loading source rows)',
    cols: [{ key: 'id', label: 'Monthly ID' }, { key: 'month', label: 'Month' }, { key: 'atm', label: 'ATM ID' }, { key: 'fr', label: 'Franchise' }, { key: 'funding', label: 'Funding Model' }, { key: 'source', label: 'Source' }, { key: 'srcLoaded', label: 'Source Loaded (INR)' }, { key: 'eodLoaded', label: 'EOD Loaded (INR)' }, { key: 'srcClosing', label: 'Source Closing (INR)' }, { key: 'eodClosing', label: 'EOD Closing (INR)' }, { key: 'mismatch', label: 'Mismatch Days' }, { key: 'cutoff', label: 'After 10:30 PM' }, { key: 'status', label: 'Status' }],
    run: finder(MonthlyEodRow, (c) => ({ funding: c.funding, ...(c.from || c.to ? { month: { ...(c.from ? { $gte: c.from.slice(0, 7) } : {}), ...(c.to ? { $lte: c.to.slice(0, 7) } : {}) } } : {}) }), '-month atmId', (d) => ({
      id: d.monthlyId, month: d.month, atm: d.atmId, fr: d.franchiseName, funding: d.funding, source: d.source, srcLoaded: rs(d.totals?.source?.loaded), eodLoaded: rs(d.totals?.eod?.loaded), srcClosing: rs(d.totals?.source?.closing), eodClosing: rs(d.totals?.eod?.closing), mismatch: d.mismatchDays, cutoff: d.afterCutoff ?? 0, status: d.status,
    })),
  },
  { key: 'cash-loading', name: 'Cash Loading Report', category: 2, module: 'Cash Loading', funding: 'Self Funding', basis: 'Approved (locked) Cash Loading Master records', cols: CASH_COLS, run: finder(CashLoadingRecord, (c) => ({ ...APPROVED_CASH, ...range('date', c) }), '-date', cashRow) },
  { key: 'eod-sf', name: 'EOD Report (Self Funding)', category: 2, module: 'Routine EOD', funding: 'Self Funding', basis: 'Locked (approved) EOD records', cols: EOD_COLS, run: finder(EodRecord, (c) => ({ funding: 'Self Funding', status: 'Locked', ...range('eodDate', c) }), '-eodDate', eodRow) },
  {
    key: 'alf', name: 'ALF Outstanding Report', category: 2, module: 'ALF', funding: 'Self Funding', basis: 'Approved / Recovered / Closed ALF records',
    cols: [{ key: 'ref', label: 'ALF ID' }, { key: 'date', label: 'Request Date' }, { key: 'atm', label: 'ATM ID' }, { key: 'fr', label: 'Franchise' }, { key: 'approved', label: 'Approved (INR)' }, { key: 'recovered', label: 'Recovered (INR)' }, { key: 'outstanding', label: 'Outstanding (INR)' }, { key: 'expected', label: 'Expected Recovery' }, { key: 'status', label: 'Status' }],
    run: finder(AlfRecord, (c) => ({ status: { $in: ['Approved', 'Recovered', 'Closed'] }, ...range('requestDate', c) }), '-requestDate', (d) => {
      const rec = (d.recoveries ?? []).reduce((s: number, x: { amountPaise: number }) => s + x.amountPaise, 0)
      return { ref: d.alfId, date: d.requestDate, atm: d.atmId, fr: d.franchiseName, approved: rs(d.approvedAmountPaise), recovered: rs(rec), outstanding: rs(Math.max(0, (d.approvedAmountPaise ?? 0) - rec)), expected: d.expectedRecoveryDate ?? '', status: d.status }
    }),
  },
  {
    key: 'txn', name: 'Transaction Report', category: 3, module: 'Transaction Data', fundingFilter: true, basis: 'Verified transaction data',
    cols: [{ key: 'date', label: 'Date' }, { key: 'atm', label: 'ATM ID' }, { key: 'site', label: 'Site ID' }, { key: 'fr', label: 'Franchise' }, { key: 'funding', label: 'Funding Model' }, { key: 'count', label: 'TXN Count' }, { key: 'amount', label: 'Amount (INR)' }, { key: 'wd', label: 'Withdrawals' }, { key: 'dep', label: 'Deposits' }, { key: 'status', label: 'Verification' }],
    run: finder(TxnRecord, (c) => ({ funding: c.funding, verification: 'Verified', ...range('txnDate', c) }), '-txnDate', (t) => ({ date: t.txnDate, atm: t.atmId, site: t.siteId, fr: t.franchiseName, funding: t.funding, count: t.txnCount, amount: rs(t.amountPaise), wd: t.withdrawalCount, dep: t.depositCount, status: t.verification })),
  },
  {
    key: 'field-dispute', name: 'Field Dispute Report', category: 3, module: 'Field Transaction Dispute', fundingFilter: true, basis: 'Submitted disputes (Draft excluded)',
    cols: [{ key: 'id', label: 'Dispute ID' }, { key: 'date', label: 'TXN Date' }, { key: 'atm', label: 'ATM ID' }, { key: 'site', label: 'Site ID' }, { key: 'fr', label: 'Franchise' }, { key: 'funding', label: 'Funding Model' }, { key: 'type', label: 'TXN Type' }, { key: 'rrn', label: 'RRN' }, { key: 'amount', label: 'Amount (INR)' }, { key: 'bank', label: 'Bank' }, { key: 'status', label: 'Status' }],
    run: finder(FailedTxnDispute, (c) => ({ funding: c.funding, status: { $ne: 'Draft' }, ...range('txnDate', c) }), '-createdAt', (d) => ({ id: d.disputeId, date: d.txnDate, atm: d.atmId, site: d.siteId, fr: d.franchiseName, funding: d.funding, type: d.txnType, rrn: d.rrn, amount: rs(d.amountPaise), bank: d.bankName, status: d.status })),
  },
  {
    key: 'chargeback', name: 'Chargeback Report', category: 3, module: 'Chargeback Dispute', fundingFilter: true, basis: 'All chargeback cases (workflow states)',
    cols: [{ key: 'id', label: 'Chargeback ID' }, { key: 'ref', label: 'NPCI / Bank Reference' }, { key: 'source', label: 'Source' }, { key: 'rrn', label: 'RRN' }, { key: 'date', label: 'TXN Date' }, { key: 'atm', label: 'ATM ID' }, { key: 'fr', label: 'Franchise' }, { key: 'funding', label: 'Funding Model' }, { key: 'amount', label: 'Dispute Amount (INR)' }, { key: 'status', label: 'Status' }],
    run: finder(Chargeback, (c) => ({ funding: c.funding, ...range('txnDate', c) }), '-receivedAt', (r) => ({ id: r.cbId, ref: r.caseRef, source: r.source, rrn: r.rrn, date: r.txnDate, atm: r.atmId, fr: r.franchiseName, funding: r.funding, amount: rs(r.disputeAmountPaise), status: r.status })),
  },
  {
    key: 'complaint', name: 'Complaint Report', category: 4, module: 'Complaint', basis: 'All complaints (workflow states)',
    cols: [{ key: 'id', label: 'Complaint' }, { key: 'date', label: 'Received' }, { key: 'atm', label: 'ATM ID' }, { key: 'category', label: 'Category' }, { key: 'priority', label: 'Priority' }, { key: 'sla', label: 'SLA (h)' }, { key: 'slaState', label: 'SLA Status' }, { key: 'owner', label: 'Assigned To' }, { key: 'status', label: 'Status' }],
    run: finder(Complaint, (c) => rangeD('receivedAt', c), '-receivedAt', (x) => ({ id: x.complaintId, date: new Date(x.receivedAt).toISOString().slice(0, 10), atm: x.atmId, category: x.category, priority: x.priority, sla: x.slaHours, slaState: x.status === 'Open' ? (new Date(x.slaDueAt).getTime() < Date.now() ? 'Breached' : 'Within SLA') : x.slaMet === false ? 'Missed' : 'Met', owner: x.ownerName ?? '', status: x.status })),
  },
  {
    key: 'wla', name: 'WLA Statement Report', category: 4, module: 'WLA Statement', basis: 'Accepted / Processed statements',
    cols: [{ key: 'id', label: 'Statement' }, { key: 'period', label: 'Period' }, { key: 'atm', label: 'ATM ID' }, { key: 'fr', label: 'Franchise' }, { key: 'channel', label: 'Channel' }, { key: 'status', label: 'Status' }, { key: 'common', label: 'Common Status' }, { key: 'verifiedBy', label: 'Verified by' }],
    run: finder(WlaStatement, (c) => ({ status: { $in: ['Accepted', 'Processed'] }, ...rangeD('uploadedAt', c) }), '-uploadedAt', (w) => ({ id: w.wlaId, period: w.period, atm: w.atmId, fr: w.franchiseName, channel: w.channel, status: w.status, common: statusGroupOf('WLA Statement', w.status), verifiedBy: w.verifiedByName ?? '' })),
  },
  {
    key: 'tds', name: 'TDS Document Report', category: 4, module: 'TDS Letter', basis: 'Active TDS documents',
    cols: [{ key: 'id', label: 'Document' }, { key: 'fr', label: 'Franchise' }, { key: 'fy', label: 'FY' }, { key: 'period', label: 'Period' }, { key: 'type', label: 'Type' }, { key: 'status', label: 'Status' }, { key: 'views', label: 'Franchise views' }],
    run: finder(TdsDoc, (c) => ({ status: 'Active', ...rangeD('uploadedAt', c) }), '-uploadedAt', (t) => ({ id: t.tdsId, fr: t.franchiseName, fy: t.fy, period: t.period, type: t.docType, status: t.status, views: (t.access ?? []).filter((a: { frId?: string }) => a.frId).length })),
  },
  {
    key: 'postal-in', name: 'Postal Inward Report', category: 4, module: 'Postal / Courier', basis: 'All inward dak',
    cols: [{ key: 'id', label: 'Dak ID' }, { key: 'date', label: 'Received' }, { key: 'mode', label: 'Mode' }, { key: 'sender', label: 'Sender' }, { key: 'doc', label: 'Document' }, { key: 'custodian', label: 'Custodian' }, { key: 'status', label: 'Status' }],
    run: finder(InwardDak, (c) => rangeD('receivedAt', c), '-receivedAt', (d) => ({ id: d.dakId, date: new Date(d.receivedAt).toISOString().slice(0, 10), mode: d.mode, sender: d.sender?.name, doc: d.documentType, custodian: d.custodian, status: d.status })),
  },
  {
    key: 'postal-out', name: 'Postal Outward Report', category: 4, module: 'Postal / Courier', basis: 'All outward dak',
    cols: [{ key: 'id', label: 'Dak ID' }, { key: 'date', label: 'Dispatched' }, { key: 'recipient', label: 'Recipient' }, { key: 'courier', label: 'Courier' }, { key: 'awb', label: 'AWB' }, { key: 'charges', label: 'Charges (INR)' }, { key: 'delivery', label: 'Delivery' }, { key: 'expense', label: 'HRMS expense' }],
    run: finder(OutwardDak, (c) => range('dispatchDate', c), '-dispatchDate', (d) => ({ id: d.dakId, date: d.dispatchDate, recipient: d.recipientName, courier: d.courierCompany, awb: d.awb, charges: rs(d.chargesPaise), delivery: d.deliveryStatus, expense: d.expense?.ref ?? d.expense?.status ?? '' })),
  },
  {
    key: 'task', name: 'Task & Escalation Report', category: 4, module: 'MIS & Reports', basis: 'All workflow tasks',
    cols: [{ key: 'id', label: 'Task' }, { key: 'module', label: 'Module' }, { key: 'ref', label: 'Record' }, { key: 'title', label: 'Title' }, { key: 'owner', label: 'Assigned to' }, { key: 'due', label: 'Due' }, { key: 'status', label: 'Status' }, { key: 'level', label: 'Escalation' }],
    run: finder(Task, (c) => rangeD('createdAt', c), '-createdAt', (t) => ({ id: t.taskId, module: t.module, ref: t.refId, title: t.title, owner: t.assignedTo, due: new Date(t.dueAt).toISOString(), status: t.status, level: `L${t.escalationLevel}` })),
  },
]

// ── Exports ─────────────────────────────────────────────────────────────
export function sendCsvFile(res: Response, name: string, cols: Col[], rows: Record<string, unknown>[]) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\w.-]/g, '_')}.csv"`)
  res.send(toCsv(cols, rows))
}
const safeCell = (v: unknown) => {
  const s = v === undefined || v === null ? '' : String(v)
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s // spreadsheet formula-injection guard
}
export async function sendXlsx(res: Response, name: string, title: string, cols: Col[], rows: Record<string, unknown>[], meta: string[]) {
  const wb = new ExcelJS.Workbook()
  wb.creator = 'Dexter India'
  const ws = wb.addWorksheet(title.slice(0, 31).replace(/[\\/?*[\]:]/g, ' '))
  for (const line of meta) ws.addRow([line]).font = { italic: true, color: { argb: 'FF666666' } }
  if (meta.length) ws.addRow([])
  const head = ws.addRow(cols.map((c) => c.label))
  head.font = { bold: true }
  for (const r of rows) ws.addRow(cols.map((c) => safeCell(r[c.key])))
  ws.columns.forEach((col, i) => (col.width = Math.min(40, Math.max(10, (cols[i]?.label.length ?? 10) + 2))))
  const buf = await wb.xlsx.writeBuffer()
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\w.-]/g, '_')}.xlsx"`)
  res.send(Buffer.from(buf as ArrayBuffer))
}
