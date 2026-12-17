// ALF workflow — server port of frontend pages/operations/alf/alfData.ts.
import type { FilterQuery } from 'mongoose'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { assertMaster } from '../../lib/masters.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { HOUR } from '../../lib/misc.js'
import { paginate, textFilter, type PaginationQuery } from '../../lib/pagination.js'
import { audit } from '../audit/service.js'
import { CashLoadingRecord } from '../cashloading/model.js'
import { checkSiteFor, todayIst } from '../cbr/shared.js'
import { assertIndependentApprover, assertNotOwnRecord, emitWorkflow, getConfig } from '../workflow/service.js'
import { ALF_STATUSES, AlfRecord, outstandingOf, overdueDays, recoveredOf, type AlfDoc, type AlfStatus } from './model.js'

const inr = (p: number) => `₹${(p / 100).toLocaleString('en-IN')}`
const vars = (r: Pick<AlfDoc, 'alfId' | 'siteId' | 'atmId' | 'franchiseName' | 'status'>, pending: string) => ({ Record_ID: r.alfId, Site_ID: r.siteId, ATM_ID: r.atmId, Franchise_Name: r.franchiseName, Current_Status: r.status, Pending_Action: pending })
const log = (r: { statusLog: AlfDoc['statusLog'] }, status: AlfStatus, note?: string, by = currentActor().name) => r.statusLog.push({ at: new Date(), by, status, note })

async function load(id: string, franchiseId?: string) {
  const r = await AlfRecord.findOne({ alfId: id, ...(franchiseId ? { frId: franchiseId } : {}) }, null, sess())
  if (!r) throw notFound('ALF request')
  return r
}

/** ALF is linked to the Self Funding Cash Loading Master — Self Funding sites only. */
async function alfSite(atmId: string, franchiseId?: string) {
  try {
    const { snap } = await checkSiteFor('Cash Loading', atmId, 'ALF (linked to Cash Loading)')
    if (franchiseId && snap.frId !== franchiseId) throw forbidden('This ATM belongs to another franchise.', 'NOT_OWN_FRANCHISE')
    return snap
  } catch (e: any) {
    if (e?.code === 'FUNDING_MISMATCH') e.message = `${e.message} ALF is linked to the Self Funding Cash Loading Register.`
    throw e
  }
}

export type AlfInput = { atmId: string; requestDate: string; requestedAmountPaise: number; purpose: string; remarks?: string }

async function doSubmit(r: InstanceType<typeof AlfRecord>) {
  const actor = currentActor()
  r.status = 'Submitted'
  Object.assign(r.trail, { submittedBy: actor.userId, submittedByName: actor.name, submittedAt: new Date() })
  log(r, 'Submitted')
  const ev = await emitWorkflow({ module: 'ALF', event: 'Submit', refId: r.alfId, frId: r.frId, vars: vars(r, 'CRM / Operations verification'), nextAction: { title: `Verify ALF ${r.alfId} – ${r.atmId}`, dueHours: 24, priority: 'High' } })
  if (ev.task) r.taskRefs.push(ev.task.taskId)
}

