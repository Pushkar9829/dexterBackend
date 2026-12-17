// Site Closure & FNF Settlement — service (client spec 14.11.2026). See model.ts for the flow.
import type { HydratedDocument } from 'mongoose'
import { nextId } from '../../db/counter.js'
import { assertMaster, masterOptions, masterValues } from '../../lib/masters.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { escapeRegex } from '../../lib/pagination.js'
import { AlfRecord, outstandingOf } from '../alf/model.js'
import { AuditLog } from '../audit/model.js'
import { audit } from '../audit/service.js'
import { addressSnapshot, DakAddress, OutwardDak } from '../courier/model.js'
import { createOutwardDak } from '../courier/routes.js'
import { financeModel } from '../finance/engine.js'
import { Franchise } from '../franchises/model.js'
import { LegalCheque, type ChequeDoc } from '../legal/model.js'
import { attachFile, resolveSite } from '../opsintel/shared.js'
import { lifecycleStatusOf } from '../sites/lifecycle.js'
import { Site } from '../sites/model.js'
import {
  ACTIVE_STATUSES, CHECKLIST_ITEMS, chequesDone, CLOSURE_STATUSES, FNF_PAYMENT_MODES, latestReturns, MANUAL_CHECKS, refreshDerived, RETURN_STATUSES, SiteClosure, UTR_MODES,
  type ChecklistKey, type ChequeReturn, type FnfCalc, type FnfLine, type FnfPayment, type SiteClosureDoc,
} from './model.js'
import { setChequeReturnState } from './sync.js'

