// Field / failed transaction disputes (Operations spec §11.1):
// raise (CRM web / franchise mobile) → CRM verify → Operations process (source record check) → Admin approve →
// sent to bank / NPCI → responses → resolve → close. Maker-checker on every step; locked after approval.
import { Router, type Request } from 'express'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { afterCommit, sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { assertMaster, masterValues, zMaster } from '../../lib/masters.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { providers } from '../../providers/index.js'
import { audit } from '../audit/service.js'
import { findCashSource } from '../cbr/lookup.js'
import { assertNotOwnRecord, emitWorkflow, isOwnRecord } from '../workflow/service.js'
import { chainGuard, chainSignoff, pendingBody } from '../access/chains.js'
import { applyCorrection, assertOwnSite, assertVisible, attachFile, franchiseName, frScope, fundingOf, hist, isFranchisee, maskTail, opsGuard, resolveSite, sendCsv } from '../opsintel/shared.js'
import { FailedTxnDispute, FTD_STATUSES, FTD_TXN_TYPES, type FtdDoc } from './model.js'

const DEFAULT_TXN_TYPE: string = FTD_TXN_TYPES[0]

export const ftdRouter = Router()
const M = 'Field Transaction Dispute' as const
const VIEW = opsGuard(M, ['View', 'View Own'])
const RAISE = opsGuard(M, ['Raise', 'Verify'])
const VERIFY = opsGuard(M, ['Verify'])
const PROCESS = opsGuard(M, ['Process'])
const APPROVE = opsGuard(M, ['Approve'])
const FOLLOW = opsGuard(M, ['Verify', 'Process'])
// RBAC phase 5: approval chain ops.field-dispute.case (legacy guards unchanged in legacy / shadow mode)
const CH = 'ops.field-dispute.case'
const HIDE = { _id: 0 } as const
const EDITABLE_STATES: FtdDoc['status'][] = ['Draft', 'Returned for Correction', 'Pending Verification']
const FIELDS = ['txnType', 'txnId', 'utr', 'txnDate', 'txnTime', 'customerName', 'customerMobile', 'accountNo', 'bankName', 'ifscCode', 'cardDetails', 'branch', 'rrn', 'amountPaise', 'remarks', 'recipient'] as const

// txnType: admin-editable master 'ftdTxnTypes'; omitted → 'Withdrawal - Card' (DEFAULT_TXN_TYPE)
const ftdBody = z.object({
  atmId: z.string().trim().min(1), txnType: zMaster('ftdTxnTypes').optional(), txnId: z.string().default(''), utr: z.string().default(''), txnDate: zIsoDate.or(z.literal('')).default(''),
  txnTime: z.string().default(''), customerName: z.string().default(''), customerMobile: z.string().default(''), accountNo: z.string().default(''), bankName: z.string().default(''), ifscCode: z.string().default(''),
  cardDetails: z.string().default(''), branch: z.string().default(''), rrn: z.string().default(''), amountPaise: z.number().int().min(0).default(0), slipFileId: z.string().optional(), remarks: z.string().default(''),
  recipient: z.object({ name: z.string().default(''), email: z.string().email().or(z.literal('')).default('') }).default({}),
})
type FtdBody = z.infer<typeof ftdBody>

function check(i: Pick<FtdDoc, 'txnDate' | 'rrn' | 'amountPaise' | 'customerName' | 'bankName' | 'remarks'>): string[] {
  const e: string[] = []
  if (!i.txnDate) e.push('Transaction date is required')
  else if (i.txnDate > new Date().toISOString().slice(0, 10)) e.push('Transaction date cannot be in the future')
  if (!/^\d{12}$/.test(i.rrn.trim())) e.push('RRN must be 12 digits')
  if (!(i.amountPaise > 0)) e.push('Amount must be greater than zero')
  if (!i.customerName.trim()) e.push('Customer name is required')
  if (!i.bankName.trim()) e.push('Bank is required')
  if (!i.remarks.trim()) e.push('Describe the failure')
  return e
}
const vars = (r: Pick<FtdDoc, 'siteId' | 'atmId' | 'franchiseName' | 'status'>) => ({ Site_ID: r.siteId, ATM_ID: r.atmId, Franchise_Name: r.franchiseName, Current_Status: r.status })
async function load(id: string, req?: Request) {
  const r = await FailedTxnDispute.findOne({ disputeId: id }, null, sess())
  if (req) assertVisible(req, r, 'Dispute')
  if (!r) throw notFound('Dispute')
  return r
}
const maker = (r: FtdDoc) => ({ createdBy: r.trail.createdBy, submittedBy: r.trail.submittedBy })
const save = async (r: InstanceType<typeof FailedTxnDispute>) => {
  r.markModified('trail')
  await r.save(sess())
}

// txn types / outcomes / response sources read the admin-editable masters (the consts are their seeds)
ftdRouter.get('/meta', VIEW, async (_req, res) =>
  res.json({ statuses: FTD_STATUSES, txnTypes: await masterValues('ftdTxnTypes'), outcomes: await masterValues('ftdOutcomes'), responseFrom: await masterValues('ftdResponseFrom') }),
)

const listQuery = paginationQuery.extend({ status: z.enum(FTD_STATUSES).optional(), atmId: z.string().toUpperCase().optional(), frId: z.string().optional(), funding: z.string().optional(), from: zIsoDate.optional(), to: zIsoDate.optional() })
const filterOf = (req: any) => {
  const q = req.valid.query
  const f: Record<string, unknown> = { ...pickFilters(q, ['status', 'atmId', 'frId', 'funding']), ...textFilter(q.q, ['disputeId', 'rrn', 'atmId', 'customerName', 'franchiseName']), ...frScope(req) }
  if (q.from || q.to) f.txnDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  return f
}
ftdRouter.get('/', VIEW, validate({ query: listQuery }), async (req, res) => {
  res.json(await paginate(FailedTxnDispute, filterOf(req), req.valid.query, { defaultSort: '-createdAt', projection: { ...HIDE, versions: 0 } }))
})
ftdRouter.get('/export.csv', opsGuard(M, ['View']), validate({ query: listQuery }), async (req, res) => {
  const rows = await FailedTxnDispute.find(filterOf(req), HIDE).sort('-createdAt').limit(20_000).lean()
  sendCsv(res, 'failed-txn-disputes', [
    { key: 'disputeId', label: 'Dispute ID' }, { key: 'raisedVia', label: 'Raised via' }, { key: 'atmId', label: 'ATM ID' }, { key: 'siteId', label: 'Site ID' }, { key: 'funding', label: 'Funding' }, { key: 'franchiseName', label: 'Franchise' },
    { key: 'txnType', label: 'Txn type' }, { key: 'txnDate', label: 'Txn date' }, { key: 'rrn', label: 'RRN' }, { key: 'amount', label: 'Amount (INR)' }, { key: 'bankName', label: 'Bank' }, { key: 'status', label: 'Status' }, { key: 'outcome', label: 'Outcome' },
  ], rows.map((r) => ({ ...r, amount: (r.amountPaise / 100).toFixed(2), outcome: r.resolution?.outcome })))
})

ftdRouter.post('/', RAISE, validate({ body: ftdBody.extend({ draft: z.boolean().default(false) }) }), async (req, res) => {
  const { draft, slipFileId, ...b } = req.valid.body
  const out = await withTransaction(async () => {
    const site = await resolveSite(b.atmId)
    assertOwnSite(req, site)
    const txnType = b.txnType === undefined ? DEFAULT_TXN_TYPE : (await assertMaster('ftdTxnTypes', b.txnType, { field: 'txnType' }))!
    const rec = { ...b, txnType, cardDetails: b.cardDetails ? maskTail(b.cardDetails) : '', rrn: b.rrn.trim() }
    const errs = draft ? [] : check(rec)
    if (errs.length) throw badRequest(errs[0]!, errs, 'INVALID_DISPUTE')
    if (!draft && (await FailedTxnDispute.exists({ rrn: rec.rrn, atmId: site.atmId, status: { $nin: ['Rejected', 'Closed'] } }).session(sess().session ?? null))) throw conflict(`An open dispute already exists for RRN ${rec.rrn} on ${site.atmId}`, 'DUPLICATE_DISPUTE')
    const actor = currentActor()
    const disputeId = await nextId(`FTD-${new Date().getFullYear()}`, 4)
    const slip = slipFileId ? { ...(await attachFile(slipFileId, { entity: 'FailedTxnDispute', ref: disputeId, frId: site.frId }, req)), kind: 'Txn slip', at: new Date(), by: actor.name } : undefined
    const cashSource = rec.txnDate ? await findCashSource(site.atmId, rec.txnDate) : null
    const [d] = await FailedTxnDispute.create(
      [{
        ...rec, disputeId, atmId: site.atmId, siteId: site.siteId, frId: site.frId, franchiseName: await franchiseName(site.frId), funding: fundingOf(site.siteType), machineType: site.machineType, slip,
        raisedVia: isFranchisee(req) ? 'Franchise Mobile' : 'CRM Web', status: draft ? 'Draft' : 'Pending Verification', cashSource,
        trail: { createdBy: actor.userId, createdByName: actor.name, ...(draft ? {} : { submittedBy: actor.userId }) }, emails: [], responses: [], version: 1, versions: [],
        history: [hist(draft ? 'Saved as draft' : 'Raised and submitted for CRM verification')],
      }],
      sess(),
    )
    await audit({ entity: 'FailedTxnDispute', ref: disputeId, action: draft ? 'Dispute draft saved' : 'Dispute raised', after: d!.toObject() })
    if (!draft) await emitWorkflow({ module: 'Reconciliation', event: 'Submit', refId: disputeId, frId: site.frId, vars: vars(d!), nextAction: { title: `Verify failed-transaction dispute ${disputeId} (${site.atmId}, RRN ${rec.rrn})`, ownerId: 'EMP-005', dueHours: 24, priority: 'High' } })
    return d!.toObject()
  })
  res.status(201).json(out)
})

ftdRouter.get('/:id', VIEW, async (req, res) => {
  const r = await FailedTxnDispute.findOne({ disputeId: String(req.params.id) }, HIDE).lean()
  assertVisible(req, r, 'Dispute')
  res.json(r)
})

/**
 * Edit while Draft / Returned / Pending Verification (reason mandatory). The franchise may only edit its own disputes.
 * ATM, machine type and the transaction slip may change only while the dispute is a Draft or Returned for Correction.
 * Every edit writes a structured field diff into the history.
 */
const RELINK_STATES: FtdDoc['status'][] = ['Draft', 'Returned for Correction']
ftdRouter.patch('/:id', RAISE, validate({ body: ftdBody.partial().omit({ atmId: true, slipFileId: true }).extend({ reason: z.string().trim().min(3), atmId: z.string().trim().min(1).max(20).optional(), machineType: z.string().trim().min(2).max(40).optional(), slipFileId: z.string().max(40).optional() }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id), req)
    if (!EDITABLE_STATES.includes(r.status)) throw conflict(`Record is ${r.status} — editing is locked (use a correction)`, 'LOCKED')
    if (isFranchisee(req) && !isOwnRecord(maker(r))) throw forbidden('Only the raiser can edit this dispute', 'NOT_OWNER')
    const { reason, atmId, machineType, slipFileId, ...patch } = req.valid.body
    const diff: { field: string; from: unknown; to: unknown }[] = []
    const relink = (atmId && atmId.toUpperCase() !== r.atmId) || (machineType && machineType !== r.machineType) || slipFileId
    if (relink && !RELINK_STATES.includes(r.status)) throw conflict('ATM, machine type and slip can change only while the dispute is a draft or returned for correction', 'LOCKED')
    if (atmId && atmId.toUpperCase() !== r.atmId) {
      const site = await resolveSite(atmId)
      assertOwnSite(req, site)
      const next = { atmId: site.atmId, siteId: site.siteId, frId: site.frId, franchiseName: await franchiseName(site.frId), funding: fundingOf(site.siteType), machineType: site.machineType }
      for (const [k, v] of Object.entries(next)) if ((r as any)[k] !== v) diff.push({ field: k, from: (r as any)[k], to: v })
      Object.assign(r, next)
    }
    if (machineType && machineType !== r.machineType) {
      diff.push({ field: 'machineType', from: r.machineType, to: machineType })
      r.machineType = machineType
    }
    if (slipFileId && slipFileId !== r.slip?.fileId) {
      const slip = { ...(await attachFile(slipFileId, { entity: 'FailedTxnDispute', ref: r.disputeId, frId: r.frId }, req)), kind: 'Txn slip', at: new Date(), by: currentActor().name }
      diff.push({ field: 'slip', from: r.slip?.fileId ?? null, to: slip.fileId })
      r.slip = slip as any
    }
    if (patch.cardDetails) patch.cardDetails = maskTail(patch.cardDetails)
    if (patch.txnType !== undefined) patch.txnType = await assertMaster('ftdTxnTypes', patch.txnType, { allowStored: r.txnType, field: 'txnType' })
    const keys = FIELDS.filter((k) => patch[k] !== undefined && JSON.stringify(patch[k]) !== JSON.stringify((r as any)[k]))
    for (const k of keys) diff.push({ field: k, from: (r as any)[k], to: patch[k] })
    if (!diff.length) throw badRequest('Nothing changed', undefined, 'NO_CHANGE')
    for (const k of keys) (r as any)[k] = patch[k]
    if (r.status !== 'Draft') {
      const errs = check(r)
      if (errs.length) throw badRequest(errs[0]!, errs, 'INVALID_DISPUTE')
    }
    if ((keys.includes('txnDate') || diff.some((d) => d.field === 'atmId')) && r.txnDate) r.cashSource = await findCashSource(r.atmId, r.txnDate)
    r.history.push(hist(`Edited ${diff.map((d) => d.field).join(', ')} — ${reason}`, diff))
    await save(r)
    await audit({ entity: 'FailedTxnDispute', ref: r.disputeId, action: 'Dispute edited', before: Object.fromEntries(diff.map((d) => [d.field, d.from])), after: Object.fromEntries(diff.map((d) => [d.field, d.to])), detail: reason })
    const { _id, ...view } = r.toObject()
    void _id
    return view
  })
  res.json(out)
})

