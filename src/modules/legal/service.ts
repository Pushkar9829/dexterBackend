import { sess, withTransaction } from '../../db/transaction.js'
import { recomputeByRef, recomputeSteps } from '../sites/flow.js'
import { afterLegalChange } from '../sites/lifecycle.js'
import { currentActor, getContext } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { assertMaster } from '../../lib/masters.js'
import { DAY } from '../../lib/misc.js'
import { esignProvider } from '../../providers/esign.js'
import { audit } from '../audit/service.js'
import { Franchise } from '../franchises/model.js'
import { KycCase } from '../onboarding/model.js'
import { BizProject } from '../projects/model.js'
import { bizId, isoDay, notifyRecipients, resolveSite, resolveSitePair } from '../projects/common.js'
import { LEGAL_DOCS, Site, type LegalDocKey, type LegalTrack, type SiteDoc } from '../sites/model.js'
import { withAtmMapping } from '../sites/service.js'
import { User } from '../users/model.js'
import { Task } from '../workflow/model.js'
import { emitWorkflow } from '../workflow/service.js'
import { escapeRegex } from '../../lib/pagination.js'
import { PvcPerson } from './pvcModel.js'
import {
  DOC_META, DOC_SEQUENCE, LegalCheque, LegalDocument, LegalEvent, LegalOtherDoc, LegalPvc, LegalSiteProfile, OTHER_REASON_STATUSES, PVC_LOCKED_STATUSES, SITE_LEGAL_KEY,
  type AuditSource, type ChequeDoc, type CourierEntry, type FileRef, type DocKind, type LegalDocDoc, type OtherDocDoc, type OtherStatus, type PvcDoc, type Signatory, type SignedUpload,
} from './model.js'

const actorRole = () => {
  const a = currentActor()
  return a.role === 'Franchisee' ? 'Franchisee' : String(a.role)
}

export async function logEvent(e: { ref: string; siteId?: string; event: string; outcome: string; context: string; version?: string; source?: AuditSource; note?: string; at?: Date }) {
  const a = currentActor()
  const ctx = getContext()
  await LegalEvent.create([{ eventId: await bizId('LEGEV', 'LEV', 6), at: e.at ?? new Date(), actor: a.name, actorUserId: a.userId, role: actorRole(), source: e.source ?? 'Workspace', ip: ctx?.ip, userAgent: ctx?.userAgent, ...e }], sess())
}

/**
 * One LOI number per site: the number Legal issues the LOI under is written to the site's project record (Site Master /
 * Projects / installation search read it there) and replaces the provisional number on the franchise's KYC case.
 * Never overwrites a number already set by hand; a number used by another site is left alone (unique index).
 */
async function syncLoiNumber(siteId: string, frId: string, loi?: string) {
  const n = (loi ?? '').trim()
  if (!n) return
  const p = await BizProject.findOne({ siteId }, { loiNumber: 1 }, sess()).lean()
  if (p && !p.loiNumber && !(await BizProject.exists({ siteId: { $ne: siteId }, loiNumber: n }).session(sess().session ?? null))) {
    await BizProject.updateOne({ siteId }, { $set: { loiNumber: n, updatedBy: currentActor().name } }, sess())
  }
  await KycCase.updateMany({ franchiseId: frId, $or: [{ loi: { $exists: false } }, { loi: '' }, { loi: /^LOI-(APP|FR)-/ }, { loi: `LOI-${siteId}` }], loi: { $ne: n } }, { $set: { loi: n } }, sess())
}

const nextVersion = (v: string) => `v${(Number(v.replace(/^v/, '')) || 1) + 1}.0`
const docIdOf = (kind: DocKind, siteId: string) => `LEG-${kind}-${siteId}`
const franchiseName = async (frId: string) => (await Franchise.findOne({ frId }, { name: 1 }, sess()).lean())?.name ?? frId
const wfVars = (d: Pick<LegalDocDoc, 'siteId' | 'atmId' | 'siteLoi'>, frName: string, status: string) => ({ Site_ID: d.siteId, ATM_ID: d.atmId, Site_LOI_Number: d.siteLoi ?? `LOI-${d.siteId}`, Franchise_Name: frName, Current_Status: status })

/**
 * Mirror a legal document's state into the Site Master legal tracker (sites.legal[key]) and complete the
 * site's "legal" step when all five documents are final. Written directly (not via sites.updateLegal) so the
 * workflow events are emitted once — by this module.
 */
export async function syncSiteLegal(siteId: string, kind: DocKind, patch: Partial<Pick<LegalTrack, 'upload' | 'verification' | 'final' | 'fileId' | 'remark'>>) {
  const key = SITE_LEGAL_KEY[kind]
  if (!key) return
  const s = await Site.findOne({ siteId }, null, sess())
  if (!s) return
  const a = currentActor()
  const prev: LegalTrack = s.legal?.[key] ?? { upload: 'Pending', verification: 'Pending', final: 'Pending' }
  const next: LegalTrack = { ...prev, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), updatedAt: new Date(), updatedBy: a.name }
  if (patch.upload === 'Uploaded') next.uploadedBy = a.userId
  if (patch.verification && patch.verification !== 'Pending') next.verifiedBy = a.userId
  s.legal = { ...s.legal, [key]: next } as Record<LegalDocKey, LegalTrack>
  s.markModified('legal')
  const allDone = LEGAL_DOCS.every((d) => s.legal[d]?.final === 'Complete')
  if (s.steps?.legal) {
    // All five documents final is not the whole Legal step (UAT 08.12: also Apna App shared + CLF approved) —
    // recomputeSteps() completes it from sites/flow.ts. Here we only start it, or reopen it when a document is undone.
    const want = !allDone && s.steps.legal.status === 'Completed' ? 'In Progress' : s.steps.legal.status === 'Not Started' ? 'In Progress' : s.steps.legal.status
    if (want !== s.steps.legal.status) {
      s.steps = { ...s.steps, legal: { ...s.steps.legal, status: want, since: new Date(), updatedAt: new Date(), updatedBy: a.name } }
      s.markModified('steps')
    }
  }
  await s.save(sess())
  await audit({ entity: 'Site', ref: siteId, action: `Legal ${key} synced from Legal workspace`, before: { [key]: prev }, after: { [key]: next } })
  await recomputeSteps(siteId)
  if (key === 'LOI') await afterLegalChange(siteId)
}

async function loadDoc(docId: string) {
  const d = await LegalDocument.findOne({ docId }, null, sess())
  if (!d) throw notFound('Legal document')
  return d
}

/** Done = the Legal record is Approved OR the Site Master tracker is Complete (KYC / PVC complete outside Legal documents). */
export function readiness(docs: Pick<LegalDocDoc, 'kind' | 'status'>[], legal?: Partial<Record<LegalDocKey, Pick<LegalTrack, 'final'> | undefined>> | null) {
  const done = (k: DocKind) => docs.find((d) => d.kind === k)?.status === 'Approved' || (!!SITE_LEGAL_KEY[k] && legal?.[SITE_LEGAL_KEY[k]!]?.final === 'Complete')
  const approved = DOC_SEQUENCE.filter(done).length
  const next = DOC_SEQUENCE.find((k) => !done(k))
  return { approved, total: DOC_SEQUENCE.length, needAction: DOC_SEQUENCE.length - approved, cleared: approved === DOC_SEQUENCE.length, nextInSequence: next ?? null, compliance: approved === DOC_SEQUENCE.length ? 'Legally cleared' : 'Compliance pending' }
}