const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)
const rupees = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`

// Masters worked example (docs/masters-design.md): closure reasons come from the 'closureReasons' master
// (System Configuration › Masters); CLOSURE_REASONS is only its seed. 'Other' is a reserved (locked) value.
export const closureMeta = async () => ({
  statuses: CLOSURE_STATUSES, reasons: await masterValues('closureReasons'),
  reasonOptions: (await masterOptions('closureReasons')).filter((o) => o.active).map((o) => ({ value: o.value, label: o.label })), checklist: CHECKLIST_ITEMS, returnStatuses: RETURN_STATUSES,
  outstandingHeads: await masterValues('fnfOutstandingHeads'), deductionHeads: await masterValues('fnfDeductionHeads'), paymentModes: FNF_PAYMENT_MODES, utrModes: UTR_MODES,
})

async function load(closureId: string) {
  const c = await SiteClosure.findOne({ closureId }, null, sess())
  if (!c) throw notFound('Site closure')
  return c
}
const assertOpen = (c: SiteClosureDoc, what: string) => {
  if (c.status === 'Closed' || c.status === 'Cancelled') throw conflict(`Closure ${c.closureId} is ${c.status} — ${what} is not allowed`, 'INVALID_STATE')
}
const assertNotAwaitingApproval = (c: SiteClosureDoc, what: string) => {
  if (c.approval?.status === 'Pending') throw conflict(`Closure ${c.closureId} is waiting for Final Approval — ${what} is locked until it is decided`, 'APPROVAL_PENDING')
}
function log(c: SiteClosureDoc, action: string, note?: string) {
  c.timeline.push({ at: new Date(), by: currentActor().name, action, note })
}

// ══════════════════════════════ Tab 1: Under Closure Site Status ══════════════════════════════

/** ATM / Site ID search → site + franchise details, current lifecycle, cheques on record, SD, any closure. */
export async function sitePreview(ref: string) {
  const s = await resolveSite(ref)
  const site = await Site.findOne({ siteId: s.siteId }).lean()
  const fr = await Franchise.findOne({ frId: s.frId }, { frId: 1, name: 1, owner: 1, contactMobile: 1, contactEmail: 1, registeredAddress: 1, city: 1, state: 1, pin: 1 }).lean()
  const lifecycle = (await lifecycleStatusOf([site!])).get(s.siteId)
  const cheques = await LegalCheque.find({ siteId: s.siteId, deleted: false }, { chequeEntries: 1 }).lean()
  const closure = await SiteClosure.findOne({ siteId: s.siteId, status: { $ne: 'Cancelled' } }, { closureId: 1, status: 1 }).sort('-createdAt').lean()
  return {
    site: { siteId: s.siteId, atmId: s.atmId, frId: s.frId, location: s.location, address: s.address, state: s.state, district: s.district, siteType: s.siteType, machineType: s.machineType, operational: s.operational, lifecycle },
    franchise: fr ? { frId: fr.frId, name: fr.name, owner: fr.owner, mobile: fr.contactMobile, email: fr.contactEmail, address: fr.registeredAddress, city: fr.city, state: fr.state, pin: fr.pin } : null,
    chequesOnRecord: cheques.reduce((a, r) => a + r.chequeEntries.length, 0),
    sd: await sdOf(s.siteId),
    closure,
  }
}

export async function initiateClosure(b: { ref: string; reason: string; reasonDetail?: string; closureDate: string; remarks?: string }) {
  return withTransaction(async () => {
    const s = await resolveSite(b.ref)
    b.reason = (await assertMaster('closureReasons', b.reason, { field: 'reason' }))!
    if (b.reason === 'Other' && !b.reasonDetail?.trim()) throw badRequest('Describe the closure reason when it is "Other"', { fields: ['reasonDetail'] }, 'REASON_REQUIRED')
    if (await SiteClosure.exists({ siteId: s.siteId, status: { $in: [...ACTIVE_STATUSES, 'Closed'] } }).session(sess().session ?? null))
      throw conflict(`Site ${s.siteId} already has a closure in progress or is closed`, 'CLOSURE_EXISTS', { siteId: s.siteId })
    const site = await Site.findOne({ siteId: s.siteId }, null, sess())
    const prior = (await lifecycleStatusOf([site!.toObject()])).get(s.siteId)
    const a = currentActor()
    const closureId = await nextId('CLS', 4)
    const [c] = await SiteClosure.create(
      [{
        closureId, siteId: s.siteId, atmId: s.atmId, frId: s.frId, franchiseName: (await Franchise.findOne({ frId: s.frId }, { name: 1 }, sess()).lean())?.name ?? s.frId,
        location: s.location, state: s.state, district: s.district, siteType: s.siteType, priorLifecycle: prior,
        reason: b.reason, reasonDetail: b.reasonDetail ?? '', closureDate: b.closureDate, remarks: b.remarks ?? '', status: 'Under Closure',
        checklist: CHECKLIST_ITEMS.map((i) => ({ key: i.key, label: i.label, auto: i.auto, done: false })), chequeReturns: [],
        timeline: [{ at: new Date(), by: a.name, action: 'Closure initiated', note: `${b.reason}${b.reasonDetail ? ` — ${b.reasonDetail}` : ''} · closure date ${b.closureDate}` }],
        createdBy: a.userId, createdByName: a.name,
      }],
      sess(),
    )
    // Site Master: Under Closure while the closure runs (lifecycle shows it; Closed only after Final Approval)
    site!.closure = { status: 'Under Closure', closureId, closureDate: b.closureDate, at: new Date(), by: a.name }
    await site!.save(sess())
    await audit({ entity: 'SiteClosure', ref: closureId, action: 'Site closure initiated', after: c!.toObject() })
    await audit({ entity: 'Site', ref: s.siteId, action: 'Site Under Closure', detail: closureId, after: { closure: site!.closure } })
    return c!.toObject()
  })
}

export async function updateClosure(closureId: string, patch: { reason?: string; reasonDetail?: string; closureDate?: string; remarks?: string }) {
  return withTransaction(async () => {
    const c = await load(closureId)
    assertOpen(c, 'editing')
    assertNotAwaitingApproval(c, 'editing')
    const before = { reason: c.reason, reasonDetail: c.reasonDetail, closureDate: c.closureDate, remarks: c.remarks }
    // an unchanged stored reason stays valid even if the admin deactivated it since
    if (patch.reason !== undefined) patch.reason = await assertMaster('closureReasons', patch.reason, { allowStored: c.reason, field: 'reason' })
    Object.assign(c, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)))
    if (c.reason === 'Other' && !c.reasonDetail?.trim()) throw badRequest('Describe the closure reason when it is "Other"', { fields: ['reasonDetail'] }, 'REASON_REQUIRED')
    log(c, 'Closure details updated', Object.keys(patch).join(', '))
    await c.save(sess())
    if (patch.closureDate) await Site.updateOne({ siteId: c.siteId }, { $set: { 'closure.closureDate': patch.closureDate } }, sess())
    await audit({ entity: 'SiteClosure', ref: closureId, action: 'Closure details updated', before, after: { reason: c.reason, reasonDetail: c.reasonDetail, closureDate: c.closureDate, remarks: c.remarks } })
    return c.toObject()
  })
}

/** Tick / untick a manual formality (cheques returned and SD settled are ticked by the system). */
export async function setChecklist(closureId: string, key: ChecklistKey, done: boolean, remark?: string) {
  return withTransaction(async () => {
    const c = await load(closureId)
    assertOpen(c, 'changing the checklist')
    assertNotAwaitingApproval(c, 'changing the checklist')
    if (!MANUAL_CHECKS.includes(key)) throw badRequest('This formality is updated automatically by the system', { key }, 'AUTO_CHECK')
    const it = c.checklist.find((x) => x.key === key)!
    const before = { done: it.done, remark: it.remark }
    it.done = done
    it.at = new Date()
    it.by = currentActor().name
    it.remark = remark
    c.markModified('checklist')
    log(c, `${it.label}: ${done ? 'done' : 'reopened'}`, remark)
    await c.save(sess())
    await audit({ entity: 'SiteClosure', ref: closureId, action: `Checklist ${key} ${done ? 'done' : 'reopened'}`, before, after: { done, remark } })
    return c.toObject()
  })
}

export async function cancelClosure(closureId: string, reason: string) {
  return withTransaction(async () => {
    const c = await load(closureId)
    assertOpen(c, 'cancelling')
    if (c.chequeReturns.some((r) => r.status !== 'Dak Returned')) throw conflict('Cheques have already been sent back to the FR — the closure cannot be cancelled', 'CHEQUES_SENT')
    if (c.payment) throw conflict('The FNF payment is already recorded — the closure cannot be cancelled', 'FNF_PAID')
    c.status = 'Cancelled'
    c.cancelReason = reason
    log(c, 'Closure cancelled', reason)
    await c.save(sess())
    await Site.updateOne({ siteId: c.siteId, 'closure.closureId': closureId }, { $unset: { closure: 1 } }, sess())
    await audit({ entity: 'SiteClosure', ref: closureId, action: 'Site closure cancelled', detail: reason })
    await audit({ entity: 'Site', ref: c.siteId, action: 'Site closure withdrawn', detail: `${closureId}: ${reason}` })
    return c.toObject()
  })
}

// ══════════════════════════════ Tab 2: FR Return Cheque Record ══════════════════════════════

/** Cheques auto-fetched from Legal › Cheque Records: this site's records + the franchise's other records. */
export async function chequesFor(closureId: string) {
  const c = await load(closureId)
  const recs = await LegalCheque.find({ deleted: false, $or: [{ siteId: c.siteId }, { frId: c.frId }] }).sort('chequeId').lean()
  const latest = latestReturns(c.chequeReturns)
  const rows = recs.flatMap((r) =>
    r.chequeEntries.map((e) => {
      const ret = latest.get(`${r.chequeId}#${e.sn}`)
      const state = e.return?.status ?? ret?.status
      return {
        chequeRecordId: r.chequeId, sn: e.sn, siteId: r.siteId, atmId: r.atmId, thisSite: r.siteId === c.siteId, type: r.type,
        chequeNumber: e.chequeNumber, bankName: e.bankName, accountNumber: e.accountNumber, allottedTo: e.allottedTo, purpose: e.purpose ?? '', amountPaise: e.amount ?? 0,
        receivedOn: r.frPodDate || (r.createdAt ? new Date(r.createdAt).toISOString().slice(0, 10) : ''), frPod: r.frPod, acknowledgement: r.acknowledgement,
        returnStatus: state ?? 'Held', returnDakId: e.return?.dakId ?? ret?.dakId, returnAwb: e.return?.awb ?? ret?.awb, deliveredOn: e.return?.deliveredOn ?? ret?.deliveredOn,
        // free to return: never returned, or its dak came back undelivered
        returnable: !state || state === 'Dak Returned',
      }
    }),
  )
  return { closureId, siteId: c.siteId, frId: c.frId, items: rows, received: rows.filter((r) => r.thisSite).length }
}

