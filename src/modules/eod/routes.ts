import { Router, type Request } from 'express'
import { z } from 'zod'
import { badRequest, forbidden, notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, textFilter } from '../../lib/pagination.js'
import { masterValues, zMaster } from '../../lib/masters.js'
import { validate } from '../../lib/validate.js'
import { blockFranchisee } from '../../middleware/rbac.js'
import { can } from '../rbac/service.js'
import { ACK_TEXT, ACK_VERSION, todayIst, zAck, zDate, zMonth, zPaise, zPosPaise } from '../cbr/shared.js'
import { assertOps, requireOps } from '../opsperm/middleware.js'
import { assertChainStep, chainGuard } from '../access/chains.js'
import {
  BALANCE_KEYS, CBR_PARTICULARS, EOD_DATA_COLS, EOD_DATA_DENOMS, EOD_PURPOSES, EOD_STAGES, EOD_TYPES, EodHistory, EodRecord, MONTHLY_MACHINE_TYPES, MonthlyEodRow,
  defaultPurpose, purposeType, type EodPurpose, type EodType,
} from './model.js'
import * as m from './monthly.js'
import * as svc from './service.js'

const idParam = z.object({ id: z.string().min(3).max(40) })
const reason = z.object({ reason: z.string().trim().min(3).max(500) })
const remark = z.object({ remark: z.string().trim().max(500).optional() })
// client UAT 16.12.2026: CRM "Purpose" (stored; the workflow type follows from it), EOD data table, Counter 1 / Counter 2.
const zEodData = z.object({
  at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'EOD date & time (YYYY-MM-DDTHH:mm)').optional(),
  rows: z.array(z.object({
    denom: z.union([z.literal(100), z.literal(200), z.literal(500)]),
    ...(Object.fromEntries(EOD_DATA_COLS.map((k) => [k, zPaise.max(1e13).optional()])) as Record<(typeof EOD_DATA_COLS)[number], z.ZodOptional<typeof zPaise>>),
  }).strict()).min(1).max(EOD_DATA_DENOMS.length),
}).strict()
/** Fields common to the franchise app and the CRM web form. */
const requestCommon = z.object({
  type: z.enum(EOD_TYPES).optional(), purpose: z.enum(EOD_PURPOSES).optional(),
  atmId: z.string().trim().min(1).max(40), eodDate: zDate, category: zMaster('eodCategories').optional(), auditReason: zMaster('eodAuditReasons', 200).optional(),
  auditReasonOther: z.string().trim().max(500).optional(), slipFileId: z.string().min(1).max(40),
  // CRM EOD docket fields (Sumit 8d8afe2): Mobile No., Remark, Counter (reading file), CBR - For Physical Cash Summary
  mobileNo: z.string().trim().max(20).optional(), remark: z.string().trim().max(500).optional(), counterFileId: z.string().min(1).max(40).optional(),
  counter2FileId: z.string().min(1).max(40).optional(), eodData: zEodData.optional(),
  // client UAT 15.12.2026 (Sumit's "CBR - For Physical Cash Summary: Available & Attached"): the CBR (Full Funding) or cash
  // loading (Self Funding) register entry of this ATM for the EOD date, attached to the request
  cbrRecordId: z.string().trim().min(1).max(40).optional(),
  cbrSummary: z.object({
    matrix: z.record(z.enum(CBR_PARTICULARS), z.array(z.number().int().min(0).max(1_000_000)).length(4)),
    remarks: z.string().trim().max(500).optional(),
  }).strict().optional(),
}).strict()
/** Franchise app (/my/eod): counter-slip details, declared cash and the acknowledgement stay mandatory. */
const requestBody = requestCommon.extend({ slipNo: z.string().trim().min(1).max(60), slipDate: zDate, slipAmountPaise: zPosPaise, declaredCashPaise: zPosPaise, ack: zAck }).strict()
/**
 * CRM web form (/eod/records): client UAT 16.12.2026 removed counter slip no. / date / amount, declared cash, EOD category,
 * the "why CRM" reason and the acknowledgement ("related with FR APP, not for CRM Executive") — all optional here. Site Type
 * (FFM / SF) defaults from the Site Master and may be changed.
 */