/** Request (Draft, optionally submitted at once). */
export async function createAlf(input: AlfInput, opts: { submit?: boolean; franchiseId?: string; channel: AlfDoc['channel']; onBehalfReason?: string }) {
  return withTransaction(async () => {
    const actor = currentActor()
    const onBehalf = opts.channel === 'Web – Authorized Entry'
    if (onBehalf && !opts.onBehalfReason?.trim()) throw badRequest('Staff raising an ALF for a franchise must give the reason for raising on behalf.', { onBehalfReason: 'Required' }, 'ON_BEHALF_REASON_REQUIRED')
    input.purpose = (await assertMaster('alfPurposes', input.purpose, { field: 'purpose' }))!
    const snap = await alfSite(input.atmId, opts.franchiseId)
    const alfId = await nextId(`ALF-${input.requestDate.slice(0, 4)}`, 4, 100)
    const r = new AlfRecord({
      ...snap, alfId, requestDate: input.requestDate, requestedAmountPaise: input.requestedAmountPaise, purpose: input.purpose, remarks: input.remarks ?? '',
      clRefs: [], recoveries: [], status: 'Draft', channel: opts.channel, trail: { createdBy: actor.userId, createdByName: actor.name, createdAt: new Date() },
      ...(onBehalf ? { onBehalfReason: opts.onBehalfReason!.trim(), onBehalfBy: actor.userId, onBehalfByName: actor.name } : {}),
      statusLog: [{ at: new Date(), by: actor.name, status: 'Draft', note: onBehalf ? `Raised on behalf of ${snap.frId}: ${opts.onBehalfReason!.trim()}` : undefined }], taskRefs: [],
    })
    if (opts.submit) await doSubmit(r)
    await r.save(sess())
    await audit({ entity: 'ALF', ref: alfId, action: `${opts.submit ? 'ALF requested & submitted' : 'ALF draft created'}${onBehalf ? ' (on behalf of franchise)' : ''}`, detail: onBehalf ? opts.onBehalfReason!.trim() : undefined, after: r.toObject() })
    return r.toObject()
  })
}

/** Staff may only edit / submit drafts that staff raised on behalf (never a franchise's own draft). */
function assertStaffDraft(r: InstanceType<typeof AlfRecord>, opts: { staff?: boolean }) {
  if (opts.staff && r.channel !== 'Web – Authorized Entry') throw forbidden('This draft was raised by the franchise — only the franchise can edit or submit it.', 'NOT_ON_BEHALF')
}

export async function updateAlf(id: string, input: Partial<AlfInput>, opts: { franchiseId?: string; staff?: boolean } = {}) {
  return withTransaction(async () => {
    const r = await load(id, opts.franchiseId)
    assertStaffDraft(r, opts)
    if (r.status !== 'Draft') throw conflict(`${id} is ${r.status} and cannot be edited.`, 'NOT_EDITABLE')
    const before = r.toObject()
    if (input.purpose !== undefined) input.purpose = (await assertMaster('alfPurposes', input.purpose, { allowStored: r.purpose, field: 'purpose' }))!
    if (input.atmId && input.atmId.toUpperCase() !== r.atmId) Object.assign(r, await alfSite(input.atmId, opts.franchiseId ?? (opts.staff ? r.frId : undefined)))
    for (const k of ['requestDate', 'requestedAmountPaise', 'purpose', 'remarks'] as const) if (input[k] !== undefined) (r as any)[k] = input[k]
    await r.save(sess())
    await audit({ entity: 'ALF', ref: id, action: 'ALF draft updated', before, after: r.toObject() })
    return r.toObject()
  })
}

export async function submitAlf(id: string, opts: { franchiseId?: string; staff?: boolean } = {}) {
  return withTransaction(async () => {
    const r = await load(id, opts.franchiseId)
    assertStaffDraft(r, opts)
    if (r.status !== 'Draft') throw conflict(`${id} is already ${r.status}.`, 'INVALID_STATE')
    await doSubmit(r)
    await r.save(sess())
    await audit({ entity: 'ALF', ref: id, action: 'ALF submitted', before: { status: 'Draft' }, after: { status: r.status } })
    return r.toObject()
  })
}

/** CRM / Operations verification (maker-checker). */
export async function verifyAlf(id: string, remark?: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id)
    if (r.status !== 'Submitted') throw conflict(`Only Submitted requests can be verified (now ${r.status}).`, 'INVALID_STATE')
    assertNotOwnRecord(r.trail, 'this ALF request')
    r.status = 'Verified'
    Object.assign(r.trail, { verifiedBy: actor.userId, verifiedByName: actor.name, verifiedAt: new Date() })
    log(r, 'Verified', remark)
    await r.save(sess())
    await audit({ entity: 'ALF', ref: id, action: 'ALF verified', detail: remark, before: { status: 'Submitted' }, after: { status: 'Verified' } })
    return r.toObject()
  })
}

