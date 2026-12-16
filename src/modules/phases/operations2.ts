// Operations B modules: mounted on the authenticated /api/v1 router and seeded by seedAll. Owned by the Operations B build.
// Transaction data · WLA statements · TDS letters · Postal & Courier · Disputes (failed txn + chargeback) · Complaints · Ops intel.
import type { Router } from 'express'
import { bumpCounter } from '../../db/counter.js'
import { HOUR } from '../../lib/misc.js'
import { blockFranchisee } from '../../middleware/rbac.js'
import { providers } from '../../providers/index.js'
import { StoredFile } from '../files/model.js'
import { Franchise } from '../franchises/model.js'
import { Site } from '../sites/model.js'
import { complaintsRouter } from '../complaints/routes.js'
import { Complaint, DEFAULT_COMPONENT, DEPARTMENT_FOR, MaintenanceTask, SLA_HOURS, RESPONSE_MIN, type Priority } from '../complaints/model.js'
import { courierRouter } from '../courier/routes.js'
import { addressSnapshot, DakAddress, InwardDak, OutwardDak } from '../courier/model.js'
import { addHrmsExpense } from '../hrms/api.js'
import { chargebackRouter } from '../disputes/chargeback.js'
import { mailboxRouter } from '../disputes/mailbox.js'
import { ftdRouter } from '../disputes/ftd.js'
import { startOpsBJobs } from '../disputes/jobs.js'
import { Chargeback, FailedTxnDispute } from '../disputes/model.js'
import { HampRow, RpRoll } from '../opsintel/model.js'
import { opsIntelRouter } from '../opsintel/routes.js'
import { aiRunsRouter } from '../opsintel/aiRuns.js'
import { rpSelfRouter } from '../opsintel/rpSelf.js'
import { fundingOf, maskTail } from '../opsintel/shared.js'
import { tdsRouter } from '../tds/routes.js'
import { TdsDoc } from '../tds/model.js'
import { TxnImportBatch, TxnRecord } from '../txndata/model.js'
import { txnRouter } from '../txndata/routes.js'
import { WlaStatement } from '../wla/model.js'
import { wlaRouter } from '../wla/routes.js'
import { franchiseUploadsRouter } from '../franuploads/routes.js'
import { callingRouter } from '../calling/routes.js'
import { nonTxnRouter } from '../nontxn/routes.js'
import { wlaIndentRouter } from '../wlaindent/routes.js'
import { dmsRouter, dmsSelfRouter } from '../dms/routes.js'

export function mount(api: Router): void {
  // Franchisee users reach txn-data / WLA / TDS / disputes / complaints with own-franchise scope (self-service);
  // dak and ops intel are staff-only.
  api.use('/txn-data', txnRouter)
  api.use('/wla-statements', wlaRouter)
  api.use('/tds-letters', tdsRouter)
  api.use('/disputes/failed-txns', ftdRouter)
  api.use('/disputes/chargebacks/mailbox', blockFranchisee, mailboxRouter) // raw email ingest + mailbox settings (disabled by default)
  api.use('/disputes/chargebacks', chargebackRouter)
  api.use('/complaints', complaintsRouter)
  api.use('/franchise-uploads', franchiseUploadsRouter) // franchise submits (own scope); CRM / Operations verify
  api.use('/courier', blockFranchisee, courierRouter)
  api.use('/ops-intel/ai-runs', blockFranchisee, aiRunsRouter) // §15.3 AI audit trail (AI Overview View)
  api.use('/ops-intel', blockFranchisee, opsIntelRouter)
  api.use('/calling', blockFranchisee, callingRouter) // client UAT 16.12.2026 Calling Module (Operations matrix module Calling)
  api.use('/non-txn', blockFranchisee, nonTxnRouter) // client spec 14.11.2026 Non-Transaction Sites & Penalty (Operations matrix module Penalty)
  api.use('/wla-indents', blockFranchisee, wlaIndentRouter) // client spec 14.11.2026 WLA Indent (Operations matrix module WLA Indent)
  api.use('/dms', blockFranchisee, dmsRouter) // client UAT 16.12.2026 DMS Database (matrix module DMS; writes Super Admin / Admin login role only)
  api.use('/my/dms', dmsSelfRouter) // franchise app: own ATMs' DMS rows per report month (the /my router limits /my/* to Franchisee)
  api.use('/my/rp-rolls', rpSelfRouter) // franchise app: request RP rolls for own ATMs + follow status (the /my router limits /my/* to Franchisee)
  startOpsBJobs()
}

