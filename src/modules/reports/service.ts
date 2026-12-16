import mongoose from 'mongoose'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { DAY } from '../../lib/misc.js'
import { providers } from '../../providers/index.js'
import { AuditLog } from '../audit/model.js'
import { CallingRecord } from '../calling/model.js'
import { audit } from '../audit/service.js'
import { Franchise } from '../franchises/model.js'
import { HrmsExpenseClaim } from '../hrms/model.js'
import { LegalDocument, LegalOtherDoc, LegalPvc } from '../legal/model.js'
import { KycCase, OnboardingApplication } from '../onboarding/model.js'
import { bizId, isoDay, resolveSite, toCsv } from '../projects/common.js'
import { SiteInstallation } from '../projects/model.js'
import { Site, type SiteDoc } from '../sites/model.js'
import { txnForMonth } from '../txndata/lookup.js'
import { User } from '../users/model.js'
import { ReportSchedule, ReportSheetRow, SHEET_NAMES, type SheetId, type SheetRowDoc, type ScheduleDoc } from './model.js'

export type PCol = { key: string; label: string; kind?: 'money' | 'date' | 'datetime' | 'status' | 'pct' | 'num' }
export type PRow = Record<string, string | number | null>
type Ctx = { from?: string; to?: string; q?: string }
type ReportDef = { id: string; name: string; category: 'financial' | 'franchise' | 'kyc' | 'operations' | 'onboarding' | 'governance'; desc: string; source: string; kind: 'live' | 'sheet' | 'external'; columns?: PCol[]; dateKey?: string; build?: (c: Ctx) => Promise<PRow[]>; candidates?: string[] }

export const CATEGORIES = [
  { id: 'financial', name: 'Financial Reports' },
  { id: 'franchise', name: 'Franchise Performance' },
  { id: 'kyc', name: 'KYC Audits' },
  { id: 'operations', name: 'Operations & Uptime' },
  { id: 'onboarding', name: 'Onboarding Analytics' },
  { id: 'governance', name: 'Governance & Security' },
] as const

const day = (d?: Date | string | null) => (d ? new Date(d).toISOString().slice(0, 10) : '')
const ageDays = (d?: Date | string | null) => (d ? Math.max(0, Math.floor((Date.now() - new Date(d).getTime()) / DAY)) : 0)

/** Look up a collection owned by another module by candidate names; null when it does not exist (yet). */
export async function optionalCollection(candidates: string[]) {
  const db = mongoose.connection.db
  if (!db) return null
  const names = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name))
  const hit = candidates.find((c) => names.has(c))
  return hit ? db.collection(hit) : null
}

/** Generic projection of another module's documents (top-level scalar fields only). */
async function externalRows(candidates: string[], c: Ctx, dateFields = ['date', 'at', 'createdAt']): Promise<PRow[]> {
  const col = await optionalCollection(candidates)
  if (!col) return []
  const filter: Record<string, unknown> = {}
  const df = dateFields[0]!
  if (c.from || c.to) filter.$or = dateFields.map((f) => ({ [f]: { ...(c.from ? { $gte: f === 'date' ? c.from : new Date(c.from) } : {}), ...(c.to ? { $lte: f === 'date' ? c.to : new Date(`${c.to}T23:59:59Z`) } : {}) } }))
  const docs = await col.find(filter).sort({ [df]: -1 }).limit(2000).toArray()
  return docs.map((d) => {
    const out: PRow = {}
    for (const [k, v] of Object.entries(d)) {
      if (k === '_id' || k === '__v' || k === 'history') continue
      if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[k] = typeof v === 'boolean' ? String(v) : (v as string | number | null)
      else if (v instanceof Date) out[k] = v.toISOString()
    }
    return out
  })
}

const STATUS_ORDER = ['Draft', 'Under review', 'KYC pending', 'Approved', 'Rejected']