/** The franchise's dispatch address in the Address Master (created from the franchise profile when missing). */
async function franchiseAddress(frId: string) {
  const tag = `FR:${frId}`
  const found = await DakAddress.findOne({ tags: tag, active: true }, null, sess()).lean()
  if (found) return found
  const fr = await Franchise.findOne({ frId }, null, sess()).lean()
  if (!fr) throw notFound('Franchise')
  const pin = String(fr.pin ?? '')
  const phone = String(fr.contactMobile ?? '')
  if (!/^\d{6}$/.test(pin) || !fr.registeredAddress || phone.length < 6)
    throw badRequest(`Franchise ${frId} has no complete address (address, PIN, mobile) — pick a dispatch address from the Address Master`, { fields: ['addressId'] }, 'ADDRESS_REQUIRED')
  const addressId = await nextId('ADR', 3)
  const a = { name: fr.owner || fr.name, organization: fr.name, line1: fr.registeredAddress, city: fr.city || '-', state: fr.state || '-', pin, phone }
  const [doc] = await DakAddress.create([{ ...a, addressId, tags: ['Franchise', tag], active: true, history: [{ at: new Date(), by: currentActor().name, snapshot: addressSnapshot(a), reason: 'Created from the franchise profile (site closure cheque return)' }] }], sess())
  await audit({ entity: 'DakAddress', ref: addressId, action: 'Address created', detail: `Franchise ${frId} (site closure)`, after: doc!.toObject() })
  return doc!.toObject()
}

