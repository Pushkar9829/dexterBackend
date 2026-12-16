// Cash master workflow engine shared by CBR (Full Funding) and Cash Loading (Self Funding) — server port of
// frontend data/cbr.ts makeCashMaster. Each master is its own model / collection.
// Flow: Draft → submit (bilingual ack) → Pending Verification → CRM verify (maker-checker) | Return for Correction
//       → Pending Approval → Admin approve (Approved + Locked) | Reject.  Locked records change only through a
//       controlled correction (reason, new version, version history).
import type { FilterQuery, Model } from 'mongoose'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor, type Actor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { paginate, textFilter, type PaginationQuery } from '../../lib/pagination.js'
import { plain } from '../../lib/misc.js'
import { audit } from '../audit/service.js'
import type { WfModule } from '../workflow/model.js'
import { assertIndependentApprover, assertNotOwnRecord, emitWorkflow, getConfig } from '../workflow/service.js'
import { CASH_STATUSES, denominationsPaise, type BoxType, type CashChannel, type CashDetails, type CashRecordDoc, type CashStatus, type Denomination } from './schema.js'
import { findCashSubmission, markSubmissionUsed } from './indentSubmissions.js'
import { checkSiteFor, docRefs, KIND_META, makeAck, type AckLang, type CashKind } from './shared.js'

export type CashInput = {
  atmId: string
  formName?: string
  date: string
  lastDate?: string
  amountPaise?: number
  denominations?: Denomination[]
  dailyIndentPaise?: number
  cashWithdrawalPaise?: number
  openingBalancePaise?: number
  remarks?: string
  fileIds?: string[]
  eodTime?: string
  craName?: string
  lastDayTxnCount?: number | null
  lastDayTxnAmountPaise?: number | null
  withdrawalIndent?: string
  cashDetails?: CashDetails
  boxType?: BoxType
  boxOpeningBalancePaise?: number | null
  givenSettlementPaise?: number | null
  closingBalancePaise?: number | null
}
/** Optional web-form fields (Sumit's build); null clears a number. */
const EXTRA_KEYS = ['eodTime', 'craName', 'lastDayTxnCount', 'lastDayTxnAmountPaise', 'withdrawalIndent', 'cashDetails', 'boxType', 'boxOpeningBalancePaise', 'givenSettlementPaise', 'closingBalancePaise'] as const
const extrasOf = (input: Partial<CashInput>) => Object.fromEntries(EXTRA_KEYS.filter((k) => input[k] !== undefined).map((k) => [k, input[k] ?? undefined]))
export type CorrectableKey = 'date' | 'lastDate' | 'amountPaise' | 'dailyIndentPaise' | 'cashWithdrawalPaise' | 'openingBalancePaise' | 'remarks' | 'formName'
export const CORRECTABLE: { key: CorrectableKey; label: string; num?: boolean; kinds?: CashKind[] }[] = [
  { key: 'amountPaise', label: 'Injection / Loading Amount', num: true },
  { key: 'dailyIndentPaise', label: 'Daily Indent', num: true },
  { key: 'cashWithdrawalPaise', label: 'Cash Withdrawal', num: true },
  { key: 'openingBalancePaise', label: 'Opening Balance', num: true, kinds: ['Cash Loading'] },
  { key: 'date', label: 'Record Date' },
  { key: 'lastDate', label: 'Last Date' },
  { key: 'formName', label: 'Form Name' },
  { key: 'remarks', label: 'Remarks' },
]
const editable = (s: CashStatus) => s === 'Draft' || s === 'Returned for Correction'
const ACTIVE_FOR_DUP: CashStatus[] = ['Pending Verification', 'Returned for Correction', 'Pending Approval', 'Approved']

/** Fields captured in a version snapshot (controlled-correction history). */
const SNAP_KEYS = ['formName', 'date', 'lastDate', 'amountPaise', 'denominations', 'dailyIndentPaise', 'cashWithdrawalPaise', 'openingBalancePaise', 'remarks', 'eodTime', 'craName', 'lastDayTxnCount', 'lastDayTxnAmountPaise', 'withdrawalIndent', 'cashDetails', 'boxType', 'boxOpeningBalancePaise', 'givenSettlementPaise', 'closingBalancePaise', 'documents'] as const
const snapshot = (r: CashRecordDoc) => plain(Object.fromEntries(SNAP_KEYS.map((k) => [k, (r as any)[k]])))

/** UAT 15.12.2026: default upper box type of a site — WLA account mapping → WLA Account Based, else Axis Indent Based. */
export const boxTypeOfSite = (site: { account?: { type?: string } | null }): BoxType => (String(site.account?.type ?? '').toUpperCase() === 'WLA' ? 'WLA Account' : 'Axis Indent')