export const REPORTS: ReportDef[] = [
  // ── Financial ──
  { id: 'cash-reconciliation', name: 'Cash Reconciliation', category: 'financial', desc: 'Switch vs physical cash per ATM per EOD', source: 'EOD & CBR uploads (Operations)', kind: 'external', candidates: ['eod_records', 'cbr_records', 'eods', 'cbrs'] },
  { id: 'revenue-commission', name: 'Revenue & Commission', category: 'financial', desc: 'Commission payable per franchise', source: 'Payout Management (Finance)', kind: 'external', candidates: ['payout_lines', 'payout_batches', 'payouts'] },
  ...(Object.keys(SHEET_NAMES) as SheetId[]).map((id): ReportDef => ({ id, name: SHEET_NAMES[id], category: 'financial', desc: `${SHEET_NAMES[id]} sheet (record → update)`, source: 'Financial report sheets', kind: 'sheet' })),
  { id: 'penalty-data', name: 'Penalty Data', category: 'financial', desc: 'Penalties levied per site', source: 'Finance', kind: 'external', candidates: ['penalties', 'penalty_records'] },
  { id: 'bank-statement', name: 'Bank Statement', category: 'financial', desc: 'WLA statements received', source: 'WLA statements (Operations)', kind: 'external', candidates: ['wla_statements'] },
  { id: 'tds-letters', name: 'TDS Letters', category: 'financial', desc: 'TDS letters issued to franchises', source: 'TDS letters (Operations)', kind: 'external', candidates: ['tds_documents', 'tds_letters'] },
  {
    id: 'hrms-expenses', name: 'HRMS Expense Claims', category: 'financial', desc: 'Expense claims with stage and amount', source: 'HRMS', kind: 'live', dateKey: 'submitted',
    columns: [{ key: 'claimNo', label: 'Claim' }, { key: 'employee', label: 'Employee' }, { key: 'department', label: 'Department' }, { key: 'type', label: 'Type' }, { key: 'source', label: 'Source' }, { key: 'amountPaise', label: 'Amount', kind: 'money' }, { key: 'stage', label: 'Stage' }, { key: 'status', label: 'Status', kind: 'status' }, { key: 'submitted', label: 'Submitted', kind: 'date' }],
    build: async () => (await HrmsExpenseClaim.find({ status: { $ne: 'Draft' } }).sort('-submittedAt').limit(5000).lean()).map((c) => ({ claimNo: c.claimNo, employee: c.empName, department: c.department, type: c.segment, source: c.source, amountPaise: c.amountPaise, stage: c.stage, status: c.status, submitted: day(c.submittedAt) })),
  },
  // ── Franchise ──
  {
    id: 'franchise-register', name: 'Franchise Network Register', category: 'franchise', desc: 'Every partner with tier, parent, status and ATMs', source: 'Franchise master', kind: 'live', dateKey: 'updated',
    columns: [{ key: 'frId', label: 'Franchise ID' }, { key: 'name', label: 'Name' }, { key: 'tier', label: 'Tier' }, { key: 'parent', label: 'Parent' }, { key: 'state', label: 'State' }, { key: 'city', label: 'City' }, { key: 'atms', label: 'ATMs', kind: 'num' }, { key: 'kyc', label: 'KYC', kind: 'status' }, { key: 'status', label: 'Status', kind: 'status' }, { key: 'updated', label: 'Updated', kind: 'date' }],
    build: async () => (await Franchise.find({}, { frId: 1, name: 1, tier: 1, parent: 1, state: 1, city: 1, atms: 1, kyc: 1, status: 1, updatedAt: 1 }).sort('frId').lean()).map((f) => ({ frId: f.frId, name: f.name, tier: f.tier, parent: f.parent?.name ?? '', state: f.state, city: f.city, atms: f.atms, kyc: f.kyc, status: f.status, updated: day(f.updatedAt) })),
  },
  {
    id: 'tier-region', name: 'Tier & Region Performance', category: 'franchise', desc: 'Partners and ATMs per tier and state', source: 'Franchise master', kind: 'live',
    columns: [{ key: 'state', label: 'State' }, { key: 'tier', label: 'Tier' }, { key: 'partners', label: 'Partners', kind: 'num' }, { key: 'active', label: 'Active', kind: 'num' }, { key: 'atms', label: 'ATMs', kind: 'num' }, { key: 'activePct', label: 'Active %', kind: 'pct' }],
    build: async () => (await Franchise.aggregate([{ $group: { _id: { state: '$state', tier: '$tier' }, partners: { $sum: 1 }, active: { $sum: { $cond: [{ $eq: ['$status', 'Active'] }, 1, 0] } }, atms: { $sum: '$atms' } } }, { $sort: { '_id.state': 1, '_id.tier': 1 } }])).map((r) => ({ state: r._id.state, tier: r._id.tier, partners: r.partners, active: r.active, atms: r.atms, activePct: r.partners ? Math.round((r.active / r.partners) * 1000) / 10 : 0 })),
  },
  {
    id: 'super-master-network', name: 'Super Master Network', category: 'franchise', desc: 'Children per Super Master / Master franchise', source: 'Franchise hierarchy', kind: 'live',
    columns: [{ key: 'parentId', label: 'Parent ID' }, { key: 'parent', label: 'Parent' }, { key: 'kind', label: 'Kind' }, { key: 'children', label: 'Direct children', kind: 'num' }, { key: 'atms', label: 'ATMs', kind: 'num' }],
    build: async () => (await Franchise.aggregate([{ $match: { 'parent.kind': { $in: ['SMF', 'MF'] } } }, { $group: { _id: { id: '$parent.id', name: '$parent.name', kind: '$parent.kind' }, children: { $sum: 1 }, atms: { $sum: '$atms' } } }, { $sort: { children: -1 } }])).map((r) => ({ parentId: r._id.id, parent: r._id.name, kind: r._id.kind, children: r.children, atms: r.atms })),
  },
  {
    id: 'inactive-franchises', name: 'Inactive Franchises', category: 'franchise', desc: 'Partners on hold, inactive, suspended or exited', source: 'Franchise master', kind: 'live', dateKey: 'updated',
    columns: [{ key: 'frId', label: 'Franchise ID' }, { key: 'name', label: 'Name' }, { key: 'tier', label: 'Tier' }, { key: 'state', label: 'State' }, { key: 'status', label: 'Status', kind: 'status' }, { key: 'updated', label: 'Since', kind: 'date' }],
    build: async () => (await Franchise.find({ status: { $in: ['Inactive', 'Hold', 'Suspended', 'Exited'] } }).sort('-updatedAt').lean()).map((f) => ({ frId: f.frId, name: f.name, tier: f.tier, state: f.state, status: f.status, updated: day(f.updatedAt) })),
  },
  {
    id: 'state-atm-distribution', name: 'State-wise ATM Distribution', category: 'franchise', desc: 'Sites, operational ATMs and site types per state', source: 'Site Master', kind: 'live',
    columns: [{ key: 'state', label: 'State' }, { key: 'sites', label: 'Sites', kind: 'num' }, { key: 'operational', label: 'Operational', kind: 'num' }, { key: 'ffm', label: 'FFM', kind: 'num' }, { key: 'sf', label: 'SF', kind: 'num' }, { key: 'other', label: 'CRA / BM', kind: 'num' }],
    build: async () => (await Site.aggregate([{ $group: { _id: '$state', sites: { $sum: 1 }, operational: { $sum: { $cond: ['$operational', 1, 0] } }, ffm: { $sum: { $cond: [{ $eq: ['$siteType', 'FFM'] }, 1, 0] } }, sf: { $sum: { $cond: [{ $eq: ['$siteType', 'SF'] }, 1, 0] } } } }, { $sort: { sites: -1 } }])).map((r) => ({ state: r._id, sites: r.sites, operational: r.operational, ffm: r.ffm, sf: r.sf, other: r.sites - r.ffm - r.sf })),
  },
  {
    id: 'recently-updated', name: 'Recently Updated Franchises', category: 'franchise', desc: 'Franchise records changed in the period', source: 'Franchise master', kind: 'live', dateKey: 'updated',
    columns: [{ key: 'frId', label: 'Franchise ID' }, { key: 'name', label: 'Name' }, { key: 'status', label: 'Status', kind: 'status' }, { key: 'updated', label: 'Updated', kind: 'date' }],
    build: async () => (await Franchise.find({}, { frId: 1, name: 1, status: 1, updatedAt: 1 }).sort('-updatedAt').limit(200).lean()).map((f) => ({ frId: f.frId, name: f.name, status: f.status, updated: day(f.updatedAt) })),
  },
  {
    id: 'owner-portfolio', name: 'Relationship Owner Portfolio', category: 'franchise', desc: 'Partners and ATMs per reporting manager', source: 'Franchise master', kind: 'live',
    columns: [{ key: 'manager', label: 'Reporting manager' }, { key: 'partners', label: 'Partners', kind: 'num' }, { key: 'atms', label: 'ATMs', kind: 'num' }],
    build: async () => (await Franchise.aggregate([{ $group: { _id: { $ifNull: ['$reportingManager', 'Unassigned'] }, partners: { $sum: 1 }, atms: { $sum: '$atms' } } }, { $sort: { partners: -1 } }])).map((r) => ({ manager: r._id, partners: r.partners, atms: r.atms })),
  },
  // client UAT 16.12.2026: the Operations › Calling Module register (calling_records)
  {
    id: 'calling-report', name: 'Calling Report', category: 'franchise', desc: 'Calls made to franchises', source: 'Calling Module (Operations)', kind: 'live', dateKey: 'date',
    columns: [{ key: 'date', label: 'Date of Calling', kind: 'date' }, { key: 'spoc', label: 'SPOC' }, { key: 'atmId', label: 'ATM ID' }, { key: 'franchiseeName', label: 'FR Name' }, { key: 'mobile', label: 'Mobile' }, { key: 'purpose', label: 'Purpose / Topic' }, { key: 'callStatus', label: 'Call Status', kind: 'status' }, { key: 'nextCallingDate', label: 'Next Calling Date', kind: 'date' }, { key: 'callSummary', label: 'Call Summary' }],
    build: async (c) => (await CallingRecord.find({ ...(c.from || c.to ? { date: { ...(c.from ? { $gte: c.from } : {}), ...(c.to ? { $lte: c.to } : {}) } } : {}) }, { history: 0 }).sort({ date: -1, createdAt: 1 }).limit(20000).lean()).map((r) => ({ date: r.date, spoc: r.spoc, atmId: r.atmId, franchiseeName: r.franchiseeName, mobile: r.mobile, purpose: r.purpose, callStatus: r.callStatus || 'Not called', nextCallingDate: r.nextCallingDate, callSummary: r.callSummary })),
  },
  // ── KYC ──
  {
    id: 'kyc-status', name: 'KYC Verification Status', category: 'kyc', desc: 'KYC cases with status and name-match', source: 'KYC verification', kind: 'live', dateKey: 'submitted',
    columns: [{ key: 'caseId', label: 'Case' }, { key: 'applicant', label: 'Applicant' }, { key: 'franchiseId', label: 'Franchise' }, { key: 'region', label: 'Region' }, { key: 'status', label: 'Status', kind: 'status' }, { key: 'nameMatch', label: 'Name match', kind: 'pct' }, { key: 'submitted', label: 'Submitted', kind: 'date' }],
    build: async () => (await KycCase.find().sort('-submittedAt').lean()).map((k) => ({ caseId: k.caseId, applicant: k.applicant, franchiseId: k.franchiseId ?? '', region: k.region, status: k.status, nameMatch: k.api?.nameMatch ?? null, submitted: day(k.submittedAt) })),
  },
  {
    id: 'document-expiry', name: 'Document Expiry Tracker', category: 'kyc', desc: 'PVC and legal documents expiring within 90 days', source: 'Legal registers', kind: 'live', dateKey: 'expiry',
    columns: [{ key: 'ref', label: 'Record' }, { key: 'siteId', label: 'Site ID' }, { key: 'document', label: 'Document' }, { key: 'expiry', label: 'Expiry', kind: 'date' }, { key: 'daysLeft', label: 'Days left', kind: 'num' }, { key: 'status', label: 'Status', kind: 'status' }],
    build: async () => {
      const limit = isoDay(Date.now() + 90 * DAY)
      const [pvc, other] = await Promise.all([LegalPvc.find({ deleted: false, expiryDate: { $ne: '', $lte: limit } }).lean(), LegalOtherDoc.find({ deleted: false, expiryDate: { $ne: '', $lte: limit } }).lean()])
      const left = (d: string) => Math.ceil((new Date(d).getTime() - Date.now()) / DAY)
      return [...pvc.map((p) => ({ ref: p.pvcId, siteId: p.siteId, document: 'PVC', expiry: p.expiryDate, daysLeft: left(p.expiryDate), status: p.status })), ...other.map((o) => ({ ref: o.otherId, siteId: o.siteId, document: `${o.category} · ${o.docTitle}`, expiry: o.expiryDate, daysLeft: left(o.expiryDate), status: o.status }))].sort((a, b) => a.daysLeft - b.daysLeft)
    },
  },
  {
    id: 'compliance-exceptions', name: 'Compliance Exceptions', category: 'kyc', desc: 'Legal documents needing resubmission or overdue', source: 'Legal workspace', kind: 'live', dateKey: 'due',
    columns: [{ key: 'docId', label: 'Document' }, { key: 'siteId', label: 'Site ID' }, { key: 'kind', label: 'Kind' }, { key: 'status', label: 'Status', kind: 'status' }, { key: 'due', label: 'Due', kind: 'date' }, { key: 'feedback', label: 'Feedback' }],
    build: async () => (await LegalDocument.find({ $or: [{ status: 'Resubmission Required' }, { status: 'Action Required', dueDate: { $lt: isoDay() } }] }).sort('dueDate').lean()).map((d) => ({ docId: d.docId, siteId: d.siteId, kind: d.kind, status: d.status, due: d.dueDate, feedback: d.feedback ?? '' })),
  },
  {
    id: 'pending-kyc-ageing', name: 'Pending KYC Ageing', category: 'kyc', desc: 'Open KYC cases by age', source: 'KYC verification', kind: 'live',
    columns: [{ key: 'caseId', label: 'Case' }, { key: 'applicant', label: 'Applicant' }, { key: 'ageDays', label: 'Age (days)', kind: 'num' }, { key: 'bucket', label: 'Bucket' }],
    build: async () => (await KycCase.find({ status: { $ne: 'Approved' } }).sort('submittedAt').lean()).map((k) => { const a = ageDays(k.submittedAt); return { caseId: k.caseId, applicant: k.applicant, ageDays: a, bucket: a <= 2 ? '0-2 days' : a <= 7 ? '3-7 days' : a <= 15 ? '8-15 days' : '15+ days' } }),
  },
  {
    id: 'pan-aadhaar-log', name: 'PAN / Aadhaar Verification Log', category: 'kyc', desc: 'Provider checks run on KYC cases (Aadhaar last 4 only)', source: 'KYC provider', kind: 'live', dateKey: 'checkedAt',
    columns: [{ key: 'caseId', label: 'Case' }, { key: 'pan', label: 'PAN' }, { key: 'aadhaar', label: 'Aadhaar' }, { key: 'panStatus', label: 'PAN status', kind: 'status' }, { key: 'nameMatch', label: 'Name match', kind: 'pct' }, { key: 'checkedAt', label: 'Checked', kind: 'datetime' }, { key: 'provider', label: 'Provider' }],
    build: async () => (await KycCase.find({ api: { $exists: true } }).sort('-api.at').lean()).map((k) => ({ caseId: k.caseId, pan: k.fields.pan ? `${k.fields.pan.slice(0, 3)}XXXX${k.fields.pan.slice(-3)}` : '', aadhaar: k.fields.aadhaarLast4 ? `XXXX-XXXX-${k.fields.aadhaarLast4}` : '', panStatus: k.api?.panStatus ?? '', nameMatch: k.api?.nameMatch ?? null, checkedAt: k.api?.at ? new Date(k.api.at).toISOString() : '', provider: k.api?.provider ?? '' })),
  },
  {
    id: 'kyc-rejections', name: 'KYC Rejections & Resubmissions', category: 'kyc', desc: 'Cases sent back for resubmission', source: 'KYC verification', kind: 'live', dateKey: 'decided',
    columns: [{ key: 'caseId', label: 'Case' }, { key: 'applicant', label: 'Applicant' }, { key: 'reason', label: 'Reason' }, { key: 'by', label: 'Decided by' }, { key: 'decided', label: 'Decided', kind: 'date' }],
    build: async () => (await KycCase.find({ status: 'Resubmission requested' }).sort('-decision.at').lean()).map((k) => ({ caseId: k.caseId, applicant: k.applicant, reason: k.decision?.reason ?? '', by: k.decision?.by ?? '', decided: day(k.decision?.at) })),
  },
  // ── Operations ──
  {
    id: 'atm-availability', name: 'ATM Availability', category: 'operations', desc: 'Operational status per site', source: 'Site Master', kind: 'live',
    columns: [{ key: 'siteId', label: 'Site ID' }, { key: 'atmId', label: 'ATM ID' }, { key: 'frId', label: 'Franchise' }, { key: 'state', label: 'State' }, { key: 'siteType', label: 'Model' }, { key: 'operational', label: 'Operational', kind: 'status' }, { key: 'installation', label: 'Installation', kind: 'status' }, { key: 'monthlyTxns', label: 'Monthly txns', kind: 'num' }],
    build: async () => (await Site.find({}, { siteId: 1, atmId: 1, frId: 1, state: 1, siteType: 1, operational: 1, installation: 1, monthlyTxns: 1 }).sort('siteId').lean()).map((s) => ({ siteId: s.siteId, atmId: s.atmId, frId: s.frId, state: s.state, siteType: s.siteType, operational: s.operational ? 'Live' : 'Not live', installation: s.installation, monthlyTxns: s.monthlyTxns })),
  },
  { id: 'eod-status', name: 'EOD Submission Status', category: 'operations', desc: 'EOD submissions per site', source: 'EOD (Operations)', kind: 'external', candidates: ['eod_records', 'eods'] },
  { id: 'loading-exceptions', name: 'Cash Loading Exceptions', category: 'operations', desc: 'Cash loading records with exceptions', source: 'Cash Loading (Operations)', kind: 'external', candidates: ['cash_loading_records', 'cash_loadings'] },
  { id: 'downtime-cause', name: 'Downtime by Cause', category: 'operations', desc: 'Complaints grouped by cause', source: 'Complaints (Operations)', kind: 'external', candidates: ['complaints'] },
  { id: 'field-visits', name: 'Field Visit Log', category: 'operations', desc: 'Field visits by engineers / officers', source: 'Field operations', kind: 'external', candidates: ['field_visits', 'fieldvisits'] },
  { id: 'spare-parts', name: 'Spare Parts Consumption', category: 'operations', desc: 'Spare parts used per site', source: 'Field operations', kind: 'external', candidates: ['spare_parts', 'spareparts'] },
  { id: 'chargeback-disputes', name: 'Chargeback Disputes', category: 'operations', desc: 'Chargeback disputes with response status', source: 'Disputes (Operations)', kind: 'external', candidates: ['disputes_chargeback', 'chargebacks'] },
  {
    id: 'apna-app', name: 'Apna App Uploads & Activity', category: 'operations', desc: 'Apna App registration per installation', source: 'Site Installation', kind: 'live',
    columns: [{ key: 'installId', label: 'Installation' }, { key: 'siteId', label: 'Site ID' }, { key: 'frId', label: 'Franchise' }, { key: 'apnaApp', label: 'Apna App', kind: 'status' }, { key: 'status', label: 'Installation status', kind: 'status' }],
    build: async () => (await SiteInstallation.find({}, { installId: 1, siteId: 1, frId: 1, documentation: 1, status: 1 }).sort('installId').lean()).map((r) => ({ installId: r.installId, siteId: r.siteId, frId: r.frId, apnaApp: r.documentation?.apnaApp?.status ?? 'Pending', status: r.status })),
  },
  { id: 'cbr-hamp', name: 'CBR HAMP Report', category: 'operations', desc: 'CBR records for HAMP', source: 'CBR (Operations)', kind: 'external', candidates: ['hamp_rows', 'cbr_records', 'cbrs'] },
  // ── Onboarding ──
  {
    id: 'application-funnel', name: 'Application Funnel', category: 'onboarding', desc: 'Applications per status', source: 'Onboarding applications', kind: 'live',
    columns: [{ key: 'status', label: 'Stage', kind: 'status' }, { key: 'count', label: 'Applications', kind: 'num' }, { key: 'share', label: 'Share', kind: 'pct' }],
    build: async () => {
      const rows = await OnboardingApplication.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }])
      const tot = rows.reduce((s, r) => s + r.count, 0)
      return STATUS_ORDER.map((s) => { const n = rows.find((r) => r._id === s)?.count ?? 0; return { status: s, count: n, share: tot ? Math.round((n / tot) * 1000) / 10 : 0 } })
    },
  },
  {
    id: 'approval-turnaround', name: 'Approval Turnaround', category: 'onboarding', desc: 'Days from submission to decision', source: 'Onboarding applications', kind: 'live', dateKey: 'decided',
    columns: [{ key: 'appId', label: 'Application' }, { key: 'applicant', label: 'Applicant' }, { key: 'status', label: 'Decision', kind: 'status' }, { key: 'submitted', label: 'Submitted', kind: 'date' }, { key: 'decided', label: 'Decided', kind: 'date' }, { key: 'days', label: 'Days', kind: 'num' }],
    build: async () => (await OnboardingApplication.find({ 'decision.at': { $exists: true } }).sort('-decision.at').lean()).map((a) => ({ appId: a.appId, applicant: a.applicantName, status: a.status, submitted: day(a.submittedAt), decided: day(a.decision?.at), days: a.submittedAt && a.decision?.at ? Math.round(((new Date(a.decision.at).getTime() - new Date(a.submittedAt).getTime()) / DAY) * 10) / 10 : null })),
  },
  {
    id: 'applicant-sources', name: 'Applicant Sources', category: 'onboarding', desc: 'Applications by source and type', source: 'Onboarding applications', kind: 'live',
    columns: [{ key: 'source', label: 'Source' }, { key: 'type', label: 'Applicant type' }, { key: 'count', label: 'Applications', kind: 'num' }],
    build: async () => (await OnboardingApplication.aggregate([{ $group: { _id: { source: { $ifNull: ['$source', 'Direct'] }, type: '$type' }, count: { $sum: 1 } } }, { $sort: { count: -1 } }])).map((r) => ({ source: r._id.source, type: r._id.type, count: r.count })),
  },
  {
    id: 'site-readiness', name: 'Site Readiness', category: 'onboarding', desc: 'Installation status per site', source: 'Site Installation', kind: 'live',
    columns: [{ key: 'installId', label: 'Installation' }, { key: 'siteId', label: 'Site ID' }, { key: 'executive', label: 'Executive' }, { key: 'status', label: 'Status', kind: 'status' }, { key: 'approval', label: 'Approval', kind: 'status' }, { key: 'target', label: 'Target', kind: 'date' }],
    build: async () => (await SiteInstallation.find({}, { installId: 1, siteId: 1, executive: 1, status: 1, approval: 1, targetDate: 1 }).sort('targetDate').lean()).map((r) => ({ installId: r.installId, siteId: r.siteId, executive: r.executive, status: r.status, approval: r.approval, target: r.targetDate })),
  },
  {
    id: 'rejected-applications', name: 'Rejected Applications', category: 'onboarding', desc: 'Rejected applications with reasons', source: 'Onboarding applications', kind: 'live', dateKey: 'decided',
    columns: [{ key: 'appId', label: 'Application' }, { key: 'applicant', label: 'Applicant' }, { key: 'reason', label: 'Reason' }, { key: 'by', label: 'Rejected by' }, { key: 'decided', label: 'Date', kind: 'date' }],
    build: async () => (await OnboardingApplication.find({ status: 'Rejected' }).sort('-decision.at').lean()).map((a) => ({ appId: a.appId, applicant: a.applicantName, reason: a.decision?.reason ?? '', by: a.decision?.by ?? '', decided: day(a.decision?.at) })),
  },
  // ── Governance ──
  {
    id: 'audit-trail', name: 'Audit Trail', category: 'governance', desc: 'Data changes with actor and diff size', source: 'Audit log', kind: 'live', dateKey: 'at',
    columns: [{ key: 'at', label: 'When', kind: 'datetime' }, { key: 'actor', label: 'Actor' }, { key: 'role', label: 'Role' }, { key: 'entity', label: 'Entity' }, { key: 'ref', label: 'Record' }, { key: 'action', label: 'Action' }, { key: 'outcome', label: 'Outcome', kind: 'status' }],
    build: async (c) => (await AuditLog.find({ category: { $in: ['data', 'workflow', 'security'] }, ...(c.from ? { at: { $gte: new Date(c.from) } } : {}) }).sort('-at').limit(2000).lean()).map((a) => ({ at: new Date(a.at).toISOString(), actor: a.actor?.name ?? '', role: a.actor?.role ?? '', entity: a.entity, ref: a.ref, action: a.action, outcome: a.outcome })),
  },
  {
    id: 'export-activity', name: 'Export Activity Log', category: 'governance', desc: 'Report exports by user', source: 'Audit log', kind: 'live', dateKey: 'at',
    columns: [{ key: 'at', label: 'When', kind: 'datetime' }, { key: 'actor', label: 'User' }, { key: 'ref', label: 'Report' }, { key: 'detail', label: 'Detail' }],
    build: async () => (await AuditLog.find({ entity: 'ReportExport' }).sort('-at').limit(2000).lean()).map((a) => ({ at: new Date(a.at).toISOString(), actor: a.actor?.name ?? '', ref: a.ref, detail: a.detail ?? '' })),
  },
  {
    id: 'user-access', name: 'User Access Register', category: 'governance', desc: 'Users by role and status', source: 'Users', kind: 'live',
    columns: [{ key: 'userId', label: 'User' }, { key: 'name', label: 'Name' }, { key: 'role', label: 'Role' }, { key: 'status', label: 'Status', kind: 'status' }, { key: 'lastLogin', label: 'Last login', kind: 'datetime' }],
    build: async () => (await User.find({}, { userId: 1, name: 1, role: 1, status: 1, lastLoginAt: 1 }).sort('userId').lean()).map((u) => ({ userId: u.userId, name: u.name, role: u.role, status: u.status, lastLogin: u.lastLoginAt ? new Date(u.lastLoginAt).toISOString() : '' })),
  },
]
export const getReport = (id: string) => REPORTS.find((r) => r.id === id)