// ── Seed (deterministic, from the seeded Site Master / franchises) ──────
const BASE = '2026-11-25'
const isoAdd = (iso: string, d: number) => {
  const x = new Date(`${iso}T00:00:00Z`)
  x.setUTCDate(x.getUTCDate() + d)
  return x.toISOString().slice(0, 10)
}
const at = (iso: string, hhmm = '10:00') => new Date(`${iso}T${hhmm}:00+05:30`)
const H = (text: string, when: Date, by = 'System') => ({ at: when, by, text })
// demo personas (seed/index.ts SEED_USERS)
const CRM = { userId: 'USR-007', name: 'Arjun Sethi' }
const ADMIN = { userId: 'USR-002', name: 'Meera Iyer' }
const OPS = { userId: 'USR-003', name: 'Vikram Mehta' }
const FIN = { userId: 'USR-004', name: 'Priya Nair' }
const FRU = { userId: 'USR-009', name: 'Ranjeet Pal' }
const SEED_PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n', 'latin1')

export async function seed(opts: { reset?: boolean } = {}): Promise<Record<string, number>> {
  const out = await seedOnce(opts)
  return { ...out, ...(await linkCourierExpenses()) }
}

/**
 * Seeded outward dak with charges link to their HRMS expense claim through the real addHrmsExpense contract
 * (idempotent per dak id; additive — also fixes databases seeded before the link existed).
 */
async function linkCourierExpenses() {
  let linked = 0
  for (const o of await OutwardDak.find({ 'expense.status': 'Pending HRMS', chargesPaise: { $gt: 0 } })) {
    const ref = await addHrmsExpense({ source: 'Courier', refId: o.dakId, amountPaise: o.chargesPaise, description: `${o.courierCompany} ${o.awb} — ${o.document.name} to ${o.recipientName}`.trim(), department: o.department, claimant: o.paidBy.kind === 'Employee' ? o.paidBy.name : undefined })
    if (!ref) continue
    await OutwardDak.updateOne({ dakId: o.dakId }, { $set: { 'expense.ref': ref, 'expense.status': 'Created' }, $push: { history: { at: new Date(), by: 'System', action: `HRMS expense: Created (${ref})` } } })
    linked++
  }
  return (linked ? { courierExpensesLinked: linked } : {}) as Record<string, number>
}