ftdRouter.post('/:id/submit', RAISE, async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id), req)
    if (r.status !== 'Draft' && r.status !== 'Returned for Correction') throw conflict(`Cannot submit a ${r.status} dispute`, 'INVALID_STATE')
    const errs = check(r)
    if (errs.length) throw badRequest(errs[0]!, errs, 'INVALID_DISPUTE')
    r.status = 'Pending Verification'
    r.trail.submittedBy = currentActor().userId
    r.history.push(hist('Submitted for CRM verification'))
    await save(r)
    await audit({ entity: 'FailedTxnDispute', ref: r.disputeId, action: 'Dispute submitted' })
    await emitWorkflow({ module: 'Reconciliation', event: 'Submit', refId: r.disputeId, frId: r.frId, vars: vars(r), nextAction: { title: `Verify failed-transaction dispute ${r.disputeId}`, ownerId: 'EMP-005', dueHours: 24, priority: 'High' } })
    return r.toObject()
  })
  res.json(out)
})

ftdRouter.post('/:id/verify', chainGuard(CH, 'Verify', VERIFY), validate({ body: z.object({ note: z.string().max(500).default('') }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Pending Verification') throw conflict(`Cannot verify a ${r.status} dispute`, 'INVALID_STATE')
    assertNotOwnRecord(maker(r), 'this dispute')
    const errs = check(r)
    if (errs.length) throw badRequest(`Fix before verifying: ${errs[0]}`, errs, 'INVALID_DISPUTE')
    const a = currentActor()
    r.cashSource = await findCashSource(r.atmId, r.txnDate)
    r.status = 'Verified'
    Object.assign(r.trail, { verifiedBy: a.userId, verifiedByName: a.name })
    r.history.push(hist(`CRM verified${req.valid.body.note ? `: ${req.valid.body.note}` : ''} — sent to Operations for processing`))
    await save(r)
    await audit({ entity: 'FailedTxnDispute', ref: r.disputeId, action: 'Dispute verified' })
    await emitWorkflow({ module: 'Reconciliation', event: 'Verify', refId: r.disputeId, frId: r.frId, vars: vars(r), nextAction: { title: `Process dispute ${r.disputeId} (check ${r.cashSource ? `${r.cashSource.kind} ${r.cashSource.refId}` : 'EJ / source record'})`, ownerId: 'EMP-006', dueHours: 24 } })
    return r.toObject()
  })
  res.json(out)
})

