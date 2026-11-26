import { afterCommit, sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { DAY, HOUR } from '../../lib/misc.js'
import { logger } from '../../lib/logger.js'
import { providers } from '../../providers/index.js'
import { audit } from '../audit/service.js'
import { bizId, notifyRecipients } from '../projects/common.js'
import { User } from '../users/model.js'
import {
  DEFAULT_PRIVACY_SETTINGS, OPEN_STATES, PrivacyBreach, PrivacyConsent, PrivacyConsentEvent, PrivacyDeletion, PrivacyGrievance, PrivacyRightsRequest, PrivacySettings,
  type BreachDoc, type GrievanceDoc, type GrievanceStatus, type PrivacySettingsDoc, type RightsDoc,
} from './model.js'

const who = () => currentActor().name
const h = (action: string, detail?: string) => ({ at: new Date(), actor: who(), action, detail })
const plog = (action: string, target: string, detail?: string) => audit({ entity: 'Privacy', ref: target, action, detail })

export async function getSettings(): Promise<PrivacySettingsDoc> {
  const s = await PrivacySettings.findById('default', null, sess()).lean()
  return s ?? { _id: 'default', ...DEFAULT_PRIVACY_SETTINGS, updatedAt: new Date(0) }
}
export async function updateSettings(patch: Partial<Omit<PrivacySettingsDoc, '_id' | 'updatedAt' | 'updatedBy'>>) {
  return withTransaction(async () => {
    const before = await getSettings()
    if (patch.breachDetailedReportHours !== undefined && patch.breachDetailedReportHours > 72) throw badRequest('The detailed Board report window cannot exceed 72 hours without a Board extension', undefined, 'INVALID_WINDOW')
    const after = await PrivacySettings.findOneAndUpdate({ _id: 'default' }, { ...DEFAULT_PRIVACY_SETTINGS, ...before, ...patch, updatedBy: who() }, { upsert: true, new: true, ...sess() }).lean()
    await audit({ entity: 'PrivacySettings', ref: 'default', action: 'Privacy settings changed', before, after })
    return after
  })
}

// ── Principal identity (self-service) ──
export type Principal = { name: string; refs: string[]; primaryRef: string; contact: string; userId: string; type: 'Employee' | 'Franchisee' }
export async function principalOf(userId: string): Promise<Principal> {
  const u = await User.findOne({ userId }, { userId: 1, name: 1, email: 1, mobile: 1, employeeId: 1, franchiseId: 1, role: 1 }, sess()).lean()
  if (!u) throw notFound('User')
  const refs = [u.userId, u.employeeId, u.franchiseId].filter(Boolean) as string[]
  return { name: u.name, refs, primaryRef: u.franchiseId ?? u.employeeId ?? u.userId, contact: u.email, userId: u.userId, type: u.role === 'Franchisee' ? 'Franchisee' : 'Employee' }
}

// ── Consent ──
export async function recordConsent(input: { principal: string; principalRef: string; contact: string; principalType: 'Employee' | 'Franchisee' | 'Applicant' | 'Customer'; purpose: string; legalBasis: (typeof import('./model.js').LEGAL_BASES)[number]; channel: string; noticeVersion: string }) {
  return withTransaction(async () => {
    const consentId = await bizId('PRVCONSENT', 'CNS', 5)
    const [c] = await PrivacyConsent.create([{ ...input, consentId, givenOn: new Date(), status: 'Active' }], sess())
    await PrivacyConsentEvent.create([{ eventId: await bizId('PRVCEV', 'CEV', 6), consentId, principal: input.principal, principalRef: input.principalRef, at: new Date(), action: 'Given', purpose: input.purpose, channel: input.channel, by: who() }], sess())
    await plog('Consent recorded', consentId, `${input.principal} — ${input.purpose}`)
    return c!.toObject()
  })
}

/** Withdraw a consent (status → Withdrawn, history event). `refs` limits self-service to the principal's own consents. */
export async function withdrawConsent(consentId: string, channel: string, note?: string, refs?: string[]) {
  return withTransaction(async () => {
    const c = await PrivacyConsent.findOne({ consentId, ...(refs ? { principalRef: { $in: refs } } : {}) }, null, sess())
    if (!c) throw notFound('Consent')
    if (c.status !== 'Active') throw conflict(`Consent is ${c.status}`, 'INVALID_STATE')
    if (c.legalBasis !== 'Consent') throw conflict(`This processing relies on "${c.legalBasis}", not consent, and cannot be withdrawn`, 'NOT_CONSENT_BASED')
    c.status = 'Withdrawn'
    c.withdrawnOn = new Date()
    await c.save(sess())
    await PrivacyConsentEvent.create([{ eventId: await bizId('PRVCEV', 'CEV', 6), consentId, principal: c.principal, principalRef: c.principalRef, at: new Date(), action: 'Withdrawn', purpose: c.purpose, channel, by: who(), note }], sess())
    await plog('Consent withdrawn', consentId, `${c.principal} — ${c.purpose}${note ? ` (${note})` : ''}`)
    return c.toObject()
  })
}

// ── Grievances ──
export const isOverdue = (g: Pick<GrievanceDoc, 'draft' | 'status' | 'dueAt'>, now = Date.now()) => !g.draft && OPEN_STATES.includes(g.status) && new Date(g.dueAt).getTime() < now

export type GrievanceInput = Pick<GrievanceDoc, 'complainant' | 'category' | 'subject' | 'description' | 'priority'> & { evidence?: GrievanceDoc['evidence']; department?: string; officer?: string; draft?: boolean; source: GrievanceDoc['source']; verificationMethod?: GrievanceDoc['verification']['method'] }
export async function createGrievance(input: GrievanceInput) {
  return withTransaction(async () => {
    const s = await getSettings()
    const now = new Date()
    const slaDays = s.grievanceSlaDays[input.priority]
    const verified = input.verificationMethod === 'Registered account'
    const g = new PrivacyGrievance({
      grievanceId: await bizId('PRVGRV', 'GRV', 5), draft: !!input.draft, complainant: input.complainant, verification: { method: input.verificationMethod ?? '', verified, verifiedAt: verified ? now : undefined, by: verified ? 'System' : undefined },
      category: input.category, subject: input.subject, description: input.description, evidence: input.evidence ?? [], acknowledgedAt: input.draft ? undefined : now, department: input.department ?? 'Legal Department', officer: input.officer ?? s.dpo.name,
      priority: input.priority, status: 'Open', slaDays, dueAt: new Date(now.getTime() + slaDays * DAY), escalated: false, reopenCount: 0, communications: [], history: [h(input.draft ? 'Draft saved' : 'Registered', `${input.source} · SLA ${slaDays} days`)], source: input.source, createdBy: currentActor().userId,
    })
    if (!input.draft) {
      g.history.push({ at: now, actor: 'System', action: 'Acknowledged', detail: `Acknowledgement sent to ${input.complainant.email || input.complainant.mobile}` })
      g.communications.push({ at: now, channel: 'Email', message: `Your privacy complaint ${g.grievanceId} has been registered. We will respond by ${g.dueAt.toISOString().slice(0, 10)}.`, by: 'System' })
    }
    await g.save(sess())
    await plog(input.draft ? 'Grievance draft saved' : 'Grievance registered', g.grievanceId, input.subject)
    if (!input.draft && input.complainant.email)
      await afterCommit(async () => {
        try {
          await providers.email.send({ to: [input.complainant.email], subject: `Privacy complaint ${g.grievanceId} registered`, text: g.communications[0]!.message })
        } catch (err) {
          logger.error({ err }, 'grievance acknowledgement failed')
        }
      })
    return g.toObject()
  })
}

const TRANSITIONS: Record<GrievanceStatus, GrievanceStatus[]> = { Open: ['Under Review', 'In Progress', 'Resolved'], 'Under Review': ['In Progress', 'Resolved'], 'In Progress': ['Under Review', 'Resolved'], Resolved: ['Closed', 'In Progress'], Closed: ['In Progress'] }
export async function updateGrievance(id: string, patch: { status?: GrievanceStatus; department?: string; officer?: string; priority?: GrievanceDoc['priority']; resolutionRemarks?: string; verified?: boolean; communication?: { channel: 'Email' | 'SMS' | 'In-app' | 'Phone'; message: string }; closure?: { details: string; userInformed: boolean } }) {
  return withTransaction(async () => {
    const g = await PrivacyGrievance.findOne({ grievanceId: id }, null, sess())
    if (!g) throw notFound('Grievance')
    const before = { status: g.status, officer: g.officer, priority: g.priority }
    if (patch.department) g.department = patch.department
    if (patch.officer && patch.officer !== g.officer) {
      g.history.push(h('Reassigned', `${g.officer} → ${patch.officer}`))
      g.officer = patch.officer
    }
    if (patch.priority && patch.priority !== g.priority) {
      const s = await getSettings()
      g.priority = patch.priority
      g.slaDays = s.grievanceSlaDays[patch.priority]
      g.dueAt = new Date(new Date(g.createdAt).getTime() + g.slaDays * DAY)
      g.history.push(h('Priority changed', `${before.priority} → ${patch.priority} (SLA ${g.slaDays} days)`))
    }
    if (patch.verified !== undefined) {
      g.verification = { ...g.verification, verified: patch.verified, verifiedAt: new Date(), by: who() }
      g.history.push(h(patch.verified ? 'Identity verified' : 'Identity verification withdrawn'))
    }
    if (patch.resolutionRemarks) g.resolutionRemarks = patch.resolutionRemarks
    if (patch.communication) {
      g.communications.push({ at: new Date(), ...patch.communication, by: who() })
      g.history.push(h(`Communication · ${patch.communication.channel}`, patch.communication.message.slice(0, 200)))
    }
    if (patch.status && patch.status !== g.status) {
      if (g.draft) throw conflict('Submit the draft first', 'INVALID_STATE')
      if (!TRANSITIONS[g.status].includes(patch.status)) throw conflict(`A grievance cannot move from ${g.status} to ${patch.status}`, 'INVALID_STATE')
      if (patch.status === 'Resolved' && !(patch.resolutionRemarks ?? g.resolutionRemarks)) throw badRequest('Resolution remarks are required', undefined, 'REASON_REQUIRED')
      if (patch.status === 'Closed') {
        if (!patch.closure) throw badRequest('Closure details are required', undefined, 'CLOSURE_REQUIRED')
        if (!g.verification.verified) throw conflict('Verify the complainant identity before closing', 'IDENTITY_NOT_VERIFIED')
        g.closure = { ...patch.closure, at: new Date(), by: who() }
      }
      if (patch.status === 'In Progress' && (g.status === 'Resolved' || g.status === 'Closed')) {
        g.reopenCount += 1
        g.closure = undefined
      }
      g.history.push(h(`Status ${g.status} → ${patch.status}`, patch.resolutionRemarks ?? patch.closure?.details))
      g.status = patch.status
    }
    await g.save(sess())
    await audit({ entity: 'PrivacyGrievance', ref: id, action: 'Grievance updated', before, after: { status: g.status, officer: g.officer, priority: g.priority } })
    return g.toObject()
  })
}

export async function submitGrievanceDraft(id: string, ownerRefs?: string[]) {
  return withTransaction(async () => {
    const g = await PrivacyGrievance.findOne({ grievanceId: id, draft: true, ...(ownerRefs ? { 'complainant.ref': { $in: ownerRefs } } : {}) }, null, sess())
    if (!g) throw notFound('Draft grievance')
    const now = new Date()
    g.draft = false
    g.acknowledgedAt = now
    g.dueAt = new Date(now.getTime() + g.slaDays * DAY)
    g.history.push(h('Submitted'), { at: now, actor: 'System', action: 'Acknowledged' })
    await g.save(sess())
    await plog('Grievance registered', id, g.subject)
    return g.toObject()
  })
}

/** Escalate every overdue, not-yet-escalated grievance to the senior authority. */
export async function escalateOverdue(now = Date.now()) {
  const s = await getSettings()
  const due = await PrivacyGrievance.find({ draft: false, status: { $in: OPEN_STATES }, escalated: false, dueAt: { $lt: new Date(now) } })
  for (const g of due) {
    g.escalated = true
    g.escalatedAt = new Date(now)
    g.escalatedTo = s.escalationAuthority
    g.history.push({ at: new Date(now), actor: 'System', action: 'Escalated', detail: `Resolution timeline (${g.slaDays} days) missed → ${s.escalationAuthority}` })
    await g.save()
    await audit({ entity: 'Privacy', ref: g.grievanceId, action: 'Grievance auto-escalated', detail: `Overdue since ${g.dueAt.toISOString().slice(0, 10)} → ${s.escalationAuthority}`, actor: { userId: 'SYSTEM', name: 'System', role: 'System' } })
  }
  return { escalated: due.length }
}

// ── Breaches (72-hour timer) ──
export function breachTimer(b: Pick<BreachDoc, 'detectedAt' | 'boardDetailed' | 'boardExtension' | 'draft'>, hours: number, now = Date.now()) {
  const base = new Date(b.detectedAt).getTime() + hours * HOUR
  const deadline = b.boardExtension ? Math.max(base, new Date(b.boardExtension.until).getTime()) : base
  const msLeft = deadline - now
  const state = b.draft ? 'Draft' : b.boardDetailed ? 'Detailed report sent' : msLeft < 0 ? 'Report overdue' : 'Report pending'
  return { deadline: new Date(deadline), msLeft, hoursLeft: Math.round((msLeft / HOUR) * 10) / 10, state, extended: !!b.boardExtension }
}
export const withTimer = async <T extends BreachDoc>(b: T) => ({ ...b, timer: breachTimer(b, (await getSettings()).breachDetailedReportHours) })

export async function createBreach(input: Pick<BreachDoc, 'title' | 'source' | 'description' | 'severity' | 'dataTypes' | 'systems'> & { detectedAt: string; draft?: boolean }) {
  return withTransaction(async () => {
    const s = await getSettings()
    const detectedAt = new Date(input.detectedAt)
    if (detectedAt.getTime() > Date.now() + 5 * 60_000) throw badRequest('Detection time cannot be in the future', undefined, 'INVALID_DETECTED_AT')
    const now = new Date()
    const b = new PrivacyBreach({ ...input, breachId: await bizId('PRVBRCH', 'INC', 5), detectedAt, reportedAt: now, status: 'Open', accessBlocks: [], evidence: [], affectedUsers: [], correctiveActions: [], history: [h(input.draft ? 'Draft saved' : 'Incident registered', `${input.severity} · ${input.source}`)], createdBy: currentActor().userId })
    if (!input.draft) {
      b.alert = { at: now, recipients: s.breachAlertRecipients, by: 'System' }
      b.history.push({ at: now, actor: 'System', action: 'Immediate alert sent', detail: s.breachAlertRecipients.join(', ') })
    }
    await b.save(sess())
    await plog(input.draft ? 'Breach draft saved' : 'Breach registered', b.breachId, `${input.severity}: ${input.title}`)
    if (!input.draft) await sendBreachAlert(b.toObject(), s.breachAlertRecipients)
    return withTimer(b.toObject())
  })
}
async function sendBreachAlert(b: BreachDoc, to: string[]) {
  const internal = await User.find({ email: { $in: to }, status: 'Active' }, { userId: 1, email: 1 }, sess()).lean()
  await notifyRecipients({ module: 'Privacy', refId: b.breachId, text: `Data breach ${b.breachId} (${b.severity}): ${b.title}`, recipients: internal.map((u) => ({ userId: u.userId, email: u.email })), push: true })
  await afterCommit(async () => {
    try {
      await providers.email.send({ to, subject: `[DPDP] Personal data breach ${b.breachId} — ${b.severity}`, text: `${b.title}\nDetected: ${new Date(b.detectedAt).toISOString()}\nData: ${b.dataTypes.join(', ')}\nSystems: ${b.systems}\n\n${b.description}` })
    } catch (err) {
      logger.error({ err }, 'breach alert failed')
    }
  })
}

export type BreachAction =
  | { kind: 'submit' }
  | { kind: 'resend-alert' }
  | { kind: 'status'; status: BreachDoc['status'] }
  | { kind: 'block'; blockKind: 'Account' | 'API' | 'System'; target: string }
  | { kind: 'evidence'; item: string; location: string }
  | { kind: 'investigation'; rootCause?: string; securityGap?: string }
  | { kind: 'affected'; users: BreachDoc['affectedUsers'] }
  | { kind: 'notify-users'; channel: string; message: string }
  | { kind: 'board-initial'; ref: string }
  | { kind: 'board-detailed'; ref: string }
  | { kind: 'board-extension'; until: string; letterRef: string }
  | { kind: 'corrective-add'; action: string; owner: string; due: string }
  | { kind: 'corrective-toggle'; actionId: string; done: boolean }
  | { kind: 'close'; summary: string }

export async function breachAction(id: string, a: BreachAction) {
  return withTransaction(async () => {
    const b = await PrivacyBreach.findOne({ breachId: id }, null, sess())
    if (!b) throw notFound('Breach')
    if (b.status === 'Closed') throw conflict('Incident is closed', 'LOCKED')
    if (b.draft && a.kind !== 'submit') throw conflict('Submit the draft incident first', 'INVALID_STATE')
    const s = await getSettings()
    const now = new Date()
    let entry: { action: string; detail?: string }
    switch (a.kind) {
      case 'submit':
        if (!b.draft) throw conflict('Incident is already submitted', 'INVALID_STATE')
        b.draft = false
        b.reportedAt = now
        b.alert = { at: now, recipients: s.breachAlertRecipients, by: 'System' }
        await sendBreachAlert(b.toObject(), s.breachAlertRecipients)
        entry = { action: 'Submitted · immediate alert sent', detail: s.breachAlertRecipients.join(', ') }
        break
      case 'resend-alert':
        b.alert = { at: now, recipients: s.breachAlertRecipients, by: who() }
        await sendBreachAlert(b.toObject(), s.breachAlertRecipients)
        entry = { action: 'Alert re-sent', detail: s.breachAlertRecipients.join(', ') }
        break
      case 'status':
        if (a.status === 'Closed') throw badRequest('Use the close action', undefined, 'USE_CLOSE')
        entry = { action: `Status ${b.status} → ${a.status}` }
        b.status = a.status
        break
      case 'block':
        b.accessBlocks.push({ at: now, kind: a.blockKind, target: a.target, by: who() })
        if (b.status === 'Open') b.status = 'Contained'
        entry = { action: 'Access blocked', detail: `${a.blockKind}: ${a.target}` }
        break
      case 'evidence':
        b.evidence.push({ at: now, item: a.item, location: a.location, by: who() })
        entry = { action: 'Evidence preserved', detail: `${a.item} @ ${a.location}` }
        break
      case 'investigation':
        if (a.rootCause !== undefined) b.rootCause = a.rootCause
        if (a.securityGap !== undefined) b.securityGap = a.securityGap
        if (b.status !== 'Under Investigation') b.status = 'Under Investigation'
        entry = { action: 'Investigation updated' }
        break
      case 'affected':
        b.affectedUsers = a.users
        entry = { action: 'Affected users recorded', detail: `${a.users.length} user(s)` }
        break
      case 'notify-users':
        if (!b.affectedUsers.length) throw conflict('Record the affected users first', 'NO_AFFECTED_USERS')
        b.userNotification = { at: now, channel: a.channel, count: b.affectedUsers.length, message: a.message, by: who() }
        entry = { action: 'Affected users notified', detail: `${b.affectedUsers.length} user(s) via ${a.channel}` }
        break
      case 'board-initial':
        b.boardInitial = { at: now, ref: a.ref, by: who() }
        entry = { action: 'Board — initial intimation sent', detail: a.ref }
        break
      case 'board-detailed':
        if (!b.boardInitial) throw conflict('Send the initial intimation first', 'BOARD_INITIAL_REQUIRED')
        b.boardDetailed = { at: now, ref: a.ref, by: who() }
        entry = { action: 'Board — detailed report sent', detail: `${a.ref}${breachTimer(b, s.breachDetailedReportHours, now.getTime()).msLeft < 0 ? ' (after the deadline)' : ''}` }
        break
      case 'board-extension':
        if (new Date(a.until).getTime() <= breachTimer(b, s.breachDetailedReportHours).deadline.getTime()) throw badRequest('Extension must be later than the current deadline', undefined, 'INVALID_EXTENSION')
        b.boardExtension = { until: new Date(a.until), letterRef: a.letterRef }
        entry = { action: 'Board extension recorded', detail: `${a.letterRef} until ${a.until}` }
        break
      case 'corrective-add':
        b.correctiveActions.push({ actionId: `${b.breachId}-CA${b.correctiveActions.length + 1}`, action: a.action, owner: a.owner, due: a.due, done: false })
        entry = { action: 'Corrective action added', detail: a.action }
        break
      case 'corrective-toggle': {
        const ca = b.correctiveActions.find((x) => x.actionId === a.actionId)
        if (!ca) throw notFound('Corrective action')
        ca.done = a.done
        b.markModified('correctiveActions')
        entry = { action: a.done ? 'Corrective action done' : 'Corrective action reopened', detail: ca.action }
        break
      }
      case 'close':
        if (!b.rootCause) throw conflict('Record the root cause before closing', 'ROOT_CAUSE_REQUIRED')
        if (!b.boardDetailed) throw conflict('The detailed Board report must be sent before closing', 'BOARD_REPORT_REQUIRED')
        if (b.correctiveActions.some((x) => !x.done)) throw conflict('Complete all corrective actions before closing', 'ACTIONS_OPEN')
        b.closure = { at: now, by: who(), summary: a.summary }
        b.status = 'Closed'
        entry = { action: 'Incident closed', detail: a.summary }
        break
    }
    b.history.push(h(entry.action, entry.detail))
    await b.save(sess())
    await audit({ entity: 'PrivacyBreach', ref: id, action: entry.action, detail: entry.detail })
    return withTimer(b.toObject())
  })
}

// ── Data-principal rights ──
export const rightsOverdue = (r: Pick<RightsDoc, 'status' | 'dueAt'>, now = Date.now()) => ['Submitted', 'Identity Verification', 'In Progress'].includes(r.status) && new Date(r.dueAt).getTime() < now
export async function createRightsRequest(input: Pick<RightsDoc, 'principal' | 'principalRef' | 'contact' | 'type' | 'details' | 'source'> & { userId?: string; nominee?: RightsDoc['nominee'] }) {
  return withTransaction(async () => {
    if (input.type === 'Nominate' && !input.nominee) throw badRequest('Nominee details are required', undefined, 'NOMINEE_REQUIRED')
    const s = await getSettings()
    const r = new PrivacyRightsRequest({ ...input, requestId: await bizId('PRVDPR', 'DPR', 5), status: input.userId ? 'In Progress' : 'Submitted', dueAt: new Date(Date.now() + s.rightsSlaDays * DAY), history: [h('Submitted', `${input.type} · ${input.source}`), ...(input.userId ? [{ at: new Date(), actor: 'System', action: 'Identity verified (registered account)' }] : [])] })
    await r.save(sess())
    await plog('Rights request submitted', r.requestId, `${input.type} — ${input.principal}`)
    return r.toObject()
  })
}
export async function updateRightsRequest(id: string, patch: { status: RightsDoc['status']; response?: string }) {
  return withTransaction(async () => {
    const r = await PrivacyRightsRequest.findOne({ requestId: id }, null, sess())
    if (!r) throw notFound('Rights request')
    if (r.status === 'Completed' || r.status === 'Rejected') throw conflict(`Request is ${r.status}`, 'LOCKED')
    if ((patch.status === 'Completed' || patch.status === 'Rejected') && !patch.response?.trim()) throw badRequest('A response to the data principal is required', undefined, 'RESPONSE_REQUIRED')
    const before = r.status
    r.status = patch.status
    if (patch.response) r.response = patch.response
    if (patch.status === 'Completed' || patch.status === 'Rejected') r.closedAt = new Date()
    r.history.push(h(`Status ${before} → ${patch.status}`, patch.response))
    await r.save(sess())
    // an erasure request queues the principal's records for deletion review
    if (patch.status === 'Completed' && r.type === 'Erasure')
      await PrivacyDeletion.create([{ itemId: await bizId('PRVDEL', 'DEL', 5), category: 'Erasure request', recordRef: r.requestId, principal: r.principal, collectedOn: '', expiresOn: new Date().toISOString().slice(0, 10), status: 'Due', requestedBy: who() }], sess())
    await audit({ entity: 'PrivacyRightsRequest', ref: id, action: `Rights request ${before} → ${patch.status}`, detail: patch.response })
    return r.toObject()
  })
}

// ── Deletion queue (two-person rule: whoever requests cannot approve) ──
export async function deletionAction(id: string, action: 'approve' | 'delete' | 'hold' | 'release', reason?: string) {
  return withTransaction(async () => {
    const d = await PrivacyDeletion.findOne({ itemId: id }, null, sess())
    if (!d) throw notFound('Deletion item')
    const now = new Date()
    if (action === 'approve') {
      if (d.status !== 'Due') throw conflict(`Item is ${d.status}`, 'INVALID_STATE')
      if (d.requestedBy && d.requestedBy === who()) throw conflict('Maker-checker: the requester cannot approve the deletion', 'MAKER_CHECKER')
      Object.assign(d, { status: 'Approved', approvedBy: who(), approvedAt: now })
    } else if (action === 'delete') {
      if (d.status !== 'Approved') throw conflict('Approve the deletion first', 'INVALID_STATE')
      Object.assign(d, { status: 'Deleted', deletedAt: now, deletedBy: who(), certificate: `CERT-${d.itemId}-${now.toISOString().slice(0, 10).replace(/-/g, '')}` })
    } else if (action === 'hold') {
      if (!reason?.trim()) throw badRequest('A legal-hold reason is required', undefined, 'REASON_REQUIRED')
      Object.assign(d, { status: 'Legal Hold', hold: { reason, by: who(), at: now } })
    } else {
      if (d.status !== 'Legal Hold') throw conflict('Item is not on legal hold', 'INVALID_STATE')
      Object.assign(d, { status: 'Due', hold: undefined })
    }
    await d.save(sess())
    await audit({ entity: 'PrivacyDeletion', ref: id, action: `Deletion item ${action}`, detail: reason })
    return d.toObject()
  })
}