const crmRequestBody = requestCommon.extend({
  slipNo: z.string().trim().min(1).max(60).optional(), slipDate: zDate.optional(), slipAmountPaise: zPosPaise.optional(), declaredCashPaise: zPosPaise.optional(), ack: zAck.optional(),
  exceptionalReason: z.string().trim().min(3).max(500).optional(), siteFunding: z.enum(['FFM', 'SF']).optional(),
}).strict()
/** Workflow type of a request: from the purpose (client UAT 16.12.2026) or the legacy `type`; both given must agree. */
function requestType(b: { type?: EodType; purpose?: EodPurpose }): EodType {
  const t = b.purpose ? purposeType(b.purpose) : b.type
  if (!t) throw badRequest('EOD request is incomplete', { purpose: 'Select the purpose' }, 'EOD_VALIDATION')
  if (b.type && b.type !== t) throw badRequest('EOD request is inconsistent', { type: `Purpose "${b.purpose}" is a ${t} EOD` }, 'EOD_VALIDATION')
  return t
}
const eventBody = z.object({
  date: zDate, boltOpenedAt: z.string().regex(/^\d{2}:\d{2}$/, 'Vault / bolt opening time is mandatory (HH:mm)'), boltClosedAt: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  authorizedBy: z.string().trim().min(1).max(120), countedBy: z.string().trim().min(1).max(120), expectedCashPaise: zPaise, actualCashPaise: zPaise,
  fileIds: z.array(z.string().min(1).max(40)).min(1, 'Attach at least one photo / document').max(10), remarks: z.string().trim().max(500).optional(),
}).strict()
const ackBody = z.object({ amountPaise: zPosPaise, remarks: z.string().trim().max(500).optional(), ack: zAck })
const otcBody = z.object({ name: z.string().trim().min(1).max(120), designation: z.string().trim().min(1).max(80), mobile: z.string().trim().regex(/^\d{10}$/, '10-digit mobile'), purpose: z.string().trim().min(1).max(200) })
const resubmitBody = z.object({ slipFileId: z.string().min(1).max(40), slipNo: z.string().trim().min(1).max(60), slipAmountPaise: zPosPaise, ack: zAck })
const ncrBody = z.object({ atmId: z.string().trim().min(1).max(40), date: zDate, remarks: z.string().trim().max(500).optional() })
const listQuery = paginationQuery.extend({ type: z.enum(EOD_TYPES).optional(), purpose: z.enum(EOD_PURPOSES).optional(), stage: z.enum(EOD_STAGES).optional(), frId: z.string().max(40).optional(), atmId: z.string().max(40).optional(), from: zDate.optional(), to: zDate.optional() })
const histQuery = paginationQuery.extend({ ledger: z.enum(['CBR History', 'Cash Loading History']).optional(), atmId: z.string().max(40).optional(), frId: z.string().max(40).optional(), from: zDate.optional(), to: zDate.optional() })
const monthQuery = paginationQuery.extend({ month: zMonth.default(() => todayIst().slice(0, 7)), frId: z.string().max(40).optional(), atmId: z.string().max(40).optional(), funding: z.enum(['Full Funding', 'Self Funding']).optional(), machine: z.enum(MONTHLY_MACHINE_TYPES).optional() })
const siteParam = z.object({ site: z.string().min(1).max(40) })
const monthParams = z.object({ site: z.string().min(1).max(40), month: zMonth })
/** Monthly balance positions in integer paise (overage may be negative). */
const zBal = z.number().int('Amounts are integer paise').min(-1e13).max(1e13).optional()
const balancesBody = z.object({
  ...(Object.fromEntries(BALANCE_KEYS.map((k) => [k, zBal])) as Record<(typeof BALANCE_KEYS)[number], typeof zBal>),
  state: z.string().trim().max(60).optional(),
  // client UAT 16.12.2026: Funding Type "FFM - CRM / FFM - ATM / SF - CRM / SF - ATM" → machine type; section E remarks,
  // attachment and the "Counter" file (uploaded first via POST /files)
  machineType: z.enum(MONTHLY_MACHINE_TYPES).optional(),
  remarks: z.string().trim().max(1000).optional(),
  attachmentFileId: z.string().min(1).max(40).optional(),
  counterFileId: z.string().min(1).max(40).optional(),
}).strict()

const mod = svc.opsModuleOf
const ownId = (req: Request) => req.auth!.franchiseId ?? '__none__'