ftdRouter.post('/:id/return', chainGuard(CH, ['Verify', 'Process', 'Approve'], opsGuard(M, ['Verify', 'Process', 'Approve'])), validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (!['Pending Verification', 'Verified', 'Processed'].includes(r.status)) throw conflict(`Cannot return a ${r.status} dispute`, 'INVALID_STATE')
    assertNotOwnRecord(maker(r), 'this dispute')
    r.status = 'Returned for Correction'
    Object.assign(r.trail, { returnedBy: currentActor().userId, returnReason: req.valid.body.reason })
    r.history.push(hist(`Returned for correction: ${req.valid.body.reason}`))
    await save(r)
    await audit({ entity: 'FailedTxnDispute', ref: r.disputeId, action: 'Dispute returned', detail: req.valid.body.reason })
    await emitWorkflow({ module: 'Reconciliation', event: 'Return', refId: r.disputeId, frId: r.frId, vars: vars(r) })
    return r.toObject()
  })
  res.json(out)
})

ftdRouter.post('/:id/process', chainGuard(CH, 'Process', PROCESS), validate({ body: z.object({ note: z.string().trim().min(3).max(1000) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Verified') throw conflict(`Only a verified dispute can be processed (status ${r.status})`, 'INVALID_STATE')
    assertNotOwnRecord({ ...maker(r), requestedBy: r.trail.verifiedBy }, 'this dispute')
    const a = currentActor()
    r.status = 'Processed'
    Object.assign(r.trail, { processedBy: a.userId, processedByName: a.name, processNote: req.valid.body.note })
    r.history.push(hist(`Processed by Operations: ${req.valid.body.note}`))
    await save(r)
    await audit({ entity: 'FailedTxnDispute', ref: r.disputeId, action: 'Dispute processed', detail: req.valid.body.note })
    await emitWorkflow({ module: 'Reconciliation', event: 'Submit', refId: r.disputeId, frId: r.frId, vars: vars(r), nextAction: { title: `Approve dispute ${r.disputeId}`, ownerId: 'EMP-002', dueHours: 24 } })
    return r.toObject()
  })
  res.json(out)
})

ftdRouter.post('/:id/approve', chainGuard(CH, 'Approve', APPROVE), async (req, res) => {
  const pre = await load(String(req.params.id))
  if (pre.status === 'Processed') {
    const t = pre.trail
    const so = await chainSignoff(req.auth, CH, 'Approve', { id: pre.disputeId, amountPaise: pre.amountPaise, actors: [t.createdBy, t.submittedBy, t.verifiedBy, t.processedBy], round: `${pre.status}|${new Date(pre.updatedAt).getTime()}` })
    if (!so.proceed) return void res.status(202).json(pendingBody(so))
  }
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Processed') throw conflict(`Only a processed dispute can be approved (status ${r.status})`, 'INVALID_STATE')
    const a = currentActor()
    if ([r.trail.createdBy, r.trail.submittedBy, r.trail.verifiedBy, r.trail.processedBy].includes(a.userId)) throw forbidden('Maker-checker: the maker / verifier / processor cannot approve this dispute.', 'MAKER_CHECKER')
    r.status = 'Approved'
    Object.assign(r.trail, { approvedBy: a.userId, approvedByName: a.name, approvedAt: new Date() })
    r.history.push(hist('Approved — record locked'))
    await save(r)
    await audit({ entity: 'FailedTxnDispute', ref: r.disputeId, action: 'Dispute approved' })
    await emitWorkflow({ module: 'Reconciliation', event: 'Approve', refId: r.disputeId, frId: r.frId, vars: vars(r), nextAction: { title: `Send dispute ${r.disputeId} to ${r.bankName || 'the bank'}`, ownerId: 'EMP-005', dueHours: 24 } })
    return r.toObject()
  })
  res.json(out)
})