export type UploadInput = { siteRef: string; kind: DocKind; fileId?: string; fileName: string; fileSizeKb: number; siteLoi?: string; remarks?: string; linkStatus?: string }

/** Workspace upload of a signed document → Under Review (creates the document on first upload). */
export async function workspaceUpload(input: UploadInput) {
  return withTransaction(async () => {
    const site = await resolveSite(input.siteRef)
    const a = currentActor()
    const m = DOC_META[input.kind]
    const now = new Date()
    let d = await LegalDocument.findOne({ siteId: site.siteId, kind: input.kind }, null, sess())
    const note = input.kind === 'AGR' || input.kind === 'MFA' || input.kind === 'SMFA' ? `${input.remarks ? `${input.remarks} ` : ''}(Status: ${input.linkStatus || 'Shared'})` : input.remarks
    if (d) {
      if (d.status === 'Approved' || d.locked) throw conflict(`${m.short} is approved and locked. Share a revision to correct it.`, 'LOCKED')
      if (d.status === 'Under Review') throw conflict(`${m.short} is already under review — the file cannot be replaced during review`, 'INVALID_STATE')
      d.uploads.push({ uploadId: `${d.docId}-S${d.uploads.length + 1}`, version: d.version, fileId: input.fileId, file: input.fileName, sizeKb: input.fileSizeKb, uploadedAt: now, by: a.name, byUserId: a.userId, source: 'Workspace' })
      d.status = 'Under Review'
      d.feedback = undefined
      if (input.siteLoi) d.siteLoi = input.siteLoi
      await d.save(sess())
      await logEvent({ ref: d.docId, siteId: site.siteId, event: 'Uploaded', outcome: 'Received', context: `${m.short} uploaded · ${input.fileName}`, version: d.version, note })
    } else {
      const docId = docIdOf(input.kind, site.siteId)
      const [created] = await LegalDocument.create(
        [{
          docId, siteId: site.siteId, atmId: site.atmId, frId: site.frId, siteLoi: input.siteLoi ?? `LOI-${site.siteId}`, kind: input.kind, status: 'Under Review', version: 'v1.0', dueDate: isoDay(now.getTime() + 7 * DAY),
          instructions: `${m.title} uploaded from workspace.`, versions: [{ version: 'v1.0', fileId: input.fileId, file: input.fileName, pages: m.pages, createdAt: now, createdBy: a.name }],
          uploads: [{ uploadId: `${docId}-S1`, version: 'v1.0', fileId: input.fileId, file: input.fileName, sizeKb: input.fileSizeKb, uploadedAt: now, by: a.name, byUserId: a.userId, source: 'Workspace' }], couriers: [], locked: false, createdBy: a.userId,
        }],
        sess(),
      )
      d = created!
      await logEvent({ ref: docId, siteId: site.siteId, event: 'Created', outcome: 'Received', context: `${m.short} created and uploaded · ${input.fileName}`, version: 'v1.0', note })
    }
    await syncSiteLegal(site.siteId, input.kind, { upload: 'Uploaded', verification: 'Pending', final: 'Pending', fileId: input.fileId })
    if (input.kind === 'LOI') await syncLoiNumber(site.siteId, site.frId, d!.siteLoi)
    await audit({ entity: 'LegalDocument', ref: d!.docId, action: `${m.short} uploaded (Under Review)`, after: { status: d!.status, version: d!.version, file: input.fileName } })
    await emitWorkflow({ module: 'Legal', event: 'Submit', refId: d!.docId, frId: site.frId, vars: wfVars(d!, await franchiseName(site.frId), 'Under Review'), nextAction: { title: `Verify ${m.short} for ${site.siteId}`, dueHours: 48 } })
    return d!.toObject()
  })
}

/** Legal shares an original (first issue) for signature — status Action Required. */
export async function issueOriginal(input: { siteRef: string; kind: DocKind; instructions: string; dueDate: string; fileId?: string; fileName?: string; siteLoi?: string }) {
  return withTransaction(async () => {
    const site = await resolveSite(input.siteRef)
    if (await LegalDocument.exists({ siteId: site.siteId, kind: input.kind }).session(sess().session ?? null)) throw conflict(`${DOC_META[input.kind].short} already exists for ${site.siteId}; share a revision instead`, 'DUPLICATE')
    const a = currentActor()
    const m = DOC_META[input.kind]
    const now = new Date()
    const docId = docIdOf(input.kind, site.siteId)
    const [d] = await LegalDocument.create(
      [{ docId, siteId: site.siteId, atmId: site.atmId, frId: site.frId, siteLoi: input.siteLoi ?? `LOI-${site.siteId}`, kind: input.kind, status: 'Action Required', version: 'v1.0', dueDate: input.dueDate, instructions: input.instructions, versions: [{ version: 'v1.0', fileId: input.fileId, file: input.fileName ?? `${m.stem}_${site.siteId}_v1.pdf`, pages: m.pages, createdAt: now, createdBy: a.name, sharedAt: now }], uploads: [], couriers: [], locked: false, createdBy: a.userId }],
      sess(),
    )
    await logEvent({ ref: docId, siteId: site.siteId, event: 'Shared', outcome: 'Delivered', context: `Original ${m.short} shared with the franchise`, version: 'v1.0', note: input.instructions })
    if (input.kind === 'LOI') await syncLoiNumber(site.siteId, site.frId, d!.siteLoi)
    await audit({ entity: 'LegalDocument', ref: docId, action: `${m.short} original shared`, after: d!.toObject() })
    const users = await User.find({ franchiseId: site.frId, role: 'Franchisee', status: 'Active' }, { userId: 1, email: 1 }, sess()).lean()
    await notifyRecipients({ module: 'Legal', refId: docId, text: `Sign and upload ${m.short} for ${site.siteId} by ${input.dueDate}`, recipients: users.map((u) => ({ userId: u.userId, email: u.email })), push: true })
    return d!.toObject()
  })
}

/** Franchisee mobile-app submission of the signed copy → Under Review (file locked during review). */
export async function submitSignedUpload(docId: string, frId: string, file: { fileId?: string; name: string; sizeKb: number }) {
  return withTransaction(async () => {
    const d = await loadDoc(docId)
    if (d.frId !== frId) throw notFound('Legal document')
    if (d.status === 'Under Review' || d.status === 'Approved' || d.locked) throw conflict(d.status === 'Approved' ? 'Document is already approved' : 'Document is under review — the file cannot be replaced now', 'INVALID_STATE')
    const a = currentActor()
    const up: SignedUpload = { uploadId: `${d.docId}-S${d.uploads.length + 1}`, version: d.version, fileId: file.fileId, file: file.name, sizeKb: file.sizeKb, uploadedAt: new Date(), by: a.name, byUserId: a.userId, source: 'Mobile app' }
    d.uploads.push(up)
    d.status = 'Under Review'
    await d.save(sess())
    await logEvent({ ref: d.docId, siteId: d.siteId, event: 'Uploaded', outcome: 'Received', context: `Signed PDF · ${file.name}`, version: d.version, source: 'Mobile app' })
    await syncSiteLegal(d.siteId, d.kind, { upload: 'Uploaded', verification: 'Pending', final: 'Pending', fileId: file.fileId })
    await audit({ entity: 'LegalDocument', ref: d.docId, action: 'Signed copy submitted (mobile app)', after: { status: d.status, upload: up } })
    await emitWorkflow({ module: 'Legal', event: 'Submit', refId: d.docId, frId: d.frId, vars: wfVars(d, await franchiseName(d.frId), 'Under Review'), nextAction: { title: `Verify ${DOC_META[d.kind].short} for ${d.siteId}`, dueHours: 48 } })
    return d.toObject()
  })
}