/** Visible types for the caller (View / View Own on Routine EOD and / or Cash Audit EOD). */
async function visibleTypes(req: Request, action: 'View' | 'View Own'): Promise<EodType[]> {
  const out: EodType[] = []
  for (const t of EOD_TYPES)
    try {
      await assertOps(req, mod(t), action)
      out.push(t)
    } catch {
      /* not visible */
    }
  if (!out.length) throw forbidden('Your Operations role cannot view EOD records.', 'OPS_FORBIDDEN')
  return out
}
async function typeOf(id: string, frId?: string) {
  const r = await EodRecord.findOne({ eodId: id, ...(frId ? { frId } : {}) }, { type: 1 }).lean()
  if (!r) throw notFound('EOD record')
  return r.type
}
function recordFilter(q: z.infer<typeof listQuery>, types: EodType[]) {
  const f: Record<string, unknown> = { type: q.type && types.includes(q.type) ? q.type : { $in: types }, ...textFilter(q.q, ['eodId', 'atmId', 'siteId', 'franchiseName']) }
  if (q.stage) f.stage = q.stage
  if (q.frId) f.frId = q.frId
  if (q.atmId) f.atmId = q.atmId.toUpperCase()
  // older records have no purpose: they count as their type's default purpose (Routine EOD / Cash Audit)
  if (q.purpose) {
    const legacy = EOD_TYPES.find((t) => defaultPurpose(t) === q.purpose)
    f.$and = [{ $or: [{ purpose: q.purpose }, ...(legacy ? [{ purpose: { $exists: false }, type: legacy }] : [])] }]
  }
  if (q.from || q.to) f.eodDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  return f
}
function histFilter(q: z.infer<typeof histQuery>) {
  const f: Record<string, unknown> = {}
  if (q.ledger) f.ledger = q.ledger
  if (q.frId) f.frId = q.frId
  if (q.atmId) f.atmId = q.atmId.toUpperCase()
  if (q.from || q.to) f.date = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  return f
}
const withMeta = (r: any) => ({ ...r, completeness: svc.completeness(r) })

// ── staff ───────────────────────────────────────────────────────────────
export const eodRouter = Router()
eodRouter.use(blockFranchisee)

eodRouter.get('/meta', async (_req, res) => {
  res.json({ types: EOD_TYPES, purposes: EOD_PURPOSES.map((p) => ({ purpose: p, type: purposeType(p) })), stages: EOD_STAGES, categories: await masterValues('eodCategories'), auditReasons: await masterValues('eodAuditReasons'), counterSlipRule: svc.COUNTER_SLIP_RULE, ack: { version: ACK_VERSION, text: ACK_TEXT }, monthly: { formula: m.FORMULA_PENDING_NOTE, businessClose: m.BUSINESS_CLOSE_NOTE }, correctable: svc.EOD_CORRECTABLE.map((c) => ({ key: c.key, label: c.label, money: !!c.num })) })
})
eodRouter.get('/records', validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(EodRecord, recordFilter(q, await visibleTypes(req, 'View')), q, { defaultSort: '-eodDate' }))
})
eodRouter.get('/summary', validate({ query: listQuery.partial() }), async (req, res) => {
  const types = await visibleTypes(req, 'View')
  const f = recordFilter({ page: 1, limit: 1, ...req.valid.query }, types)
  const rows = await EodRecord.aggregate<{ _id: { type: string; stage: string }; n: number }>([{ $match: f }, { $group: { _id: { type: '$type', stage: '$stage' }, n: { $sum: 1 } } }])
  const byStage = Object.fromEntries(EOD_STAGES.map((s) => [s, 0])) as Record<string, number>
  const byType = Object.fromEntries(EOD_TYPES.map((t) => [t, 0])) as Record<string, number>
  for (const r of rows) {
    byStage[r._id.stage] = (byStage[r._id.stage] ?? 0) + r.n
    byType[r._id.type] = (byType[r._id.type] ?? 0) + r.n
  }
  res.json({ total: rows.reduce((s, r) => s + r.n, 0), byStage, byType, ruleExceptions: byStage['Exception Review'], awaitingApproval: byStage['Cash Acknowledged'] })
})
eodRouter.get('/history', validate({ query: histQuery }), async (req, res) => {
  await visibleTypes(req, 'View')
  const q = req.valid.query
  res.json(await paginate(EodHistory, histFilter(q), q, { defaultSort: '-at' }))
})
eodRouter.get('/records/:id', validate({ params: idParam }), async (req, res) => {
  await assertOps(req, mod(await typeOf(req.valid.params.id)), 'View')
  res.json(withMeta(await EodRecord.findOne({ eodId: req.valid.params.id }).lean()))
})
eodRouter.get('/records/:id/otc', validate({ params: idParam }), async (req, res) => {
  await assertOps(req, mod(await typeOf(req.valid.params.id)), 'View')
  res.json(await svc.viewOtc({ eodId: req.valid.params.id }))
})
/** CRM exceptional creation on the web (§5.1.1) — needs the exceptional reason. */
eodRouter.post('/records', validate({ body: crmRequestBody }), async (req, res) => {
  const b = req.valid.body
  const type = requestType(b)
  await assertOps(req, mod(type), 'Verify', 'Create')
  if (!(await can(req.auth!.role, 'Create'))) throw forbidden('Your role cannot create records.', 'FORBIDDEN')
  res.status(201).json(await svc.createEodRequest({ ...b, type, ackLang: b.ack?.lang }, 'Web (CRM exceptional)'))
})
/** RBAC phase 5: approval chain of the EOD request type (verify / approve steps). */
const chainOfEod = (module: string) => (module === 'Routine EOD' ? 'ops.routine-eod.request' : 'ops.cash-audit-eod.request')
const staffAct = (path: string, actions: ('Verify' | 'Approve' | 'Control')[], body: z.ZodTypeAny, fn: (id: string, b: any, req: Request) => Promise<unknown>, chainSteps?: string[]) =>
  eodRouter.post(`/records/:id/${path}`, validate({ params: idParam, body }), async (req, res) => {
    const module = mod(await typeOf(req.valid.params.id))
    if (chainSteps) await assertChainStep(req.auth, chainOfEod(module), chainSteps, () => assertOps(req, module, ...actions))
    else await assertOps(req, module, ...actions)
    res.json(withMeta(await fn(req.valid.params.id, req.valid.body, req)))
  })
