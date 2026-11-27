import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { DAY } from '../../lib/misc.js'
import { esignProvider } from '../../providers/esign.js'
import { audit } from '../audit/service.js'
import { Franchise } from '../franchises/model.js'
import { bizId, isoDay, notifyRecipients, resolveSite, resolveSitePair } from '../projects/common.js'
import { LEGAL_DOCS, Site, type LegalDocKey, type LegalTrack, type SiteDoc } from '../sites/model.js'
import { User } from '../users/model.js'
import { emitWorkflow } from '../workflow/service.js'
import {
  DOC_META, DOC_SEQUENCE, LegalCheque, LegalDocument, LegalEvent, LegalOtherDoc, LegalPvc, SITE_LEGAL_KEY,
  type AuditSource, type ChequeDoc, type CourierEntry, type DocKind, type LegalDocDoc, type OtherDocDoc, type PvcDoc, type SignedUpload,
} from './model.js'

const actorRole = () => {
  const a = currentActor()
  return a.role === 'Franchisee' ? 'Franchisee' : String(a.role)
}

export async function logEvent(e: { ref: string; siteId?: string; event: string; outcome: string; context: string; version?: string; source?: AuditSource; note?: string; at?: Date }) {
  const a = currentActor()
  await LegalEvent.create([{ eventId: await bizId('LEGEV', 'LEV', 6), at: e.at ?? new Date(), actor: a.name, actorUserId: a.userId, role: actorRole(), source: e.source ?? 'Workspace', ...e }], sess())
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
    const want = allDone ? 'Completed' : s.steps.legal.status === 'Completed' ? 'In Progress' : s.steps.legal.status === 'Not Started' ? 'In Progress' : s.steps.legal.status
    if (want !== s.steps.legal.status) {
      s.steps = { ...s.steps, legal: { ...s.steps.legal, status: want, since: new Date(), updatedAt: new Date(), updatedBy: a.name } }
      s.markModified('steps')
    }
  }
  await s.save(sess())
  await audit({ entity: 'Site', ref: siteId, action: `Legal ${key} synced from Legal workspace`, before: { [key]: prev }, after: { [key]: next } })
}

/** The per-site sequence: a document can be submitted only after the previous one in LOI → AFF → AGR → KYC → PVC is approved. */
async function assertSequence(siteId: string, kind: DocKind) {
  const i = DOC_SEQUENCE.indexOf(kind)
  if (i <= 0) return
  const prevKind = DOC_SEQUENCE[i - 1]!
  const prev = await LegalDocument.findOne({ siteId, kind: prevKind }, { status: 1 }, sess()).lean()
  if (prev?.status !== 'Approved') throw conflict(`${DOC_META[kind].short} can be submitted only after the ${DOC_META[prevKind].short} is approved`, 'LEGAL_SEQUENCE', { required: prevKind, current: prev?.status ?? 'Not started' })
}

async function loadDoc(docId: string) {
  const d = await LegalDocument.findOne({ docId }, null, sess())
  if (!d) throw notFound('Legal document')
  return d
}

export function readiness(docs: Pick<LegalDocDoc, 'kind' | 'status'>[]) {
  const req = DOC_SEQUENCE.map((k) => docs.find((d) => d.kind === k))
  const approved = req.filter((d) => d?.status === 'Approved').length
  const next = DOC_SEQUENCE.find((k, i) => req[i]?.status !== 'Approved')
  return { approved, total: DOC_SEQUENCE.length, needAction: DOC_SEQUENCE.length - approved, cleared: approved === DOC_SEQUENCE.length, nextInSequence: next ?? null, compliance: approved === DOC_SEQUENCE.length ? 'Legally cleared' : 'Compliance pending' }
}

export type UploadInput = { siteRef: string; kind: DocKind; fileId?: string; fileName: string; fileSizeKb: number; siteLoi?: string; remarks?: string; linkStatus?: string }