export function catalog() {
  return { categories: CATEGORIES.map((c) => ({ ...c, reports: REPORTS.filter((r) => r.category === c.id).length })), reports: REPORTS.map(({ build: _b, candidates: _c, ...r }) => r) }
}

/** Run a report: live builders query this backend; external ones read another module's collection if it exists. */
export async function runReport(id: string, c: Ctx) {
  const r = getReport(id)
  if (!r) throw notFound('Report')
  if (r.kind === 'sheet') {
    const rows = await ReportSheetRow.find({ sheet: id as SheetId }).sort('rowId').lean()
    return { report: { id: r.id, name: r.name, kind: r.kind, source: r.source }, available: true, columns: sheetColumns(rows), rows: rows.map((x): PRow => ({ rowId: x.rowId, ...x.data })) }
  }
  let rows: PRow[]
  let available = true
  let columns = r.columns
  if (r.kind === 'external') {
    const col = await optionalCollection(r.candidates ?? [])
    available = !!col
    rows = col ? await externalRows(r.candidates!, c) : []
    columns = Object.keys(rows[0] ?? {}).slice(0, 20).map((k) => ({ key: k, label: k }))
  } else rows = await r.build!(c)
  if (r.dateKey && (c.from || c.to)) rows = rows.filter((x) => { const v = String(x[r.dateKey!] ?? '').slice(0, 10); return (!c.from || v >= c.from) && (!c.to || v <= c.to) })
  if (c.q) {
    const s = c.q.toLowerCase()
    rows = rows.filter((x) => Object.values(x).some((v) => String(v ?? '').toLowerCase().includes(s)))
  }
  return { report: { id: r.id, name: r.name, kind: r.kind, source: r.source, category: r.category }, available, columns: columns ?? [], rows }
}