ftdRouter.post('/:id/reject', chainGuard(CH, ['Verify', 'Approve'], opsGuard(M, ['Verify', 'Approve'])), validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (!['Pending Verification', 'Verified', 'Processed'].includes(r.status)) throw conflict(`Cannot reject a ${r.status} dispute`, 'INVALID_STATE')
    assertNotOwnRecord(maker(r), 'this dispute')
    r.status = 'Rejected'
    Object.assign(r.trail, { returnedBy: currentActor().userId, returnReason: req.valid.body.reason })
    r.history.push(hist(`Rejected: ${req.valid.body.reason}`))
    await save(r)
    await audit({ entity: 'FailedTxnDispute', ref: r.disputeId, action: 'Dispute rejected', detail: req.valid.body.reason })
    await emitWorkflow({ module: 'Reconciliation', event: 'Reject', refId: r.disputeId, frId: r.frId, vars: vars(r) })
    return r.toObject()
  })
  res.json(out)
})

/** Email the approved dispute to the bank / NPCI recipient (email provider; console in development). */
ftdRouter.post('/:id/send-to-bank', FOLLOW, validate({ body: z.object({ recipient: z.object({ name: z.string().min(2), email: z.string().email() }).optional() }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Approved') throw conflict(`Only an approved dispute can be sent to the bank (status ${r.status})`, 'INVALID_STATE')
    const recipient = req.valid.body.recipient ?? r.recipient
    if (!recipient?.email) throw badRequest('Recipient email is required', undefined, 'RECIPIENT_REQUIRED')
    const a = currentActor()
    const subject = `Failed transaction dispute ${r.disputeId} — ATM ${r.atmId}, RRN ${r.rrn}`
    const text = [`Dear ${recipient.name || 'Sir / Madam'},`, '', `Please process the failed transaction below:`, `Dispute ID: ${r.disputeId}`, `ATM ID: ${r.atmId}`, `Transaction: ${r.txnType} on ${r.txnDate} ${r.txnTime}`, `RRN: ${r.rrn}`, `Amount: ₹${(r.amountPaise / 100).toFixed(2)}`, `Customer: ${r.customerName}`, `Bank: ${r.bankName}`, `Remarks: ${r.remarks}`, '', 'Dexter India — Operations'].join('\n')
    r.recipient = recipient
    r.status = 'Sent to Bank'
    Object.assign(r.trail, { sentBy: a.userId, sentAt: new Date() })
    r.history.push(hist(`Sent to ${recipient.name} <${recipient.email}>`))
    await save(r)
    await audit({ entity: 'FailedTxnDispute', ref: r.disputeId, action: 'Dispute sent to bank', detail: recipient.email })
    await emitWorkflow({ module: 'Reconciliation', event: 'Pending', refId: r.disputeId, frId: r.frId, vars: vars(r), nextAction: { title: `Follow up bank response for ${r.disputeId}`, ownerId: 'EMP-005', dueHours: 72 } })
    const id = r.disputeId
    await afterCommit(async () => {
      const sent = await providers.email.send({ to: [recipient.email], subject, text })
      await FailedTxnDispute.updateOne({ disputeId: id }, { $push: { emails: { at: new Date(), to: [recipient.email], subject, providerId: sent.providerId, ok: sent.ok } } })
    })
    return r.toObject()
  })
  res.json(out)
})