/** Approve / reject the pending signed upload. Maker-checker: the uploader cannot review. Approval locks the document. */
export async function reviewUpload(docId: string, decision: 'Approved' | 'Rejected', reason?: string) {
  return withTransaction(async () => {
    const d = await loadDoc(docId)
    const up = d.uploads.find((u) => u.version === d.version && !u.decision)
    if (d.status !== 'Under Review' || !up) throw conflict('There is no signed upload awaiting review', 'INVALID_STATE')
    if (decision === 'Rejected' && !reason?.trim()) throw badRequest('A rejection reason is required', undefined, 'REASON_REQUIRED')
    const a = currentActor()
    if (up.byUserId === a.userId) throw forbidden('Maker-checker: you cannot review a document you uploaded.', 'MAKER_CHECKER')
    const before = d.toObject()
    const now = new Date()
    up.decision = decision
    up.reason = reason
    up.reviewer = a.name
    up.reviewerUserId = a.userId
    up.reviewedAt = now
    d.markModified('uploads')
    d.status = decision === 'Approved' ? 'Approved' : 'Resubmission Required'
    d.feedback = decision === 'Rejected' ? reason : undefined
    if (decision === 'Approved') {
      d.locked = true
      d.approvedAt = now
      d.approvedBy = a.userId
    }
    await d.save(sess())
    await logEvent({ ref: d.docId, siteId: d.siteId, event: decision, outcome: decision, context: 'Signed PDF', version: d.version, note: reason })
    await syncSiteLegal(d.siteId, d.kind, decision === 'Approved' ? { verification: 'Verified', final: 'Complete', remark: reason } : { verification: 'Re-upload Required', final: 'Pending', remark: reason })
    await audit({ entity: 'LegalDocument', ref: d.docId, action: `Signed ${DOC_META[d.kind].short} ${decision.toLowerCase()}`, detail: reason, before: { status: before.status }, after: { status: d.status, locked: d.locked } })
    const m = DOC_META[d.kind]
    await emitWorkflow({
      module: 'Legal', event: decision === 'Approved' ? 'Approve' : 'Reject', refId: d.docId, frId: d.frId,
      vars: { ...wfVars(d, await franchiseName(d.frId), decision === 'Approved' ? 'Approved' : 'Resubmission Required'), Pending_Action: decision === 'Rejected' ? `Re-upload ${m.short} (${reason})` : undefined },
      nextAction: decision === 'Rejected' ? { title: `Re-upload ${m.short} (signed copy rejected)`, dueHours: 72 } : undefined,
    })
    return d.toObject()
  })
}

/**
 * Controlled correction: supersede the current version with a revised original (unlocks; reason mandatory).
 * Allowed while a signed copy is Under Review (Legal Edit): that pending upload is closed as "Superseded" (never
 * decided), its review task is closed, and the new version starts its normal flow (Action Required).
 */
export async function shareRevision(docId: string, input: { instructions: string; dueDate: string; reason: string; fileId?: string; fileName?: string }) {
  return withTransaction(async () => {
    const d = await loadDoc(docId)
    const a = currentActor()
    const before = d.toObject()
    const v = nextVersion(d.version)
    const now = new Date()
    const m = DOC_META[d.kind]
    const wasUnderReview = d.status === 'Under Review'
    const pending = wasUnderReview ? d.uploads.filter((u) => !u.decision) : []
    for (const up of pending) {
      up.decision = 'Superseded'
      up.reason = input.reason
      up.reviewer = a.name
      up.reviewerUserId = a.userId
      up.reviewedAt = now
    }
    if (pending.length) d.markModified('uploads')
    for (const ver of d.versions) if (!ver.superseded?.on) ver.superseded = { on: now, reason: input.reason }
    d.versions.push({ version: v, fileId: input.fileId, file: input.fileName ?? `${m.stem}_${d.siteId}_${v.replace('.0', '')}.pdf`, pages: m.pages, createdAt: now, createdBy: a.name, sharedAt: now })
    d.markModified('versions')
    const wasApproved = d.status === 'Approved'
    d.version = v
    d.status = 'Action Required'
    d.dueDate = input.dueDate
    d.instructions = input.instructions
    d.feedback = undefined
    d.locked = false
    await d.save(sess())
    for (const up of pending) {
      await logEvent({ ref: d.docId, siteId: d.siteId, event: 'Superseded', outcome: 'Superseded', context: `Signed upload under review (${up.file}) superseded by revision ${v}`, version: up.version, note: input.reason })
      await audit({ entity: 'LegalDocument', ref: d.docId, action: `Signed upload ${up.uploadId} superseded while under review`, detail: input.reason, before: { status: 'Under Review', upload: { uploadId: up.uploadId, decision: null } }, after: { upload: { uploadId: up.uploadId, decision: 'Superseded' } } })
    }
    await logEvent({ ref: d.docId, siteId: d.siteId, event: 'Superseded', outcome: 'Superseded', context: `${before.version} replaced · ${input.reason}`, version: before.version })
    await logEvent({ ref: d.docId, siteId: d.siteId, event: 'Shared', outcome: 'Delivered', context: 'Revised original', version: v, note: input.instructions })
    if (wasApproved || wasUnderReview) await syncSiteLegal(d.siteId, d.kind, { upload: 'Pending', verification: 'Pending', final: 'Pending', remark: `Revision ${v}: ${input.reason}` })
    await audit({ entity: 'LegalDocument', ref: d.docId, action: `Revision ${v} shared`, detail: input.reason, before: { version: before.version, status: before.status }, after: { version: v, status: d.status } })
    // The open "Verify …" task of the superseded upload is cancelled (no new task: the franchise signs the revision).
    if (wasUnderReview)
      for (const t of await Task.find({ refId: d.docId, status: { $in: ['Pending', 'In Progress', 'Overdue'] } }, null, sess())) {
        t.status = 'Cancelled'
        t.history.push({ at: now, by: a.name, text: `Cancelled: upload superseded by revision ${v}` })
        await t.save(sess())
      }
    return d.toObject()
  })
}

export async function sendReminder(docId: string) {
  return withTransaction(async () => {
    const d = await loadDoc(docId)
    if (d.status === 'Approved' || d.status === 'Under Review') throw conflict('Nothing is pending from the franchise', 'INVALID_STATE')
    const users = await User.find({ franchiseId: d.frId, role: 'Franchisee', status: 'Active' }, { userId: 1, email: 1 }, sess()).lean()
    const text = d.status === 'Resubmission Required' ? `Resubmit the ${DOC_META[d.kind].short}: ${d.feedback ?? 'see review feedback'}` : `Sign and upload ${DOC_META[d.kind].short} ${d.version} by ${d.dueDate}`
    await notifyRecipients({ module: 'Legal', refId: d.docId, text, recipients: users.map((u) => ({ userId: u.userId, email: u.email })), push: true })
    await logEvent({ ref: d.docId, siteId: d.siteId, event: 'Reminder sent', outcome: 'Delivered', context: `To franchise ${d.frId}`, version: d.version, note: text })
    await audit({ entity: 'LegalDocument', ref: d.docId, action: 'Reminder sent', detail: text })
    return { sent: users.length, text }
  })
}