export type ReturnInput = {
  cheques: { chequeRecordId: string; sn: number }[]
  addressId?: string
  dispatchDate: string
  courierCompany: string
  awb: string
  chargesPaise: number
  paidBy: { kind: 'Employee' | 'Department' | 'Company'; name: string }
  paymentProofFileId?: string
  department: string
  branch: string
  handledBy: string
  handledByCode: string
  remarks: string
}

/**
 * Return the selected cheques to the FR: ONE outward dak is created through the Postal module's own create service
 * (cheque rows filled, recipient = franchise, purpose "Cheque return – site closure"); the dak ID + tracking no. are
 * stored on every cheque return and on the original cheque record ("Return Dispatched").
 */
export async function returnCheques(closureId: string, b: ReturnInput) {
  return withTransaction(async () => {
    const c = await load(closureId)
    assertOpen(c, 'returning cheques')
    assertNotAwaitingApproval(c, 'returning cheques')
    const keys = new Set<string>()
    const picked: { rec: HydratedDocument<ChequeDoc>; e: ChequeDoc['chequeEntries'][number] }[] = []
    for (const x of b.cheques) {
      const k = `${x.chequeRecordId}#${x.sn}`
      if (keys.has(k)) throw badRequest(`Cheque ${k} is selected twice`, undefined, 'DUPLICATE')
      keys.add(k)
      const rec = await LegalCheque.findOne({ chequeId: x.chequeRecordId, deleted: false }, null, sess())
      if (!rec) throw notFound(`Cheque record ${x.chequeRecordId}`)
      if (rec.siteId !== c.siteId && rec.frId !== c.frId) throw badRequest(`Cheque record ${x.chequeRecordId} does not belong to this site / franchise`, undefined, 'NOT_THIS_FRANCHISE')
      const e = rec.chequeEntries.find((y) => y.sn === x.sn)
      if (!e) throw notFound(`Cheque #${x.sn} on ${x.chequeRecordId}`)
      if (e.return && e.return.status !== 'Dak Returned') throw conflict(`Cheque ${e.chequeNumber} is already ${e.return.status} (dak ${e.return.dakId})`, 'ALREADY_RETURNED')
      picked.push({ rec, e })
    }
    const frName = c.franchiseName
    const addressId = b.addressId || (await franchiseAddress(c.frId)).addressId
    const fr = await Franchise.findOne({ frId: c.frId }, { contactMobile: 1, contactEmail: 1 }, sess()).lean()
    const dak = await createOutwardDak({
      dispatchDate: b.dispatchDate, branch: b.branch, recipientName: frName, addressId, recipientPhone: fr?.contactMobile ?? '', recipientEmail: fr?.contactEmail ?? '',
      document: { name: `Security cheques (${picked.length})`, type: 'Security Cheque Copy', reference: closureId, particulars: `Cheque return – site closure ${closureId} · site ${c.siteId} / ATM ${c.atmId}` },
      courierCompany: b.courierCompany, awb: b.awb, chargesPaise: b.chargesPaise, paidBy: b.paidBy, paymentProofFileId: b.paymentProofFileId, department: b.department, costCentre: '',
      mapping: { siteId: c.siteId }, handledBy: b.handledBy, handledByCode: b.handledByCode, remarks: b.remarks || 'Cheque return – site closure',
      chequeEnclosed: true,
      cheques: picked.map(({ e }) => ({ chequeNo: e.chequeNumber, chequeDate: '', bankName: e.bankName, amountPaise: e.amount ?? 0, payee: frName, purpose: 'Cheque return – site closure' })),
    })
    const a = currentActor()
    const sentBy = dak.handledBy || dak.dispatchedByName
    for (const { rec, e } of picked) {
      const r: ChequeReturn = {
        returnId: `${closureId}-R${c.chequeReturns.length + 1}`, chequeRecordId: rec.chequeId, sn: e.sn, chequeNumber: e.chequeNumber, bankName: e.bankName, accountNumber: e.accountNumber, recordSiteId: rec.siteId,
        dakId: dak.dakId, awb: dak.awb, courier: dak.courierCompany, dispatchDate: dak.dispatchDate, sentBy, sentByCode: dak.handledByCode ?? '', status: 'Return Dispatched', at: new Date(), by: a.name,
      }
      c.chequeReturns.push(r)
      await setChequeReturnState(r.chequeRecordId, r.sn, { status: 'Return Dispatched', closureId, dakId: r.dakId, awb: r.awb, courier: r.courier, dispatchDate: r.dispatchDate, sentBy }, `${closureId} · sent under dak ${dak.dakId}${dak.awb ? ` (${dak.courierCompany} ${dak.awb})` : ''}`)
    }
    c.noChequesReason = undefined
    c.markModified('chequeReturns')
    log(c, `Cheques returned — dak ${dak.dakId}`, `${picked.map((p) => p.e.chequeNumber).join(', ')} · ${dak.courierCompany}${dak.awb ? ` ${dak.awb}` : ''} · sent by ${sentBy}`)
    refreshDerived(c, a.name)
    await c.save(sess())
    await audit({ entity: 'SiteClosure', ref: closureId, action: 'Cheques returned to FR (outward dak created)', detail: dak.dakId, after: { dakId: dak.dakId, awb: dak.awb, cheques: picked.map((p) => p.e.chequeNumber) } })
    return { closure: c.toObject(), dak }
  })
}