export function sheetColumns(rows: Pick<SheetRowDoc, 'data'>[]) {
  const keys: string[] = []
  for (const r of rows.slice(0, 50)) for (const k of Object.keys(r.data ?? {})) if (!keys.includes(k)) keys.push(k)
  return keys.map((k) => ({ key: k, label: k }))
}

export function reportCsv(out: Awaited<ReturnType<typeof runReport>>) {
  const cols = out.columns.length ? out.columns : Object.keys(out.rows[0] ?? {}).map((k) => ({ key: k, label: k, kind: undefined }))
  return { headers: cols.map((c) => c.label), rows: out.rows.map((r) => cols.map((c) => ((c as PCol).kind === 'money' && typeof r[c.key] === 'number' ? ((r[c.key] as number) / 100).toFixed(2) : r[c.key]))) }
}

export async function logExport(reportId: string, rows: number) {
  await audit({ entity: 'ReportExport', ref: reportId, action: 'Report exported', detail: `${rows} row(s) as CSV` })
}

// ══════════════════════════════ Financial sheets ══════════════════════════════

async function siteLink(data: Record<string, string>) {
  const atm = data.atmId?.trim()
  if (!atm) return {}
  const s = await Site.findOne({ atmId: atm.toUpperCase() }, { siteId: 1, frId: 1, atmId: 1 }, sess()).lean()
  if (!s) throw badRequest(`ATM ID ${atm} is not in the Site Master`, { atmId: atm }, 'SITE_NOT_FOUND')
  return { atmId: s.atmId, siteId: s.siteId, frId: s.frId }
}
const cleanData = (d: Record<string, unknown>) => Object.fromEntries(Object.entries(d).filter(([k]) => !['rowId', '_id', 'id'].includes(k)).map(([k, v]) => [k, v === null || v === undefined ? '' : String(v)]))

