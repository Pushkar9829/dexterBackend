// Router factory shared by the CBR and Cash Loading masters (staff register + franchise self-service).
import { Router } from 'express'
import { z } from 'zod'
import { paginationQuery } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { blockFranchisee } from '../../middleware/rbac.js'
import { assertOps, hasOps, requireOps } from '../opsperm/middleware.js'
import { assertChainStep, chainGuard, chainSignoff, pendingBody } from '../access/chains.js'
import { BOX_TYPES, CASH_DETAIL_KEYS, CASH_DETAIL_TYPES, CASH_STATUSES, DENOS } from './schema.js'
import { CORRECTABLE, type CashEngine } from './engine.js'
import { ACK_TEXT, ACK_VERSION, checkSiteFor, zAck, zDate, zPaise } from './shared.js'

const zDeno = z.object({ denomination: z.number().int().refine((d) => (DENOS as readonly number[]).includes(d), 'Denomination must be one of 100 / 200 / 500 / 1000 / 2000'), count: z.number().int().nonnegative() })
const baseInput = {
  formName: z.string().trim().max(60).optional(),
  date: zDate,
  lastDate: zDate.optional(),
  amountPaise: zPaise.optional(),
  denominations: z.array(zDeno).max(DENOS.length).optional(),
  dailyIndentPaise: zPaise.optional(),
  cashWithdrawalPaise: zPaise.optional(),
  openingBalancePaise: zPaise.optional(),
  remarks: z.string().trim().max(1000).optional(),
  // Sumit-build fields (optional; the franchise app does not send them)
  eodTime: z.union([z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:mm'), z.literal('')]).optional(),
  craName: z.string().trim().max(80).optional(),
  lastDayTxnCount: z.number().int().nonnegative().max(1_000_000).nullable().optional(),
  lastDayTxnAmountPaise: zPaise.nullable().optional(),
  withdrawalIndent: z.string().trim().max(60).optional(),
  cashDetails: z.record(z.enum(CASH_DETAIL_KEYS), z.array(z.number().int().nonnegative().max(1_000_000).nullable()).length(CASH_DETAIL_TYPES.length)).optional(),
  // UAT 15.12.2026 upper box: Axis Indent Based | WLA Account Based (opening balance, given settlement, closing balance)
  boxType: z.enum(BOX_TYPES).optional(),
  boxOpeningBalancePaise: zPaise.nullable().optional(),
  givenSettlementPaise: zPaise.nullable().optional(),
  closingBalancePaise: zPaise.nullable().optional(),
  fileIds: z.array(z.string().min(1).max(40)).max(20).optional(),
}
const createBody = z.object({ atmId: z.string().trim().min(1).max(40), ...baseInput, onBehalfOfFranchise: z.boolean().optional() }).strict()
const updateBody = z.object({ atmId: z.string().trim().min(1).max(40).optional(), ...baseInput, date: zDate.optional() }).strict()
const listQuery = paginationQuery.extend({
  status: z.enum(CASH_STATUSES).optional(),
  frId: z.string().max(40).optional(),
  atmId: z.string().max(40).optional(),
  siteId: z.string().max(40).optional(),
  from: zDate.optional(),
  to: zDate.optional(),
  locked: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
})
const openingQuery = z.object({ atmId: z.string().trim().min(1).max(40), date: zDate })
const reason = z.object({ reason: z.string().trim().min(3).max(500) })
const remark = z.object({ remark: z.string().trim().max(500).optional() })
const idParam = z.object({ id: z.string().min(3).max(40) })
const docBody = z.object({ fileId: z.string().min(1).max(40), reason: z.string().trim().max(500).optional() })
const docReplace = z.object({ fileId: z.string().min(1).max(40), reason: z.string().trim().max(500).optional() })
const docDelete = z.object({ reason: z.string().trim().max(500).optional() })

/** Staff register (CRM / Admin / Finance / Operations per §17). */
export function makeCashStaffRouter(eng: CashEngine) {
  const mod = eng.kind
  // RBAC phase 5: the workflow steps go through the approval chain (legacy guard unchanged in legacy / shadow mode)
  const chain = mod === 'CBR' ? 'ops.cbr.record' : 'ops.cash-loading.record'
  const r = Router()
  r.use(blockFranchisee)

  r.get('/meta', requireOps(mod, 'View'), (_req, res) => {
    res.json({ kind: mod, ...eng.meta, statuses: CASH_STATUSES, denominations: DENOS, correctable: CORRECTABLE.filter((c) => !c.kinds || c.kinds.includes(mod)), ack: { version: ACK_VERSION, text: ACK_TEXT } })
  })
  r.get('/check-site', requireOps(mod, 'View'), validate({ query: z.object({ atmId: z.string().trim().min(1).max(40) }) }), async (req, res) => {
    const { snap } = await checkSiteFor(mod, req.valid.query.atmId)
    res.json({ ok: true, site: snap })
  })
  // UAT 15.12.2026: next-day opening balance auto-fetch (previous entry's closing balance) + the site's default box type
  r.get('/opening-balance', requireOps(mod, 'View'), validate({ query: openingQuery }), async (req, res) => {
    res.json(await eng.openingFor(req.valid.query.atmId, req.valid.query.date))
  })
  r.get('/records', requireOps(mod, 'View'), validate({ query: listQuery }), async (req, res) => {
    res.json(await eng.list(req.valid.query, {}))
  })
  r.get('/summary', requireOps(mod, 'View'), validate({ query: listQuery.partial() }), async (req, res) => {
    res.json(await eng.summary(req.valid.query, {}))
  })
  r.get('/daily', requireOps(mod, 'View'), validate({ query: listQuery.partial() }), async (req, res) => {
    res.json(await eng.daily(req.valid.query, {}))
  })
  r.get('/consolidated', requireOps(mod, 'View'), validate({ query: listQuery.partial() }), async (req, res) => {
    res.json(await eng.consolidated(req.valid.query, {}))
  })
  r.get('/records/:id', requireOps(mod, 'View'), validate({ params: idParam }), async (req, res) => {
    res.json(await eng.get(req.valid.params.id, {}))
  })
  r.get('/records/:id/versions', requireOps(mod, 'View'), validate({ params: idParam }), async (req, res) => {
    const rec = await eng.get(req.valid.params.id, {})
    res.json({ recordId: rec.recordId, version: rec.version, locked: rec.locked, versions: rec.versions, modifications: rec.modifications, docHistory: rec.docHistory })
  })
  r.post('/records', requireOps(mod, 'Create'), validate({ body: createBody }), async (req, res) => {
    const { onBehalfOfFranchise, ...input } = req.valid.body
    res.status(201).json(await eng.createDraft(input, { channel: onBehalfOfFranchise ? 'Web – on behalf of Franchise' : 'Web – Authorized Entry' }))
  })
  r.patch('/records/:id', requireOps(mod, 'Create', 'Verify'), validate({ params: idParam, body: updateBody }), async (req, res) => {
    // UAT 16.12.2026: a franchise-submitted record (Pending Verification) may be corrected by the CRM checker before
    // verifying it (logged as a new version); Draft / Returned records need Create as before
    const rec = await eng.get(req.valid.params.id, {})
    const review = rec.status === 'Pending Verification'
    await assertOps(req, mod, review ? 'Verify' : 'Create')
    res.json(await eng.updateDraft(req.valid.params.id, req.valid.body, { review }))
  })
  // UAT 16.12.2026: CRM review page → "Submit for approval" (Pending Verification → verify; own Draft / Returned → Pending Approval)
  r.post('/records/:id/submit-for-approval', chainGuard(chain, 'Verify', requireOps(mod, 'Verify')), validate({ params: idParam, body: remark }), async (req, res) => {
    res.json(await eng.submitForApproval(req.valid.params.id, req.valid.body.remark))
  })
  r.post('/records/:id/submit', chainGuard(chain, 'Submit', requireOps(mod, 'Submit', 'Create')), validate({ params: idParam, body: zAck }), async (req, res) => {
    res.json(await eng.submit(req.valid.params.id, { lang: req.valid.body.lang }))
  })
  r.post('/records/:id/verify', chainGuard(chain, 'Verify', requireOps(mod, 'Verify')), validate({ params: idParam, body: remark }), async (req, res) => {
    res.json(await eng.verify(req.valid.params.id, req.valid.body.remark))
  })
  r.post('/records/:id/return', chainGuard(chain, ['Verify', 'Approve'], requireOps(mod, 'Verify', 'Approve')), validate({ params: idParam, body: reason }), async (req, res) => {
    res.json(await eng.returnForCorrection(req.valid.params.id, req.valid.body.reason))
  })
  // client 15.12.2026: Delete on the CBR / cash loading list (Draft, Returned or Rejected only; reason + audit)
  r.delete('/records/:id', requireOps(mod, 'Control', 'Approve'), validate({ params: idParam, body: reason }), async (req, res) => {
    res.json(await eng.remove(req.valid.params.id, req.valid.body.reason))
  })
  r.post('/records/:id/approve', chainGuard(chain, 'Approve', requireOps(mod, 'Approve')), validate({ params: idParam, body: remark }), async (req, res) => {
    const rec = await eng.get(req.valid.params.id, {})
    const so = await chainSignoff(req.auth, chain, 'Approve', { id: rec.recordId, amountPaise: rec.amountPaise, actors: [rec.trail?.createdBy, rec.trail?.submittedBy, rec.trail?.verifiedBy], round: `${rec.status}|${new Date(rec.updatedAt).getTime()}` })
    if (!so.proceed) return void res.status(202).json(pendingBody(so))
    res.json(await eng.approve(req.valid.params.id, req.valid.body.remark))
  })
  r.post('/records/:id/reject', chainGuard(chain, ['Approve', 'Verify'], requireOps(mod, 'Approve', 'Verify')), validate({ params: idParam, body: reason }), async (req, res) => {
    // a CRM checker may reject only at verification stage; Admin at either stage
    const rec = await eng.get(req.valid.params.id, {})
    if (rec.status === 'Pending Approval') await assertChainStep(req.auth, chain, 'Approve', () => assertOps(req, mod, 'Approve'))
    res.json(await eng.reject(req.valid.params.id, req.valid.body.reason))
  })
  r.post(
    '/records/:id/correct',
    requireOps(mod, 'Control'),
    validate({ params: idParam, body: z.object({ field: z.enum(CORRECTABLE.map((c) => c.key) as [string, ...string[]]), value: z.union([z.string().max(1000), z.number()]), reason: z.string().trim().min(3).max(500) }) }),
    async (req, res) => {
      const b = req.valid.body
      res.json(await eng.correct(req.valid.params.id, b.field, b.value, b.reason))
    },
  )
  r.post('/records/:id/documents', requireOps(mod, 'Create', 'Control'), validate({ params: idParam, body: docBody }), async (req, res) => {
    res.status(201).json(await eng.docAction(req.valid.params.id, 'Uploaded', { fileId: req.valid.body.fileId }, req.valid.body.reason, { mayControl: await hasOps(req, mod, 'Control') }))
  })
  r.put('/records/:id/documents/:fileId', requireOps(mod, 'Create', 'Control'), validate({ params: idParam.extend({ fileId: z.string().max(40) }), body: docReplace }), async (req, res) => {
    res.json(await eng.docAction(req.valid.params.id, 'Replaced', { oldFileId: req.valid.params.fileId, fileId: req.valid.body.fileId }, req.valid.body.reason, { mayControl: await hasOps(req, mod, 'Control') }))
  })
  r.delete('/records/:id/documents/:fileId', requireOps(mod, 'Create', 'Control'), validate({ params: idParam.extend({ fileId: z.string().max(40) }), body: docDelete }), async (req, res) => {
    res.json(await eng.docAction(req.valid.params.id, 'Deleted', { oldFileId: req.valid.params.fileId }, req.valid.body.reason, { mayControl: await hasOps(req, mod, 'Control') }))
  })
  return r
}

/** Franchise self-service (mounted under /my/...): create / edit / submit own records and view own. */
export function makeCashSelfRouter(eng: CashEngine) {
  const mod = eng.kind
  const r = Router()
  const own = (req: Parameters<Parameters<typeof r.get>[1]>[0]) => ({ frId: req.auth!.franchiseId ?? '__none__' })
  r.get('/records', requireOps(mod, 'View Own'), validate({ query: listQuery }), async (req, res) => {
    res.json(await eng.list(req.valid.query, own(req)))
  })
  r.get('/summary', requireOps(mod, 'View Own'), async (req, res) => {
    res.json(await eng.summary({}, own(req)))
  })
  r.get('/records/:id', requireOps(mod, 'View Own'), validate({ params: idParam }), async (req, res) => {
    res.json(await eng.get(req.valid.params.id, own(req)))
  })
  r.get('/opening-balance', requireOps(mod, 'Create'), validate({ query: openingQuery }), async (req, res) => {
    res.json(await eng.openingFor(req.valid.query.atmId, req.valid.query.date, own(req)))
  })
  r.get('/check-site', requireOps(mod, 'Create'), validate({ query: z.object({ atmId: z.string().trim().min(1).max(40) }) }), async (req, res) => {
    const { snap } = await checkSiteFor(mod, req.valid.query.atmId)
    if (snap.frId !== req.auth!.franchiseId) return res.status(403).json({ error: { code: 'NOT_OWN_FRANCHISE', message: 'This ATM belongs to another franchise.' } })
    res.json({ ok: true, site: snap })
  })
  r.post('/records', requireOps(mod, 'Create'), validate({ body: createBody.omit({ onBehalfOfFranchise: true }) }), async (req, res) => {
    res.status(201).json(await eng.createDraft(req.valid.body, { channel: 'Franchise App', franchiseId: req.auth!.franchiseId ?? '__none__' }))
  })
  r.patch('/records/:id', requireOps(mod, 'Create'), validate({ params: idParam, body: updateBody }), async (req, res) => {
    res.json(await eng.updateDraft(req.valid.params.id, req.valid.body, { franchiseId: req.auth!.franchiseId ?? '__none__' }))
  })
  r.post('/records/:id/submit', requireOps(mod, 'Submit'), validate({ params: idParam, body: zAck }), async (req, res) => {
    res.json(await eng.submit(req.valid.params.id, { lang: req.valid.body.lang }, { franchiseId: req.auth!.franchiseId ?? '__none__' }))
  })
  r.post('/records/:id/documents', requireOps(mod, 'Create'), validate({ params: idParam, body: docBody }), async (req, res) => {
    res.status(201).json(await eng.docAction(req.valid.params.id, 'Uploaded', { fileId: req.valid.body.fileId }, undefined, { franchiseId: req.auth!.franchiseId ?? '__none__', mayControl: false }))
  })
  r.delete('/records/:id/documents/:fileId', requireOps(mod, 'Create'), validate({ params: idParam.extend({ fileId: z.string().max(40) }) }), async (req, res) => {
    res.json(await eng.docAction(req.valid.params.id, 'Deleted', { oldFileId: req.valid.params.fileId }, undefined, { franchiseId: req.auth!.franchiseId ?? '__none__', mayControl: false }))
  })
  return r
}