/** No security cheque to return (none received / retained by order): the cheque stage closes with the reason. */
export async function markNoCheques(closureId: string, reason: string) {
  return withTransaction(async () => {
    const c = await load(closureId)
    assertOpen(c, 'changing the cheque stage')
    assertNotAwaitingApproval(c, 'changing the cheque stage')
    if (c.chequeReturns.length) throw conflict('Cheques are already being returned for this closure', 'CHEQUES_SENT')
    c.noChequesReason = reason
    log(c, 'No cheque to return', reason)
    refreshDerived(c, currentActor().name)
    await c.save(sess())
    await audit({ entity: 'SiteClosure', ref: closureId, action: 'No cheque to return', detail: reason })
    return c.toObject()
  })
}

// ══════════════════════════════ Tab 3: FNF Closure Site ══════════════════════════════

/** Security deposit of the site: approved received − refunded (finance Security Deposit records). */
async function sdOf(siteId: string) {
  const rows = await financeModel<any>('security-deposits').find({ siteId, status: 'Approved' }, { recordId: 1, data: 1 }, sess()).lean()
  const received = rows.reduce((a, r: any) => a + (Number(r.data.amount) || 0), 0)
  const refunded = rows.reduce((a, r: any) => a + (r.data.sdStatus === 'Refunded' ? Number(r.data.refund?.amount) || 0 : 0), 0)
  return { receivedPaise: received, refundedPaise: refunded, netPaise: received - refunded, records: rows.map((r: any) => r.recordId as string) }
}
/** System outstanding lines: approved ALF not yet recovered. */
async function systemOutstanding(siteId: string): Promise<FnfLine[]> {
  const alfs = await AlfRecord.find({ siteId, status: 'Approved' }, { alfId: 1, approvedAmountPaise: 1, recoveries: 1 }, sess()).lean()
  return alfs.map((r) => ({ lineId: `ALF:${r.alfId}`, source: 'System' as const, head: 'ALF outstanding', ref: r.alfId, amountPaise: outstandingOf(r) })).filter((l) => l.amountPaise > 0)
}

/** Suggested FNF (nothing saved): SD + system outstanding; the user adds manual outstanding / deductions. */
export async function fnfPreview(closureId: string) {
  const c = await load(closureId)
  const sd = await sdOf(c.siteId)
  const outstanding = await systemOutstanding(c.siteId)
  return { closureId, sd, outstanding, saved: c.fnf ?? null, payment: c.payment ?? null }
}