export async function addSheetRow(sheet: SheetId, data: Record<string, unknown>) {
  return withTransaction(async () => {
    const d = cleanData(data)
    const link = await siteLink(d)
    const rowId = await bizId(`SHEET-${sheet}`, sheet.toUpperCase(), 5)
    const [r] = await ReportSheetRow.create([{ sheet, rowId, ...link, data: { ...d, ...(link.atmId ? { atmId: link.atmId } : {}) }, version: 1, history: [], createdBy: currentActor().userId }], sess())
    await audit({ entity: 'ReportSheetRow', ref: `${sheet}/${rowId}`, action: `${SHEET_NAMES[sheet]} row added`, after: r!.toObject() })
    return r!.toObject()
  })
}

/** Update cells; every change bumps the version and keeps the before / after values. */
export async function updateSheetRow(sheet: SheetId, rowId: string, patch: Record<string, unknown>, expectedVersion?: number) {
  return withTransaction(async () => {
    const r = await ReportSheetRow.findOne({ sheet, rowId }, null, sess())
    if (!r) throw notFound('Report row')
    if (expectedVersion !== undefined && expectedVersion !== r.version) throw conflict(`Row was changed by someone else (now v${r.version})`, 'VERSION_CONFLICT', { version: r.version })
    const next = cleanData(patch)
    const changes = Object.entries(next).filter(([k, v]) => (r.data[k] ?? '') !== v).map(([k, v]) => ({ key: k, before: r.data[k] ?? '', after: v }))
    if (!changes.length) return r.toObject()
    if (next.atmId !== undefined) Object.assign(r, await siteLink(next))
    r.data = { ...r.data, ...next }
    r.markModified('data')
    r.version += 1
    r.history.push({ version: r.version, at: new Date(), by: currentActor().name, changes })
    r.updatedBy = currentActor().userId
    await r.save(sess())
    await audit({ entity: 'ReportSheetRow', ref: `${sheet}/${rowId}`, action: `${SHEET_NAMES[sheet]} row updated (v${r.version})`, detail: changes.map((c) => c.key).join(', ') })
    return r.toObject()
  })
}