ftdRouter.post('/:id/responses', FOLLOW, validate({ body: z.object({ from: zMaster('ftdResponseFrom', 60), text: z.string().trim().min(2).max(2000), fileId: z.string().optional() }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Sent to Bank') throw conflict('Responses are recorded after the dispute was sent to the bank', 'INVALID_STATE')
    req.valid.body.from = (await assertMaster('ftdResponseFrom', req.valid.body.from, { field: 'from' }))!
    const a = currentActor()
    const attachment = req.valid.body.fileId ? { ...(await attachFile(req.valid.body.fileId, { entity: 'FailedTxnDispute', ref: r.disputeId, frId: r.frId })), kind: 'Response', at: new Date(), by: a.name } : undefined
    r.responses.push({ id: `RSP-${r.responses.length + 1}`, at: new Date(), by: a.name, from: req.valid.body.from, text: req.valid.body.text, attachment })
    r.history.push(hist(`${req.valid.body.from} response recorded`))
    await save(r)
    await audit({ entity: 'FailedTxnDispute', ref: r.disputeId, action: 'Dispute response recorded', detail: req.valid.body.from })
    return r.toObject()
  })
  res.json(out)
})

ftdRouter.post('/:id/resolve', FOLLOW, validate({ body: z.object({ outcome: zMaster('ftdOutcomes', 200), note: z.string().max(1000).default('') }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Sent to Bank') throw conflict('Only a dispute sent to the bank can be resolved', 'INVALID_STATE')
    req.valid.body.outcome = (await assertMaster('ftdOutcomes', req.valid.body.outcome, { field: 'outcome' }))!
    r.status = 'Resolved'
    r.resolution = { ...req.valid.body, at: new Date(), by: currentActor().name }
    r.history.push(hist(`Resolved: ${req.valid.body.outcome}${req.valid.body.note ? ` — ${req.valid.body.note}` : ''}`))
    await save(r)
    await audit({ entity: 'FailedTxnDispute', ref: r.disputeId, action: 'Dispute resolved', detail: req.valid.body.outcome })
    return r.toObject()
  })
  res.json(out)
})