type ManualLine = { head: string; amountPaise: number; ref?: string; remark?: string }
export async function saveFnf(closureId: string, b: { outstanding: ManualLine[]; deductions: ManualLine[]; remark?: string }) {
  return withTransaction(async () => {
    const c = await load(closureId)
    assertOpen(c, 'FNF calculation')
    assertNotAwaitingApproval(c, 'FNF calculation')
    if (c.payment) throw conflict('The FNF payment is already recorded — the calculation is locked', 'FNF_PAID')
    for (const d of b.deductions) if (!d.remark?.trim()) throw badRequest(`Give the reason for the "${d.head}" deduction`, { fields: ['deductions'] }, 'REASON_REQUIRED')
    // heads come from admin-editable masters; heads already on the saved FNF stay valid when re-saved
    const savedHeads = (k: 'outstanding' | 'deductions') => (c.fnf?.[k] ?? []).filter((l) => l.source === 'Manual').map((l) => l.head)
    for (const l of b.outstanding) l.head = (await assertMaster('fnfOutstandingHeads', l.head, { allowStored: savedHeads('outstanding'), field: 'outstanding.head' }))!
    for (const l of b.deductions) l.head = (await assertMaster('fnfDeductionHeads', l.head, { allowStored: savedHeads('deductions'), field: 'deductions.head' }))!
    const sd = await sdOf(c.siteId)
    const sys = await systemOutstanding(c.siteId)
    const manual = (list: ManualLine[], p: string): FnfLine[] => list.map((l, i) => ({ lineId: `${p}${i + 1}`, source: 'Manual', head: l.head, ref: l.ref, amountPaise: l.amountPaise, remark: l.remark }))
    const outstanding = [...sys, ...manual(b.outstanding, 'OUT-')]
    const deductions = manual(b.deductions, 'DED-')
    const outstandingPaise = outstanding.reduce((a, l) => a + l.amountPaise, 0)
    const deductionsPaise = deductions.reduce((a, l) => a + l.amountPaise, 0)
    const netPaise = sd.netPaise - outstandingPaise - deductionsPaise
    const a = currentActor()
    const before = c.fnf ? { netPaise: c.fnf.netPaise, version: c.fnf.version } : null
    const fnf: FnfCalc = {
      sdReceivedPaise: sd.receivedPaise, sdRefundedPaise: sd.refundedPaise, sdNetPaise: sd.netPaise, sdRecords: sd.records, outstanding, deductions, outstandingPaise, deductionsPaise, netPaise,
      direction: netPaise > 0 ? 'Payable to FR' : netPaise < 0 ? 'Recoverable from FR' : 'Nil', remark: b.remark, calculatedBy: a.userId, calculatedByName: a.name, calculatedAt: new Date(), version: (c.fnf?.version ?? 0) + 1,
    }
    c.fnf = fnf
    log(c, `FNF calculated (v${fnf.version})`, `SD ${rupees(sd.netPaise)} − outstanding ${rupees(outstandingPaise)} − deductions ${rupees(deductionsPaise)} = ${fnf.direction} ${rupees(Math.abs(netPaise))}`)
    refreshDerived(c, a.name)
    await c.save(sess())
    await audit({ entity: 'SiteClosure', ref: closureId, action: 'FNF calculated', before, after: fnf })
    return c.toObject()
  })
}

export async function recordPayment(closureId: string, b: { date: string; amountPaise: number; utr?: string; mode: FnfPayment['mode']; proofFileId?: string; remark?: string }) {
  return withTransaction(async () => {
    const c = await load(closureId)
    assertOpen(c, 'recording the FNF payment')
    assertNotAwaitingApproval(c, 'recording the FNF payment')
    if (!c.fnf) throw conflict('Calculate the FNF before recording the payment', 'FNF_REQUIRED')
    if (c.payment) throw conflict('The FNF payment is already recorded', 'FNF_PAID')
    if (b.date > today()) throw badRequest('Payment date cannot be in the future', { fields: ['date'] }, 'PAYMENT_DATE')
    if (b.date < c.closureDate) throw badRequest('Payment date cannot be before the closure date', { fields: ['date'] }, 'PAYMENT_DATE')
    const due = Math.abs(c.fnf.netPaise)
    if (c.fnf.direction === 'Nil') {
      if (b.amountPaise !== 0 || b.mode !== 'Nil') throw badRequest('Net FNF is nil — record mode Nil with amount 0', { fields: ['amountPaise', 'mode'] }, 'FNF_AMOUNT')
    } else {
      if (b.mode === 'Nil') throw badRequest('Pick how the FNF was settled', { fields: ['mode'] }, 'FNF_MODE')
      if (b.amountPaise !== due) throw badRequest(`Amount must equal the net FNF ${c.fnf.direction.toLowerCase()} (${rupees(due)})`, { fields: ['amountPaise'], due }, 'FNF_AMOUNT')
      if (UTR_MODES.includes(b.mode) && !b.utr) throw badRequest('UTR / reference number is required', { fields: ['utr'] }, 'UTR_REQUIRED')
      if (!b.proofFileId) throw badRequest('Attach the payment proof', { fields: ['proofFileId'] }, 'PROOF_REQUIRED')
    }
    const proof = b.proofFileId ? await attachFile(b.proofFileId, { entity: 'SiteClosure', ref: closureId, frId: c.frId }) : undefined
    const a = currentActor()
    c.payment = { direction: c.fnf.direction, date: b.date, amountPaise: b.amountPaise, utr: b.utr ?? '', mode: b.mode, proof: proof ? { fileId: proof.fileId, name: proof.name } : undefined, remark: b.remark, by: a.userId, byName: a.name, at: new Date() }
    log(c, `FNF ${c.fnf.direction === 'Recoverable from FR' ? 'recovery' : 'payment'} recorded`, `${rupees(b.amountPaise)} · ${b.mode}${b.utr ? ` · UTR ${b.utr}` : ''} · ${b.date}`)
    refreshDerived(c, a.name)
    await c.save(sess())
    await audit({ entity: 'SiteClosure', ref: closureId, action: 'FNF payment recorded', after: c.payment })
    return c.toObject()
  })
}