/** Soft delete of one sheet row (reason mandatory, audited; the row disappears from lists / exports). */
export async function deleteSheetRow(sheet: SheetId, rowId: string, reason: string) {
  return withTransaction(async () => {
    const a = currentActor()
    const r = await ReportSheetRow.findOneAndUpdate({ sheet, rowId }, { $set: { deleted: true, deletedAt: new Date(), deletedBy: a.userId, deletedByName: a.name, deleteReason: reason } }, { new: true, ...sess() }).lean()
    if (!r) throw notFound('Report row')
    await audit({ entity: 'ReportSheetRow', ref: `${sheet}/${rowId}`, action: `${SHEET_NAMES[sheet]} row deleted (soft)`, detail: reason })
    return { deleted: true, sheet, rowId }
  })
}

/** Import (Excel → JSON rows): every row is validated against the Site Master before anything is written. */
export async function importSheet(sheet: SheetId, rows: Record<string, unknown>[], mode: 'append' | 'replace') {
  return withTransaction(async () => {
    const errors: { row: number; message: string }[] = []
    const prepared: { data: Record<string, string>; link: Awaited<ReturnType<typeof siteLink>> }[] = []
    for (const [i, raw] of rows.entries()) {
      const data = cleanData(raw)
      try {
        prepared.push({ data, link: await siteLink(data) })
      } catch (err) {
        errors.push({ row: i + 1, message: (err as Error).message })
      }
    }
    if (errors.length) throw badRequest(`${errors.length} row(s) failed validation; nothing was imported`, { errors: errors.slice(0, 50) }, 'IMPORT_INVALID')
    if (mode === 'replace') await ReportSheetRow.deleteMany({ sheet }, sess())
    const a = currentActor().userId
    const docs = []
    for (const p of prepared) docs.push({ sheet, rowId: await bizId(`SHEET-${sheet}`, sheet.toUpperCase(), 5), ...p.link, data: { ...p.data, ...(p.link.atmId ? { atmId: p.link.atmId } : {}) }, version: 1, history: [], createdBy: a })
    await ReportSheetRow.insertMany(docs, sess())
    await audit({ entity: 'ReportSheetRow', ref: sheet, action: `${SHEET_NAMES[sheet]} imported (${mode})`, detail: `${docs.length} row(s)` })
    return { imported: docs.length, mode }
  })
}