/** "Submit for Email" — fires the ALF_VERIFY template (disbursement email) and creates the Admin task. Once only. */
export async function submitAlfForEmail(id: string) {
  return withTransaction(async () => {
    const r = await load(id)
    if (r.status !== 'Verified') throw conflict('Verify the request before submitting it for email.', 'INVALID_STATE')
    if (r.emailSubmittedAt) throw conflict(`Already submitted for email on ${r.emailSubmittedAt.toISOString()}.`, 'ALREADY_EMAILED')
    const cfg = await getConfig()
    const ev = await emitWorkflow({ module: 'ALF', event: 'Verify', refId: id, frId: r.frId, vars: vars(r, 'Approve & record fund disbursement'), nextAction: { title: `Approve & disburse ALF ${id} – ${r.atmId}`, ownerId: cfg.approverEmployeeId, dueHours: 24, priority: 'High' } })
    r.emailSubmittedAt = new Date()
    r.emailRef = ev.emailId
    if (ev.task) r.taskRefs.push(ev.task.taskId)
    log(r, 'Verified', `Submitted for email${ev.emailId ? ` (${ev.emailId})` : ''}`)
    await r.save(sess())
    await audit({ entity: 'ALF', ref: id, action: 'ALF submitted for email', detail: ev.emailId })
    return r.toObject()
  })
}

export type Disbursement = { approvedAmountPaise: number; disbursementDate: string; disbursementRef?: string; expectedRecoveryDate: string }
/** Admin approval + fund disbursement record. */
export async function approveDisburse(id: string, d: Disbursement) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id)
    if (r.status !== 'Verified' || !r.emailSubmittedAt) throw conflict('Only verified requests that were submitted for email can be approved.', 'INVALID_STATE')
    assertIndependentApprover(r.trail, 'this ALF request')
    if (d.approvedAmountPaise > r.requestedAmountPaise) throw badRequest('Approved amount cannot exceed the requested amount.', undefined, 'AMOUNT_EXCEEDS_REQUEST')
    if (d.expectedRecoveryDate < d.disbursementDate) throw badRequest('Expected recovery date cannot be before the disbursement date.', undefined, 'INVALID_DATES')
    Object.assign(r, { ...d, status: 'Approved' })
    Object.assign(r.trail, { approvedBy: actor.userId, approvedByName: actor.name, approvedAt: new Date() })
    log(r, 'Approved', `Disbursed ${inr(d.approvedAmountPaise)} on ${d.disbursementDate}${d.disbursementRef ? ` · ${d.disbursementRef}` : ''}`)
    const hours = Math.max(24, Math.round((Date.parse(`${d.expectedRecoveryDate}T18:00:00+05:30`) - Date.now()) / HOUR))
    const ev = await emitWorkflow({ module: 'ALF', event: 'Approve', refId: id, frId: r.frId, vars: vars(r, 'Track recovery / adjustment'), nextAction: { title: `Recover / adjust ALF ${id} by ${d.expectedRecoveryDate}`, dueHours: hours } })
    if (ev.task) r.taskRefs.push(ev.task.taskId)
    await r.save(sess())
    await audit({ entity: 'ALF', ref: id, action: 'ALF approved & disbursed', before: { status: 'Verified' }, after: { status: 'Approved', ...d } })
    return r.toObject()
  })
}

export async function rejectAlf(id: string, reason: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id)
    if (r.status !== 'Submitted' && r.status !== 'Verified') throw conflict(`Cannot reject a ${r.status} request.`, 'INVALID_STATE')
    assertNotOwnRecord(r.trail, 'this ALF request')
    const prev = r.status
    Object.assign(r, { status: 'Rejected', rejectReason: reason })
    Object.assign(r.trail, { returnedBy: actor.userId, returnReason: reason })
    log(r, 'Rejected', reason)
    await emitWorkflow({ module: 'ALF', event: 'Reject', refId: id, frId: r.frId, vars: vars(r, '—') })
    await r.save(sess())
    await audit({ entity: 'ALF', ref: id, action: 'ALF rejected', detail: reason, before: { status: prev }, after: { status: 'Rejected' } })
    return r.toObject()
  })
}