export async function recordAccess(docId: string, kind: 'Viewed' | 'Downloaded', source: AuditSource) {
  const d = await loadDoc(docId)
  await logEvent({ ref: docId, siteId: d.siteId, event: kind, outcome: kind === 'Viewed' ? 'Opened' : 'Saved', context: `${DOC_META[d.kind].short} · ${d.version}.pdf`, version: d.version, source })
  return { ok: true }
}

// ── Originals courier tracking ──
export async function addCourier(docId: string, c: Omit<CourierEntry, 'courierId' | 'status' | 'by' | 'dispatchedAt'> & { dispatchedAt?: string }) {
  return withTransaction(async () => {
    const d = await loadDoc(docId)
    c.direction = (await assertMaster('legalCourierDirections', c.direction, { field: 'direction' }))!
    const entry: CourierEntry = { ...c, courierId: `${d.docId}-C${d.couriers.length + 1}`, dispatchedAt: c.dispatchedAt ? new Date(c.dispatchedAt) : new Date(), status: 'Dispatched', by: currentActor().name }
    d.couriers.push(entry)
    await d.save(sess())
    await logEvent({ ref: d.docId, siteId: d.siteId, event: 'Original dispatched', outcome: 'Dispatched', context: `${c.direction} · ${c.courier} AWB ${c.awb}`, version: d.version, note: c.remark })
    await audit({ entity: 'LegalDocument', ref: d.docId, action: 'Original courier dispatched', after: entry })
    return d.toObject()
  })
}
export async function updateCourier(docId: string, courierId: string, patch: { status: CourierEntry['status']; deliveredAt?: string; receivedBy?: string; remark?: string }) {
  return withTransaction(async () => {
    const d = await loadDoc(docId)
    const c = d.couriers.find((x) => x.courierId === courierId)
    if (!c) throw notFound('Courier entry')
    const before = JSON.parse(JSON.stringify(c))
    c.status = patch.status
    if (patch.status === 'Delivered') c.deliveredAt = patch.deliveredAt ? new Date(patch.deliveredAt) : new Date()
    if (patch.receivedBy) c.receivedBy = patch.receivedBy
    if (patch.remark) c.remark = patch.remark
    d.markModified('couriers')
    await d.save(sess())
    await logEvent({ ref: d.docId, siteId: d.siteId, event: `Original ${patch.status.toLowerCase()}`, outcome: patch.status, context: `${c.courier} AWB ${c.awb}`, version: d.version, note: patch.remark })
    await audit({ entity: 'LegalDocument', ref: d.docId, action: `Courier ${courierId} → ${patch.status}`, before, after: c })
    return d.toObject()
  })
}

// ── e-Sign (agreements) ──
export async function requestESign(docId: string) {
  return withTransaction(async () => {
    const d = await loadDoc(docId)
    if (d.kind !== 'AGR') throw badRequest('e-Sign is available for agreements only', undefined, 'ESIGN_NOT_SUPPORTED')
    if (d.status === 'Approved') throw conflict('Agreement is already approved', 'INVALID_STATE')
    const fr = await Franchise.findOne({ frId: d.frId }, { name: 1, owner: 1, contactEmail: 1, contactMobile: 1 }, sess()).lean()
    const sig = (await LegalSiteProfile.findOne({ siteId: d.siteId }, { signatory: 1 }, sess()).lean())?.signatory
    const signer = sig?.name ? { name: sig.name, email: sig.email || fr?.contactEmail, mobile: sig.mobile || fr?.contactMobile } : { name: derivedSignatory(fr?.name) ?? d.frId, email: fr?.contactEmail, mobile: fr?.contactMobile }
    const r = await esignProvider().request({ documentRef: d.docId, fileId: d.versions.at(-1)?.fileId, signer, reason: `Franchise agreement ${d.version}` })
    if (!r.ok) throw badRequest(r.error ?? 'e-Sign request failed', undefined, 'ESIGN_FAILED')
    d.esign = { requestId: r.requestId, status: r.status, requestedAt: new Date(), requestedBy: currentActor().name }
    await d.save(sess())
    await logEvent({ ref: d.docId, siteId: d.siteId, event: 'e-Sign requested', outcome: r.status, context: `Request ${r.requestId}`, version: d.version })
    await audit({ entity: 'LegalDocument', ref: d.docId, action: 'e-Sign requested', after: d.esign })
    return { ...d.toObject(), signingUrl: r.signingUrl }
  })
}
export async function refreshESign(docId: string) {
  return withTransaction(async () => {
    const d = await loadDoc(docId)
    if (!d.esign) throw badRequest('No e-Sign request for this document', undefined, 'NO_ESIGN')
    const s = await esignProvider().status(d.esign.requestId)
    if (s.status !== d.esign.status) {
      d.esign = { ...d.esign, status: s.status, signedAt: s.signedAt }
      await d.save(sess())
      await logEvent({ ref: d.docId, siteId: d.siteId, event: `e-Sign ${s.status.toLowerCase()}`, outcome: s.status, context: `Request ${s.requestId}`, version: d.version })
    }
    return d.toObject()
  })
}

/** Fallback signatory text when none is recorded for the site (labelled "Derived" in responses). */
const derivedSignatory = (frName?: string) => (frName ? `${frName} (authorised signatory)` : undefined)

/**
 * Signatory of a site: the recorded authorised signatory, else the derived "<franchise> (authorised signatory)".
 * `signatory` stays a display string (v1 compatible); `signatoryDetails` carries the recorded fields.
 */
export async function signatoryOf(siteId: string, frName?: string) {
  const p = await LegalSiteProfile.findOne({ siteId }, { signatory: 1 }, sess()).lean()
  const s = p?.signatory?.name ? p.signatory : undefined
  return {
    signatory: s ? s.name : derivedSignatory(frName),
    signatorySource: s ? ('Recorded' as const) : frName ? ('Derived' as const) : null,
    signatoryDetails: s ? { name: s.name, designation: s.designation, mobile: s.mobile, email: s.email, updatedAt: s.updatedAt, updatedBy: s.updatedBy } : null,
  }
}

/**
 * Franchise name + signatory display for a page of documents, in two batched reads (franchises by frId, signatory
 * profiles by siteId) instead of one site lookup per row. Same rule as `signatoryOf`: the recorded signatory, else the
 * derived "<franchise> (authorised signatory)".
 */
export async function withDocNames<T extends { siteId: string; frId?: string }>(docs: T[]) {
  const frIds = [...new Set(docs.map((d) => d.frId).filter((x): x is string => !!x))]
  const siteIds = [...new Set(docs.map((d) => d.siteId))]
  const [frs, profiles] = await Promise.all([
    frIds.length ? Franchise.find({ frId: { $in: frIds } }, { frId: 1, name: 1 }).lean() : [],
    siteIds.length ? LegalSiteProfile.find({ siteId: { $in: siteIds }, 'signatory.name': { $nin: [null, ''] } }, { siteId: 1, 'signatory.name': 1 }).lean() : [],
  ])
  const names = new Map(frs.map((f) => [f.frId, f.name]))
  const sigs = new Map(profiles.map((p) => [p.siteId, p.signatory!.name]))
  return docs.map((d) => {
    const franchiseName = d.frId ? names.get(d.frId) : undefined
    const recorded = sigs.get(d.siteId)
    return { ...d, franchiseName: franchiseName ?? null, signatory: recorded ?? derivedSignatory(franchiseName) ?? null, signatorySource: recorded ? ('Recorded' as const) : franchiseName ? ('Derived' as const) : null }
  })
}