// ══════════════════════════════ Final Approval (maker-checker) ══════════════════════════════

/** What still blocks the Final Approval (empty = ready). */
export function blockers(c: SiteClosureDoc) {
  const out: string[] = []
  if (!chequesDone(c)) out.push(c.chequeReturns.length ? 'Cheque return daks not all delivered to the FR' : 'Return the cheques (or record that there is none to return)')
  if (!c.fnf) out.push('FNF not calculated')
  if (!c.payment) out.push('FNF payment not recorded')
  for (const i of c.checklist) if (!i.done && !i.auto) out.push(`${i.label} pending`)
  return out
}

export async function requestApproval(closureId: string, note?: string) {
  return withTransaction(async () => {
    const c = await load(closureId)
    assertOpen(c, 'requesting approval')
    assertNotAwaitingApproval(c, 'requesting approval')
    const missing = blockers(c)
    if (missing.length) throw conflict(`Not ready for Final Approval: ${missing.join('; ')}`, 'NOT_READY', { missing })
    const a = currentActor()
    c.approval = { status: 'Pending', requestedBy: a.userId, requestedByName: a.name, requestedAt: new Date(), note }
    log(c, 'Sent for Final Approval', note)
    await c.save(sess())
    await audit({ entity: 'SiteClosure', ref: closureId, action: 'Final approval requested', detail: note })
    return c.toObject()
  })
}

/** Admin / Super Admin, never the maker (initiator, FNF calculator, payment recorder or requester). Approve → site Closed. */
export async function decideApproval(closureId: string, approve: boolean, remark?: string) {
  return withTransaction(async () => {
    const c = await load(closureId)
    if (c.approval?.status !== 'Pending') throw conflict('No Final Approval request is pending', 'INVALID_STATE')
    const a = currentActor()
    const makers = [c.createdBy, c.fnf?.calculatedBy, c.payment?.by, c.approval.requestedBy].filter(Boolean)
    if (makers.includes(a.userId)) throw forbidden('Maker-checker: you initiated, calculated, paid or sent this closure for approval — another Admin must decide.', 'MAKER_CHECKER')
    if (!approve && !remark?.trim()) throw badRequest('Give the reason for rejecting', { fields: ['remark'] }, 'REASON_REQUIRED')
    c.approval = { ...c.approval, status: approve ? 'Approved' : 'Rejected', decidedBy: a.userId, decidedByName: a.name, decidedAt: new Date(), remark }
    if (approve) {
      const missing = blockers(c)
      if (missing.length) throw conflict(`Not ready for Final Approval: ${missing.join('; ')}`, 'NOT_READY', { missing })
      c.status = 'Closed'
      c.closedAt = new Date()
      const site = await Site.findOne({ siteId: c.siteId }, null, sess())
      if (site) {
        const before = { closure: site.closure, operational: site.operational }
        site.closure = { status: 'Closed', closureId, closureDate: c.closureDate, at: new Date(), by: a.name }
        site.operational = false
        await site.save(sess())
        await audit({ entity: 'Site', ref: c.siteId, action: 'Site permanently Closed', detail: closureId, before, after: { closure: site.closure, operational: false } })
      }
    }
    log(c, approve ? 'Final Approval — site permanently Closed' : 'Final Approval rejected', remark)
    await c.save(sess())
    await audit({ entity: 'SiteClosure', ref: closureId, action: approve ? 'Final approval: approved (site Closed)' : 'Final approval: rejected', detail: remark })
    return c.toObject()
  })
}

// ══════════════════════════════ lists + history ══════════════════════════════

export function listFilter(q: { tab?: string; status?: string; q?: string; frId?: string; from?: string; to?: string }) {
  const f: Record<string, unknown> = {}
  if (q.tab === 'under') f.status = { $in: ACTIVE_STATUSES }
  if (q.tab === 'fnf') f.status = { $in: ['Cheques Returned', 'FNF Pending', 'Closed'] }
  if (q.status) f.status = q.status
  if (q.frId) f.frId = q.frId
  if (q.from || q.to) f.closureDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), 'i')
    f.$or = [{ closureId: rx }, { siteId: rx }, { atmId: rx }, { frId: rx }, { franchiseName: rx }, { 'chequeReturns.dakId': rx }, { 'chequeReturns.awb': rx }, { 'chequeReturns.chequeNumber': rx }]
  }
  return f
}

