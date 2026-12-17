// Operations intelligence: AI overview (read-only), MIS reports (4 categories, funding filters, CSV), RP Rolls, HAMP report.
import { Router } from 'express'
import mongoose from 'mongoose'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, notFound } from '../../lib/errors.js'
import { masterValues } from '../../lib/masters.js'
import { DAY, HOUR } from '../../lib/misc.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { aiProvider, type Fact } from '../../providers/ai.js'
import { audit } from '../audit/service.js'
import { Task } from '../workflow/model.js'
import { Complaint } from '../complaints/model.js'
import { Chargeback, FailedTxnDispute } from '../disputes/model.js'
import { TxnRecord } from '../txndata/model.js'
import { WlaStatement } from '../wla/model.js'
import { CashLoadingRecord } from '../cashloading/model.js'
import { CbrRecord } from '../cbr/model.js'
import { EodRecord } from '../eod/model.js'
import { recordAiRun, SERVER_RULE_VERSION } from './aiRuns.js'
import { HampRow, RP_COURIERS, RP_DELIVERY_STATUSES, RP_MACHINE_TYPES, RpRoll, type RpMachineType } from './model.js'
import { Franchise } from '../franchises/model.js'
import { Site } from '../sites/model.js'
import { franchiseName, FUNDING_MODELS, hist, opsGuard, resolveSite, type FundingModel } from './shared.js'
import { EXPORT_CAP, MIS_CATEGORIES, REPORTS, sendCsvFile, sendXlsx } from './mis.js'
import { COMMON_STATUSES, STATUS_MAP } from './statuses.js'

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
// ── MIS reports (definitions in ./mis.ts: approved / locked data only, paginated in MongoDB, CSV + Excel) ──
export { MIS_CATEGORIES, REPORTS }
// §17 matrix only (MIS Team reaches MIS through its Operations role mapping, not a role bypass)
const MIS = opsGuard('MIS & Reports', ['View'])
const MIS_EXPORT = opsGuard('MIS & Reports', ['Export'])
opsIntelRouter.get('/mis/categories', MIS, (_req, res) => {
  res.json({ categories: MIS_CATEGORIES.map((c) => ({ ...c, reports: REPORTS.filter((r) => r.category === c.id).map(({ run: _r, ...r }) => r) })), fundingModels: FUNDING_MODELS, exportFormats: ['csv', 'xlsx'], commonStatuses: COMMON_STATUSES })
})
opsIntelRouter.get('/statuses', MIS, (_req, res) => res.json({ common: COMMON_STATUSES, map: STATUS_MAP }))
const reportQuery = z.object({
  from: zIsoDate.optional(), to: zIsoDate.optional(), funding: z.enum(FUNDING_MODELS as [FundingModel, ...FundingModel[]]).optional(), format: z.enum(['json', 'csv', 'xlsx']).default('json'),
  page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(500).default(50),
})
opsIntelRouter.get('/mis/reports/:key', validate({ query: reportQuery }), (req, res, next) => (req.valid.query.format === 'json' ? MIS : MIS_EXPORT)(req, res, next), async (req, res) => {
  const def = REPORTS.find((r) => r.key === String(req.params.key))
  if (!def) throw notFound('Report')
  const q = req.valid.query
  if (def.fundingFilter && !q.funding) throw badRequest('Select the funding model — this report is segregated by funding model', { fundingModels: FUNDING_MODELS }, 'FUNDING_REQUIRED')
  const funding = def.funding ?? q.funding
  const ctx = { from: q.from, to: q.to, funding }
  const exporting = q.format !== 'json'
  const out = await def.run(ctx, exporting ? { skip: 0, limit: EXPORT_CAP } : { skip: (q.page - 1) * q.limit, limit: q.limit })
  await audit({ entity: 'MisReport', ref: def.key, action: exporting ? `MIS report exported (${q.format.toUpperCase()})` : 'MIS report viewed', detail: JSON.stringify({ from: q.from, to: q.to, funding, rows: exporting ? out.rows.length : out.total }) })
  const file = `${def.key}-${funding ?? 'all'}`.toLowerCase()
  if (q.format === 'csv') return void sendCsvFile(res, file, def.cols, out.rows)
  if (q.format === 'xlsx') {
    const meta = [def.name, `Basis: ${def.basis}`, `Funding: ${funding ?? 'All'} · Period: ${q.from ?? 'start'} to ${q.to ?? 'today'} · Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`, ...(out.total > out.rows.length ? [`Export capped at ${EXPORT_CAP} rows of ${out.total}`] : [])]
    return void (await sendXlsx(res, file, def.name, def.cols, out.rows, meta))
  }
  res.json({ key: def.key, name: def.name, category: def.category, basis: def.basis, funding: funding ?? null, cols: def.cols, total: out.total, page: q.page, limit: q.limit, pages: Math.max(1, Math.ceil(out.total / q.limit)), rows: out.rows })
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
  // EOD exceptions (§15.2 widget) and CBR / Cash Loading records returned for correction (differences found)
  const [eodExc, cashReturned] = await Promise.all([
    EodRecord.find({ stage: 'Exception Review' }, { eodId: 1, atmId: 1, eodDate: 1, funding: 1 }).limit(200).lean(),
    Promise.all([CbrRecord.find({ status: 'Returned for Correction' }, { recordId: 1, atmId: 1, date: 1, kind: 1 }).limit(100).lean(), CashLoadingRecord.find({ status: 'Returned for Correction' }, { recordId: 1, atmId: 1, date: 1, kind: 1 }).limit(100).lean()]).then(([a, b]) => [...a, ...b]),
  ])
  for (const e of eodExc) facts.push({ id: e.eodId, area: 'EOD exceptions', severity: 'Medium', text: `EOD ${e.eodId} (${e.atmId}, ${e.eodDate}, ${e.funding}) is in exception review` })
  for (const r of cashReturned) facts.push({ id: r.recordId, area: r.kind === 'CBR' ? 'CBR differences' : 'Cash Loading differences', severity: 'Medium', text: `${r.kind} ${r.recordId} (${r.atmId}, ${r.date}) returned for correction` })
  for (const t of overdueTasks.slice(0, 50)) facts.push({ id: t.taskId, area: 'Tasks', severity: t.escalationLevel >= 3 ? 'High' : 'Medium', text: `${t.taskId} ${t.title} (${t.module}) overdue ${Math.round((nowMs - new Date(t.dueAt).getTime()) / HOUR)} h, L${t.escalationLevel}` })
  const counts = {
    pendingCbr: pendingCbr ?? 0, pendingEod: pendingEod ?? 0, pendingCashLoading: pendingCl ?? 0, openChargebacks: cbOpen.length, escalatedChargebacks: cbEsc, openFieldDisputes: ftdOpen.length,
    eodExceptions: eodExc.length, cashReturned: cashReturned.length, openComplaints: cmpOpen.length, breachedComplaints: cmpOpen.filter((c) => new Date(c.slaDueAt).getTime() < nowMs).length, pendingWla: wlaPending.length, overdueTasks: overdueTasks.length,
  }
  const sources = { cbr: pendingCbr !== null, eod: pendingEod !== null, cashLoading: pendingCl !== null }
  return { counts, sources, facts }
}
opsIntelRouter.get('/overview', opsGuard('AI Overview', ['View']), validate({ query: z.object({ ai: z.enum(['true', 'false']).default('true') }) }), async (req, res) => {
  const { counts, sources, facts } = await overviewFacts()
  const ai = req.valid.query.ai === 'true' ? await aiProvider().observe(facts, counts) : null
  // §15.3 audit trail: model / rule version, inputs summary, outputs, user and time are stored server-side
  const runId = ai
    ? await recordAiRun({
        module: 'AI Overview', capability: 'Operations overview observations', source: 'Server', provider: ai.provider, model: ai.model ?? ai.provider, ruleVersion: SERVER_RULE_VERSION,
        inputsSummary: JSON.stringify(counts), inputCount: facts.length, outputs: ai.observations.map((o) => ({ severity: o.severity, area: o.area, text: o.text, refs: o.refs })),
      })
    : undefined
  res.json({ generatedAt: new Date().toISOString(), counts, sources, facts, ai, runId, note: 'AI observations are advisory only — the AI never approves, verifies or changes records.' })
})

// ── RP Rolls ────────────────────────────────────────────────────────────
const RP_VIEW = opsGuard('MIS & Reports', ['View'], 'ops.rp-rolls') // phase 4: own catalogue key, same legacy source
// RP roll / HAMP dispatch entries are dak-desk work: Postal / Courier Create / Process (or Control)
const RP_WRITE = opsGuard('Postal / Courier', ['Create', 'Process'])
// client UAT 16.12.2026: "Despatch Challan No." is shown as "POD Number" (podNumber is accepted as an alias and stored in
// despatchChallanNo, so old records read the same) and optional; machineType (NCR / CRM / Perto) defaults from the Site Master.
const rpBody = z.object({
  atmOrSite: z.string().min(1), hubLocation: z.string().default(''), frAddressWithPin: z.string().default(''), frNumber: z.string().default(''),
  despatchChallanNo: z.string().trim().max(80).optional(), podNumber: z.string().trim().max(80).optional(), courierName: z.string().trim().min(2).max(80), machineType: z.enum(RP_MACHINE_TYPES).optional(),
  docketNo: z.string().trim().min(2), rolls: z.number().int().min(1).max(500).default(1), dispatchDate: zIsoDate, deliveryStatus: z.enum(RP_DELIVERY_STATUSES).default('Dispatched'), deliveryStatusDate: zIsoDate.or(z.literal('')).default(''), remarks: z.string().default(''), documentFileId: z.string().optional(),
})
const siteMachine = (m?: string): RpMachineType | '' => RP_MACHINE_TYPES.find((x) => x.toLowerCase() === String(m ?? '').trim().toLowerCase()) ?? ''
/** Body → stored fields: podNumber wins over despatchChallanNo, machine type falls back to the Site Master machine. */
function rpFields(b: Omit<z.infer<typeof rpBody>, 'atmOrSite'>, s: { machineType?: string }) {
  const { podNumber, despatchChallanNo, machineType, ...rest } = b
  return { ...rest, despatchChallanNo: podNumber ?? despatchChallanNo ?? '', machineType: machineType ?? siteMachine(s.machineType) }
}
/** List rows: podNumber alias, machine type (stored or Site Master) and the franchise mobile (FR number or franchise contact). */
async function withRpExtras<T extends { frId?: string; atmId?: string; frNumber?: string; despatchChallanNo?: string; machineType?: string }>(items: T[]) {
  const frIds = [...new Set(items.map((r) => r.frId).filter(Boolean))] as string[]
  const atms = [...new Set(items.filter((r) => !r.machineType).map((r) => r.atmId).filter(Boolean))] as string[]
  const [frs, sites] = await Promise.all([
    frIds.length ? Franchise.find({ frId: { $in: frIds } }, { frId: 1, contactMobile: 1 }).lean() : [],
    atms.length ? Site.find({ atmId: { $in: atms } }, { atmId: 1, machineType: 1 }).lean() : [],
  ])
  const mob = new Map(frs.map((f) => [f.frId, f.contactMobile ?? '']))
  const mach = new Map(sites.map((x) => [x.atmId, siteMachine(x.machineType)]))
  return items.map((r) => ({ ...r, podNumber: r.despatchChallanNo ?? '', machineType: r.machineType || mach.get(r.atmId ?? '') || '', mobile: r.frNumber || mob.get(r.frId ?? '') || '' }))
}
opsIntelRouter.get('/rp-rolls/options', RP_VIEW, (_req, res) => res.json({ couriers: RP_COURIERS, machineTypes: RP_MACHINE_TYPES, deliveryStatuses: RP_DELIVERY_STATUSES }))
opsIntelRouter.get('/rp-rolls', RP_VIEW, validate({ query: paginationQuery.extend({ deliveryStatus: z.string().optional(), state: z.string().optional(), atmId: z.string().toUpperCase().optional(), machineType: z.enum(RP_MACHINE_TYPES).optional(), courierName: z.string().max(80).optional() }) }), async (req, res) => {
  const q = req.valid.query
  const page = await paginate(RpRoll, { deleted: { $ne: true }, ...pickFilters(q, ['deliveryStatus', 'state', 'atmId', 'machineType', 'courierName']), ...textFilter(q.q, ['rpId', 'atmId', 'franchiseeName', 'docketNo', 'despatchChallanNo', 'courierName']) }, q, { defaultSort: '-dispatchDate', projection: HIDE })
  res.json({ ...page, items: await withRpExtras(page.items) })
})
opsIntelRouter.get('/rp-rolls/:id', RP_VIEW, async (req, res) => {
  const r = await RpRoll.findOne({ rpId: String(req.params.id), deleted: { $ne: true } }, HIDE).lean()
  if (!r) throw notFound('RP roll dispatch')
  res.json((await withRpExtras([r]))[0])
})
opsIntelRouter.post('/rp-rolls', RP_WRITE, validate({ body: rpBody }), async (req, res) => {
  const { atmOrSite, ...b } = req.valid.body
  const out = await withTransaction(async () => {
    const s = await resolveSite(atmOrSite)
    const rpId = await nextId('RPR', 5)
    const [r] = await RpRoll.create([{ ...rpFields(b, s), rpId, atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseeName: await franchiseName(s.frId), state: s.state, pinCode: s.pin, frAddressWithPin: b.frAddressWithPin || `${s.address}, ${s.district}, ${s.state} ${s.pin}`, createdBy: currentActor().userId, history: [hist('Dispatch recorded')] }], sess())
    await audit({ entity: 'RpRoll', ref: rpId, action: 'RP rolls dispatch recorded', after: r!.toObject() })
    return r!.toObject()
  })
  res.status(201).json((await withRpExtras([out]))[0])
})
// client 13.12.2026 ("rp rolls include bulk upload"): one row per dispatch from the uploaded sheet. Each row is saved on its
// own, so a bad row (unknown ATM, missing challan / docket, bad date) is reported and the good rows still go in.
opsIntelRouter.post('/rp-rolls/bulk', RP_WRITE, validate({ body: z.object({ fileName: z.string().max(200).default('upload'), rows: z.array(z.record(z.string(), z.unknown())).min(1).max(1000) }) }), async (req, res) => {
  const { fileName, rows } = req.valid.body
  const created: string[] = []
  const errors: { line: number; message: string }[] = []
  for (const [i, raw] of rows.entries()) {
    const line = i + 2
    const parsed = rpBody.safeParse(raw)
    if (!parsed.success) {
      errors.push({ line, message: parsed.error.issues.map((x) => `${x.path.join('.') || 'row'}: ${x.message}`).join('; ') })
      continue
    }
    const { atmOrSite, ...b } = parsed.data
    try {
      const rpId = await withTransaction(async () => {
        const s = await resolveSite(atmOrSite)
        const id = await nextId('RPR', 5)
        const [r] = await RpRoll.create([{ ...rpFields(b, s), rpId: id, atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseeName: await franchiseName(s.frId), state: s.state, pinCode: s.pin, frAddressWithPin: b.frAddressWithPin || `${s.address}, ${s.district}, ${s.state} ${s.pin}`, createdBy: currentActor().userId, history: [hist(`Dispatch recorded (bulk upload ${fileName}, line ${line})`)] }], sess())
        await audit({ entity: 'RpRoll', ref: id, action: 'RP rolls dispatch recorded (bulk upload)', after: r!.toObject() })
        return id
      })
      created.push(rpId)
    } catch (e) {
      errors.push({ line, message: (e as Error).message })
    }
  }
  res.status(created.length ? 201 : 200).json({ fileName, total: rows.length, created, errors })
})
// despatchChallanNo / dispatchDate / hubLocation / rolls: the dak desk fulfils a franchise app request (rpSelf.ts) by filling them in
// client UAT 16.12.2026: the entry form also edits a saved record (ATM ID link in the list) — podNumber (alias of
// despatchChallanNo), machineType, delivery address and FR number can be corrected too. The ATM / site stays fixed.
const rpPatch = z.object({
  deliveryStatus: z.enum(RP_DELIVERY_STATUSES).optional(), deliveryStatusDate: zIsoDate.or(z.literal('')).optional(), remarks: z.string().max(500).optional(), docketNo: z.string().trim().max(80).optional(), courierName: z.string().trim().max(80).optional(),
  despatchChallanNo: z.string().trim().max(80).optional(), podNumber: z.string().trim().max(80).optional(), machineType: z.enum(RP_MACHINE_TYPES).optional(), dispatchDate: zIsoDate.optional(), hubLocation: z.string().max(120).optional(),
  frAddressWithPin: z.string().trim().max(300).optional(), frNumber: z.string().trim().max(20).optional(), rolls: z.number().int().min(1).max(500).optional(),
})
opsIntelRouter.patch('/rp-rolls/:id', RP_WRITE, validate({ body: rpPatch }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await RpRoll.findOne({ rpId: String(req.params.id), deleted: { $ne: true } }, null, sess())
    if (!r) throw notFound('RP roll dispatch')
    const before = r.toObject()
    const { podNumber, ...patch } = req.valid.body
    Object.assign(r, patch, podNumber !== undefined ? { despatchChallanNo: podNumber } : {})
    r.history.push(hist(`Updated ${Object.keys(req.valid.body).join(', ')}`))
    await r.save(sess())
    await audit({ entity: 'RpRoll', ref: r.rpId, action: 'RP rolls dispatch updated', before, after: r.toObject() })
    return r.toObject()
  })
  res.json((await withRpExtras([out]))[0])
})