/** Workspace upload of a signed document → Under Review (creates the document on first upload). */
export async function workspaceUpload(input: UploadInput) {
  return withTransaction(async () => {
    const site = await resolveSite(input.siteRef)
    await assertSequence(site.siteId, input.kind)
    const a = currentActor()
    const m = DOC_META[input.kind]
    const now = new Date()
    let d = await LegalDocument.findOne({ siteId: site.siteId, kind: input.kind }, null, sess())
    const note = input.kind === 'AGR' ? `${input.remarks ? `${input.remarks} ` : ''}(Status: ${input.linkStatus || 'Shared'})` : input.remarks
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
    await assertSequence(d.siteId, d.kind)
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

/** Controlled correction: supersede the current version with a revised original (unlocks; reason mandatory). */
export async function shareRevision(docId: string, input: { instructions: string; dueDate: string; reason: string; fileId?: string; fileName?: string }) {
  return withTransaction(async () => {
    const d = await loadDoc(docId)
    if (d.status === 'Under Review') throw conflict('Decide the pending upload before sharing a revision', 'INVALID_STATE')
    const a = currentActor()
    const before = d.toObject()
    const v = nextVersion(d.version)
    const now = new Date()
    const m = DOC_META[d.kind]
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
    await logEvent({ ref: d.docId, siteId: d.siteId, event: 'Superseded', outcome: 'Superseded', context: `${before.version} replaced · ${input.reason}`, version: before.version })
    await logEvent({ ref: d.docId, siteId: d.siteId, event: 'Shared', outcome: 'Delivered', context: 'Revised original', version: v, note: input.instructions })
    if (wasApproved) await syncSiteLegal(d.siteId, d.kind, { upload: 'Pending', verification: 'Pending', final: 'Pending', remark: `Revision ${v}: ${input.reason}` })
    await audit({ entity: 'LegalDocument', ref: d.docId, action: `Revision ${v} shared`, detail: input.reason, before: { version: before.version, status: before.status }, after: { version: v, status: d.status } })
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
    const fr = await Franchise.findOne({ frId: d.frId }, { owner: 1, contactEmail: 1, contactMobile: 1 }, sess()).lean()
    const r = await esignProvider().request({ documentRef: d.docId, fileId: d.versions.at(-1)?.fileId, signer: { name: fr?.name ? `${fr.name} (authorised signatory)` : d.frId, email: fr?.contactEmail, mobile: fr?.contactMobile }, reason: `Franchise agreement ${d.version}` })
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

export async function siteRecord(ref: string) {
  const site = await resolveSite(ref)
  const docs = await LegalDocument.find({ siteId: site.siteId }).lean()
  const fr = await Franchise.findOne({ frId: site.frId }, { name: 1, tier: 1, owner: 1, atms: 1, contactEmail: 1, contactMobile: 1 }).lean()
  return {
    site: { siteId: site.siteId, atmId: site.atmId, frId: site.frId, franchiseName: fr?.name, signatory: fr?.name ? `${fr.name} (authorised signatory)` : undefined, relationshipManager: fr?.owner, contact: { phone: fr?.contactMobile ?? null, email: fr?.contactEmail ?? null }, location: site.location, address: site.address, state: site.state, district: site.district, pin: site.pin, model: site.siteType, legal: site.legal },
    docs: docs.sort((a, b) => DOC_SEQUENCE.indexOf(a.kind) - DOC_SEQUENCE.indexOf(b.kind)),
    readiness: readiness(docs),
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
    Object.assign(d, rest, { updatedBy: currentActor().userId })
    await d.save(sess())
    await logEvent({ ref: chequeId, siteId: d.siteId, event: 'Updated', outcome: d.acknowledgement, context: Object.keys(rest).join(', ') })
    await audit({ entity: 'LegalCheque', ref: chequeId, action: 'Cheque record updated', before, after: d.toObject() })
    return d.toObject()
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
export const deletePvc = (pvcId: string, reason: string) => softDeleteLegal('pvc', pvcId, reason)
export const deleteOtherDoc = (otherId: string, reason: string) => softDeleteLegal('other', otherId, reason)

export async function createPvc(input: Omit<PvcDoc, 'pvcId' | 'siteId' | 'atmId' | 'frId' | 'deleted' | 'createdBy' | 'createdAt' | 'updatedAt' | 'siteLoi' | 'franchiseName'> & { siteId?: string; atmId?: string; siteLoi?: string; franchiseName?: string }) {
  return withTransaction(async () => {
    const { site: _s, ...sf } = await siteFields(input.siteId, input.atmId)
    const pvcId = await bizId('LEGPVC', 'PVC', 5)
    const [doc] = await LegalPvc.create([{ ...input, ...sf, siteLoi: input.siteLoi ?? `LOI-${sf.siteId}`, franchiseName: input.franchiseName || (await franchiseName(sf.frId)), pvcId, deleted: false, createdBy: currentActor().userId }], sess())
    await logEvent({ ref: pvcId, siteId: sf.siteId, event: 'Created', outcome: input.status, context: `PVC ${input.pvcDate || '—'} → ${input.expiryDate || '—'}` })
    await audit({ entity: 'LegalPvc', ref: pvcId, action: 'PVC record created', after: doc!.toObject() })
    return doc!.toObject()
  })
}
export async function updatePvc(pvcId: string, patch: Partial<PvcDoc>) {
  return withTransaction(async () => {
    const d = await LegalPvc.findOne({ pvcId, deleted: false }, null, sess())
    if (!d) throw notFound('PVC record')
    const before = d.toObject()
    const { pvcId: _p, siteId: _s, atmId: _a, frId: _f, deleted: _d, createdBy: _cb, ...rest } = patch
    Object.assign(d, rest, { updatedBy: currentActor().userId })
    await d.save(sess())
    await logEvent({ ref: pvcId, siteId: d.siteId, event: 'Updated', outcome: d.status, context: Object.keys(rest).join(', ') })
    await audit({ entity: 'LegalPvc', ref: pvcId, action: 'PVC record updated', before, after: d.toObject() })
    return d.toObject()
  })
}

export async function createOtherDoc(input: Omit<OtherDocDoc, 'otherId' | 'siteId' | 'atmId' | 'frId' | 'deleted' | 'createdBy' | 'createdAt' | 'updatedAt' | 'status' | 'verifiedBy' | 'verificationDate' | 'franchiseeName'> & { siteId?: string; atmId?: string; franchiseeName?: string }) {
  return withTransaction(async () => {
    const { site: _s, ...sf } = await siteFields(input.siteId, input.atmId)
    const otherId = await bizId('LEGOTH', 'ODC', 5)
    const [doc] = await LegalOtherDoc.create([{ ...input, ...sf, franchiseeName: input.franchiseeName || (await franchiseName(sf.frId)), otherId, status: 'Pending Review', deleted: false, createdBy: currentActor().userId }], sess())
    await logEvent({ ref: otherId, siteId: sf.siteId, event: 'Created', outcome: 'Pending Review', context: `${input.category} · ${input.docTitle}` })
    await audit({ entity: 'LegalOtherDoc', ref: otherId, action: 'Document recorded', after: doc!.toObject() })
    return doc!.toObject()
  })
}
export async function updateOtherDoc(otherId: string, patch: Partial<OtherDocDoc>) {
  return withTransaction(async () => {
    const d = await LegalOtherDoc.findOne({ otherId, deleted: false }, null, sess())
    if (!d) throw notFound('Document')
    if (d.status === 'Verified') throw conflict('Verified documents are locked', 'LOCKED')
    const before = d.toObject()
    const { otherId: _o, siteId: _s, atmId: _a, frId: _f, deleted: _d, createdBy: _cb, status: _st, verifiedBy: _vb, verificationDate: _vd, ...rest } = patch
    Object.assign(d, rest, { updatedBy: currentActor().userId, status: d.status === 'Action Required' ? 'Pending Review' : d.status })
    await d.save(sess())
    await audit({ entity: 'LegalOtherDoc', ref: otherId, action: 'Document updated', before, after: d.toObject() })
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

/** Daily sweep: other documents past expiry → Expired. */
export async function expireOtherDocs(today = isoDay()) {
  const r = await LegalOtherDoc.updateMany({ deleted: false, status: { $ne: 'Expired' }, expiryDate: { $ne: '', $lt: today } }, { status: 'Expired' })
  return { expired: r.modifiedCount }
}