/** Record / change the authorised signatory of a franchise site (Legal Edit). Audited and logged on the site. */
export async function setSignatory(ref: string, input: Signatory) {
  return withTransaction(async () => {
    const site = await resolveSite(ref)
    const a = currentActor()
    const before = await LegalSiteProfile.findOne({ siteId: site.siteId }, null, sess()).lean()
    const sig = { name: input.name.trim(), designation: input.designation.trim(), mobile: input.mobile.trim(), email: input.email.trim().toLowerCase(), updatedAt: new Date(), updatedBy: a.name, updatedByUserId: a.userId }
    const p = await LegalSiteProfile.findOneAndUpdate({ siteId: site.siteId }, { $set: { frId: site.frId, signatory: sig } }, { upsert: true, new: true, ...sess() }).lean()
    const prev = before?.signatory
    await logEvent({ ref: `SITE-${site.siteId}`, siteId: site.siteId, event: prev ? 'Signatory changed' : 'Signatory recorded', outcome: 'Recorded', context: `${sig.name}${sig.designation ? `, ${sig.designation}` : ''}`, note: prev ? `Was ${prev.name}${prev.designation ? `, ${prev.designation}` : ''}` : undefined })
    await audit({ entity: 'LegalSiteProfile', ref: site.siteId, action: prev ? 'Authorised signatory changed' : 'Authorised signatory recorded', before: prev ? { signatory: { name: prev.name, designation: prev.designation, mobile: prev.mobile, email: prev.email } } : undefined, after: { signatory: input } })
    return { siteId: site.siteId, ...(await signatoryOf(site.siteId, await franchiseName(site.frId))), profile: p }
  })
}

export async function siteRecord(ref: string) {
  const site = await resolveSite(ref)
  await withAtmMapping([site])
  const docs = await LegalDocument.find({ siteId: site.siteId }).lean()
  const fr = await Franchise.findOne({ frId: site.frId }, { name: 1, tier: 1, owner: 1, atms: 1, contactEmail: 1, contactMobile: 1 }).lean()
  return {
    site: { siteId: site.siteId, atmId: site.atmId, atmMappedAt: site.atmMappedAt ?? null, atmMappedBy: site.atmMappedBy ?? null, frId: site.frId, franchiseName: fr?.name, ...(await signatoryOf(site.siteId, fr?.name)), relationshipManager: fr?.owner, contact: { phone: fr?.contactMobile ?? null, email: fr?.contactEmail ?? null }, location: site.location, address: site.address, state: site.state, district: site.district, pin: site.pin, model: site.siteType, legal: site.legal },
    docs: docs.sort((a, b) => DOC_SEQUENCE.indexOf(a.kind) - DOC_SEQUENCE.indexOf(b.kind)),
    readiness: readiness(docs, site.legal),
    cheques: await LegalCheque.find({ siteId: site.siteId, deleted: false }).lean(),
    pvc: await LegalPvc.find({ siteId: site.siteId, deleted: false }).lean(),
    otherDocs: await LegalOtherDoc.find({ siteId: site.siteId, deleted: false }).lean(),
  }
}

export async function overview() {
  const [byStatus, byKind, overdue] = await Promise.all([
    LegalDocument.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    LegalDocument.aggregate([{ $group: { _id: { kind: '$kind', status: '$status' }, count: { $sum: 1 } } }]),
    LegalDocument.countDocuments({ status: { $in: ['Action Required', 'Resubmission Required'] }, dueDate: { $lt: isoDay() } }),
  ])
  const sites = await LegalDocument.distinct('siteId')
  const cleared = (await LegalDocument.aggregate([{ $match: { kind: { $in: DOC_SEQUENCE }, status: 'Approved' } }, { $group: { _id: '$siteId', n: { $sum: 1 } } }, { $match: { n: DOC_SEQUENCE.length } }])).length
  return {
    byStatus: Object.fromEntries(byStatus.map((r) => [r._id, r.count])),
    byKind: byKind.map((r) => ({ kind: r._id.kind, status: r._id.status, count: r.count })),
    overdue,
    sites: sites.length,
    sitesCleared: cleared,
    cheques: await LegalCheque.countDocuments({ deleted: false }),
    chequesPendingAck: await LegalCheque.countDocuments({ deleted: false, acknowledgement: 'Pending' }),
    pvcExpiringIn30Days: await LegalPvc.countDocuments({ deleted: false, expiryDate: { $gte: isoDay(), $lte: isoDay(Date.now() + 30 * DAY) } }),
    otherDocsPendingReview: await LegalOtherDoc.countDocuments({ deleted: false, status: 'Pending Review' }),
  }
}

// ── Registers: cheques / PVC / other documents ──
type SiteFields = { siteId: string; atmId: string; frId: string }
async function siteFields(siteId?: string, atmId?: string): Promise<SiteFields & { site: SiteDoc }> {
  const site = await resolveSitePair(siteId, atmId)
  return { siteId: site.siteId, atmId: site.atmId, frId: site.frId, site }
}