staffAct('review-exception', ['Verify'], z.object({ decision: z.enum(['Cleared', 'Returned']), remark: z.string().trim().min(3).max(500) }), (id, b) => svc.reviewException(id, b.decision, b.remark))
staffAct('verify', ['Verify'], remark, (id, b) => svc.verifyEod(id, b.remark), ['Verify'])
staffAct('return', ['Verify', 'Approve'], reason, (id, b) => svc.returnEod(id, b.reason), ['Verify', 'Approve'])
staffAct('reject', ['Verify', 'Approve'], reason, (id, b) => svc.rejectEod(id, b.reason), ['Verify', 'Approve'])
staffAct('events', ['Verify'], eventBody, (id, b) => svc.addEvent(id, b))
staffAct('acknowledge', ['Verify'], ackBody, (id, b) => svc.acknowledgeCash(id, { amountPaise: b.amountPaise, remarks: b.remarks, ackLang: b.ack.lang }))
staffAct('approve', ['Approve'], remark, (id, b) => svc.approveEod(id, b.remark), ['Approve'])
/** Controlled correction of an approved / locked record — Admin / EOD Approve or Control holders; reason mandatory. */
const correctBody = z.object({
  changes: z.object({
    category: zMaster('eodCategories').optional(), auditReason: zMaster('eodAuditReasons', 200).optional(), auditReasonOther: z.string().trim().max(500).optional(),
    declaredCashPaise: zPosPaise.optional(), slipNo: z.string().trim().min(1).max(60).optional(), slipDate: zDate.optional(), slipAmountPaise: zPosPaise.optional(),
    cashAmountPaise: zPosPaise.optional(), cashRemarks: z.string().trim().max(500).optional(),
  }).strict(),
  reason: z.string().trim().min(3).max(500),
}).strict()
staffAct('correct', ['Approve', 'Control'], correctBody, (id, b) => svc.correctEod(id, b.changes, b.reason))
eodRouter.post('/records/:id/events/:eventId/verify', validate({ params: idParam.extend({ eventId: z.string().max(60) }) }), async (req, res) => {
  await assertOps(req, mod(await typeOf(req.valid.params.id)), 'Verify')
  res.json(withMeta(await svc.verifyEvent(req.valid.params.id, req.valid.params.eventId)))
})
eodRouter.post('/ncr-mark', requireOps('Routine EOD', 'Verify'), validate({ body: ncrBody }), async (req, res) => {
  res.status(201).json(await svc.markDispenserEod(req.valid.body.atmId, req.valid.body.date, req.valid.body.remarks))
})