/** Tab 2 rows: one per returned cheque, across closures. */
export async function chequeReturnRows(q: { status?: string; q?: string; frId?: string }) {
  const f = listFilter({ q: q.q, frId: q.frId })
  const list = await SiteClosure.find({ ...f, 'chequeReturns.0': { $exists: true } }, { closureId: 1, siteId: 1, atmId: 1, frId: 1, franchiseName: 1, status: 1, closureDate: 1, chequeReturns: 1 }).sort('-createdAt').limit(5000).lean()
  const rows = list.flatMap((c) => c.chequeReturns.map((r) => ({ closureId: c.closureId, closureStatus: c.status, siteId: c.siteId, atmId: c.atmId, frId: c.frId, franchiseName: c.franchiseName, closureDate: c.closureDate, ...r })))
  const rx = q.q ? new RegExp(escapeRegex(q.q), 'i') : null
  return rows.filter((r) => (!q.status || r.status === q.status) && (!rx || [r.closureId, r.siteId, r.atmId, r.frId, r.franchiseName, r.dakId, r.awb, r.chequeNumber].some((v) => rx.test(String(v ?? '')))))
}

/** One page per site: everything the spec asks to see for a closed site (audit / franchise dispute / financial verification). */
export async function closureHistory(ref: string) {
  const c = ref.startsWith('CLS-')
    ? await SiteClosure.findOne({ closureId: ref }).lean()
    : await SiteClosure.findOne({ $or: [{ siteId: ref }, { atmId: ref.toUpperCase() }], status: { $ne: 'Cancelled' } }).sort('-createdAt').lean()
  if (!c) throw notFound('Site closure')
  const [site, recs, daks, auditTrail] = await Promise.all([
    Site.findOne({ siteId: c.siteId }, { siteId: 1, atmId: 1, frId: 1, location: 1, address: 1, state: 1, district: 1, operational: 1, closure: 1 }).lean(),
    LegalCheque.find({ siteId: c.siteId, deleted: false }).sort('chequeId').lean(),
    OutwardDak.find({ dakId: { $in: [...new Set(c.chequeReturns.map((r) => r.dakId))] } }, { _id: 0, dakId: 1, dispatchDate: 1, courierCompany: 1, awb: 1, recipientName: 1, addressSnapshot: 1, handledBy: 1, handledByCode: 1, dispatchedByName: 1, deliveryStatus: 1, deliveredAt: 1, returnReason: 1, approval: 1, pod: 1, history: 1 }).lean(),
    AuditLog.find({ entity: 'SiteClosure', ref: c.closureId }, { _id: 0, at: 1, actor: 1, action: 1, detail: 1 }).sort('at').lean(),
  ])
  const received = recs.flatMap((r) => r.chequeEntries.map((e) => ({ chequeRecordId: r.chequeId, sn: e.sn, chequeNumber: e.chequeNumber, bankName: e.bankName, receivedOn: r.frPodDate || '', acknowledgement: r.acknowledgement, returnStatus: e.return?.status ?? 'Held' })))
  const totalDeducted = (c.fnf?.outstandingPaise ?? 0) + (c.fnf?.deductionsPaise ?? 0)
  return {
    closure: c,
    site,
    summary: {
      closedOn: c.status === 'Closed' ? c.closedAt : null,
      closureDate: c.closureDate,
      status: c.status,
      chequesReceived: received.length,
      chequesReturned: [...latestReturns(c.chequeReturns).values()].filter((r) => r.status === 'Returned to FR').length,
      chequesInTransit: [...latestReturns(c.chequeReturns).values()].filter((r) => r.status === 'Return Dispatched' || r.status === 'In Transit').length,
      sdToReturnPaise: c.fnf?.sdNetPaise ?? null,
      deductedPaise: c.fnf ? totalDeducted : null,
      fnfPaidPaise: c.payment?.amountPaise ?? null,
      fnfDirection: c.fnf?.direction ?? null,
      paymentDate: c.payment?.date ?? null,
      utr: c.payment?.utr ?? null,
      formalitiesComplete: blockers(c as SiteClosureDoc).length === 0,
      pending: blockers(c as SiteClosureDoc),
      finalApproval: c.approval ?? null,
    },
    chequesReceived: received,
    chequeReturns: c.chequeReturns,
    daks,
    fnf: c.fnf ?? null,
    payment: c.payment ?? null,
    checklist: c.checklist,
    timeline: c.timeline,
    audit: auditTrail,
  }
}

export const closureCounts = async () => {
  const rows = await SiteClosure.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$status', n: { $sum: 1 } } }])
  const by = Object.fromEntries(rows.map((r) => [r._id, r.n]))
  const pendingApproval = await SiteClosure.countDocuments({ 'approval.status': 'Pending' })
  const inTransit = await SiteClosure.countDocuments({ 'chequeReturns.status': { $in: ['Return Dispatched', 'In Transit'] } })
  return { byStatus: by, pendingApproval, chequesInTransit: inTransit }
}