export type ListQuery = PaginationQuery & { status?: string; frId?: string; atmId?: string; siteId?: string; from?: string; to?: string; locked?: boolean }

export function makeCashEngine(kind: CashKind, M: Model<CashRecordDoc>) {
  const meta = KIND_META[kind]
  const wf = kind as WfModule
  const label = kind

  async function load(id: string) {
    const r = await M.findOne({ recordId: id }, null, sess())
    if (!r) throw notFound(`${kind} record`)
    return r
  }
  const vars = (r: CashRecordDoc, pending: string) => ({ Record_ID: r.recordId, Site_ID: r.siteId, ATM_ID: r.atmId, Franchise_Name: r.franchiseName, Current_Status: r.status, Pending_Action: pending })
  const log = (r: { statusLog: CashRecordDoc['statusLog'] }, status: string, note?: string, by = currentActor().name) => r.statusLog.push({ at: new Date(), by, status, note })

  /** Amount from denominations (when given) — a different explicit amount is rejected. */
  function resolveAmount(input: Pick<CashInput, 'amountPaise' | 'denominations'>, prev?: Pick<CashRecordDoc, 'amountPaise' | 'denominations'>) {
    const denos = input.denominations ?? prev?.denominations ?? []
    if (input.denominations) {
      const seen = new Set<number>()
      for (const d of input.denominations) {
        if (seen.has(d.denomination)) throw badRequest(`Denomination ₹${d.denomination} is listed twice`, undefined, 'DENOMINATION_DUPLICATE')
        seen.add(d.denomination)
      }
      const total = denominationsPaise(input.denominations)
      if (input.amountPaise !== undefined && input.amountPaise !== total)
        throw badRequest(`${meta.amountLabel} (${input.amountPaise} paise) does not match the denomination total (${total} paise)`, { denominationTotalPaise: total }, 'DENOMINATION_MISMATCH')
      return { amountPaise: total, denominations: input.denominations }
    }
    return { amountPaise: input.amountPaise ?? prev?.amountPaise ?? 0, denominations: denos }
  }

  async function createDraft(input: CashInput, opts: { channel: CashChannel; franchiseId?: string }) {
    return withTransaction(async () => {
      const actor = currentActor()
      const { snap, site } = await checkSiteFor(kind, input.atmId, label)
      if (opts.franchiseId && snap.frId !== opts.franchiseId) throw forbidden('This ATM belongs to another franchise.', 'NOT_OWN_FRANCHISE')
      // UAT 15.12.2026: the upper box type defaults from the site's account mapping (WLA account → WLA Account Based)
      if (!input.boxType) input = { ...input, boxType: boxTypeOfSite(site) }
      const year = input.date.slice(0, 4)
      const recordId = await nextId(`${meta.prefix}-${year}`, 4, 1000)
      const docs = await docRefs(input.fileIds ?? [], actor, `${kind.replace(/\s+/g, '')}Record`)
      const { amountPaise, denominations } = resolveAmount(input)
      // §2.1: daily indent / cash withdrawal come from the franchise app submission for this ATM and date when the
      // entry leaves them blank (an entered value always wins; the submission is then marked as used by this record)
      const sub = input.dailyIndentPaise === undefined || input.cashWithdrawalPaise === undefined ? await findCashSubmission(snap.atmId, input.date) : null
      const fromApp = sub && !sub.usedBy ? sub : null
      if (fromApp) {
        input = { ...input, dailyIndentPaise: input.dailyIndentPaise ?? fromApp.dailyIndentPaise, cashWithdrawalPaise: input.cashWithdrawalPaise ?? fromApp.cashWithdrawalPaise }
        input.remarks = [input.remarks, `Daily indent / cash withdrawal from franchise app submission ${fromApp.submissionId}`].filter(Boolean).join(' · ')
      }
      const [rec] = await M.create(
        [{
          ...snap, recordId, kind, formName: input.formName ?? meta.formNames[0], date: input.date, lastDate: input.lastDate, amountPaise, denominations,
          dailyIndentPaise: input.dailyIndentPaise ?? 0, cashWithdrawalPaise: input.cashWithdrawalPaise ?? 0, openingBalancePaise: kind === 'Cash Loading' ? (input.openingBalancePaise ?? 0) : 0,
          remarks: input.remarks ?? '', ...extrasOf(input), documents: docs, docHistory: docs.map((d) => ({ at: d.at, by: actor.name, name: d.name, fileId: d.fileId, action: 'Uploaded' })),
          status: 'Draft', locked: false, version: 1, channel: opts.channel,
          trail: { createdBy: actor.userId, createdByName: actor.name, createdAt: new Date() },
          statusLog: [{ at: new Date(), by: actor.name, status: 'Draft' }], modifications: [], versions: [], taskRefs: [],
        }],
        sess(),
      )
      if (fromApp) await markSubmissionUsed(fromApp.submissionId, recordId)
      await audit({ entity: kind, ref: recordId, action: `${kind} draft created`, after: rec!.toObject() })
      return rec!.toObject()
    })
  }

  /**
   * Edit a Draft / Returned record. UAT 16.12.2026: a CRM checker (`review`) may also edit a franchise-submitted record
   * while it is Pending Verification (before verifying it) — every changed field is logged with old / new value and a
   * new version. Approved (locked) and Pending Approval records are never editable here.
   */
  async function updateDraft(id: string, input: Partial<CashInput>, opts: { franchiseId?: string; review?: boolean } = {}) {
    return withTransaction(async () => {
      const actor = currentActor()
      const r = await load(id)
      if (opts.franchiseId && r.frId !== opts.franchiseId) throw notFound(`${kind} record`)
      const reviewEdit = !!opts.review && !opts.franchiseId && r.status === 'Pending Verification' && !r.locked
      if (!editable(r.status) && !reviewEdit) throw conflict(`${id} is ${r.status} and can no longer be edited here.`, 'NOT_EDITABLE')
      if (reviewEdit) assertNotOwnRecord(r.trail, `${kind} ${id}`)
      const before = r.toObject()
      if (input.atmId && input.atmId.toUpperCase() !== r.atmId) {
        const { snap } = await checkSiteFor(kind, input.atmId, label)
        if (opts.franchiseId && snap.frId !== opts.franchiseId) throw forbidden('This ATM belongs to another franchise.', 'NOT_OWN_FRANCHISE')
        Object.assign(r, snap)
      }
      for (const k of ['formName', 'date', 'lastDate', 'dailyIndentPaise', 'cashWithdrawalPaise', 'remarks'] as const) if (input[k] !== undefined) (r as any)[k] = input[k]
      if (kind === 'Cash Loading' && input.openingBalancePaise !== undefined) r.openingBalancePaise = input.openingBalancePaise
      for (const k of EXTRA_KEYS) if (input[k] !== undefined) r.set(k, input[k] ?? undefined)
      const amt = resolveAmount(input, before)
      r.amountPaise = amt.amountPaise
      r.denominations = amt.denominations
      if (input.fileIds) {
        const docs = await docRefs(input.fileIds, actor, `${kind.replace(/\s+/g, '')}Record`)
        const added = docs.filter((d) => !before.documents.some((x) => x.fileId === d.fileId))
        const removed = before.documents.filter((d) => !docs.some((x) => x.fileId === d.fileId))
        r.documents = before.documents.filter((d) => docs.some((x) => x.fileId === d.fileId)).concat(added)
        for (const d of added) r.docHistory.push({ at: new Date(), by: actor.name, name: d.name, fileId: d.fileId, action: 'Uploaded' })
        for (const d of removed) r.docHistory.push({ at: new Date(), by: actor.name, name: d.name, fileId: d.fileId, action: 'Deleted' })
      }
      if (reviewEdit) {
        const prev = snapshot(before as CashRecordDoc)
        const next = snapshot(r.toObject())
        // documents compare by name; objects (cash grid, denominations) by their JSON
        const docName = (x: unknown) => (x && typeof x === 'object' && 'fileId' in x ? (x as { name?: string }).name : x)
        const show = (v: unknown) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(Array.isArray(v) ? v.map(docName) : v) : String(v))
        const changed = SNAP_KEYS.filter((key) => show(prev[key]) !== show(next[key]))
        if (changed.length) {
          r.version += 1
          const why = 'CRM review before verification'
          for (const key of changed) r.modifications.push({ at: new Date(), by: actor.userId, byName: actor.name, field: key, oldValue: show(prev[key]).slice(0, 500), newValue: show(next[key]).slice(0, 500), reason: why, version: r.version })
          r.versions.push({ version: r.version, at: new Date(), by: actor.userId, byName: actor.name, reason: `${why}: ${changed.join(', ')}`, snapshot: next })
          log(r, 'Pending Verification', `Edited by ${actor.name} during CRM review (v${r.version}: ${changed.join(', ')})`)
        }
      }
      await r.save(sess())
      await audit({ entity: kind, ref: id, action: reviewEdit ? `${kind} edited in CRM review` : `${kind} draft updated`, before, after: r.toObject() })
      return r.toObject()
    })
  }

  /** Franchise confirmation with bilingual acknowledgement → Pending Verification (+ CRM verification task). */
  async function submit(id: string, ack: { lang: AckLang }, opts: { franchiseId?: string } = {}) {
    return withTransaction(async () => {
      const actor = currentActor()
      const r = await load(id)
      if (opts.franchiseId && r.frId !== opts.franchiseId) throw notFound(`${kind} record`)
      if (!editable(r.status)) throw conflict(`${id} is already ${r.status}.`, 'INVALID_STATE')
      if (!(r.amountPaise > 0)) throw badRequest(`${meta.amountLabel} is required.`, undefined, 'AMOUNT_REQUIRED')
      if (!r.documents.length) throw badRequest('Attach at least one supporting document (counter slip / proof).', undefined, 'DOCUMENT_REQUIRED')
      const dup = await M.findOne({ recordId: { $ne: id }, atmId: r.atmId, date: r.date, status: { $in: ACTIVE_FOR_DUP } }, { recordId: 1, status: 1 }, sess()).lean()
      if (dup) throw conflict(`Duplicate: ${dup.recordId} already exists for ATM ${r.atmId} on ${r.date} (${dup.status}).`, 'DUPLICATE_RECORD', { recordId: dup.recordId })
      const before = r.toObject()
      const resubmit = r.status === 'Returned for Correction'
      r.status = 'Pending Verification'
      r.trail.submittedBy = actor.userId
      r.trail.submittedByName = actor.name
      r.trail.submittedAt = new Date()
      r.trail.acknowledgement = makeAck(ack.lang, actor)
      log(r, 'Submitted', resubmit ? 'Resubmitted after correction' : `Acknowledged (${ack.lang}, ${r.trail.acknowledgement.version})`)
      log(r, 'Pending Verification', undefined, 'System')
      const ev = await emitWorkflow({ module: wf, event: 'Submit', refId: id, frId: r.frId, vars: vars(r, `CRM verification of ${kind} ${id}`), nextAction: { title: `Verify ${kind} ${id} – ${r.atmId}`, dueHours: 24, priority: 'High' } })
      if (ev.task) r.taskRefs.push(ev.task.taskId)
      await r.save(sess())
      await audit({ entity: kind, ref: id, action: `${kind} submitted`, before: { status: before.status }, after: { status: r.status, acknowledgement: r.trail.acknowledgement } })
      return r.toObject()
    })
  }

  /** CRM verification — maker-checker; creates the Admin approval task. */
  async function verify(id: string, remark?: string) {
    return withTransaction(async () => {
      const actor = currentActor()
      const r = await load(id)
      if (r.status !== 'Pending Verification') throw conflict(`Only Pending Verification records can be verified (now ${r.status}).`, 'INVALID_STATE')
      assertNotOwnRecord(r.trail, `${kind} ${id}`)
      r.status = 'Pending Approval'
      Object.assign(r.trail, { verifiedBy: actor.userId, verifiedByName: actor.name, verifiedAt: new Date() })
      log(r, 'Verified', remark)
      log(r, 'Pending Approval', undefined, 'System')
      const cfg = await getConfig()
      const ev = await emitWorkflow({ module: wf, event: 'Verify', refId: id, frId: r.frId, vars: vars(r, `Admin approval of ${kind} ${id}`), nextAction: { title: `Approve ${kind} ${id} – ${r.atmId}`, ownerId: cfg.approverEmployeeId, dueHours: 24, priority: 'High' } })
      if (ev.task) r.taskRefs.push(ev.task.taskId)
      await r.save(sess())
      await audit({ entity: kind, ref: id, action: `${kind} verified`, detail: remark, before: { status: 'Pending Verification' }, after: { status: r.status } })
      return r.toObject()
    })
  }

  /**
   * UAT 16.12.2026 — CRM Executive's final "Submit for approval" after the review page:
   *  · franchise-submitted record (Pending Verification) → the CRM verification (maker-checker) → Pending Approval;
   *  · CRM-entered record (Draft, or Returned for Correction) → checked like a submit, the CRM user is recorded as the
   *    reviewer (verifiedBy) and it goes straight to Pending Approval — the approver must be another user.
   * A franchise-app Draft must first be submitted by the franchise (with its acknowledgement).
   */
  async function submitForApproval(id: string, remark?: string) {
    const cur = await load(id)
    if (cur.status === 'Pending Verification') return verify(id, remark)
    return withTransaction(async () => {
      const actor = currentActor()
      const r = await load(id)
      if (!editable(r.status)) throw conflict(`${id} is ${r.status} and cannot be submitted for approval.`, 'INVALID_STATE')
      if (r.status === 'Draft' && r.channel === 'Franchise App') throw conflict(`${id} is a franchise draft — the franchise submits it with its acknowledgement first.`, 'FRANCHISE_DRAFT')
      if (!(r.amountPaise > 0)) throw badRequest(`${meta.amountLabel} is required.`, undefined, 'AMOUNT_REQUIRED')
      if (!r.documents.length) throw badRequest('Attach at least one supporting document (counter slip / proof).', undefined, 'DOCUMENT_REQUIRED')
      const dup = await M.findOne({ recordId: { $ne: id }, atmId: r.atmId, date: r.date, status: { $in: ACTIVE_FOR_DUP } }, { recordId: 1, status: 1 }, sess()).lean()
      if (dup) throw conflict(`Duplicate: ${dup.recordId} already exists for ATM ${r.atmId} on ${r.date} (${dup.status}).`, 'DUPLICATE_RECORD', { recordId: dup.recordId })
      const prev = r.status
      const now = new Date()
      if (prev === 'Draft' || !r.trail.submittedBy) Object.assign(r.trail, { submittedBy: actor.userId, submittedByName: actor.name, submittedAt: now })
      Object.assign(r.trail, { verifiedBy: actor.userId, verifiedByName: actor.name, verifiedAt: now })
      r.status = 'Pending Approval'
      log(r, 'Submitted', prev === 'Returned for Correction' ? 'Corrected and resubmitted by CRM after review' : 'Reviewed and submitted for approval by CRM')
      if (remark) log(r, 'Verified', remark)
      log(r, 'Pending Approval', undefined, 'System')
      const cfg = await getConfig()
      const ev = await emitWorkflow({ module: wf, event: 'Verify', refId: id, frId: r.frId, vars: vars(r, `Admin approval of ${kind} ${id}`), nextAction: { title: `Approve ${kind} ${id} – ${r.atmId}`, ownerId: cfg.approverEmployeeId, dueHours: 24, priority: 'High' } })
      if (ev.task) r.taskRefs.push(ev.task.taskId)
      await r.save(sess())
      await audit({ entity: kind, ref: id, action: `${kind} submitted for approval`, detail: remark, before: { status: prev }, after: { status: r.status } })
      return r.toObject()
    })
  }

  async function returnForCorrection(id: string, reason: string) {
    return withTransaction(async () => {
      const actor = currentActor()
      const r = await load(id)
      if (r.status !== 'Pending Verification' && r.status !== 'Pending Approval') throw conflict(`Cannot return a ${r.status} record.`, 'INVALID_STATE')
      assertNotOwnRecord(r.trail, `${kind} ${id}`)
      const prev = r.status
      r.status = 'Returned for Correction'
      Object.assign(r.trail, { returnedBy: actor.userId, returnedByName: actor.name, returnReason: reason })
      log(r, 'Returned for Correction', reason)
      const ev = await emitWorkflow({ module: wf, event: 'Return', refId: id, frId: r.frId, vars: vars(r, 'Franchise to correct and resubmit'), nextAction: { title: `Follow up correction of ${kind} ${id} with ${r.franchiseName}`, dueHours: 48 } })
      if (ev.task) r.taskRefs.push(ev.task.taskId)
      await r.save(sess())
      await audit({ entity: kind, ref: id, action: `${kind} returned for correction`, detail: reason, before: { status: prev }, after: { status: r.status } })
      return r.toObject()
    })
  }

  /** Admin approval → Approved + Locked in the master. */
  async function approve(id: string, remark?: string) {
    return withTransaction(async () => {
      const actor = currentActor()
      const r = await load(id)
      if (r.status !== 'Pending Approval') throw conflict(`Only Pending Approval records can be approved (now ${r.status}).`, 'INVALID_STATE')
      assertIndependentApprover(r.trail, `${kind} ${id}`)
      r.status = 'Approved'
      r.locked = true
      Object.assign(r.trail, { approvedBy: actor.userId, approvedByName: actor.name, approvedAt: new Date() })
      log(r, 'Approved', remark)
      log(r, 'Locked', `Saved & locked in ${meta.master}`, 'System')
      r.versions.push({ version: r.version, at: new Date(), by: actor.userId, byName: actor.name, reason: 'Approved & locked', snapshot: snapshot(r.toObject()) })
      await emitWorkflow({ module: wf, event: 'Approve', refId: id, frId: r.frId, vars: vars(r, '—') })
      await r.save(sess())
      await audit({ entity: kind, ref: id, action: `${kind} approved & locked`, detail: remark, before: { status: 'Pending Approval', locked: false }, after: { status: r.status, locked: true } })
      return r.toObject()
    })
  }

  async function reject(id: string, reason: string) {
    return withTransaction(async () => {
      const actor = currentActor()
      const r = await load(id)
      if (r.status !== 'Pending Verification' && r.status !== 'Pending Approval') throw conflict(`Cannot reject a ${r.status} record.`, 'INVALID_STATE')
      assertNotOwnRecord(r.trail, `${kind} ${id}`)
      const prev = r.status
      r.status = 'Rejected'
      r.rejectReason = reason
      Object.assign(r.trail, { returnedBy: actor.userId, returnedByName: actor.name, returnReason: reason })
      log(r, 'Rejected', reason)
      await emitWorkflow({ module: wf, event: 'Reject', refId: id, frId: r.frId, vars: vars(r, '—') })
      await r.save(sess())
      await audit({ entity: kind, ref: id, action: `${kind} rejected`, detail: reason, before: { status: prev }, after: { status: r.status } })
      return r.toObject()
    })
  }

  /**
   * client 15.12.2026 (Sumit's CBR list has Delete): removes a record that never reached the books — Draft, Returned for
   * Correction or Rejected only. Pending / approved records cannot be deleted. The whole record goes to the audit log.
   */
  async function remove(id: string, reason: string) {
    return withTransaction(async () => {
      const r = await load(id)
      if (!['Draft', 'Returned for Correction', 'Rejected'].includes(r.status)) throw conflict(`A ${r.status} record cannot be deleted — only Draft, Returned or Rejected records.`, 'INVALID_STATE')
      const before = r.toObject()
      await M.deleteOne({ recordId: id }, sess())
      await audit({ entity: kind, ref: id, action: `${kind} record deleted`, detail: reason, before, after: undefined })
      return { ok: true as const, recordId: id }
    })
  }

  /** Admin-only controlled correction of an approved / locked record: reason + new version + history. */
  async function correct(id: string, field: CorrectableKey, value: string | number, reason: string) {
    return withTransaction(async () => {
      const actor = currentActor()
      const r = await load(id)
      if (!r.locked) throw conflict('Controlled correction applies to approved (locked) records only.', 'NOT_LOCKED')
      const def = CORRECTABLE.find((c) => c.key === field && (!c.kinds || c.kinds.includes(kind)))
      if (!def) throw badRequest('This field cannot be corrected.', undefined, 'FIELD_NOT_CORRECTABLE')
      let next: string | number
      if (def.num) {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw badRequest('Enter a valid non-negative amount in paise.', undefined, 'INVALID_AMOUNT')
        next = value
      } else {
        next = String(value).trim()
        if ((field === 'date' || field === 'lastDate') && !/^\d{4}-\d{2}-\d{2}$/.test(next)) throw badRequest('Expected YYYY-MM-DD', undefined, 'INVALID_DATE')
      }
      const oldValue = String((r as any)[field] ?? '')
      if (String(next) === oldValue) throw badRequest('New value is the same as the old value.', undefined, 'NO_CHANGE')
      const before = snapshot(r.toObject())
      ;(r as any)[field] = next
      if (field === 'amountPaise') r.denominations = [] // denomination split no longer matches the corrected amount
      r.version += 1
      r.modifications.push({ at: new Date(), by: actor.userId, byName: actor.name, field: def.label, oldValue, newValue: String(next), reason, version: r.version })
      r.versions.push({ version: r.version, at: new Date(), by: actor.userId, byName: actor.name, reason: `Controlled correction: ${def.label} — ${reason}`, snapshot: snapshot(r.toObject()) })
      log(r, 'Locked', `Controlled correction v${r.version}: ${def.label} ${oldValue} → ${next}`)
      await r.save(sess())
      await audit({ entity: kind, ref: id, action: 'Controlled correction', detail: `${def.label}: ${oldValue} → ${next} · ${reason}`, before, after: snapshot(r.toObject()) })
      return r.toObject()
    })
  }

  /** Document upload / replace / delete with history. On a locked record only via Admin with a reason (new version). */
  async function docAction(id: string, action: 'Uploaded' | 'Replaced' | 'Deleted', d: { fileId?: string; oldFileId?: string }, reason: string | undefined, opts: { franchiseId?: string; mayControl: boolean }) {
    return withTransaction(async () => {
      const actor = currentActor()
      const r = await load(id)
      if (opts.franchiseId && r.frId !== opts.franchiseId) throw notFound(`${kind} record`)
      if (r.status === 'Rejected') throw conflict('Rejected records are read-only.', 'READ_ONLY')
      const why = reason?.trim() ?? ''
      if (r.locked) {
        if (!opts.mayControl) throw forbidden('Record is locked — only an Admin can change its documents (controlled correction).', 'RECORD_LOCKED')
        if (!why) throw badRequest('Record is locked — a reason is required (controlled correction).', undefined, 'REASON_REQUIRED')
      } else if (!editable(r.status) && !opts.mayControl) throw conflict(`${id} is ${r.status}; documents can no longer be changed.`, 'NOT_EDITABLE')
      const before = snapshot(r.toObject())
      let oldName = '—'
      let label = ''
      if (action === 'Uploaded') {
        const [doc] = await docRefs([d.fileId!], actor, `${kind.replace(/\s+/g, '')}Record`)
        if (r.documents.some((x) => x.fileId === doc!.fileId)) throw conflict('Document already attached', 'DUPLICATE_DOCUMENT')
        r.documents.push(doc!)
        label = doc!.name
      } else {
        const old = r.documents.find((x) => x.fileId === d.oldFileId)
        if (!old) throw notFound('Document')
        oldName = old.name
        if (action === 'Deleted') {
          r.documents = r.documents.filter((x) => x.fileId !== old.fileId)
          label = old.name
        } else {
          const [doc] = await docRefs([d.fileId!], actor, `${kind.replace(/\s+/g, '')}Record`)
          r.documents = r.documents.map((x) => (x.fileId === old.fileId ? doc! : x))
          label = `${old.name} → ${doc!.name}`
        }
      }
      r.docHistory.push({ at: new Date(), by: actor.name, name: label, fileId: d.fileId ?? d.oldFileId ?? '', action, reason: why || undefined })
      if (r.locked) {
        r.version += 1
        r.modifications.push({ at: new Date(), by: actor.userId, byName: actor.name, field: 'Supporting Documents', oldValue: oldName, newValue: action === 'Deleted' ? '(deleted)' : label, reason: why, version: r.version })
        r.versions.push({ version: r.version, at: new Date(), by: actor.userId, byName: actor.name, reason: `Document ${action.toLowerCase()} — ${why}`, snapshot: snapshot(r.toObject()) })
      }
      await r.save(sess())
      await audit({ entity: kind, ref: id, action: `Document ${action.toLowerCase()}${r.locked ? ' (controlled)' : ''}`, detail: `${label}${why ? ` · ${why}` : ''}`, before, after: snapshot(r.toObject()) })
      return r.toObject()
    })
  }

  function filterOf(q: Partial<ListQuery>, scope: Record<string, unknown>): FilterQuery<CashRecordDoc> {
    const f: FilterQuery<CashRecordDoc> = { ...scope, ...textFilter(q.q, ['recordId', 'atmId', 'siteId', 'franchiseName']) }
    if (q.status) f.status = q.status as CashStatus
    if (q.frId && !scope.frId) f.frId = q.frId
    if (q.atmId) f.atmId = q.atmId.toUpperCase()
    if (q.siteId) f.siteId = q.siteId
    if (q.locked !== undefined) f.locked = q.locked
    if (q.from || q.to) f.date = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
    return f
  }

  const list = (q: ListQuery, scope: Record<string, unknown>) => paginate(M, filterOf(q, scope), q, { defaultSort: '-date' })

  async function get(id: string, scope: Record<string, unknown>) {
    const r = await M.findOne({ recordId: id, ...scope }).lean()
    if (!r) throw notFound(`${kind} record`)
    return r
  }

  /** Register summary: counts per status + approved totals (paise). */
  async function summary(q: Partial<ListQuery>, scope: Record<string, unknown>) {
    const f = filterOf({ ...q, status: undefined }, scope)
    const rows = await M.aggregate<{ _id: string; count: number; amountPaise: number; withdrawalPaise: number; indentPaise: number }>([
      { $match: f },
      { $group: { _id: '$status', count: { $sum: 1 }, amountPaise: { $sum: '$amountPaise' }, withdrawalPaise: { $sum: '$cashWithdrawalPaise' }, indentPaise: { $sum: '$dailyIndentPaise' } } },
    ])
    const byStatus = Object.fromEntries(CASH_STATUSES.map((s) => [s, 0])) as Record<CashStatus, number>
    for (const r of rows) byStatus[r._id as CashStatus] = r.count
    const approved = rows.find((r) => r._id === 'Approved')
    return {
      kind, master: meta.master, funding: meta.funding, total: rows.reduce((s, r) => s + r.count, 0), byStatus,
      pendingVerification: byStatus['Pending Verification'], pendingApproval: byStatus['Pending Approval'],
      approvedAmountPaise: approved?.amountPaise ?? 0, approvedWithdrawalPaise: approved?.withdrawalPaise ?? 0, approvedIndentPaise: approved?.indentPaise ?? 0,
    }
  }

  /** Day-wise totals of the master (daily register view). */
  async function daily(q: Partial<ListQuery>, scope: Record<string, unknown>) {
    const f = filterOf(q, scope)
    if (!q.status) f.status = { $nin: ['Draft', 'Rejected'] }
    const rows = await M.aggregate<{ _id: string; records: number; amountPaise: number; withdrawalPaise: number; indentPaise: number; atms: string[] }>([
      { $match: f },
      { $group: { _id: '$date', records: { $sum: 1 }, amountPaise: { $sum: '$amountPaise' }, withdrawalPaise: { $sum: '$cashWithdrawalPaise' }, indentPaise: { $sum: '$dailyIndentPaise' }, atms: { $addToSet: '$atmId' } } },
      { $sort: { _id: -1 } },
    ])
    return { kind, items: rows.map((r) => ({ date: r._id, records: r.records, atms: r.atms.length, amountPaise: r.amountPaise, cashWithdrawalPaise: r.withdrawalPaise, dailyIndentPaise: r.indentPaise })) }
  }

  /** Consolidated per ATM (master records that count: submitted onward, never Draft / Rejected). */
  async function consolidated(q: Partial<ListQuery>, scope: Record<string, unknown>) {
    const f = filterOf(q, scope)
    if (!q.status) f.status = { $nin: ['Draft', 'Rejected'] }
    const rows = await M.aggregate([
      { $match: f },
      { $sort: { date: 1 } },
      {
        $group: {
          _id: '$atmId', siteId: { $first: '$siteId' }, frId: { $first: '$frId' }, franchiseName: { $first: '$franchiseName' }, records: { $sum: 1 },
          amountPaise: { $sum: '$amountPaise' }, cashWithdrawalPaise: { $sum: '$cashWithdrawalPaise' }, dailyIndentPaise: { $sum: '$dailyIndentPaise' },
          openingBalancePaise: { $first: '$openingBalancePaise' }, firstDate: { $first: '$date' }, lastDate: { $last: '$date' },
          approved: { $sum: { $cond: [{ $eq: ['$status', 'Approved'] }, 1, 0] } },
        },
      },
      { $sort: { _id: 1 } },
    ])
    return {
      kind,
      items: rows.map((r: any) => ({
        atmId: r._id, siteId: r.siteId, frId: r.frId, franchiseName: r.franchiseName, records: r.records, approved: r.approved, firstDate: r.firstDate, lastDate: r.lastDate,
        amountPaise: r.amountPaise, cashWithdrawalPaise: r.cashWithdrawalPaise, dailyIndentPaise: r.dailyIndentPaise,
        ...(kind === 'Cash Loading' ? { openingBalancePaise: r.openingBalancePaise, balancePaise: r.openingBalancePaise + r.amountPaise - r.cashWithdrawalPaise } : {}),
      })),
    }
  }

  /** UAT 15.12.2026 (WLA Account Based box): the ATM's opening balance for a date = the closing balance of its latest
   *  earlier entry (any status except Rejected). Also returns the site's default box type for the form. */
  async function openingFor(atmRef: string, date: string, scope: { frId?: string } = {}) {
    const { site, snap } = await checkSiteFor(kind, atmRef, label)
    if (scope.frId && snap.frId !== scope.frId) throw forbidden('This ATM belongs to another franchise.', 'NOT_OWN_FRANCHISE')
    const prev = await M.findOne(
      { atmId: snap.atmId, date: { $lt: date }, status: { $ne: 'Rejected' }, closingBalancePaise: { $type: 'number' } },
      { recordId: 1, date: 1, closingBalancePaise: 1 },
      sess(),
    ).sort({ date: -1, createdAt: -1 }).lean()
    return {
      atmId: snap.atmId, date, boxType: boxTypeOfSite(site),
      openingBalancePaise: prev?.closingBalancePaise ?? null, fromRecordId: prev?.recordId ?? null, fromDate: prev?.date ?? null,
    }
  }

  return { remove, openingFor, kind, meta, model: M, load, createDraft, updateDraft, submit, submitForApproval, verify, returnForCorrection, approve, reject, correct, docAction, list, get, summary, daily, consolidated }
}
export type CashEngine = ReturnType<typeof makeCashEngine>
export type { Actor }