// Monthly EOD (§5.5)
// Stored Monthly EOD master (eod_monthly_rows): list + on-demand generate / refresh (the daily job refreshes too)
eodRouter.get('/monthly-master', requireOps('Monthly EOD', 'View'), validate({ query: paginationQuery.extend({ month: zMonth.optional(), funding: z.enum(['Full Funding', 'Self Funding']).optional(), status: z.string().max(40).optional(), atmId: z.string().max(40).optional() }) }), async (req, res) => {
  const q = req.valid.query
  const f = { ...(q.month ? { month: q.month } : {}), ...(q.funding ? { funding: q.funding } : {}), ...(q.status ? { status: q.status } : {}), ...(q.atmId ? { atmId: q.atmId.toUpperCase() } : {}) }
  res.json(await paginate(MonthlyEodRow, f, q, { defaultSort: '-month', projection: { _id: 0, days: 0 } }))
})
eodRouter.post('/monthly-master/refresh', requireOps('Monthly EOD', 'Verify', 'Reconcile', 'Approve'), validate({ body: z.object({ month: zMonth, siteId: z.string().max(40).optional() }) }), async (req, res) => {
  res.json(await m.refreshMonthlyMaster(req.valid.body.month, req.valid.body.siteId ? { siteId: req.valid.body.siteId } : {}))
})
eodRouter.get('/monthly', requireOps('Monthly EOD', 'View'), validate({ query: monthQuery }), async (req, res) => {
  res.json(await m.listMonthly(req.valid.query))
})
// client UAT 16.12.2026: "click on ATM ID then data history will open" — every saved month of one site, newest first
eodRouter.get('/monthly-history/:site', requireOps('Monthly EOD', 'View'), validate({ params: siteParam }), async (req, res) => {
  res.json(await m.monthlyHistory(req.valid.params.site))
})
eodRouter.get('/monthly/:site/:month', requireOps('Monthly EOD', 'View'), validate({ params: monthParams }), async (req, res) => {
  res.json(await m.getMonthly(req.valid.params.site, req.valid.params.month))
})
eodRouter.post('/monthly/:site/:month/review', requireOps('Monthly EOD', 'Verify', 'Reconcile'), validate({ params: monthParams, body: z.object({ text: z.string().trim().min(3).max(1000) }) }), async (req, res) => {
  res.json(await m.reviewMonthly(req.valid.params.site, req.valid.params.month, req.valid.body.text, 'Review'))
})
eodRouter.post('/monthly/:site/:month/reconcile', requireOps('Monthly EOD', 'Reconcile'), validate({ params: monthParams, body: z.object({ text: z.string().trim().min(3).max(1000) }) }), async (req, res) => {
  res.json(await m.reviewMonthly(req.valid.params.site, req.valid.params.month, req.valid.body.text, 'Reconcile'))
})
eodRouter.post(
  '/monthly/:site/:month/correct',
  requireOps('Monthly EOD', 'Verify', 'Reconcile'),
  validate({ params: monthParams, body: z.object({ date: zDate, field: z.enum(['opening', 'loaded', 'dispensed', 'closing']), valuePaise: zPaise, reason: z.string().trim().min(3).max(500) }) }),
  async (req, res) => {
    const b = req.valid.body
    res.json(await m.correctDay(req.valid.params.site, req.valid.params.month, b.date, b.field, b.valuePaise, b.reason))
  },
)
eodRouter.post('/monthly/:site/:month/accept', requireOps('Monthly EOD', 'Verify', 'Reconcile'), validate({ params: monthParams, body: z.object({ date: zDate, reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  res.json(await m.acceptDifference(req.valid.params.site, req.valid.params.month, req.valid.body.date, req.valid.body.reason))
})
eodRouter.post(
  '/monthly/:site/:month/balances',
  requireOps('Monthly EOD', 'Verify', 'Reconcile'),
  validate({ params: monthParams, body: balancesBody }),
  async (req, res) => {
    res.json(await m.saveBalances(req.valid.params.site, req.valid.params.month, req.valid.body))
  },
)
// client 14.12.2026 (Sumit's FFM / SF Monthly EOD): "Delete Record" clears the month's balance positions (days stay)
eodRouter.delete('/monthly/:site/:month/balances', requireOps('Monthly EOD', 'Verify', 'Reconcile'), validate({ params: monthParams }), async (req, res) => {
  res.json(await m.clearBalances(req.valid.params.site, req.valid.params.month))
})
eodRouter.post('/monthly/:site/:month/verify', chainGuard('ops.monthly-eod.month', 'Verify', requireOps('Monthly EOD', 'Verify')), validate({ params: monthParams }), async (req, res) => {
  res.json(await m.verifyMonthly(req.valid.params.site, req.valid.params.month))
})
eodRouter.post('/monthly/:site/:month/approve', chainGuard('ops.monthly-eod.month', 'Approve', requireOps('Monthly EOD', 'Approve')), validate({ params: monthParams }), async (req, res) => {
  res.json(await m.approveMonthly(req.valid.params.site, req.valid.params.month))
})

// ── franchise self-service (/my/eod) ───────────────────────────────────
export const eodSelfRouter = Router()
eodSelfRouter.get('/records', validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(EodRecord, { ...recordFilter({ ...q, frId: undefined }, await visibleTypes(req, 'View Own')), frId: ownId(req) }, q, { defaultSort: '-eodDate' }))
})
eodSelfRouter.get('/records/:id', validate({ params: idParam }), async (req, res) => {
  await assertOps(req, mod(await typeOf(req.valid.params.id, ownId(req))), 'View Own')
  res.json(withMeta(await EodRecord.findOne({ eodId: req.valid.params.id, frId: ownId(req) }).lean()))
})
eodSelfRouter.post('/records', validate({ body: requestBody }), async (req, res) => {
  const b = req.valid.body
  const type = requestType(b)
  await assertOps(req, mod(type), 'Submit')
  res.status(201).json(await svc.createEodRequest({ ...b, type, ackLang: b.ack.lang }, 'Mobile App', { franchiseId: ownId(req) }))
})
const selfAct = (path: string, body: z.ZodTypeAny, fn: (id: string, b: any, frId: string) => Promise<unknown>) =>
  eodSelfRouter.post(`/records/:id/${path}`, validate({ params: idParam, body }), async (req, res) => {
    await assertOps(req, mod(await typeOf(req.valid.params.id, ownId(req))), 'Submit')
    res.json(withMeta(await fn(req.valid.params.id, req.valid.body, ownId(req))))
  })
selfAct('resubmit', resubmitBody, (id, b, frId) => svc.resubmitEod(id, { ...b, ackLang: b.ack.lang }, { franchiseId: frId }))
selfAct('events', eventBody, (id, b, frId) => svc.addEvent(id, b, { franchiseId: frId }))
selfAct('acknowledge', ackBody, (id, b, frId) => svc.acknowledgeCash(id, { amountPaise: b.amountPaise, remarks: b.remarks, ackLang: b.ack.lang }, { franchiseId: frId }))
eodSelfRouter.get('/otc/:token', validate({ params: z.object({ token: z.string().min(8).max(80) }) }), async (req, res) => {
  res.json(await svc.viewOtc({ otcLinkToken: req.valid.params.token }, ownId(req)))
})
eodSelfRouter.post('/otc/:token', requireOps('Routine EOD', 'Submit'), validate({ params: z.object({ token: z.string().min(8).max(80) }), body: otcBody }), async (req, res) => {
  res.status(201).json(await svc.generateOtc(req.valid.params.token, req.valid.body, { franchiseId: ownId(req) }))
})
eodSelfRouter.post('/ncr-mark', requireOps('Routine EOD', 'Submit'), validate({ body: ncrBody }), async (req, res) => {
  res.status(201).json(await svc.markDispenserEod(req.valid.body.atmId, req.valid.body.date, req.valid.body.remarks, { franchiseId: ownId(req) }))
})
eodSelfRouter.get('/history', requireOps('Routine EOD', 'View Own'), validate({ query: histQuery }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(EodHistory, { ...histFilter(q), frId: ownId(req) }, q, { defaultSort: '-at' }))
})
eodSelfRouter.get('/monthly', requireOps('Monthly EOD', 'View Own'), validate({ query: monthQuery }), async (req, res) => {
  res.json(await m.listMonthly({ ...req.valid.query, frId: ownId(req) }))
})
eodSelfRouter.get('/monthly-history/:site', requireOps('Monthly EOD', 'View Own'), validate({ params: siteParam }), async (req, res) => {
  res.json(await m.monthlyHistory(req.valid.params.site, ownId(req)))
})
eodSelfRouter.get('/monthly/:site/:month', requireOps('Monthly EOD', 'View Own'), validate({ params: monthParams }), async (req, res) => {
  res.json(await m.getMonthly(req.valid.params.site, req.valid.params.month, ownId(req)))
})
