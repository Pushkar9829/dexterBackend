// Operations intelligence: AI overview (read-only), MIS reports (4 categories, funding filters, CSV), RP Rolls, HAMP report.
import { Router } from 'express'
import mongoose from 'mongoose'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, notFound } from '../../lib/errors.js'
import { DAY, HOUR } from '../../lib/misc.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { requireRole } from '../../middleware/rbac.js'
import { aiProvider, type Fact } from '../../providers/ai.js'
import { audit } from '../audit/service.js'
import { Task } from '../workflow/model.js'
import { Complaint } from '../complaints/model.js'
import { InwardDak, OutwardDak } from '../courier/model.js'
import { Chargeback, FailedTxnDispute } from '../disputes/model.js'
import { TdsDoc } from '../tds/model.js'
import { TxnRecord } from '../txndata/model.js'
import { WlaStatement } from '../wla/model.js'
import { HAMP_STATUSES, HampRow, RP_DELIVERY_STATUSES, RpRoll } from './model.js'
import { franchiseName, FUNDING_MODELS, fundingOf, hist, opsGuard, resolveSite, sendCsv, type Col, type FundingModel } from './shared.js'

export const opsIntelRouter = Router()
const HIDE = { _id: 0 } as const
const inr = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`

// ── Defensive reads of collections owned by other builds (CBR / Cash Loading / EOD / ALF) ──
async function foreignCollections(rx: RegExp): Promise<string[]> {
  const db = mongoose.connection.db
  if (!db) return []
  const cols = await db.listCollections({}, { nameOnly: true }).toArray()
  return cols.map((c) => c.name).filter((n) => rx.test(n))
}
const PENDING_RX = /pending|submitted|verification|review|draft|exception|returned/i
async function foreignPendingCount(rx: RegExp): Promise<number | null> {
  const names = await foreignCollections(rx)
  if (!names.length) return null
  let n = 0
  for (const name of names) n += await mongoose.connection.db!.collection(name).countDocuments({ $or: [{ status: PENDING_RX }, { stage: PENDING_RX }] }).catch(() => 0)
  return n
}
async function foreignRows(rx: RegExp, funding?: FundingModel, range?: { from?: string; to?: string }) {
  const names = await foreignCollections(rx)
  const rows: Record<string, unknown>[] = []
  for (const name of names) {
    const docs = await mongoose.connection.db!.collection(name).find({}).limit(5000).toArray().catch(() => [])
    for (const d of docs as Record<string, any>[]) {
      const fund = d.funding ?? d.fundingModel ?? (d.siteType ? fundingOf(d.siteType) : undefined)
      if (funding && fund && fund !== funding) continue
      const date = String(d.date ?? d.eodDate ?? d.loadingDate ?? d.txnDate ?? d.createdAt?.toISOString?.() ?? '').slice(0, 10)
      if (range?.from && date && date < range.from) continue
      if (range?.to && date && date > range.to) continue
      const ref = d.recordId ?? d.cbrId ?? d.eodId ?? d.loadingId ?? d.alfId ?? d.recordId ?? d.id ?? String(d._id)
      rows.push({ ref, date, atm: d.atmId ?? '', site: d.siteId ?? '', fr: d.franchiseName ?? d.frId ?? '', funding: fund ?? '', amount: typeof d.amountPaise === 'number' ? (d.amountPaise / 100).toFixed(2) : '', status: d.status ?? d.stage ?? '', source: name })
    }
  }
  return rows
}

// ── MIS reports ─────────────────────────────────────────────────────────
type Ctx = { from?: string; to?: string; funding?: FundingModel }
type ReportDef = { key: string; name: string; category: 1 | 2 | 3 | 4; module: string; funding?: FundingModel; fundingFilter?: boolean; cols: Col[]; build: (c: Ctx) => Promise<Record<string, unknown>[]> }
export const MIS_CATEGORIES = [
  { id: 1, title: 'CBR / Full Funding Reports', sub: 'CBR, Cash Replacement, Cash Balance, Full Funding EOD' },
  { id: 2, title: 'Cash Loading / Self Funding Reports', sub: 'Cash Loading Register, Self Funding EOD, ALF' },
  { id: 3, title: 'Transaction & Dispute Reports', sub: 'Transaction Data, Field Transaction Dispute, Chargeback Dispute' },
  { id: 4, title: 'Operations & Compliance Reports', sub: 'Complaint, WLA Statement, TDS, Postal & Courier, Task / SLA' },
]
const GENERIC: Col[] = [{ key: 'ref', label: 'Record' }, { key: 'date', label: 'Date' }, { key: 'atm', label: 'ATM ID' }, { key: 'site', label: 'Site ID' }, { key: 'fr', label: 'Franchise' }, { key: 'funding', label: 'Funding Model' }, { key: 'amount', label: 'Amount (INR)' }, { key: 'status', label: 'Status' }, { key: 'source', label: 'Source' }]
const dateRange = (field: string, c: Ctx) => (c.from || c.to ? { [field]: { ...(c.from ? { $gte: c.from } : {}), ...(c.to ? { $lte: c.to } : {}) } } : {})
const dateRangeD = (field: string, c: Ctx) => (c.from || c.to ? { [field]: { ...(c.from ? { $gte: new Date(`${c.from}T00:00:00+05:30`) } : {}), ...(c.to ? { $lte: new Date(`${c.to}T23:59:59+05:30`) } : {}) } } : {})

export const REPORTS: ReportDef[] = [
  { key: 'cbr', name: 'CBR / Cash Replacement Register', category: 1, module: 'CBR', funding: 'Full Funding', cols: GENERIC, build: (c) => foreignRows(/^cbr_records$/, 'Full Funding', c) },
  { key: 'eod-ff', name: 'EOD Report (Full Funding)', category: 1, module: 'Routine EOD', funding: 'Full Funding', cols: GENERIC, build: (c) => foreignRows(/^eod_records$/, 'Full Funding', c) },
  { key: 'cash-loading', name: 'Cash Loading Report', category: 2, module: 'Cash Loading', funding: 'Self Funding', cols: GENERIC, build: (c) => foreignRows(/^cash_loading_records$/, 'Self Funding', c) },
  { key: 'eod-sf', name: 'EOD Report (Self Funding)', category: 2, module: 'Routine EOD', funding: 'Self Funding', cols: GENERIC, build: (c) => foreignRows(/^eod_records$/, 'Self Funding', c) },
  { key: 'alf', name: 'ALF Outstanding Report', category: 2, module: 'ALF', funding: 'Self Funding', cols: GENERIC, build: (c) => foreignRows(/^alf_records$/, 'Self Funding', c) },
  {
    key: 'txn', name: 'Transaction Report', category: 3, module: 'Transaction Data', fundingFilter: true,
    cols: [{ key: 'date', label: 'Date' }, { key: 'atm', label: 'ATM ID' }, { key: 'site', label: 'Site ID' }, { key: 'fr', label: 'Franchise' }, { key: 'funding', label: 'Funding Model' }, { key: 'count', label: 'TXN Count' }, { key: 'amount', label: 'Amount (INR)' }, { key: 'wd', label: 'Withdrawals' }, { key: 'dep', label: 'Deposits' }, { key: 'status', label: 'Verification' }],
    build: async (c) => (await TxnRecord.find({ funding: c.funding, ...dateRange('txnDate', c) }).sort('-txnDate').limit(50_000).lean()).map((t) => ({ date: t.txnDate, atm: t.atmId, site: t.siteId, fr: t.franchiseName, funding: t.funding, count: t.txnCount, amount: (t.amountPaise / 100).toFixed(2), wd: t.withdrawalCount, dep: t.depositCount, status: t.verification })),
  },
  {
    key: 'field-dispute', name: 'Field Dispute Report', category: 3, module: 'Field Transaction Dispute', fundingFilter: true,
    cols: [{ key: 'id', label: 'Dispute ID' }, { key: 'date', label: 'TXN Date' }, { key: 'atm', label: 'ATM ID' }, { key: 'site', label: 'Site ID' }, { key: 'fr', label: 'Franchise' }, { key: 'funding', label: 'Funding Model' }, { key: 'type', label: 'TXN Type' }, { key: 'rrn', label: 'RRN' }, { key: 'amount', label: 'Amount (INR)' }, { key: 'bank', label: 'Bank' }, { key: 'status', label: 'Status' }],
    build: async (c) => (await FailedTxnDispute.find({ funding: c.funding, ...dateRange('txnDate', c) }).sort('-createdAt').lean()).map((d) => ({ id: d.disputeId, date: d.txnDate, atm: d.atmId, site: d.siteId, fr: d.franchiseName, funding: d.funding, type: d.txnType, rrn: d.rrn, amount: (d.amountPaise / 100).toFixed(2), bank: d.bankName, status: d.status })),
  },
  {
    key: 'chargeback', name: 'Chargeback Report', category: 3, module: 'Chargeback Dispute', fundingFilter: true,
    cols: [{ key: 'id', label: 'Chargeback ID' }, { key: 'ref', label: 'NPCI / Bank Reference' }, { key: 'source', label: 'Source' }, { key: 'rrn', label: 'RRN' }, { key: 'date', label: 'TXN Date' }, { key: 'atm', label: 'ATM ID' }, { key: 'fr', label: 'Franchise' }, { key: 'funding', label: 'Funding Model' }, { key: 'amount', label: 'Dispute Amount (INR)' }, { key: 'status', label: 'Status' }],
    build: async (c) => (await Chargeback.find({ funding: c.funding, ...dateRange('txnDate', c) }).sort('-receivedAt').lean()).map((r) => ({ id: r.cbId, ref: r.caseRef, source: r.source, rrn: r.rrn, date: r.txnDate, atm: r.atmId, fr: r.franchiseName, funding: r.funding, amount: (r.disputeAmountPaise / 100).toFixed(2), status: r.status })),
  },
  {
    key: 'complaint', name: 'Complaint Report', category: 4, module: 'Complaint',
    cols: [{ key: 'id', label: 'Complaint' }, { key: 'date', label: 'Received' }, { key: 'atm', label: 'ATM ID' }, { key: 'category', label: 'Category' }, { key: 'priority', label: 'Priority' }, { key: 'sla', label: 'SLA (h)' }, { key: 'slaState', label: 'SLA Status' }, { key: 'owner', label: 'Assigned To' }, { key: 'status', label: 'Status' }],
    build: async (c) => (await Complaint.find(dateRangeD('receivedAt', c)).sort('-receivedAt').lean()).map((x) => ({ id: x.complaintId, date: x.receivedAt.toISOString().slice(0, 10), atm: x.atmId, category: x.category, priority: x.priority, sla: x.slaHours, slaState: x.status === 'Open' ? (x.slaDueAt.getTime() < Date.now() ? 'Breached' : 'Within SLA') : x.slaMet === false ? 'Missed' : 'Met', owner: x.ownerName ?? '', status: x.status })),
  },
  {
    key: 'wla', name: 'WLA Statement Report', category: 4, module: 'WLA Statement',
    cols: [{ key: 'id', label: 'Statement' }, { key: 'period', label: 'Period' }, { key: 'atm', label: 'ATM ID' }, { key: 'fr', label: 'Franchise' }, { key: 'channel', label: 'Channel' }, { key: 'status', label: 'Status' }, { key: 'verifiedBy', label: 'Verified by' }],
    build: async (c) => (await WlaStatement.find(dateRangeD('uploadedAt', c)).sort('-uploadedAt').lean()).map((w) => ({ id: w.wlaId, period: w.period, atm: w.atmId, fr: w.franchiseName, channel: w.channel, status: w.status, verifiedBy: w.verifiedByName ?? '' })),
  },
  {
    key: 'tds', name: 'TDS Document Report', category: 4, module: 'TDS Letter',
    cols: [{ key: 'id', label: 'Document' }, { key: 'fr', label: 'Franchise' }, { key: 'fy', label: 'FY' }, { key: 'period', label: 'Period' }, { key: 'type', label: 'Type' }, { key: 'status', label: 'Status' }, { key: 'views', label: 'Franchise views' }],
    build: async (c) => (await TdsDoc.find(dateRangeD('uploadedAt', c)).sort('-uploadedAt').lean()).map((t) => ({ id: t.tdsId, fr: t.franchiseName, fy: t.fy, period: t.period, type: t.docType, status: t.status, views: t.access.filter((a) => a.frId).length })),
  },
  {
    key: 'postal-in', name: 'Postal Inward Report', category: 4, module: 'Postal / Courier',
    cols: [{ key: 'id', label: 'Dak ID' }, { key: 'date', label: 'Received' }, { key: 'mode', label: 'Mode' }, { key: 'sender', label: 'Sender' }, { key: 'doc', label: 'Document' }, { key: 'custodian', label: 'Custodian' }, { key: 'status', label: 'Status' }],
    build: async (c) => (await InwardDak.find(dateRangeD('receivedAt', c)).sort('-receivedAt').lean()).map((d) => ({ id: d.dakId, date: d.receivedAt.toISOString().slice(0, 10), mode: d.mode, sender: d.sender.name, doc: d.documentType, custodian: d.custodian, status: d.status })),
  },
  {
    key: 'postal-out', name: 'Postal Outward Report', category: 4, module: 'Postal / Courier',
    cols: [{ key: 'id', label: 'Dak ID' }, { key: 'date', label: 'Dispatched' }, { key: 'recipient', label: 'Recipient' }, { key: 'courier', label: 'Courier' }, { key: 'awb', label: 'AWB' }, { key: 'charges', label: 'Charges (INR)' }, { key: 'delivery', label: 'Delivery' }, { key: 'expense', label: 'HRMS expense' }],
    build: async (c) => (await OutwardDak.find(dateRange('dispatchDate', c)).sort('-dispatchDate').lean()).map((d) => ({ id: d.dakId, date: d.dispatchDate, recipient: d.recipientName, courier: d.courierCompany, awb: d.awb, charges: (d.chargesPaise / 100).toFixed(2), delivery: d.deliveryStatus, expense: d.expense?.ref ?? d.expense?.status ?? '' })),
  },
  {
    key: 'task', name: 'Task & Escalation Report', category: 4, module: 'MIS & Reports',
    cols: [{ key: 'id', label: 'Task' }, { key: 'module', label: 'Module' }, { key: 'ref', label: 'Record' }, { key: 'title', label: 'Title' }, { key: 'owner', label: 'Assigned to' }, { key: 'due', label: 'Due' }, { key: 'status', label: 'Status' }, { key: 'level', label: 'Escalation' }],
    build: async (c) => (await Task.find(dateRangeD('createdAt', c)).sort('-createdAt').limit(20_000).lean()).map((t) => ({ id: t.taskId, module: t.module, ref: t.refId, title: t.title, owner: t.assignedTo, due: new Date(t.dueAt).toISOString(), status: t.status, level: `L${t.escalationLevel}` })),
  },
]

const MIS = opsGuard('MIS & Reports', ['View'], { roles: ['MIS Team', 'Project Head'] })
const MIS_EXPORT = opsGuard('MIS & Reports', ['Export'], { roles: ['MIS Team'] })
opsIntelRouter.get('/mis/categories', MIS, (_req, res) => {
  res.json({ categories: MIS_CATEGORIES.map((c) => ({ ...c, reports: REPORTS.filter((r) => r.category === c.id).map(({ build: _b, ...r }) => r) })), fundingModels: FUNDING_MODELS })
})
const reportQuery = z.object({ from: zIsoDate.optional(), to: zIsoDate.optional(), funding: z.enum(FUNDING_MODELS as [FundingModel, ...FundingModel[]]).optional(), format: z.enum(['json', 'csv']).default('json') })
opsIntelRouter.get('/mis/reports/:key', validate({ query: reportQuery }), (req, res, next) => (req.valid.query.format === 'csv' ? MIS_EXPORT : MIS)(req, res, next), async (req, res) => {
  const def = REPORTS.find((r) => r.key === String(req.params.key))
  if (!def) throw notFound('Report')
  const q = req.valid.query
  if (def.fundingFilter && !q.funding) throw badRequest('Select the funding model — this report is segregated by funding model', { fundingModels: FUNDING_MODELS }, 'FUNDING_REQUIRED')
  const rows = await def.build({ from: q.from, to: q.to, funding: def.funding ?? q.funding })
  await audit({ entity: 'MisReport', ref: def.key, action: q.format === 'csv' ? 'MIS report exported' : 'MIS report viewed', detail: JSON.stringify({ from: q.from, to: q.to, funding: def.funding ?? q.funding }) })
  if (q.format === 'csv') return void sendCsv(res, `${def.key}-${q.funding ?? def.funding ?? 'all'}`.toLowerCase(), def.cols, rows)
  res.json({ key: def.key, name: def.name, category: def.category, funding: def.funding ?? q.funding ?? null, cols: def.cols, total: rows.length, rows: rows.slice(0, 5000) })
})

// ── AI Overview ─────────────────────────────────────────────────────────
export async function overviewFacts(nowMs = Date.now()) {
  const now = new Date(nowMs)
  const facts: Fact[] = []
  const [cbOpen, cbEsc, ftdOpen, cmpOpen, wlaPending, overdueTasks, pendingCbr, pendingEod, pendingCl] = await Promise.all([
    Chargeback.find({ status: { $ne: 'Closed' } }, { cbId: 1, atmId: 1, status: 1, responseDueAt: 1, disputeAmountPaise: 1, evidence: 1 }).lean(),
    Chargeback.countDocuments({ status: 'Escalated' }),
    FailedTxnDispute.find({ status: { $nin: ['Closed', 'Rejected', 'Draft'] } }, { disputeId: 1, atmId: 1, status: 1, updatedAt: 1, amountPaise: 1 }).lean(),
    Complaint.find({ status: 'Open' }, { complaintId: 1, atmId: 1, category: 1, slaDueAt: 1, priority: 1, escalationLevel: 1 }).lean(),
    WlaStatement.find({ status: 'Pending Verification' }, { wlaId: 1, atmId: 1, uploadedAt: 1 }).lean(),
    Task.find({ status: { $in: ['Pending', 'In Progress', 'Overdue'] }, dueAt: { $lt: now } }, { taskId: 1, title: 1, module: 1, escalationLevel: 1, dueAt: 1 }).limit(500).lean(),
    foreignPendingCount(/^cbr_records$/),
    foreignPendingCount(/^eod_records$/),
    foreignPendingCount(/^cash_loading_records$/),
  ])
  for (const c of cbOpen.filter((c) => c.status === 'Escalated' || (c.status === 'Awaiting Franchise Response' && new Date(c.responseDueAt).getTime() < nowMs)))
    facts.push({ id: c.cbId, area: 'Chargebacks', severity: 'High', text: `Chargeback ${c.cbId} (${c.atmId}, ${inr(c.disputeAmountPaise)}): franchise response overdue since ${new Date(c.responseDueAt).toISOString().slice(0, 16).replace('T', ' ')}` })
  for (const d of ftdOpen.filter((d) => nowMs - new Date(d.updatedAt as Date).getTime() > 3 * DAY))
    facts.push({ id: d.disputeId, area: 'Field disputes', severity: 'Medium', text: `Dispute ${d.disputeId} (${d.atmId}, ${inr(d.amountPaise)}) has been "${d.status}" for ${Math.floor((nowMs - new Date(d.updatedAt as Date).getTime()) / DAY)} days` })
  for (const c of cmpOpen.filter((c) => new Date(c.slaDueAt).getTime() < nowMs))
    facts.push({ id: c.complaintId, area: 'Complaints', severity: c.priority === 'Critical' || c.priority === 'High' ? 'High' : 'Medium', text: `${c.priority} complaint ${c.complaintId} (${c.atmId}, ${c.category}) breached SLA by ${Math.round((nowMs - new Date(c.slaDueAt).getTime()) / HOUR)} h (L${c.escalationLevel})` })
  const repeats = new Map<string, string[]>()
  for (const c of await Complaint.find({ receivedAt: { $gte: new Date(nowMs - 30 * DAY) } }, { complaintId: 1, atmId: 1, category: 1 }).lean()) repeats.set(`${c.atmId} · ${c.category}`, [...(repeats.get(`${c.atmId} · ${c.category}`) ?? []), c.complaintId])
  for (const [k, ids] of repeats) if (ids.length >= 2) facts.push({ id: ids[0]!, area: 'Complaints', severity: ids.length >= 3 ? 'High' : 'Medium', text: `${k}: ${ids.length} complaints in 30 days — recurring site issue` })
  for (const w of wlaPending.filter((w) => nowMs - new Date(w.uploadedAt).getTime() > 2 * DAY)) facts.push({ id: w.wlaId, area: 'WLA statements', severity: 'Low', text: `WLA statement ${w.wlaId} (${w.atmId}) awaiting CRM verification for ${Math.floor((nowMs - new Date(w.uploadedAt).getTime()) / DAY)} days` })
  // transaction trend: last 7 days vs the 7 before (per ATM)
  const d0 = new Date(nowMs - 14 * DAY).toISOString().slice(0, 10)
  const mid = new Date(nowMs - 7 * DAY).toISOString().slice(0, 10)
  const trend = await TxnRecord.aggregate<{ _id: string; recent: number; prior: number }>([
    { $match: { txnDate: { $gte: d0 } } },
    { $group: { _id: '$atmId', recent: { $sum: { $cond: [{ $gte: ['$txnDate', mid] }, '$txnCount', 0] } }, prior: { $sum: { $cond: [{ $lt: ['$txnDate', mid] }, '$txnCount', 0] } } } },
  ])
  for (const t of trend) {
    if (!t.prior) continue
    const pct = Math.round(((t.recent - t.prior) / t.prior) * 100)
    if (pct <= -20) facts.push({ id: t._id, area: 'Transactions', severity: pct <= -40 ? 'High' : 'Medium', text: `${t._id}: transactions ${pct}% vs the previous week (${t.recent} vs ${t.prior})` })
  }
  for (const t of overdueTasks.slice(0, 50)) facts.push({ id: t.taskId, area: 'Tasks', severity: t.escalationLevel >= 3 ? 'High' : 'Medium', text: `${t.taskId} ${t.title} (${t.module}) overdue ${Math.round((nowMs - new Date(t.dueAt).getTime()) / HOUR)} h, L${t.escalationLevel}` })
  const counts = {
    pendingCbr: pendingCbr ?? 0, pendingEod: pendingEod ?? 0, pendingCashLoading: pendingCl ?? 0, openChargebacks: cbOpen.length, escalatedChargebacks: cbEsc, openFieldDisputes: ftdOpen.length,
    openComplaints: cmpOpen.length, breachedComplaints: cmpOpen.filter((c) => new Date(c.slaDueAt).getTime() < nowMs).length, pendingWla: wlaPending.length, overdueTasks: overdueTasks.length,
  }
  const sources = { cbr: pendingCbr !== null, eod: pendingEod !== null, cashLoading: pendingCl !== null }
  return { counts, sources, facts }
}
opsIntelRouter.get('/overview', opsGuard('AI Overview', ['View'], { roles: ['MIS Team'] }), validate({ query: z.object({ ai: z.enum(['true', 'false']).default('true') }) }), async (req, res) => {
  const { counts, sources, facts } = await overviewFacts()
  const ai = req.valid.query.ai === 'true' ? await aiProvider().observe(facts, counts) : null
  res.json({ generatedAt: new Date().toISOString(), counts, sources, facts, ai, note: 'AI observations are advisory only — the AI never approves, verifies or changes records.' })
})

// ── RP Rolls ────────────────────────────────────────────────────────────
const RP_VIEW = opsGuard('MIS & Reports', ['View'], { roles: ['MIS Team'] })
const RP_WRITE = opsGuard('MIS & Reports', [], { roles: ['Operations Team', 'Sub-Admin'] })
const rpBody = z.object({
  atmOrSite: z.string().min(1), hubLocation: z.string().default(''), frAddressWithPin: z.string().default(''), frNumber: z.string().default(''), despatchChallanNo: z.string().trim().min(1), courierName: z.string().trim().min(2),
  docketNo: z.string().trim().min(2), rolls: z.number().int().min(1).max(500).default(1), dispatchDate: zIsoDate, deliveryStatus: z.enum(RP_DELIVERY_STATUSES).default('Dispatched'), deliveryStatusDate: zIsoDate.or(z.literal('')).default(''), remarks: z.string().default(''), documentFileId: z.string().optional(),
})
opsIntelRouter.get('/rp-rolls', RP_VIEW, validate({ query: paginationQuery.extend({ deliveryStatus: z.string().optional(), state: z.string().optional(), atmId: z.string().toUpperCase().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(RpRoll, { deleted: { $ne: true }, ...pickFilters(q, ['deliveryStatus', 'state', 'atmId']), ...textFilter(q.q, ['rpId', 'atmId', 'franchiseeName', 'docketNo', 'despatchChallanNo']) }, q, { defaultSort: '-dispatchDate', projection: HIDE }))
})
opsIntelRouter.post('/rp-rolls', RP_WRITE, validate({ body: rpBody }), async (req, res) => {
  const { atmOrSite, ...b } = req.valid.body
  const out = await withTransaction(async () => {
    const s = await resolveSite(atmOrSite)
    const rpId = await nextId('RPR', 5)
    const [r] = await RpRoll.create([{ ...b, rpId, atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseeName: await franchiseName(s.frId), state: s.state, pinCode: s.pin, frAddressWithPin: b.frAddressWithPin || `${s.address}, ${s.district}, ${s.state} ${s.pin}`, createdBy: currentActor().userId, history: [hist('Dispatch recorded')] }], sess())
    await audit({ entity: 'RpRoll', ref: rpId, action: 'RP rolls dispatch recorded', after: r!.toObject() })
    return r!.toObject()
  })
  res.status(201).json(out)
})
opsIntelRouter.patch('/rp-rolls/:id', RP_WRITE, validate({ body: z.object({ deliveryStatus: z.enum(RP_DELIVERY_STATUSES).optional(), deliveryStatusDate: zIsoDate.optional(), remarks: z.string().optional(), docketNo: z.string().optional(), courierName: z.string().optional() }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await RpRoll.findOne({ rpId: String(req.params.id), deleted: { $ne: true } }, null, sess())
    if (!r) throw notFound('RP roll dispatch')
    const before = r.toObject()
    Object.assign(r, req.valid.body)
    r.history.push(hist(`Updated ${Object.keys(req.valid.body).join(', ')}`))
    await r.save(sess())
    await audit({ entity: 'RpRoll', ref: r.rpId, action: 'RP rolls dispatch updated', before, after: r.toObject() })
    return r.toObject()
  })
  res.json(out)
})

/** Soft delete (Super Admin / Admin, reason mandatory): the row is hidden from the register but kept for audit. */
opsIntelRouter.delete('/rp-rolls/:id', requireRole('Super Admin', 'Admin'), validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  await withTransaction(async () => {
    const r = await RpRoll.findOne({ rpId: String(req.params.id), deleted: { $ne: true } }, null, sess())
    if (!r) throw notFound('RP roll dispatch')
    const a = currentActor()
    r.deleted = true
    r.deletedAt = new Date()
    r.deletedBy = a.userId
    r.deleteReason = req.valid.body.reason
    r.history.push(hist(`Deleted — ${req.valid.body.reason}`))
    await r.save(sess())
    await audit({ entity: 'RpRoll', ref: r.rpId, action: 'RP rolls dispatch deleted (soft)', detail: req.valid.body.reason, before: { deleted: false }, after: { deleted: true } })
  })
  res.status(204).end()
})

// ── HAMP report ─────────────────────────────────────────────────────────
opsIntelRouter.get('/hamp', RP_VIEW, validate({ query: paginationQuery.extend({ type: z.enum(['ATM', 'CRM']).optional(), status: z.string().optional(), date: zIsoDate.optional() }) }), async (req, res) => {
  const q = req.valid.query
  const f = { ...pickFilters(q, ['type', 'status', 'date']), ...textFilter(q.q, ['hampId', 'atmId', 'franchiseeName', 'spoc']) }
  const [page, summary] = await Promise.all([
    paginate(HampRow, f, q, { defaultSort: '-date', projection: HIDE }),
    HampRow.aggregate([{ $match: f }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
  ])
  res.json({ ...page, summary: Object.fromEntries(summary.map((s) => [s._id || 'Blank', s.n])), statuses: HAMP_STATUSES.filter(Boolean) })
})
const hampBody = z.object({ type: z.enum(['ATM', 'CRM']), spoc: z.string().trim().min(2), atmOrSite: z.string().min(1), cbrDate: z.string().default(''), counterDate: z.string().default(''), status: z.string().max(80).default(''), remarks: z.string().default(''), date: zIsoDate })
opsIntelRouter.post('/hamp', RP_WRITE, validate({ body: hampBody }), async (req, res) => {
  const { atmOrSite, ...b } = req.valid.body
  const out = await withTransaction(async () => {
    const s = await resolveSite(atmOrSite)
    const hampId = await nextId('HMP', 5)
    const [r] = await HampRow.create([{ ...b, hampId, atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseeName: await franchiseName(s.frId), history: [hist('Created')] }], sess())
    await audit({ entity: 'HampRow', ref: hampId, action: 'HAMP row created', after: r!.toObject() })
    return r!.toObject()
  })
  res.status(201).json(out)
})
opsIntelRouter.patch('/hamp/:id', RP_WRITE, validate({ body: z.object({ status: z.string().max(80).optional(), remarks: z.string().optional(), cbrDate: z.string().optional(), counterDate: z.string().optional(), spoc: z.string().optional() }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await HampRow.findOne({ hampId: String(req.params.id) }, null, sess())
    if (!r) throw notFound('HAMP row')
    const before = r.toObject()
    Object.assign(r, req.valid.body)
    r.history.push(hist(`Updated ${Object.keys(req.valid.body).join(', ')}`))
    await r.save(sess())
    await audit({ entity: 'HampRow', ref: r.hampId, action: 'HAMP row updated', before, after: r.toObject() })
    return r.toObject()
  })
  res.json(out)
})