export async function createCheque(input: Omit<ChequeDoc, 'chequeId' | 'siteId' | 'atmId' | 'frId' | 'deleted' | 'createdBy' | 'createdAt' | 'updatedAt'> & { siteId?: string; atmId?: string }) {
  return withTransaction(async () => {
    // admin-editable masters: ACTIVE values on create
    input.type = (await assertMaster('chequePartyTypes', input.type, { field: 'type' }))!
    input.dispatchedTo = (await assertMaster('chequeDispatchTo', input.dispatchedTo, { field: 'dispatchedTo' })) ?? ''
    input.documentType = (await assertMaster('chequeDocTypes', input.documentType, { field: 'documentType' }))!
    const { site: _s, ...sf } = await siteFields(input.siteId, input.atmId)
    const chequeId = await bizId('LEGCHQ', 'CHQ', 5)
    const [doc] = await LegalCheque.create([{ ...input, ...sf, franchiseeName: input.franchiseeName || (await franchiseName(sf.frId)), chequeId, deleted: false, createdBy: currentActor().userId }], sess())
    await logEvent({ ref: chequeId, siteId: sf.siteId, event: 'Created', outcome: 'Recorded', context: `Cheque collection · ${input.chequeEntries.length} cheque(s)` })
    await audit({ entity: 'LegalCheque', ref: chequeId, action: 'Cheque record created', after: doc!.toObject() })
    return doc!.toObject()
  })
}
export async function updateCheque(chequeId: string, patch: Partial<ChequeDoc>) {
  return withTransaction(async () => {
    const d = await LegalCheque.findOne({ chequeId, deleted: false }, null, sess())
    if (!d) throw notFound('Cheque record')
    const before = d.toObject()
    const { chequeId: _c, siteId: _s, atmId: _a, frId: _f, deleted: _d, createdBy: _cb, ...rest } = patch
    // edit: the record's unchanged stored value stays valid even when the admin deactivated it
    if (rest.type !== undefined) rest.type = (await assertMaster('chequePartyTypes', rest.type, { allowStored: d.type, field: 'type' }))!
    if (rest.dispatchedTo !== undefined) rest.dispatchedTo = (await assertMaster('chequeDispatchTo', rest.dispatchedTo, { allowStored: d.dispatchedTo, field: 'dispatchedTo' })) ?? ''
    if (rest.documentType !== undefined) rest.documentType = (await assertMaster('chequeDocTypes', rest.documentType, { allowStored: d.documentType, field: 'documentType' }))!
    // Site Closure: an entry's return-to-FR state is system-owned (closure + postal) — an edit keeps it by cheque no.
    if (rest.chequeEntries) rest.chequeEntries = rest.chequeEntries.map((e) => ({ ...e, return: d.chequeEntries.find((x) => x.chequeNumber === e.chequeNumber)?.return }))
    Object.assign(d, rest, { updatedBy: currentActor().userId })
    await d.save(sess())
    await logEvent({ ref: chequeId, siteId: d.siteId, event: 'Updated', outcome: d.acknowledgement, context: Object.keys(rest).join(', ') })
    await audit({ entity: 'LegalCheque', ref: chequeId, action: 'Cheque record updated', before, after: d.toObject() })
    return d.toObject()
  })
}
/**
 * Franchisee sends a security cheque from the app (UAT 04.12.2026): cheque no., bank, a/c, purpose (amount is always 0
 * for a security cheque), the scanned cheque, and how it was dispatched (courier / Speed Post, docket no., receipt photo).
 * The site's cheque record gets the new entry (one is created if the site has none); acknowledgement goes back to
 * Pending so the Postal team → Legal / cheque team → Admin chain picks it up, and the CRM gets a task.
 */
export async function myAddCheque(frId: string, x: { siteId: string; chequeNumber: string; bankName: string; accountNumber: string; allottedTo: ChequeDoc['chequeEntries'][number]['allottedTo']; purpose: string; courierName: string; docketNumber: string; dispatchDate: string; chequeFile?: FileRef; receiptFile?: FileRef }) {
  return withTransaction(async () => {
    const { site: _s, ...sf } = await siteFields(x.siteId)
    if (sf.frId !== frId) throw forbidden('This site is not mapped to your franchise')
    const a = currentActor()
    const entry = { bankName: x.bankName, accountNumber: x.accountNumber, chequeNumber: x.chequeNumber, allottedTo: x.allottedTo, purpose: x.purpose, amount: 0, source: 'Mobile app' }
    const dispatch = { frBankName: x.bankName, frPod: x.docketNumber, frPodDate: x.dispatchDate, courierName: x.courierName, ...(x.receiptFile ? { courierReceipt: x.receiptFile } : {}), acknowledgement: 'Pending' as const, dispatchedBy: a.name }
    const docs = x.chequeFile ? [x.chequeFile] : []
    let d = (await LegalCheque.findOne({ siteId: sf.siteId, frId, deleted: false }, null, sess())) ?? undefined
    if (d) {
      if (d.chequeEntries.some((e) => e.chequeNumber === x.chequeNumber)) throw conflict(`Cheque ${x.chequeNumber} is already on this site's record`, 'DUPLICATE')
      const before = d.toObject()
      d.chequeEntries.push({ ...entry, sn: d.chequeEntries.length + 1 })
      d.documents.push(...docs)
      Object.assign(d, dispatch, { remark: `${x.purpose} · sent by ${x.courierName} ${x.docketNumber} (franchise app)`, updatedBy: a.userId })
      await d.save(sess())
      await audit({ entity: 'LegalCheque', ref: d.chequeId, action: 'Cheque added from the franchise app', before, after: d.toObject() })
    } else {
      const chequeId = await bizId('LEGCHQ', 'CHQ', 5)
      ;[d] = await LegalCheque.create(
        [{
          ...sf, chequeId, franchiseeName: await franchiseName(frId), mobileNumber: '', model: '', type: 'FR', hitachiChequeNumber: x.allottedTo === 'Hitachi' || x.allottedTo === 'Both' ? x.chequeNumber : '', dexterChequeNumber: x.allottedTo === 'Dexter' || x.allottedTo === 'Both' ? x.chequeNumber : '',
          podToBank: '', bankPodDate: '', receivedBy: '', documentType: 'Cheque Scan PDF', documents: docs, handoverStaff: '', remark: `${x.purpose} · sent by ${x.courierName} ${x.docketNumber} (franchise app)`,
          chequeEntries: [{ ...entry, sn: 1 }], ...dispatch, deleted: false, createdBy: a.userId,
        }],
        sess(),
      )
      await audit({ entity: 'LegalCheque', ref: d!.chequeId, action: 'Cheque record created from the franchise app', after: d!.toObject() })
    }
    await logEvent({ ref: d!.chequeId, siteId: sf.siteId, event: 'Submitted', outcome: 'Pending', context: `Cheque ${x.chequeNumber} (${x.bankName}) sent by ${x.courierName}, docket ${x.docketNumber}`, source: 'Mobile app' })
    await emitWorkflow({
      module: 'Legal', event: 'Submit', refId: d!.chequeId, frId,
      vars: { Site_ID: sf.siteId, ATM_ID: sf.atmId, Franchise_Name: await franchiseName(frId), Current_Status: 'Pending', Pending_Action: `Receive security cheque ${x.chequeNumber}` },
      nextAction: { title: `Receive security cheque ${x.chequeNumber} (${x.courierName} ${x.docketNumber}) for ${sf.siteId}`, dueHours: 72 },
    })
    return d!.toObject()
  })
}
/** Soft delete of a legal register record (cheque / PVC / other document): reason mandatory, audited, event logged. */
async function softDeleteLegal(kind: 'cheque' | 'pvc' | 'other', id: string, reason: string) {
  const cfg = {
    cheque: { M: LegalCheque as unknown as typeof LegalPvc, key: 'chequeId', label: 'Cheque record', entity: 'LegalCheque' },
    pvc: { M: LegalPvc, key: 'pvcId', label: 'PVC record', entity: 'LegalPvc' },
    other: { M: LegalOtherDoc as unknown as typeof LegalPvc, key: 'otherId', label: 'Document', entity: 'LegalOtherDoc' },
  }[kind]
  return withTransaction(async () => {
    const a = currentActor()
    const d = await cfg.M.findOneAndUpdate({ [cfg.key]: id, deleted: false }, { $set: { deleted: true, deletedAt: new Date(), deletedBy: a.userId, deleteReason: reason, updatedBy: a.userId } }, { new: true, ...sess() }).lean()
    if (!d) throw notFound(cfg.label)
    await logEvent({ ref: id, siteId: d.siteId, event: 'Deleted', outcome: 'Soft-deleted', context: reason })
    await audit({ entity: cfg.entity, ref: id, action: `${cfg.label} deleted (soft)`, detail: reason })
    return { deleted: true, id, reason }
  })
}
export const deleteCheque = (chequeId: string, reason: string) => softDeleteLegal('cheque', chequeId, reason)
export async function deletePvc(pvcId: string, reason: string) {
  const d = await LegalPvc.findOne({ pvcId, deleted: false }, { status: 1 }).lean()
  if (d && PVC_LOCKED_STATUSES.includes(d.status)) throw conflict(`PVC ${pvcId} is ${d.status.toLowerCase()} and locked: it cannot be deleted. Request a modification instead.`, 'LOCKED')
  return softDeleteLegal('pvc', pvcId, reason)
}
export const deleteOtherDoc = (otherId: string, reason: string) => softDeleteLegal('other', otherId, reason)