// ══════════════════════════════ Monthly MIS ══════════════════════════════

const monthRange = (month: string) => {
  const from = new Date(`${month}-01T00:00:00.000Z`)
  const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1))
  return { from, to, fromDay: month + '-01', toDay: isoDay(to.getTime() - DAY) }
}
const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : 0)

/**
 * Monthly CBR MIS — reads the Operations CBR / EOD records defensively (collection and field names may vary):
 * one row per record × denomination, notes and amounts (paise) for opening, dispense, overage, shortage, loading, closing.
 */
export async function cbrMis(month: string) {
  const col = await optionalCollection(['cbr_records', 'cbrs', 'eod_records'])
  const { from, to, fromDay, toDay } = monthRange(month)
  if (!col) return { month, available: false, source: null, rows: [], totals: {} }
  const docs = await col.find({ $or: [{ date: { $gte: fromDay, $lte: toDay } }, { cbrDate: { $gte: fromDay, $lte: toDay } }, { createdAt: { $gte: from, $lt: to } }] }).limit(20000).toArray()
  const KEYS = ['opening', 'dispense', 'purgeBin', 'cassettes', 'overage', 'shortage', 'physicalBefore', 'deposit', 'loading', 'closing'] as const
  const rows: PRow[] = []
  const totals: Record<string, number> = {}
  for (const d of docs) {
    const arr = (['denominations', 'denos', 'cassettes', 'rows', 'lines'] as const).map((k) => d[k]).find((v) => Array.isArray(v)) as Record<string, unknown>[] | undefined
    for (const line of arr ?? [d]) {
      const deno = num(line.denomination ?? line.deno ?? line.d ?? 0)
      const row: PRow = { refId: String(d.recordId ?? d.cbrId ?? d.refId ?? d.eodId ?? d._id), atmId: String(d.atmId ?? ''), siteId: String(d.siteId ?? ''), date: String(d.date ?? d.cbrDate ?? (d.createdAt instanceof Date ? d.createdAt.toISOString() : '')), status: String(d.status ?? ''), denomination: deno || null, openingBalancePaise: num(d.openingBalancePaise), cashWithdrawalPaise: num(d.cashWithdrawalPaise), dailyIndentPaise: num(d.dailyIndentPaise) }
      for (const k of KEYS) {
        // the CBR / Cash Loading master stores loaded notes as { denomination, count }
        const notes = num(line[k] ?? line[`${k}Notes`] ?? (k === 'loading' ? line.count : undefined))
        const paise = line[`${k}Paise`] !== undefined ? num(line[`${k}Paise`]) : notes * deno * 100
        row[k] = notes
        row[`${k}AmountPaise`] = paise
        totals[`${k}AmountPaise`] = (totals[`${k}AmountPaise`] ?? 0) + paise
      }
      rows.push(row)
    }
  }
  return { month, available: true, source: col.collectionName, rows, totals }
}