/** Map Cash Loading Master record(s) of the same ATM to this ALF (§4 integration). */
export async function mapCashLoading(id: string, clIds: string[]) {
  return withTransaction(async () => {
    const r = await load(id)
    if (r.status !== 'Approved' && r.status !== 'Recovered') throw conflict('Cash Loading mapping is available after disbursement.', 'INVALID_STATE')
    const recs = await CashLoadingRecord.find({ recordId: { $in: clIds } }, { recordId: 1, atmId: 1, status: 1 }, sess()).lean()
    for (const c of clIds) {
      const hit = recs.find((x) => x.recordId === c)
      if (!hit || hit.atmId !== r.atmId) throw badRequest(`${c} is not a Cash Loading record of ATM ${r.atmId}.`, undefined, 'CL_MISMATCH')
      if (hit.status === 'Rejected' || hit.status === 'Draft') throw badRequest(`${c} is ${hit.status} and cannot be mapped.`, undefined, 'CL_NOT_LIVE')
    }
    const before = [...r.clRefs]
    r.clRefs = [...new Set(clIds)]
    log(r, r.status, `Cash Loading mapping: ${clIds.join(', ') || 'none'}`)
    await r.save(sess())
    await audit({ entity: 'ALF', ref: id, action: 'Cash Loading mapping', before: { clRefs: before }, after: { clRefs: r.clRefs } })
    return r.toObject()
  })
}

/** Recovery / adjustment entry; when outstanding reaches 0 the request becomes Recovered (+ close task). */
export async function addRecovery(id: string, x: { date: string; amountPaise: number; mode: 'Recovery' | 'Adjustment'; clRef?: string; remarks: string }) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id)
    if (r.status !== 'Approved') throw conflict('Recovery can only be recorded on an approved (disbursed) ALF.', 'INVALID_STATE')
    assertNotOwnRecord(r.trail, 'this ALF request')
    const outstanding = outstandingOf(r)
    if (x.amountPaise > outstanding) throw badRequest(`Amount exceeds the outstanding ${inr(outstanding)}.`, { outstandingPaise: outstanding }, 'EXCEEDS_OUTSTANDING')
    if (r.disbursementDate && x.date < r.disbursementDate) throw badRequest('Recovery date cannot be before the disbursement date.', undefined, 'INVALID_DATES')
    if (x.clRef && !r.clRefs.includes(x.clRef)) {
      const cl = await CashLoadingRecord.findOne({ recordId: x.clRef }, { atmId: 1 }, sess()).lean()
      if (!cl || cl.atmId !== r.atmId) throw badRequest(`${x.clRef} is not a Cash Loading record of ATM ${r.atmId}.`, undefined, 'CL_MISMATCH')
    }
    r.recoveries.push({ recoveryId: await nextId('REC', 6), ...x, by: actor.userId, byName: actor.name, at: new Date() })
    log(r, r.status, `${x.mode} ${inr(x.amountPaise)} on ${x.date}${x.clRef ? ` (${x.clRef})` : ''}`)
    if (outstandingOf(r) === 0) {
      r.status = 'Recovered'
      r.actualRecoveryDate = x.date
      log(r, 'Recovered', 'Outstanding fully recovered / adjusted', 'System')
      const cfg = await getConfig()
      const ev = await emitWorkflow({ module: 'ALF', event: 'Close', refId: id, frId: r.frId, vars: vars(r, 'Close ALF'), nextAction: { title: `Close ALF ${id} (fully recovered)`, ownerId: cfg.approverEmployeeId, dueHours: 48 } })
      if (ev.task) r.taskRefs.push(ev.task.taskId)
    }
    await r.save(sess())
    await audit({ entity: 'ALF', ref: id, action: `ALF ${x.mode.toLowerCase()} recorded`, detail: `${inr(x.amountPaise)} · outstanding ${inr(outstandingOf(r))}` })
    return r.toObject()
  })
}