async function seedOnce(opts: { reset?: boolean }): Promise<Record<string, number>> {
  // resumable: a run that stopped part-way (AWS demo, 14.12.2026) fills only the collections that are still empty
  if (!opts.reset && (await TxnRecord.estimatedDocumentCount()) > 0 && (await HampRow.estimatedDocumentCount()) > 0) return {}
  const fresh = async <T>(model: { estimatedDocumentCount(): Promise<number>; insertMany(d: T[]): Promise<unknown> }, docs: T[]) => {
    if (docs.length && (opts.reset || (await model.estimatedDocumentCount()) === 0)) await model.insertMany(docs)
  }
  const all = await Site.find({ atmId: { $nin: [null, ""] } }, { siteId: 1, atmId: 1, frId: 1, siteType: 1, machineType: 1, operational: 1, monthlyTxns: 1, account: 1, state: 1, district: 1, address: 1, pin: 1 }).sort({ siteId: 1 }).lean()
  if (!all.length) return {}
  const frNames = new Map((await Franchise.find({ frId: { $in: [...new Set(all.map((s) => s.frId))] } }, { frId: 1, name: 1 }).lean()).map((f) => [f.frId, f.name]))
  const frName = (id: string) => frNames.get(id) ?? id
  const persona = all.filter((s) => s.frId === 'FR-UP-00305')
  const others = all.filter((s) => s.operational && s.frId !== 'FR-UP-00305').slice(0, 36)
  // a database without the persona franchise or operational flags (e.g. the AWS demo) still gets data on its first ATM sites
  const sites = persona.length + others.length ? [...persona, ...others] : all.slice(0, 36)
  const ff = all.filter((s) => s.siteType === 'FFM')
  const sf = all.filter((s) => s.siteType === 'SF')
  const pick = <T>(list: T[], i: number, fallback: T[]) => (list.length ? list[i % list.length]! : fallback[i % fallback.length]!)

  // seed document used by seeded WLA / TDS records
  const fileKey = 'seed/FIL-SEED-0001.pdf'
  await providers.storage.put(fileKey, SEED_PDF, 'application/pdf').catch(() => undefined)
  await StoredFile.updateOne({ fileId: 'FIL-SEED-0001' }, { $setOnInsert: { fileId: 'FIL-SEED-0001', originalName: 'seed-document.pdf', mimeType: 'application/pdf', size: SEED_PDF.length, sha256: '', storageKey: fileKey, provider: providers.storage.name, purpose: 'seed', uploadedBy: 'SYSTEM', uploadedByName: 'System' } }, { upsert: true })
  const seedFile = { fileId: 'FIL-SEED-0001', name: 'seed-document.pdf', size: SEED_PDF.length, mimeType: 'application/pdf' }

  // ── Transaction data: 10 days × sites ──
  const txns: Record<string, unknown>[] = []
  const batches: Record<string, unknown>[] = []
  let n = 0
  for (let d = 10; d >= 1; d--) {
    const date = isoAdd(BASE, -d)
    const batchId = d > 2 ? `TXB-${String(11 - d).padStart(5, '0')}` : undefined
    if (batchId) batches.push({ batchId, fileName: `switch-report-${date}.csv`, at: at(isoAdd(date, 1), '09:30'), by: CRM.userId, byName: CRM.name, total: sites.length, accepted: sites.length, rejected: 0, rowErrors: [] })
    sites.forEach((s, i) => {
      const base = Math.max(40, Math.round((s.monthlyTxns || 1200) / 30))
      const count = base + ((i * 7 + d * 13) % 25) - 12 - (i % 9 === 0 && d <= 5 ? Math.round(base * 0.4) : 0)
      const wd = Math.round(count * 0.78)
      const dep = Math.round(count * 0.07)
      const verified = d > 2
      txns.push({
        txnId: `TXN-${String(++n).padStart(6, '0')}`, siteId: s.siteId, atmId: s.atmId, frId: s.frId, franchiseName: frName(s.frId), funding: fundingOf(s.siteType), txnDate: date, month: date.slice(0, 7),
        txnCount: count, withdrawalCount: wd, depositCount: dep, nonFinancialCount: count - wd - dep, amountPaise: wd * (1800 + ((i * 31 + d * 17) % 9) * 100) * 100,
        sourceRef: batchId ? `switch-report-${date}.csv` : 'Manual entry', importBatch: batchId, entryMode: batchId ? 'Import' : 'Manual', verification: verified ? 'Verified' : 'Pending Verification',
        verifiedBy: verified ? ADMIN.userId : undefined, verifiedByName: verified ? ADMIN.name : undefined, verifiedAt: verified ? at(isoAdd(date, 1), '11:00') : undefined,
        createdBy: CRM.userId, createdByName: CRM.name, version: 1, versions: [], history: [H(batchId ? `Imported (${batchId})` : 'Created (manual entry)', at(isoAdd(date, 1), '09:30'), CRM.name)],
      })
    })
  }
  await fresh(TxnRecord, txns)
  await fresh(TxnImportBatch, batches)

  // ── WLA statements ──
  const wlaPlan: [string, string][] = [['Processed', '2026-08'], ['Accepted', '2026-09'], ['Returned', '2026-10'], ['Pending Verification', '2026-10']]
  const wla = sites.filter((s) => s.account?.approval === 'Approved').slice(0, 8).map((s, i) => {
    const [status, period] = wlaPlan[i % wlaPlan.length]!
    const id = `WLA-${String(i + 1).padStart(6, '0')}`
    const up = at(`${isoAdd(`${period}-01`, 35)}`, '12:00')
    const reviewed = status !== 'Pending Verification'
    const [y, m] = period.split('-').map(Number)
    return {
      wlaId: id, version: 1, rootId: id, frId: s.frId, franchiseName: frName(s.frId), siteId: s.siteId, atmId: s.atmId, wlaAccount: `${s.account!.type} · ${maskTail(s.account!.accountNo)}`, bank: s.account!.bank,
      period, periodFrom: `${period}-01`, periodTo: `${period}-${new Date(Date.UTC(y!, m!, 0)).getUTCDate()}`, file: seedFile, passwordProtected: false, readable: true,
      checks: [{ key: 'account', label: 'Site has an approved WLA account mapping', ok: true }], channel: s.frId === 'FR-UP-00305' ? 'Mobile App' : 'Web (on behalf)',
      uploadedBy: s.frId === 'FR-UP-00305' ? FRU.userId : CRM.userId, uploadedByName: s.frId === 'FR-UP-00305' ? FRU.name : CRM.name, uploadedAt: up, status,
      review: reviewed ? { readable: status !== 'Returned', accountVisible: true, periodVisible: true, chequeVisible: status !== 'Returned', documentCorrect: true } : undefined,
      reason: status === 'Returned' ? 'Statement pages 2–3 are blurred; cheque numbers not readable. Upload a clear copy.' : undefined,
      verifiedBy: reviewed ? ADMIN.userId : undefined, verifiedByName: reviewed ? ADMIN.name : undefined, verifiedAt: reviewed ? new Date(up.getTime() + 26 * HOUR) : undefined,
      processedBy: status === 'Processed' ? FIN.userId : undefined, processedByName: status === 'Processed' ? FIN.name : undefined, processedAt: status === 'Processed' ? new Date(up.getTime() + 72 * HOUR) : undefined,
      processNote: status === 'Processed' ? 'Settlement reconciled' : undefined, history: [H('Uploaded', up)], access: [],
    }
  })
  await fresh(WlaStatement, wla)

  // ── TDS letters (FY 2026-27 Q1/Q2 + 2025-26 annual) ──
  const frIds = [...new Set(sites.map((s) => s.frId))].slice(0, 8)
  const tds = frIds.flatMap((frId, i) =>
    (i % 2 ? [['2025-26', 'Annual'], ['2026-27', 'Q1 (Apr–Jun)']] : [['2026-27', 'Q1 (Apr–Jun)'], ['2026-27', 'Q2 (Jul–Sep)']]).map(([fy, period], k) => ({
      tdsId: `TDS-${fy!.replace('-', '')}-${String(i * 2 + k + 1).padStart(4, '0')}`, frId, franchiseName: frName(frId), fy, period, docType: period === 'Annual' ? 'TDS Statement Summary' : 'TDS Certificate (Form 16A)',
      tdsAmountPaise: (4000 + i * 731 + k * 290) * 100, file: seedFile, checks: [{ label: 'Franchise exists and is a Franchise-tier partner', ok: true }], uploadedBy: k ? FIN.userId : CRM.userId, uploadedByName: k ? FIN.name : CRM.name,
      uploaderRole: k ? 'Finance Team' : 'Sub-Admin', uploadedAt: at(`2026-${String(8 + k).padStart(2, '0')}-1${i % 9}`, '11:00'), status: 'Active', version: 1, history: [H('Uploaded', at(`2026-${String(8 + k).padStart(2, '0')}-1${i % 9}`, '11:00'))], access: [],
    })),
  )
  await fresh(TdsDoc, tds)

  // ── Postal & Courier ──
  const addresses = [
    { addressId: 'ADR-001', name: 'Nodal Officer', organization: 'Axis Bank – Currency Chest', line1: 'Sector 18', city: 'Noida', state: 'Uttar Pradesh', pin: '201301', phone: '0120-4000000', tags: ['Bank'] },
    { addressId: 'ADR-002', name: 'Disputes Cell', organization: 'NPCI', line1: 'Bandra Kurla Complex', city: 'Mumbai', state: 'Maharashtra', pin: '400051', phone: '022-40000000', tags: ['NPCI'] },
    { addressId: 'ADR-003', name: 'Legal Head', organization: 'Dexter India – Head Office', line1: 'A-12, Sector 63', city: 'Noida', state: 'Uttar Pradesh', pin: '201309', phone: '0120-4111111', tags: ['Internal'] },
  ].map((a) => ({ ...a, active: true, history: [{ at: at('2026-10-01'), by: 'System', snapshot: addressSnapshot(a), reason: 'Seed' }] }))
  // the default addresses may already exist (ensureDefaults / an earlier run): insert only the missing ones
  const haveAdr = new Set((await DakAddress.find({ addressId: { $in: addresses.map((a) => a.addressId) } }, { addressId: 1 }).lean()).map((a) => a.addressId))
  await DakAddress.insertMany(addresses.filter((a) => !haveAdr.has(a.addressId)))
  const s0 = sites[0]!
  const inward = [
    { dakId: 'DAK-IN-2026-0001', receivedAt: at('2026-11-18', '11:20'), mode: 'Courier', courierCompany: 'BlueDart', docketNo: 'BD-88120344', sender: { name: 'Nodal Officer', organization: 'Axis Bank', address: 'Sector 18, Noida', phone: '0120-4000000' }, envelope: { number: 'ENV-2211', type: 'Sealed envelope', identification: 'Bank seal' }, documentType: 'Bank letter', description: 'Settlement account confirmation', scans: [], receivedBy: 'Neha Sharma', department: 'Finance', owner: 'Sanjay Gupta', rack: 'Rack A / Shelf 1', register: 'INW/2026/1184', mapping: { legalRef: '', siteId: s0.siteId, atmId: s0.atmId, frId: s0.frId }, tags: ['Bank'], status: 'Stored', custodian: 'Sanjay Gupta', createdBy: CRM.userId, history: [{ at: at('2026-11-18', '11:20'), by: 'Neha Sharma', action: 'Received at dak desk' }, { at: at('2026-11-18', '12:00'), by: 'Neha Sharma', action: 'Stored', location: 'Rack A / Shelf 1' }] },
    { dakId: 'DAK-IN-2026-0002', receivedAt: at('2026-11-22', '15:05'), mode: 'Speed Post', courierCompany: 'India Post', docketNo: 'EK123456789IN', sender: { name: 'Disputes Cell', organization: 'NPCI', address: 'BKC, Mumbai', phone: '' }, envelope: { number: '', type: 'Window envelope', identification: '' }, documentType: 'NPCI / Network notice', description: 'Chargeback notice copy', scans: [], receivedBy: 'Neha Sharma', department: 'Operations', owner: 'Kiran Rao', rack: '', register: 'INW/2026/1201', mapping: { legalRef: '', siteId: '', atmId: '', frId: '' }, tags: ['NPCI', 'Urgent'], status: 'Assigned', custodian: 'Kiran Rao', createdBy: CRM.userId, history: [{ at: at('2026-11-22', '15:05'), by: 'Neha Sharma', action: 'Received at dak desk' }] },
    { dakId: 'DAK-IN-2026-0003', receivedAt: at('2026-11-24', '10:40'), mode: 'Hand Delivery', courierCompany: 'By Hand', docketNo: '', sender: { name: 'Ranjeet Pal', organization: 'Awadh Banking Point', address: 'Lucknow', phone: '8126817131' }, envelope: { number: '', type: 'Folder / file', identification: '' }, documentType: 'Security cheque', description: 'Replacement security cheque', scans: [], receivedBy: 'Neha Sharma', department: '', owner: '', rack: '', register: '', mapping: { legalRef: '', siteId: '', atmId: '', frId: 'FR-UP-00305' }, tags: ['Cheque', 'Franchise'], status: 'Received', custodian: 'Neha Sharma', createdBy: CRM.userId, history: [{ at: at('2026-11-24', '10:40'), by: 'Neha Sharma', action: 'Received at dak desk' }] },
  ]
  await fresh(InwardDak, inward)
  const outward = [
    { dakId: 'DAK-OUT-2026-0001', dispatchDate: '2026-11-19', recipientName: 'Disputes Cell', addressId: 'ADR-002', addressSnapshot: addressSnapshot(addresses[1]!), document: { name: 'Chargeback representment pack', type: 'NPCI / Network notice', reference: 'CBD-2026-0001' }, courierCompany: 'BlueDart', awb: 'BD-99120001', chargesPaise: 18_000, paidBy: { kind: 'Company', name: 'Dexter India' }, department: 'Operations', costCentre: 'Reconciliation', deliveryStatus: 'Delivered', deliveredAt: at('2026-11-21'), expense: { status: 'Pending HRMS', amountPaise: 18_000, at: at('2026-11-19') }, dispatchedBy: OPS.userId, dispatchedByName: OPS.name, approval: 'Approved', approvedBy: ADMIN.userId, approvedByName: ADMIN.name, approvedAt: at('2026-11-19', '16:00'), history: [{ at: at('2026-11-19'), by: OPS.name, action: 'Dispatched' }] },
    { dakId: 'DAK-OUT-2026-0002', dispatchDate: '2026-11-24', recipientName: 'Nodal Officer', addressId: 'ADR-001', addressSnapshot: addressSnapshot(addresses[0]!), document: { name: 'Account mapping letter', type: 'Bank letter', reference: s0.siteId }, courierCompany: 'DTDC', awb: 'D1002233', chargesPaise: 9_500, paidBy: { kind: 'Employee', name: 'Kiran Rao' }, department: 'Finance', costCentre: s0.siteId, mapping: { siteId: s0.siteId, atmId: s0.atmId, frId: s0.frId }, deliveryStatus: 'In Transit', expense: { status: 'Pending HRMS', amountPaise: 9_500, at: at('2026-11-24') }, dispatchedBy: OPS.userId, dispatchedByName: OPS.name, approval: 'Pending', history: [{ at: at('2026-11-24'), by: OPS.name, action: 'Dispatched' }] },
  ]
  await fresh(OutwardDak, outward)

  // ── Field / failed transaction disputes ──
  const ftdPlan: [string, string][] = [['Pending Verification', '2026-11-24'], ['Processed', '2026-11-22'], ['Sent to Bank', '2026-11-18'], ['Closed', '2026-11-05'], ['Returned for Correction', '2026-11-25']]
  const ftd = ftdPlan.map(([status, date], i) => {
    const s = i === 0 && persona.length ? persona[0]! : pick(ff, i, sites)
    const fr = s.frId === 'FR-UP-00305'
    const created = at(date, '14:30')
    return {
      disputeId: `FTD-2026-${String(i + 1).padStart(4, '0')}`, raisedVia: fr ? 'Franchise Mobile' : 'CRM Web', frId: s.frId, franchiseName: frName(s.frId), atmId: s.atmId, siteId: s.siteId, funding: fundingOf(s.siteType), machineType: s.machineType,
      txnType: 'Withdrawal - Card', txnId: `TX${880100 + i}`, utr: '', txnDate: date, txnTime: '13:4' + i, customerName: ['Rakesh Kumar', 'Sunita Devi', 'Amit Verma', 'Pooja Singh', 'Imran Khan'][i], customerMobile: `98${String(10000000 + i * 7311)}`,
      accountNo: maskTail(`50100${200000 + i}`), bankName: ['SBI', 'PNB', 'Bank of Baroda', 'HDFC Bank', 'Canara Bank'][i], ifscCode: '', cardDetails: `XXXX${4410 + i}`, branch: '', rrn: `63281${String(1000000 + i * 1371).padStart(7, '0')}`,
      amountPaise: (2000 + i * 500) * 100, remarks: 'Cash not dispensed but account debited', recipient: { name: 'Chargeback desk', email: 'disputes@bank.example' }, status,
      trail: { createdBy: fr ? FRU.userId : CRM.userId, createdByName: fr ? FRU.name : CRM.name, submittedBy: fr ? FRU.userId : CRM.userId, ...(['Processed', 'Sent to Bank', 'Closed'].includes(status) ? { verifiedBy: ADMIN.userId, verifiedByName: ADMIN.name, processedBy: OPS.userId, processedByName: OPS.name, processNote: 'EJ shows dispense failure' } : {}), ...(['Sent to Bank', 'Closed'].includes(status) ? { approvedBy: 'USR-001', approvedByName: 'Paras Dubey', approvedAt: new Date(created.getTime() + 48 * HOUR) } : {}), ...(status === 'Returned for Correction' ? { returnedBy: ADMIN.userId, returnReason: 'RRN does not match the slip' } : {}) },
      emails: [], responses: [], resolution: status === 'Closed' ? { outcome: 'Amount reversed to customer', note: 'Reversal confirmed by bank', at: new Date(created.getTime() + 9 * 24 * HOUR), by: CRM.name } : undefined,
      version: 1, versions: [], history: [H('Raised', created)],
    }
  })
  await fresh(FailedTxnDispute, ftd)

  // ── Chargebacks (FF + SF) ──
  const cbPlan: { status: string; received: Date }[] = [
    { status: 'Awaiting Franchise Response', received: at('2026-11-25', '09:00') },
    { status: 'Escalated', received: at('2026-11-20', '10:00') },
    { status: 'Evidence Submitted', received: at('2026-11-23', '12:00') },
    { status: 'Closed', received: at('2026-11-02', '11:00') },
  ]
  const cbs = cbPlan.map((p, i) => {
    const s = i === 0 && persona.length ? persona[0]! : i % 2 ? pick(sf, i, sites) : pick(ff, i, sites)
    const amt = (3000 + i * 1500) * 100
    const ev = p.status === 'Evidence Submitted' || p.status === 'Closed'
    return {
      cbId: `CBD-2026-${String(i + 1).padStart(4, '0')}`, source: i % 2 ? 'Bank' : 'NPCI', caseRef: `NPCI/CB/2026/${70100 + i}`, receivedAt: p.received, responseDueAt: new Date(p.received.getTime() + 24 * HOUR),
      intake: { kind: 'File', fileName: 'npci-chargebacks.csv', raw: '1 row', importedBy: CRM.userId, importedByName: CRM.name, row: i + 2 }, extracted: { atmId: s.atmId, rrn: `63300${String(1200000 + i * 991).padStart(7, '0')}`, amount: String(amt / 100) },
      atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseName: frName(s.frId), funding: fundingOf(s.siteType), cardNumber: `XXXX${5520 + i}`, rrn: `63300${String(1200000 + i * 991).padStart(7, '0')}`,
      txnAmountPaise: amt, disputeAmountPaise: amt, txnDate: isoAdd(p.received.toISOString().slice(0, 10), -3), txnTime: '18:12', txnType: 'Withdrawal - Card', reason: 'Customer claims cash not received',
      status: p.status, dataVerified: i ? { by: ADMIN.userId, byName: ADMIN.name, at: new Date(p.received.getTime() + 3 * HOUR) } : undefined,
      escalation: p.status === 'Escalated' ? { at: new Date(p.received.getTime() + 25 * HOUR), level: 2, note: 'Franchise did not respond within the 24 h window' } : undefined,
      evidence: ev ? { txnConfirmation: 'Successful — cash dispensed', eodDetails: 'EOD counters match dispense', files: [{ ...seedFile, kind: 'EOD details', at: new Date(p.received.getTime() + 10 * HOUR), by: frName(s.frId) }], remarks: '', submittedAt: new Date(p.received.getTime() + 10 * HOUR), submittedBy: FRU.userId, submittedByName: frName(s.frId), late: false } : undefined,
      priorEvidence: [], followUps: [], version: 1, versions: [],
      closure: p.status === 'Closed' ? { outcome: 'Won — representment accepted', note: 'NPCI accepted representment', at: new Date(p.received.getTime() + 10 * 24 * HOUR), by: CRM.name } : undefined,
      history: [H('Draft created from NPCI file', p.received)],
    }
  })
  await fresh(Chargeback, cbs)

  // ── Complaints ──
  const cmpPlan: [string, string, Priority, string, number, string?][] = [
    ['Power & UPS', 'Battery failure', 'High', 'Open', 30],
    ['Network', 'Network offline', 'Critical', 'Open', 6],
    ['Cash dispenser', 'Dispenser jam', 'Medium', 'Open', 80],
    ['Power & UPS', 'UPS alarm', 'Medium', 'Resolved', 50],
    ['Receipt printer', 'Paper jam', 'Low', 'Closed', 140],
    ['Card reader', 'Card reader fault', 'High', 'Closed', 200],
    ['Network', 'Network unstable', 'Medium', 'Open', 20],
    ['Power & UPS', 'Battery failure', 'High', 'Closed', 400],
  ]
  const baseMs = at(BASE, '18:00').getTime()
  const complaints = cmpPlan.map(([category, sub, priority, status, hoursAgo], i) => {
    const s = i < 2 && persona.length ? persona[0]! : i === 7 || i === 0 ? (persona[0] ?? sites[0]!) : sites[(i * 3) % sites.length]!
    const receivedAt = new Date(baseMs - hoursAgo * HOUR)
    const sla = SLA_HOURS[priority]
    const assigned = i !== 1
    const closed = status === 'Closed'
    const resolvedAt = new Date(receivedAt.getTime() + Math.min(hoursAgo - 2, sla - 4) * HOUR)
    return {
      complaintId: `CMP-${String(i + 1).padStart(6, '0')}`, receivedAt, reportingAuthority: i % 3 ? 'Internal monitoring (NOC)' : 'Franchise representative (FR)', channel: i % 3 ? 'Remote monitoring' : 'FR / Field Officer Mobile App',
      raisedVia: i % 3 ? 'Staff' : 'Franchise', raisedBy: i % 3 ? OPS.userId : FRU.userId, raisedByName: i % 3 ? OPS.name : FRU.name, atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseName: frName(s.frId), state: s.state,
      component: DEFAULT_COMPONENT[sub] ?? '', category, subcategory: sub, priority, slaHours: sla, slaStartAt: receivedAt, slaDueAt: new Date(receivedAt.getTime() + sla * HOUR), responseDueAt: new Date(receivedAt.getTime() + RESPONSE_MIN[priority] * 60_000),
      respondedAt: assigned ? new Date(receivedAt.getTime() + HOUR) : undefined, title: `${sub} at ${s.atmId}`, details: `${sub} reported for ${s.atmId}.`, attachments: [], department: DEPARTMENT_FOR[category] ?? 'HD Team',
      docket: `DKT-${String(i + 1).padStart(6, '0')}`, owner: assigned ? 'EMP-014' : undefined, ownerName: assigned ? 'Ajay Chauhan' : undefined, assignedAt: assigned ? new Date(receivedAt.getTime() + HOUR) : undefined,
      status, subStatus: status === 'Open' ? (assigned ? 'In progress' : 'New') : 'Resolved', impact: i === 1 ? 'Down' : 'Degraded',
      updates: assigned ? [{ at: new Date(receivedAt.getTime() + 2 * HOUR), by: 'Ajay Chauhan', byRole: 'Engineer', kind: 'Engineer', text: 'Site visit scheduled', subStatus: 'In progress', fileIds: [] }] : [],
      proposedFix: '', resolution: status !== 'Open' ? { outcome: 'Resolved', note: 'Component replaced', at: resolvedAt, by: 'Ajay Chauhan', downtimeH: 4 } : undefined,
      frSignOff: closed, hdValidation: closed, closedAt: closed ? new Date(resolvedAt.getTime() + 2 * HOUR) : undefined, closedBy: closed ? OPS.name : undefined, slaMet: closed ? true : undefined,
      slaBreached: false, escalationLevel: 1, escalations: [], reopens: [], history: [H('Complaint logged', receivedAt)],
    }
  })
  await fresh(Complaint, complaints)
  const m0 = persona[0] ?? sites[0]!
  await fresh(MaintenanceTask, [{ maintenanceId: 'MNT-00001', atmId: m0.atmId, siteId: m0.siteId, frId: m0.frId, title: 'Replace UPS battery bank (recurring battery failures)', owner: 'EMP-014', ownerName: 'Ajay Chauhan', due: '2026-11-30', source: 'Complaint intelligence', complaintId: 'CMP-000001', status: 'Open', createdBy: OPS.userId, history: [H('Created', at('2026-11-24'))] }])

  // ── RP rolls + HAMP ──
  const couriers = ['DTDC', 'BlueDart', 'Trackon', 'Professional Couriers', 'Delhivery']
  const rpStatus = ['Delivered', 'In Transit', 'Dispatched', 'Delivered', 'Delayed', 'Pending'] as const
  const rp = sites.slice(0, 6).map((s, i) => ({
    rpId: `RPR-${String(i + 1).padStart(5, '0')}`, atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseeName: frName(s.frId), hubLocation: `${s.district?.toUpperCase()} - HUB${100 + i}`,
    frAddressWithPin: `${s.address}, ${s.district}, ${s.state} ${s.pin}`, frNumber: '', state: s.state.toUpperCase(), pinCode: s.pin, despatchChallanNo: `DC/RP/2026/${410 + i}`, courierName: couriers[i % couriers.length]!,
    docketNo: `RP${7700100 + i * 13}`, rolls: 10 + (i % 3) * 5, dispatchDate: isoAdd(BASE, -(i + 2)), deliveryStatus: rpStatus[i]!, deliveryStatusDate: rpStatus[i] === 'Delivered' ? isoAdd(BASE, -i) : '', remarks: '', createdBy: OPS.userId, history: [H('Dispatch recorded', at(isoAdd(BASE, -(i + 2))))],
  }))
  await fresh(RpRoll, rp)
  const hampStatus = ['Hamp Updated', 'HAMP Not Open', 'FR Wrong Feeding', 'Counter Not Received', 'Discussion Pending at FR End', '']
  const hamp = sites.slice(0, 8).map((s, i) => ({
    hampId: `HMP-${String(i + 1).padStart(5, '0')}`, type: s.machineType === 'CRM' ? 'CRM' : 'ATM', spoc: ['Kiran Rao', 'Sunil Yadav'][i % 2]!, atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseeName: frName(s.frId),
    cbrDate: i % 3 ? '24.11.2026' : '', counterDate: i % 2 ? '24.11.2026' : '', status: hampStatus[i % hampStatus.length]!, remarks: '', date: isoAdd(BASE, -(i % 3)), history: [H('Created', at(isoAdd(BASE, -(i % 3))))],
  }))
  await fresh(HampRow, hamp)

  // id sequences continue after the seeded ids
  await Promise.all([
    bumpCounter('TXN', txns.length), bumpCounter('TXB', batches.length), bumpCounter('WLA', wla.length), bumpCounter('TDS-202627', tds.length), bumpCounter('TDS-202526', tds.length), bumpCounter('ADR', 3),
    bumpCounter('DAK-IN-2026', inward.length), bumpCounter('DAK-OUT-2026', outward.length), bumpCounter('FTD-2026', ftd.length), bumpCounter('CBD-2026', cbs.length), bumpCounter('CMP', complaints.length),
    bumpCounter('MNT', 1), bumpCounter('RPR', rp.length), bumpCounter('HMP', hamp.length),
  ])
  return { txnRecords: txns.length, wlaStatements: wla.length, tdsDocs: tds.length, dakInward: inward.length, dakOutward: outward.length, failedTxnDisputes: ftd.length, chargebacks: cbs.length, complaints: complaints.length, rpRolls: rp.length, hampRows: hamp.length }
}