/** Soft delete (Super Admin / Admin, reason mandatory): the row is hidden from the register but kept for audit. */
opsIntelRouter.delete('/rp-rolls/:id', opsGuard('MIS & Reports', ['Control'], 'ops.rp-rolls'), validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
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
/** client UAT 16.12.2026: Mobile column = the franchise's contact mobile (Site Master → franchise mapping). */
async function withHampMobile<T extends { frId?: string }>(items: T[]) {
  const frIds = [...new Set(items.map((r) => r.frId).filter(Boolean))] as string[]
  const frs = frIds.length ? await Franchise.find({ frId: { $in: frIds } }, { frId: 1, contactMobile: 1 }).lean() : []
  const mob = new Map(frs.map((f) => [f.frId, f.contactMobile ?? '']))
  return items.map((r) => ({ ...r, mobile: mob.get(r.frId ?? '') || '' }))
}
opsIntelRouter.get('/hamp', RP_VIEW, validate({ query: paginationQuery.extend({ type: z.enum(['ATM', 'CRM']).optional(), status: z.string().optional(), date: zIsoDate.optional() }) }), async (req, res) => {
  const q = req.valid.query
  const f = { ...pickFilters(q, ['type', 'status', 'date']), ...textFilter(q.q, ['hampId', 'atmId', 'franchiseeName', 'spoc']) }
  const [page, summary] = await Promise.all([
    paginate(HampRow, f, q, { defaultSort: '-date', projection: HIDE }),
    HampRow.aggregate([{ $match: f }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
  ])
  res.json({ ...page, items: await withHampMobile(page.items), summary: Object.fromEntries(summary.map((s) => [s._id || 'Blank', s.n])), statuses: await masterValues('opsChecklistStatuses') })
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
  res.status(201).json((await withHampMobile([out]))[0])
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
  res.json((await withHampMobile([out]))[0])
})