export async function closeAlf(id: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id)
    if (r.status !== 'Recovered') throw conflict('Only fully recovered requests can be closed.', 'INVALID_STATE')
    Object.assign(r, { status: 'Closed', closedBy: actor.userId, closedAt: new Date() })
    log(r, 'Closed')
    await emitWorkflow({ module: 'ALF', event: 'Close', refId: id, frId: r.frId, vars: vars(r, '—') })
    await r.save(sess())
    await audit({ entity: 'ALF', ref: id, action: 'ALF closed', before: { status: 'Recovered' }, after: { status: 'Closed' } })
    return r.toObject()
  })
}

// ── queries ──
export type AlfListQuery = PaginationQuery & { status?: AlfStatus; frId?: string; atmId?: string; from?: string; to?: string }
const enrich = (r: AlfDoc, today = todayIst()) => ({ ...r, recoveredPaise: recoveredOf(r), outstandingPaise: outstandingOf(r), overdueDays: overdueDays(r, today) })

function filterOf(q: Partial<AlfListQuery>, scope: Record<string, unknown>): FilterQuery<AlfDoc> {
  const f: FilterQuery<AlfDoc> = { ...scope, ...textFilter(q.q, ['alfId', 'atmId', 'siteId', 'franchiseName']) }
  if (q.status) f.status = q.status
  if (q.frId && !scope.frId) f.frId = q.frId
  if (q.atmId) f.atmId = q.atmId.toUpperCase()
  if (q.from || q.to) f.requestDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  return f
}
export async function listAlf(q: AlfListQuery, scope: Record<string, unknown>) {
  const p = await paginate(AlfRecord, filterOf(q, scope), q, { defaultSort: '-requestDate' })
  return { ...p, items: p.items.map((r) => enrich(r)) }
}
export async function getAlf(id: string, scope: Record<string, unknown>) {
  const r = await AlfRecord.findOne({ alfId: id, ...scope }).lean()
  if (!r) throw notFound('ALF request')
  return enrich(r)
}

/** Register KPIs (AlfRegister.tsx) + outstanding by franchise. */
export async function alfKpis(q: Partial<AlfListQuery>, scope: Record<string, unknown>) {
  const list = await AlfRecord.find(filterOf({ ...q, status: undefined }, scope)).lean()
  const today = todayIst()
  const byStatus = Object.fromEntries(ALF_STATUSES.map((s) => [s, 0])) as Record<AlfStatus, number>
  for (const r of list) byStatus[r.status]++
  const disbursed = list.filter((r) => ['Approved', 'Recovered', 'Closed'].includes(r.status))
  return {
    total: list.length,
    byStatus,
    requested: list.filter((r) => r.status === 'Submitted' || r.status === 'Verified').length,
    disbursedPaise: disbursed.reduce((s, r) => s + (r.approvedAmountPaise ?? 0), 0),
    recoveredPaise: list.reduce((s, r) => s + recoveredOf(r), 0),
    outstandingPaise: list.reduce((s, r) => s + (r.status === 'Approved' ? outstandingOf(r) : 0), 0),
    overdue: list.filter((r) => overdueDays(r, today) > 0).length,
  }
}
export async function alfOutstanding(q: Partial<AlfListQuery>, scope: Record<string, unknown>) {
  const today = todayIst()
  const rows = (await AlfRecord.find({ ...filterOf({ ...q, status: undefined }, scope), status: 'Approved' }).sort('expectedRecoveryDate').lean()).filter((r) => outstandingOf(r) > 0).map((r) => enrich(r, today))
  const byFranchise: Record<string, { frId: string; franchiseName: string; count: number; outstandingPaise: number; overdue: number }> = {}
  for (const r of rows) {
    const x = (byFranchise[r.frId] ??= { frId: r.frId, franchiseName: r.franchiseName, count: 0, outstandingPaise: 0, overdue: 0 })
    x.count++
    x.outstandingPaise += r.outstandingPaise
    if (r.overdueDays > 0) x.overdue++
  }
  return { items: rows, byFranchise: Object.values(byFranchise).sort((a, b) => b.outstandingPaise - a.outstandingPaise), totalOutstandingPaise: rows.reduce((s, r) => s + r.outstandingPaise, 0) }
}