/** Monthly transactions report — Transaction Data contract (txnForMonth) joined with the Site Master. */
export async function txnsMonthly(month: string) {
  const data = await txnForMonth(month)
  const sites = new Map((await Site.find({ atmId: { $in: data.map((d) => d.atmId) } }, { atmId: 1, siteId: 1, frId: 1, state: 1, siteType: 1 }).lean<SiteDoc[]>()).map((s) => [s.atmId, s]))
  const rows = data.map((t) => { const s = sites.get(t.atmId); return { atmId: t.atmId, siteId: s?.siteId ?? '', frId: s?.frId ?? '', state: s?.state ?? '', model: s?.siteType ?? '', financial: t.financial, nonFinancial: t.nonFinancial, total: t.financial + t.nonFinancial, cashWithdrawalAmountPaise: t.cashWithdrawalAmountPaise } })
  return { month, available: data.length > 0, rows, totals: { financial: rows.reduce((s, r) => s + r.financial, 0), nonFinancial: rows.reduce((s, r) => s + r.nonFinancial, 0), cashWithdrawalAmountPaise: rows.reduce((s, r) => s + r.cashWithdrawalAmountPaise, 0) } }
}

// ══════════════════════════════ Schedules ══════════════════════════════

export async function runSchedule(scheduleId: string) {
  const s = await ReportSchedule.findOne({ scheduleId })
  if (!s) throw notFound('Schedule')
  const out = await runReport(s.reportId, {})
  const csv = reportCsv(out)
  const res = await providers.email.send({ to: s.recipients, subject: `Scheduled report: ${out.report.name} (${isoDay()})`, text: `${out.rows.length} row(s) attached as CSV.\n\n${toCsv(csv.headers, csv.rows.slice(0, 500))}` })
  s.lastRunAt = new Date()
  s.lastRunRows = out.rows.length
  await s.save()
  await audit({ entity: 'ReportSchedule', ref: scheduleId, action: 'Scheduled report sent', detail: `${out.rows.length} row(s) → ${s.recipients.join(', ')}${res.ok ? '' : ` (failed: ${res.error})`}` })
  return { sent: res.ok, rows: out.rows.length, recipients: s.recipients }
}

export async function siteForSheet(ref: string) {
  return resolveSite(ref)
}

/** Run every active schedule that is due (Daily / Weekly (Mon) / Monthly (1st)) at or after its HH:MM IST time and not yet run today. */
export async function runDueSchedules(now = new Date()) {
  const ist = new Date(now.getTime() + 330 * 60_000)
  const hhmm = ist.toISOString().slice(11, 16)
  const today = ist.toISOString().slice(0, 10)
  const due = (s: ScheduleDoc) => {
    if (!s.active || (s.time && hhmm < s.time)) return false
    if (s.lastRunAt && new Date(s.lastRunAt.getTime() + 330 * 60_000).toISOString().slice(0, 10) === today) return false
    if (s.frequency === 'Weekly') return ist.getUTCDay() === 1
    if (s.frequency === 'Monthly') return ist.getUTCDate() === 1
    return true
  }
  let sent = 0
  for (const s of await ReportSchedule.find({ active: true }).lean<ScheduleDoc[]>()) {
    if (!due(s)) continue
    await runSchedule(s.scheduleId).catch(() => undefined)
    sent++
  }
  return { sent }
}