export async function createPvc(input: Omit<PvcDoc, 'pvcId' | 'siteId' | 'atmId' | 'frId' | 'deleted' | 'createdBy' | 'createdAt' | 'updatedAt' | 'siteLoi' | 'franchiseName'> & { siteId?: string; atmId?: string; siteLoi?: string; franchiseName?: string }) {
  if (!input.siteId && !input.atmId && input.personId) return createPersonPvc(input as typeof input & { personId: string })
  return withTransaction(async () => {
    const { site: _s, ...sf } = await siteFields(input.siteId, input.atmId)
    const pvcId = await bizId('LEGPVC', 'PVC', 5)
    const [doc] = await LegalPvc.create([{ ...input, ...sf, siteLoi: input.siteLoi ?? `LOI-${sf.siteId}`, franchiseName: input.franchiseName || (await franchiseName(sf.frId)), pvcId, deleted: false, createdBy: currentActor().userId }], sess())
    await logEvent({ ref: pvcId, siteId: sf.siteId, event: 'Created', outcome: input.status, context: `PVC ${input.pvcDate || '—'} → ${input.expiryDate || '—'}` })
    await audit({ entity: 'LegalPvc', ref: pvcId, action: 'PVC record created', after: doc!.toObject() })
    await recomputeByRef({ siteId: doc!.siteId, atmId: doc!.atmId })
    return doc!.toObject()
  })
}
/** PVC of an MF / SMF / Employee / Vendor from the PVC person register (no site): name, mobile, email and type come from the person. */
async function createPersonPvc(input: Partial<PvcDoc> & { personId: string; status: PvcDoc['status'] }) {
  return withTransaction(async () => {
    const person = await PvcPerson.findOne({ personId: input.personId }, null, sess()).lean()
    if (!person) throw notFound('PVC person')
    const pvcId = await bizId('LEGPVC', 'PVC', 5)
    const [doc] = await LegalPvc.create(
      [{
        ...input, pvcId, siteId: '', siteLoi: '', atmId: '', frId: person.frId ?? '', franchiseName: person.name, mobileNumber: input.mobileNumber || person.mobile || '', email: input.email || person.email || '',
        type: person.personType, model: input.model ?? '', deleted: false, createdBy: currentActor().userId,
      }],
      sess(),
    )
    await logEvent({ ref: pvcId, siteId: '', event: 'Created', outcome: input.status, context: `PVC ${person.personType} ${person.name} · ${input.pvcDate || '—'} → ${input.expiryDate || '—'}` })
    await audit({ entity: 'LegalPvc', ref: pvcId, action: 'PVC record created (person)', after: doc!.toObject() })
    return doc!.toObject()
  })
}
export async function updatePvc(pvcId: string, patch: Partial<PvcDoc>) {
  return withTransaction(async () => {
    const d = await LegalPvc.findOne({ pvcId, deleted: false }, null, sess())
    if (!d) throw notFound('PVC record')
    const before = d.toObject()
    const { pvcId: _p, siteId: _s, atmId: _a, frId: _f, deleted: _d, createdBy: _cb, versions: _v, modificationReason: _m, ...rest } = patch
    // Active / Expired certificates are locked (spec §18): only the remark and the person link may change.
    if (PVC_LOCKED_STATUSES.includes(d.status)) {
      const changed = Object.entries(rest).filter(([k, v]) => v !== undefined && !['remark', 'personId'].includes(k) && String((before as Record<string, unknown>)[k] ?? '') !== String(v ?? '')).map(([k]) => k)
      if (changed.length) throw conflict(`PVC ${pvcId} is ${d.status.toLowerCase()} and locked (${changed.join(', ')} cannot change). Request a modification to correct it.`, 'LOCKED', { fields: changed })
    }
    Object.assign(d, rest, { updatedBy: currentActor().userId })
    await d.save(sess())
    await logEvent({ ref: pvcId, siteId: d.siteId, event: 'Updated', outcome: d.status, context: Object.keys(rest).join(', ') })
    await audit({ entity: 'LegalPvc', ref: pvcId, action: 'PVC record updated', before, after: d.toObject() })
    await recomputeByRef({ siteId: d.siteId, atmId: d.atmId })
    return d.toObject()
  })
}

/**
 * Unlock an Active / Expired site PVC for correction (Legal Approve; reason mandatory). The locked values are kept
 * in `versions` (never overwritten) and the record goes back to Pending so a corrected certificate can be recorded.
 */
export async function requestPvcModification(pvcId: string, reason: string) {
  return withTransaction(async () => {
    const d = await LegalPvc.findOne({ pvcId, deleted: false }, null, sess())
    if (!d) throw notFound('PVC record')
    if (!PVC_LOCKED_STATUSES.includes(d.status)) throw conflict(`PVC ${pvcId} is ${d.status.toLowerCase()}; it is not locked`, 'INVALID_STATE')
    const a = currentActor()
    const before = d.status
    d.versions = [...(d.versions ?? []), { pvcDate: d.pvcDate, expiryDate: d.expiryDate, status: d.status, fileId: d.fileId, fileName: d.fileName, fileSizeKb: d.fileSizeKb, remark: d.remark, at: new Date(), by: a.name, reason }]
    d.status = 'Pending'
    d.modificationReason = reason
    d.updatedBy = a.userId
    await d.save(sess())
    await logEvent({ ref: pvcId, siteId: d.siteId, event: 'PVC_MODIFICATION_REQUESTED', outcome: 'Pending', context: `${before} → Pending (version ${d.versions.length} kept)`, note: reason })
    await audit({ entity: 'LegalPvc', ref: pvcId, action: 'PVC modification requested (unlocked)', detail: reason, before: { status: before }, after: { status: d.status } })
    await recomputeByRef({ siteId: d.siteId, atmId: d.atmId })
    return d.toObject()
  })
}

export async function createOtherDoc(input: Omit<OtherDocDoc, 'otherId' | 'siteId' | 'atmId' | 'frId' | 'deleted' | 'createdBy' | 'createdAt' | 'updatedAt' | 'status' | 'verifiedBy' | 'verificationDate' | 'franchiseeName'> & { siteId?: string; atmId?: string; franchiseeName?: string }) {
  return withTransaction(async () => {
    input.category = (await assertMaster('legalOtherCategories', input.category, { field: 'category' }))!
    input.noticeType = await assertMaster('noticeTypes', input.noticeType, { field: 'noticeType' })
    const { site: _s, ...sf } = await siteFields(input.siteId, input.atmId)
    const otherId = await bizId('LEGOTH', 'ODC', 5)
    const [doc] = await LegalOtherDoc.create([{ ...input, ...sf, franchiseeName: input.franchiseeName || (await franchiseName(sf.frId)), otherId, status: 'Pending Review', deleted: false, createdBy: currentActor().userId }], sess())
    await logEvent({ ref: otherId, siteId: sf.siteId, event: 'Created', outcome: 'Pending Review', context: `${input.category} · ${input.docTitle}` })
    await audit({ entity: 'LegalOtherDoc', ref: otherId, action: 'Document recorded', after: doc!.toObject() })
    return doc!.toObject()
  })
}
/**
 * Update an other-document record. Field edits need Legal Edit and are refused once Verified (locked); saving a
 * Returned record sends it back to Pending Review. `status` (+ `statusReason`) sets the status by hand:
 * Legal Edit or Approve; Verified needs Approve and keeps maker-checker (not the person who recorded / edited it);
 * Returned ('Action Required') and Archived need a reason. Every status change is audited and logged.
 */