ftdRouter.post('/:id/close', opsGuard(M, ['Verify', 'Approve']), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Resolved' && r.status !== 'Rejected') throw conflict('Resolve the dispute before closing it', 'INVALID_STATE')
    r.status = 'Closed'
    r.history.push(hist('Closed'))
    await save(r)
    await audit({ entity: 'FailedTxnDispute', ref: r.disputeId, action: 'Dispute closed' })
    await emitWorkflow({ module: 'Reconciliation', event: 'Close', refId: r.disputeId, frId: r.frId, vars: vars(r) })
    return r.toObject()
  })
  res.json(out)
})

/** Controlled correction after approval (Admin): reason + version history; the workflow state is unchanged. */
ftdRouter.post('/:id/correction', APPROVE, validate({ body: z.object({ reason: z.string().trim().min(5), patch: ftdBody.pick({ remarks: true, recipient: true, bankName: true, ifscCode: true, branch: true, customerMobile: true, txnTime: true }).partial() }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (EDITABLE_STATES.includes(r.status)) throw conflict('The record is still editable — use PATCH', 'NOT_LOCKED')
    const keys = applyCorrection(r, ['remarks', 'recipient', 'bankName', 'ifscCode', 'branch', 'customerMobile', 'txnTime'], req.valid.body.patch, req.valid.body.reason)
    await save(r)
    await audit({ entity: 'FailedTxnDispute', ref: r.disputeId, action: `Dispute corrected (v${r.version})`, detail: `${keys.join(', ')}: ${req.valid.body.reason}` })
    return r.toObject()
  })
  res.json(out)
})

export type { FtdBody }