export async function updateOtherDoc(otherId: string, patch: Partial<OtherDocDoc> & { statusReason?: string }, rights: { edit: boolean; approve: boolean } = { edit: true, approve: false }) {
  return withTransaction(async () => {
    const d = await LegalOtherDoc.findOne({ otherId, deleted: false }, null, sess())
    if (!d) throw notFound('Document')
    const a = currentActor()
    const { otherId: _o, siteId: _s, atmId: _a, frId: _f, deleted: _d, createdBy: _cb, status: wanted, statusReason, verifiedBy: _vb, verificationDate: _vd, statusChangedAt: _sca, statusChangedBy: _scb, ...rest } = patch
    if (rest.category !== undefined) rest.category = (await assertMaster('legalOtherCategories', rest.category, { allowStored: d.category, field: 'category' }))!
    if (rest.noticeType !== undefined) rest.noticeType = await assertMaster('noticeTypes', rest.noticeType, { allowStored: d.noticeType, field: 'noticeType' })
    const fields = Object.keys(rest).filter((k) => (rest as Record<string, unknown>)[k] !== undefined)
    if (fields.length && !rights.edit) throw forbidden('Your role can change the status only; editing the details needs the Legal Edit right.', 'FORBIDDEN')
    if (fields.length && d.status === 'Verified') throw conflict('Verified documents are locked', 'LOCKED')
    const statusChange = wanted !== undefined && wanted !== d.status
    const before = d.toObject()
    if (statusChange) {
      if (wanted === 'Verified') {
        if (!rights.approve) throw forbidden('Verifying a document needs the Legal Approve right.', 'FORBIDDEN')
        if (d.createdBy === a.userId || d.updatedBy === a.userId) throw forbidden('Maker-checker: you cannot verify a document you recorded.', 'MAKER_CHECKER')
      }
      if (OTHER_REASON_STATUSES.includes(wanted) && !statusReason?.trim()) throw badRequest(`A reason is required to set the status to ${wanted === 'Action Required' ? 'Returned' : wanted}`, undefined, 'REASON_REQUIRED')
    }
    if (fields.length) Object.assign(d, rest, { updatedBy: a.userId })
    if (statusChange) {
      d.status = wanted!
      d.statusReason = statusReason?.trim() || undefined
      d.statusChangedAt = new Date()
      d.statusChangedBy = a.name
      if (wanted === 'Verified') {
        d.verifiedBy = a.name
        d.verificationDate = isoDay()
      }
      if (wanted === 'Action Required' && statusReason?.trim()) d.remark = statusReason.trim()
    } else if (fields.length && d.status === 'Action Required') d.status = 'Pending Review'
    await d.save(sess())
    if (statusChange) {
      const label = (s: OtherStatus) => (s === 'Action Required' ? 'Returned' : s)
      await logEvent({ ref: otherId, siteId: d.siteId, event: 'Status changed', outcome: wanted!, context: `${label(before.status)} → ${label(wanted!)} · ${d.category} · ${d.docTitle}`, note: statusReason?.trim() || undefined })
      await audit({ entity: 'LegalOtherDoc', ref: otherId, action: `Document status set to ${label(wanted!)}`, detail: statusReason?.trim() || undefined, before: { status: before.status }, after: { status: d.status } })
    }
    if (fields.length) await audit({ entity: 'LegalOtherDoc', ref: otherId, action: 'Document updated', before, after: d.toObject() })
    return d.toObject()
  })
}
/** Verify / return a document. Maker-checker: the creator cannot verify. */
export async function verifyOtherDoc(otherId: string, decision: 'Verified' | 'Action Required', remark?: string) {
  return withTransaction(async () => {
    const d = await LegalOtherDoc.findOne({ otherId, deleted: false }, null, sess())
    if (!d) throw notFound('Document')
    if (d.status !== 'Pending Review') throw conflict(`Document is ${d.status}`, 'INVALID_STATE')
    const a = currentActor()
    if (d.createdBy === a.userId || d.updatedBy === a.userId) throw forbidden('Maker-checker: you cannot verify a document you recorded.', 'MAKER_CHECKER')
    if (decision === 'Action Required' && !remark?.trim()) throw badRequest('A remark is required', undefined, 'REASON_REQUIRED')
    const before = d.status
    d.status = decision
    if (decision === 'Verified') {
      d.verifiedBy = a.name
      d.verificationDate = isoDay()
    }
    if (remark) d.remark = remark
    await d.save(sess())
    await logEvent({ ref: otherId, siteId: d.siteId, event: decision, outcome: decision, context: `${d.category} · ${d.docTitle}`, note: remark })
    await audit({ entity: 'LegalOtherDoc', ref: otherId, action: `Document ${decision === 'Verified' ? 'verified' : 'returned'}`, before: { status: before }, after: { status: d.status } })
    return d.toObject()
  })
}

/** Daily sweep: other documents past expiry → Expired (archived records are left as they are). */
export async function expireOtherDocs(today = isoDay()) {
  const r = await LegalOtherDoc.updateMany({ deleted: false, status: { $nin: ['Expired', 'Archived'] }, expiryDate: { $ne: '', $lt: today } }, { status: 'Expired' })
  return { expired: r.modifiedCount }
}

/**
 * Free-text search for the legal documents list: document / site / ATM / franchise / LOI ids, plus sites whose
 * location / district / state / address match, franchises whose name matches, and sites whose recorded signatory
 * matches (name, designation, mobile, email). The derived signatory is the franchise name, so it is covered too.
 */
export async function docSearchFilter(q?: string): Promise<Record<string, unknown>> {
  const text = q?.trim()
  if (!text) return {}
  const rx = new RegExp(escapeRegex(text), 'i')
  const [sites, frs, sigs] = await Promise.all([
    Site.find({ $or: [{ location: rx }, { district: rx }, { state: rx }, { address: rx }, { pin: rx }] }, { siteId: 1 }).limit(5000).lean(),
    Franchise.find({ name: rx }, { frId: 1 }).limit(2000).lean(),
    LegalSiteProfile.find({ $or: [{ 'signatory.name': rx }, { 'signatory.designation': rx }, { 'signatory.mobile': rx }, { 'signatory.email': rx }] }, { siteId: 1 }).limit(5000).lean(),
  ])
  const siteIds = [...new Set([...sites, ...sigs].map((s) => s.siteId))]
  const or: Record<string, unknown>[] = ['docId', 'siteId', 'atmId', 'frId', 'siteLoi'].map((f) => ({ [f]: rx }))
  if (siteIds.length) or.push({ siteId: { $in: siteIds } })
  if (frs.length) or.push({ frId: { $in: frs.map((f) => f.frId) } })
  return { $or: or }
}
