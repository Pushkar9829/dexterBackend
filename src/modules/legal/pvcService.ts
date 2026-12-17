// PVC mandatory compliance service: policy, persons, versioned certificates (submit → verify → approve → locked),
// compliance evaluation + guard, overrides, reminders with acknowledgement + escalation, daily job, dashboard/reports.
// Other modules: call checkPvcCompliance(personRef) for the status, assertPvcCompliance(personRef, operation) to
// enforce the policy (throws 403 PVC_COMPLIANCE_REQUIRED), or mount pvcComplianceGuard(operation, pick) on a route.
// personRef = person id (PER-…), employee id (EMP-…) or user id (USR-…).
import type { NextFunction, Request, Response } from 'express'
import type { Role } from '../../config/constants.js'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { assertMaster } from '../../lib/masters.js'
import { DAY } from '../../lib/misc.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { Franchise } from '../franchises/model.js'
import { bizId } from '../projects/common.js'
import { User } from '../users/model.js'
import { Notification, Task } from '../workflow/model.js'
import { emitWorkflow } from '../workflow/service.js'
import { LegalEvent, LegalPvc } from './model.js'
import {
  DEFAULT_PVC_POLICY, IN_FLIGHT, OWNER_TYPES, PvcCertificate, PvcNotification, PvcOverride, PvcPerson, PvcPolicy,
  type BlockLevel, type PersonType, type PvcCertDoc, type PvcNotificationDoc, type PvcNotificationType, type PvcOperation, type PvcOverrideDoc, type PvcPersonDoc, type PvcPolicyDoc, type Stamp,
} from './pvcModel.js'
import { logEvent } from './service.js'

// ───────────────────────── dates ─────────────────────────
const IST_MS = 5.5 * 3_600_000
/** Today (YYYY-MM-DD) in IST. */
export const istToday = (ms = Date.now()) => new Date(ms + IST_MS).toISOString().slice(0, 10)
export const addDays = (iso: string, n: number) => new Date(Date.parse(iso) + n * DAY).toISOString().slice(0, 10)
/** Whole days from `today` to `iso` (negative = past). */
export const daysUntil = (iso: string | undefined, today = istToday()) => (iso ? Math.round((Date.parse(iso) - Date.parse(today)) / DAY) : null)

// ───────────────────────── policy ─────────────────────────
export async function getPvcPolicy(): Promise<PvcPolicyDoc> {
  const d = await PvcPolicy.findById('default').lean()
  const base = DEFAULT_PVC_POLICY
  return { ...base, ...(d ?? {}), _id: 'default', reminders: { ...base.reminders, ...(d?.reminders ?? {}) }, levels: { ...base.levels, ...(d?.levels ?? {}) } } as PvcPolicyDoc
}
export type PolicyPatch = Partial<Omit<PvcPolicyDoc, '_id' | 'updatedAt' | 'updatedBy' | 'reminders' | 'levels'>> & { reminders?: Partial<PvcPolicyDoc['reminders']>; levels?: Partial<PvcPolicyDoc['levels']> }
export async function updatePvcPolicy(patch: PolicyPatch) {
  const before = await getPvcPolicy()
  // engine 'new': the role lists are the approval chain legal.pvc.policy (Access control › Approval chains)
  const roleFields = (['verifierRoles', 'approverRoles', 'overrideRoles'] as const).filter((k) => patch[k] && [...patch[k]!].sort().join('|') !== [...before[k]].sort().join('|'))
  if (roleFields.length) {
    const { engineMode } = await import('../access/engine.js')
    if ((await engineMode().catch(() => 'legacy' as const)) === 'new')
      throw conflict('Managed in Access control › Approval chains: with the new access engine the PVC verifier / approver / override roles are edited there (Super Admin).', 'CHAIN_MANAGED', { chain: PVC_CHAIN, fields: roleFields })
  }
  const next = { ...before, ...patch, reminders: { ...before.reminders, ...(patch.reminders ?? {}) }, levels: { ...before.levels, ...(patch.levels ?? {}) }, updatedBy: currentActor().name }
  if (!next.verifierRoles.length || !next.approverRoles.length) throw badRequest('At least one verifier role and one approver role are needed', undefined, 'POLICY_ROLES')
  const { _id, updatedAt: _u, ...set } = next
  await PvcPolicy.updateOne({ _id: 'default' }, { $set: set }, { upsert: true })
  ;(await import('../access/chains.js')).invalidateChainCache() // legal.pvc.policy follows these lists until saved in Access control
  const changed = Object.keys(patch)
  await logEvent({ ref: 'PVC-POLICY', event: 'PVC_POLICY_UPDATED', outcome: next.active ? 'Active' : 'Inactive', context: `Policy changed: ${changed.join(', ')}` })
  await audit({ entity: 'PvcPolicy', ref: 'default', action: 'PVC compliance policy updated', before, after: next })
  return getPvcPolicy()
}

// ───────────────────────── helpers ─────────────────────────
const stamp = (): Stamp => {
  const a = currentActor()
  return { userId: a.userId, name: a.name, role: String(a.role), at: new Date() }
}
const roleOf = () => String(currentActor().role) as Role
async function log(personId: string, event: string, outcome: string, context: string, extra: { version?: string; note?: string; source?: 'Mobile app' | 'Workspace' } = {}) {
  await logEvent({ ref: personId, event, outcome, context, ...extra })
}
async function loadPerson(personId: string) {
  const p = await PvcPerson.findOne({ personId }, null, sess())
  if (!p) throw notFound('PVC person')
  return p
}
async function loadCert(certId: string) {
  const c = await PvcCertificate.findOne({ certId, deleted: false }, null, sess())
  if (!c) throw notFound('PVC certificate')
  return c
}
/** Find a person by person id, employee id or user id. */
export async function resolvePerson(ref: string) {
  if (!ref) return null
  return PvcPerson.findOne({ $or: [{ personId: ref }, { employeeId: ref }, { userId: ref }] }).lean()
}

// ───────────────────────── evaluation ─────────────────────────
export type CertView = PvcCertDoc & { displayStatus: string; daysRemaining: number | null }
/** Certificate status shown to users: Approved becomes Active / Expiring soon / Renewal required / Expired by date. */
export function displayStatus(c: Pick<PvcCertDoc, 'status' | 'issueDate' | 'expiryDate'>, policy: Pick<PvcPolicyDoc, 'expiringSoonDays'>, today = istToday()) {
  if (c.status !== 'Approved') return c.status
  const d = daysUntil(c.expiryDate, today)
  if (d === null) return 'Active'
  if (d < 0) return 'Expired'
  if (c.issueDate && c.issueDate > today) return 'Approved'
  if (d <= 7) return 'Renewal required'
  if (d <= policy.expiringSoonDays) return 'Expiring soon'
  return 'Active'
}
export const certView = (c: PvcCertDoc, policy: PvcPolicyDoc, today = istToday()): CertView => ({ ...c, displayStatus: displayStatus(c, policy, today), daysRemaining: daysUntil(c.expiryDate, today) })

export type PvcCompliance = {
  personId: string | null
  name?: string
  personType?: string
  frId?: string
  required: boolean
  pvcMandatory: boolean
  compliant: boolean
  complianceStatus: 'COMPLIANT' | 'WARNING' | 'NON_COMPLIANT' | 'NOT_REQUIRED' | 'EXITED' | 'WAIVED'
  status: string
  reason: string | null
  message: string
  daysRemaining: number | null
  expiryDate: string | null
  currentPvcId: string | null
  pendingPvcId: string | null
  actionRequired: string | null
  level: BlockLevel
  restricted: boolean
  override: { overrideId: string; kind: string; endDate: string; reason: string } | null
}
type LevelKey = keyof PvcPolicyDoc['levels']
const MESSAGES: Record<string, string> = {
  PVC_NOT_SUBMITTED: 'Police Verification Certificate is mandatory. Please upload a valid PVC.',
  PVC_PENDING_VERIFICATION: 'Your PVC is waiting for verification.',
  PVC_PENDING_APPROVAL: 'Your PVC is verified and waiting for approval.',
  PVC_NOT_YET_VALID: 'Your PVC is approved but its issue date is in the future.',
  PVC_REJECTED: 'Your PVC was rejected. Please upload a valid PVC.',
  PVC_MODIFICATION_REQUIRED: 'A modification of your PVC was requested. Please upload a corrected PVC.',
  PVC_EXPIRED: 'Your Police Verification Certificate has expired. Please upload a new PVC and complete verification.',
  PVC_EXPIRING_SOON: 'Your PVC expires soon. Please obtain and upload your renewed PVC.',
}

export function overrideState(o: Pick<PvcOverrideDoc, 'status' | 'startDate' | 'endDate'>, today = istToday()): PvcOverrideDoc['status'] {
  if (o.status === 'Revoked') return 'Revoked'
  if (o.endDate < today) return 'Expired'
  if (o.startDate > today) return 'Scheduled'
  return 'Active'
}

/** Pure evaluation of one person (spec §4 / §13). */
export function evaluate(person: PvcPersonDoc, certs: PvcCertDoc[], overrides: PvcOverrideDoc[], policy: PvcPolicyDoc, today = istToday()): PvcCompliance {
  const live = certs.filter((c) => !c.deleted && c.status !== 'Superseded').sort((a, b) => b.versionNo - a.versionNo)
  const current = live.find((c) => c.isCurrent) ?? null
  const latest = live[0] ?? null
  const pending = latest && latest !== current && (!current || latest.versionNo > current.versionNo) ? latest : null
  const base = { personId: person.personId, name: person.name, personType: person.personType, frId: person.frId, pvcMandatory: person.pvcMandatory, currentPvcId: current?.certId ?? null, pendingPvcId: pending?.certId ?? null, override: null }
  const out = (o: Partial<PvcCompliance> & Pick<PvcCompliance, 'required' | 'compliant' | 'complianceStatus' | 'status'>, key?: LevelKey): PvcCompliance => {
    let level: BlockLevel = key ? policy.levels[key] : 'None'
    if (!policy.blockingEnabled && level !== 'None') level = 'Warning'
    const reason = o.reason ?? null
    return { ...base, reason, message: reason ? (MESSAGES[reason] ?? '') : '', daysRemaining: null, expiryDate: null, actionRequired: null, ...o, level, restricted: level === 'Restricted' || level === 'Hard block' }
  }
  if (!policy.active || !policy.mandatory || !person.pvcMandatory) return out({ required: false, compliant: true, complianceStatus: 'NOT_REQUIRED', status: 'Not required' })
  if (person.status === 'Exited') return out({ required: false, compliant: true, complianceStatus: 'EXITED', status: 'Person exited', reason: 'PERSON_INACTIVE' })

  let r: PvcCompliance
  const fromPending = (): PvcCompliance => {
    if (!pending || pending.status === 'Draft') return out({ required: true, compliant: false, complianceStatus: 'NON_COMPLIANT', status: pending ? 'Draft' : 'Not submitted', reason: 'PVC_NOT_SUBMITTED', actionRequired: pending ? 'SUBMIT_PVC' : 'UPLOAD_PVC' }, 'notSubmitted')
    if (pending.status === 'Submitted' || pending.status === 'Under verification') return out({ required: true, compliant: false, complianceStatus: 'NON_COMPLIANT', status: pending.status, reason: 'PVC_PENDING_VERIFICATION', actionRequired: 'AWAIT_VERIFICATION' }, 'pendingVerification')
    if (pending.status === 'Verified') return out({ required: true, compliant: false, complianceStatus: 'NON_COMPLIANT', status: 'Verified (pending approval)', reason: 'PVC_PENDING_APPROVAL', actionRequired: 'AWAIT_APPROVAL' }, 'pendingVerification')
    if (pending.status === 'Modification required') return out({ required: true, compliant: false, complianceStatus: 'NON_COMPLIANT', status: 'Modification required', reason: 'PVC_MODIFICATION_REQUIRED', actionRequired: 'UPLOAD_NEW_PVC' }, 'modificationRequired')
    return out({ required: true, compliant: false, complianceStatus: 'NON_COMPLIANT', status: 'Rejected', reason: 'PVC_REJECTED', actionRequired: 'UPLOAD_NEW_PVC' }, 'rejected')
  }
  if (current && (current.status === 'Approved' || current.status === 'Expired')) {
    const d = daysUntil(current.expiryDate, today)
    const dates = { daysRemaining: d, expiryDate: current.expiryDate || null }
    if (current.status === 'Expired' || (d !== null && d < 0)) r = out({ required: true, compliant: false, complianceStatus: 'NON_COMPLIANT', status: 'Expired', reason: 'PVC_EXPIRED', actionRequired: pending && pending.status !== 'Rejected' ? 'AWAIT_VERIFICATION' : 'UPLOAD_NEW_PVC', ...dates }, 'expired')
    else if (current.issueDate && current.issueDate > today) r = out({ required: true, compliant: false, complianceStatus: 'NON_COMPLIANT', status: 'Approved (not yet valid)', reason: 'PVC_NOT_YET_VALID', ...dates }, 'pendingVerification')
    else if (d !== null && d <= policy.expiringSoonDays) r = out({ required: true, compliant: true, complianceStatus: 'WARNING', status: d <= 7 ? 'Renewal required' : 'Expiring soon', reason: 'PVC_EXPIRING_SOON', actionRequired: pending ? 'AWAIT_VERIFICATION' : 'RENEW_PVC', ...dates }, 'expiringSoon')
    else r = out({ required: true, compliant: true, complianceStatus: 'COMPLIANT', status: 'Active', ...dates })
  } else if (current && current.status === 'Modification required') {
    r = pending ? fromPending() : out({ required: true, compliant: false, complianceStatus: 'NON_COMPLIANT', status: 'Modification required', reason: 'PVC_MODIFICATION_REQUIRED', actionRequired: 'UPLOAD_NEW_PVC', daysRemaining: daysUntil(current.expiryDate, today), expiryDate: current.expiryDate || null }, 'modificationRequired')
  } else r = fromPending()

  const ov = overrides.find((o) => overrideState(o, today) === 'Active')
  if (ov) {
    r.override = { overrideId: ov.overrideId, kind: ov.kind, endDate: ov.endDate, reason: ov.reason }
    if (!r.compliant) {
      if (ov.kind === 'Waiver' && policy.waiverCountsAsCompliant) Object.assign(r, { compliant: true, complianceStatus: 'WAIVED', status: 'Waived' })
      r.level = 'None'
      r.restricted = false
    }
  }
  return r
}

const NOT_REQUIRED = (personId: string | null = null): PvcCompliance => ({ personId, required: false, pvcMandatory: false, compliant: true, complianceStatus: 'NOT_REQUIRED', status: 'Not required', reason: personId ? null : 'NO_PERSON_RECORD', message: '', daysRemaining: null, expiryDate: null, currentPvcId: null, pendingPvcId: null, actionRequired: null, level: 'None', restricted: false, override: null })

async function evaluateDoc(person: PvcPersonDoc, policy?: PvcPolicyDoc, today = istToday()) {
  const [certs, overrides] = await Promise.all([PvcCertificate.find({ personId: person.personId, deleted: false }).lean(), PvcOverride.find({ personId: person.personId }).lean()])
  return evaluate(person, certs, overrides, policy ?? (await getPvcPolicy()), today)
}

/** Compliance of one person (spec §13 / §35). A person without a PVC record is not required. */
export async function checkPvcCompliance(personRef: string): Promise<PvcCompliance> {
  const person = await resolvePerson(personRef)
  if (!person) return NOT_REQUIRED()
  return evaluateDoc(person)
}

/** Franchise activation check: every PVC-mandatory owner (FR / MF / SMF) of the franchise. */
export async function checkFranchisePvcCompliance(frId: string) {
  const persons = await PvcPerson.find({ frId, personType: { $in: [...OWNER_TYPES] } }).lean()
  const policy = await getPvcPolicy()
  const results = await Promise.all(persons.map((p) => evaluateDoc(p, policy)))
  const order: BlockLevel[] = ['None', 'Warning', 'Restricted', 'Hard block']
  const level = results.reduce<BlockLevel>((m, r) => (order.indexOf(r.level) > order.indexOf(m) ? r.level : m), 'None')
  return { frId, compliant: results.every((r) => r.compliant), level, persons: results }
}

/** Is `operation` blocked for this compliance result under the policy? */
export function blocks(c: PvcCompliance, policy: PvcPolicyDoc, operation: PvcOperation) {
  if (!c.required || c.compliant) return false
  return c.level === 'Hard block' || (c.level === 'Restricted' && policy.restrictedOperations.includes(operation))
}

/**
 * Enforce the PVC policy for an operation (spec §36 / BR-016). Throws 403 PVC_COMPLIANCE_REQUIRED when blocked;
 * otherwise returns the compliance (callers may show `level === 'Warning'` as a warning).
 */
export async function assertPvcCompliance(personRef: string | undefined, operation: PvcOperation) {
  if (!personRef) return NOT_REQUIRED()
  const person = await resolvePerson(personRef)
  if (!person) return NOT_REQUIRED()
  const policy = await getPvcPolicy()
  const c = await evaluateDoc(person, policy)
  if (blocks(c, policy, operation)) {
    // written outside any transaction (and not from the id counter, whose increment the rollback undoes) so the
    // record survives the rollback of the blocked operation
    const a = currentActor()
    try {
      await LegalEvent.create({ eventId: `LEV-B${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase(), ref: person.personId, at: new Date(), actor: a.name, actorUserId: a.userId, role: String(a.role), event: 'PVC_COMPLIANCE_BLOCKED', outcome: c.level, context: `${operation} blocked for ${person.name}: ${c.reason}`, source: 'Workspace' })
    } catch (err) {
      logger.warn({ err }, 'PVC block event not written')
    }
    throw forbidden(`${person.name}: valid Police Verification Certificate is mandatory (${c.status.toLowerCase()}).`, 'PVC_COMPLIANCE_REQUIRED', { personId: person.personId, operation, complianceStatus: c.complianceStatus, status: c.status, reason: c.reason, level: c.level, actionRequired: c.actionRequired })
  }
  return c
}

/** Route guard: `pick` returns the person ref (employee id / person id / user id) the operation is for. */
export function pvcComplianceGuard(operation: PvcOperation, pick: (req: Request) => string | undefined = (req) => req.auth?.employeeId ?? req.auth?.userId) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    await assertPvcCompliance(pick(req), operation)
    next()
  }
}

/** Re-evaluate and cache the person's compliance; logs PVC_COMPLIANCE_CHANGED when it moves. */
export async function refreshCompliance(personId: string, policy?: PvcPolicyDoc, today = istToday()) {
  const p = await PvcPerson.findOne({ personId }, null, sess()).lean()
  if (!p) return null
  const [certs, overrides] = await Promise.all([PvcCertificate.find({ personId, deleted: false }, null, sess()).lean(), PvcOverride.find({ personId }, null, sess()).lean()])
  const c = evaluate(p, certs, overrides, policy ?? (await getPvcPolicy()), today)
  if (p.complianceStatus !== c.complianceStatus || (p.complianceReason ?? null) !== c.reason) {
    await PvcPerson.updateOne({ personId }, { complianceStatus: c.complianceStatus, complianceReason: c.reason ?? undefined, complianceUpdatedAt: new Date() }, sess())
    await log(personId, 'PVC_COMPLIANCE_CHANGED', c.complianceStatus, `${p.complianceStatus} → ${c.complianceStatus}${c.reason ? ` (${c.reason})` : ''}`)
  }
  return c
}

// ───────────────────────── persons ─────────────────────────
export type PersonInput = { personType: PersonType; name?: string; mobile?: string; email?: string; employeeId?: string; userId?: string; frId?: string; masterFrId?: string; managerEmployeeId?: string; pvcMandatory?: boolean; joinedAt?: string }
export async function createPerson(input: PersonInput) {
  return withTransaction(async () => {
    const policy = await getPvcPolicy()
    const x: Partial<PvcPersonDoc> = { ...input }
    if (input.employeeId) {
      const e = await Employee.findOne({ employeeId: input.employeeId }, null, sess()).lean()
      if (!e) throw badRequest(`Employee ${input.employeeId} not found`, undefined, 'EMPLOYEE_NOT_FOUND')
      if (await PvcPerson.exists({ employeeId: input.employeeId }).session(sess().session ?? null)) throw conflict(`${e.name} already has a PVC record`, 'DUPLICATE')
      x.name ||= e.name
      x.email ||= e.email
      x.mobile ||= e.mobile
      x.managerEmployeeId ||= e.reportsTo
      x.userId ||= e.userId ?? (await User.findOne({ employeeId: e.employeeId }, { userId: 1 }, sess()).lean())?.userId
      if (e.status === 'Exited') x.status = 'Exited'
    }
    if (input.frId) {
      const f = await Franchise.findOne({ frId: input.frId }, null, sess()).lean()
      if (!f) throw badRequest(`Franchise ${input.frId} not found`, undefined, 'FRANCHISE_NOT_FOUND')
      x.franchiseName = f.name
      if (!x.masterFrId && f.parent && (f.parent.kind === 'MF' || f.parent.kind === 'SMF')) x.masterFrId = f.parent.id
      if (input.personType === 'FR' && !x.userId) {
        const u = (await User.findOne({ franchiseId: input.frId, role: 'Franchisee' }, { userId: 1 }, sess()).lean())?.userId
        if (u && !(await PvcPerson.exists({ userId: u }).session(sess().session ?? null))) x.userId = u
      }
    }
    if (x.userId && (await PvcPerson.exists({ userId: x.userId }).session(sess().session ?? null))) throw conflict('This user already has a PVC record', 'DUPLICATE')
    if (!x.name?.trim()) throw badRequest('Name is required', undefined, 'NAME_REQUIRED')
    const mandatory = input.pvcMandatory ?? (policy.mandatory && policy.applicablePersonTypes.includes(input.personType))
    const personId = await bizId('PVCPER', 'PER', 4)
    const [doc] = await PvcPerson.create([{ ...x, personId, status: x.status ?? 'Active', pvcMandatory: mandatory, complianceStatus: 'NOT_REQUIRED', reuploadAllowed: false, joinedAt: input.joinedAt ?? istToday(), createdBy: currentActor().userId }], sess())
    await log(personId, mandatory ? 'PVC_REQUIREMENT_ENABLED' : 'PVC_PERSON_ADDED', mandatory ? 'Mandatory' : 'Not mandatory', `${x.name} (${input.personType}) added to PVC compliance`)
    await audit({ entity: 'PvcPerson', ref: personId, action: 'PVC person added', after: doc!.toObject() })
    await refreshCompliance(personId, policy)
    return (await PvcPerson.findOne({ personId }, null, sess()).lean())!
  })
}
export async function updatePerson(personId: string, patch: Partial<Pick<PvcPersonDoc, 'name' | 'mobile' | 'email' | 'managerEmployeeId' | 'pvcMandatory' | 'personType'>>) {
  return withTransaction(async () => {
    const p = await loadPerson(personId)
    const before = p.toObject()
    Object.assign(p, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)))
    await p.save(sess())
    if (patch.pvcMandatory !== undefined && patch.pvcMandatory !== before.pvcMandatory) await log(personId, patch.pvcMandatory ? 'PVC_REQUIREMENT_ENABLED' : 'PVC_REQUIREMENT_DISABLED', patch.pvcMandatory ? 'Mandatory' : 'Not mandatory', `PVC ${patch.pvcMandatory ? 'made mandatory' : 'no longer mandatory'} for ${p.name}`)
    else await log(personId, 'PVC_PERSON_UPDATED', p.status, Object.keys(patch).join(', '))
    await audit({ entity: 'PvcPerson', ref: personId, action: 'PVC person updated', before, after: p.toObject() })
    await refreshCompliance(personId)
    return p.toObject()
  })
}
/** Person exit (spec §21): monitoring, reminders and escalation stop; history is kept. */
export async function exitPerson(personId: string, reason: string, date = istToday()) {
  return withTransaction(async () => {
    const p = await loadPerson(personId)
    if (p.status === 'Exited') throw conflict(`${p.name} has already exited`, 'INVALID_STATE')
    p.status = 'Exited'
    p.exitedAt = date
    p.exitReason = reason
    await p.save(sess())
    const r = await PvcNotification.updateMany({ personId, status: { $nin: ['Acknowledged', 'Cancelled'] } }, { status: 'Cancelled' }, sess())
    await log(personId, 'PVC_MONITORING_STOPPED', 'Person exited', `${p.name} exited on ${date}. Monitoring and reminders stopped (${r.modifiedCount} open reminder(s) cancelled).`, { note: reason })
    await audit({ entity: 'PvcPerson', ref: personId, action: 'PVC person exited', detail: reason })
    await refreshCompliance(personId)
    return p.toObject()
  })
}
/** Re-activation (spec §21 / BR-015): the PVC requirement is evaluated again. */
export async function reactivatePerson(personId: string, note?: string) {
  return withTransaction(async () => {
    const p = await loadPerson(personId)
    if (p.status === 'Active') throw conflict(`${p.name} is already active`, 'INVALID_STATE')
    const policy = await getPvcPolicy()
    p.status = 'Active'
    p.exitedAt = undefined
    p.exitReason = undefined
    p.pvcMandatory = p.pvcMandatory || (policy.mandatory && policy.applicablePersonTypes.includes(p.personType))
    await p.save(sess())
    await log(personId, 'PVC_MONITORING_RESUMED', 'Re-activated', `${p.name} re-activated; PVC requirement re-checked (${p.pvcMandatory ? 'mandatory' : 'not mandatory'})`, { note })
    await audit({ entity: 'PvcPerson', ref: personId, action: 'PVC person re-activated', detail: note })
    await refreshCompliance(personId, policy)
    return p.toObject()
  })
}

// ───────────────────────── certificates ─────────────────────────
export type CertInput = { certificateNumber?: string; issuingAuthority?: string; policeStation?: string; issueDate?: string; expiryDate?: string; fileId?: string; fileName?: string; fileSizeKb?: number; remark?: string; sitePvcId?: string }
function checkCertFields(x: CertInput, submit: boolean, today = istToday()) {
  if (x.issueDate && x.expiryDate && x.expiryDate < x.issueDate) throw badRequest('Expiry date cannot be before the issue date', undefined, 'INVALID_DATES')
  if (x.issueDate && x.issueDate > today) throw badRequest('Issue date cannot be in the future', undefined, 'INVALID_DATES')
  if (!submit) return
  const missing = (['certificateNumber', 'issueDate', 'expiryDate', 'fileName'] as const).filter((k) => !x[k])
  if (missing.length) throw badRequest(`Missing for submission: ${missing.join(', ')}`, { missing }, 'INCOMPLETE')
  if (x.expiryDate! < today) throw badRequest('This certificate has already expired. Upload a valid PVC.', undefined, 'ALREADY_EXPIRED')
}
const wf = (p: Pick<PvcPersonDoc, 'name' | 'franchiseName'>, status: string) => ({ Franchise_Name: p.franchiseName ?? p.name, Current_Status: status, Pending_Action: `PVC · ${p.name}` })

/**
 * Upload a certificate for a person (staff on behalf, or self-service). Creates a NEW version; the approved
 * current version stays locked and in force until the new one is approved. Re-upload while an approved PVC is
 * in force is allowed only in the renewal window or after a modification request (policy).
 */
export async function submitCertificate(personId: string, input: CertInput, opts: { submit: boolean; source: PvcCertDoc['source'] }) {
  return withTransaction(async () => {
    const policy = await getPvcPolicy()
    const today = istToday()
    const p = await loadPerson(personId)
    if (p.status === 'Exited') throw conflict(`${p.name} has exited. Re-activate the person first.`, 'PERSON_EXITED')
    checkCertFields(input, opts.submit, today)
    const certs = await PvcCertificate.find({ personId, deleted: false }, null, sess()).lean()
    const inflight = certs.find((c) => IN_FLIGHT.includes(c.status))
    if (inflight) throw conflict(`A PVC (${inflight.certId}, ${inflight.status.toLowerCase()}) is already in progress for ${p.name}`, 'PVC_IN_PROGRESS', { certId: inflight.certId })
    const current = certs.find((c) => c.isCurrent)
    if (current && current.status === 'Approved' && policy.reuploadAfterApprovalRestricted && !p.reuploadAllowed) {
      const d = daysUntil(current.expiryDate, today)
      if (d !== null && d > policy.expiringSoonDays)
        throw conflict(`The approved PVC ${current.certId} is locked. A new PVC can be uploaded from ${policy.expiringSoonDays} days before expiry, or after a modification request.`, 'PVC_LOCKED', { certId: current.certId, daysRemaining: d })
    }
    const versionNo = Math.max(0, ...certs.map((c) => c.versionNo)) + 1
    const certId = await bizId('PVCCERT', 'PVCC', 5)
    const st = stamp()
    const reupload = p.reuploadAllowed
    const [doc] = await PvcCertificate.create(
      [{
        certId, personId, versionNo, isCurrent: false, certificateNumber: input.certificateNumber ?? '', issuingAuthority: input.issuingAuthority ?? '', policeStation: input.policeStation ?? '', issueDate: input.issueDate ?? '', expiryDate: input.expiryDate ?? '',
        fileId: input.fileId, fileName: input.fileName ?? '', fileSizeKb: input.fileSizeKb, sitePvcId: input.sitePvcId, remark: input.remark, status: opts.submit ? 'Submitted' : 'Draft', verificationStatus: 'Pending', approvalStatus: 'Pending', locked: false,
        source: opts.source, submitted: opts.submit ? st : undefined, replaces: current?.certId, deleted: false, createdBy: st.userId,
      }],
      sess(),
    )
    if (reupload && opts.submit) {
      p.reuploadAllowed = false
      await p.save(sess())
    }
    const src = opts.source === 'Mobile app' ? 'Mobile app' : 'Workspace'
    await log(personId, reupload && opts.submit ? 'PVC_REUPLOADED' : opts.submit ? 'PVC_UPLOADED' : 'PVC_DRAFT_SAVED', opts.submit ? 'Submitted' : 'Draft', `v${versionNo} · ${input.fileName || 'no file'}${input.certificateNumber ? ` · cert. ${input.certificateNumber}` : ''} (${opts.source})`, { version: certId, source: src })
    await audit({ entity: 'PvcCertificate', ref: certId, action: opts.submit ? 'PVC submitted' : 'PVC draft saved', after: doc!.toObject() })
    if (opts.submit) await emitWorkflow({ module: 'Legal', event: 'Submit', refId: certId, frId: p.frId, vars: wf(p, 'Submitted'), nextAction: { title: `Verify PVC for ${p.name}`, dueHours: 48 } })
    await refreshCompliance(personId, policy, today)
    return doc!.toObject()
  })
}
/** Edit a draft / submitted (not yet in verification) certificate. Anything later is locked. */
export async function editCertificate(certId: string, patch: CertInput) {
  return withTransaction(async () => {
    const c = await loadCert(certId)
    if (c.locked || !['Draft', 'Submitted'].includes(c.status)) throw conflict(`PVC ${certId} is ${c.status.toLowerCase()} and locked; changes need a new version`, 'LOCKED')
    const before = c.toObject()
    Object.assign(c, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)))
    checkCertFields(c, c.status === 'Submitted')
    await c.save(sess())
    await log(c.personId, 'PVC_UPDATED', c.status, Object.keys(patch).join(', '), { version: certId })
    await audit({ entity: 'PvcCertificate', ref: certId, action: 'PVC updated', before, after: c.toObject() })
    return c.toObject()
  })
}
export async function submitDraft(certId: string) {
  return withTransaction(async () => {
    const c = await loadCert(certId)
    if (c.status !== 'Draft') throw conflict(`PVC ${certId} is ${c.status.toLowerCase()}`, 'INVALID_STATE')
    checkCertFields(c, true)
    c.status = 'Submitted'
    c.submitted = stamp()
    await c.save(sess())
    const p = await loadPerson(c.personId)
    await log(c.personId, 'PVC_UPLOADED', 'Submitted', `v${c.versionNo} submitted for verification`, { version: certId })
    await emitWorkflow({ module: 'Legal', event: 'Submit', refId: certId, frId: p.frId, vars: wf(p, 'Submitted'), nextAction: { title: `Verify PVC for ${p.name}`, dueHours: 48 } })
    await refreshCompliance(c.personId)
    return c.toObject()
  })
}

/** Approval chain of the PVC policy roles (access_chains, approval-chains.md §6). */
export const PVC_CHAIN = 'legal.pvc.policy'
/**
 * Flag-aware role check of a PVC step. legacy / shadow → the PVC policy role lists decide (today's rule, verbatim;
 * shadow logs a disagreement with the chain); new → the approval chain legal.pvc.policy decides (Verify / Approve /
 * Override; a modification request = Verify or Approve, as today). Until the Super Admin saves that chain its
 * default IS the policy's role lists (read live).
 */
async function assertRole(kind: 'verify' | 'approve' | 'override' | 'modify') {
  const policy = await getPvcPolicy()
  const role = roleOf()
  const legacy = async () => {
    const allowed = kind === 'verify' ? policy.verifierRoles : kind === 'approve' ? policy.approverRoles : kind === 'override' ? policy.overrideRoles : [...policy.verifierRoles, ...policy.approverRoles]
    if (!allowed.includes(role)) {
      const what = { verify: 'verify PVCs', approve: 'give the final PVC approval', override: 'override PVC compliance', modify: 'request a PVC modification' }[kind]
      throw forbidden(`Your role (${role}) cannot ${what}. Allowed by the PVC policy: ${allowed.join(', ')}.`, 'PVC_ROLE')
    }
  }
  const binding = kind === 'verify' ? 'Verify' : kind === 'approve' ? 'Approve' : kind === 'override' ? 'Override' : ['Verify', 'Approve']
  const { assertChainStep } = await import('../access/chains.js')
  await assertChainStep(currentActor(), PVC_CHAIN, binding, legacy, undefined, `pvc ${kind}`)
  return policy
}
/** Maker-checker across submitter, verifier and approver (three different people). */
function assertDifferent(c: Pick<PvcCertDoc, 'submitted' | 'verified' | 'createdBy'>, stage: 'verify' | 'approve') {
  const me = currentActor().userId
  if (c.submitted?.userId === me || c.createdBy === me) throw forbidden('Maker-checker: you submitted this PVC, so another person must verify and approve it.', 'MAKER_CHECKER')
  if (stage === 'approve' && c.verified?.userId === me) throw forbidden('Maker-checker: you verified this PVC, so a different person must give the final approval.', 'MAKER_CHECKER')
}

export async function startVerification(certId: string) {
  await assertRole('verify')
  return withTransaction(async () => {
    const c = await loadCert(certId)
    if (c.status !== 'Submitted') throw conflict(`PVC ${certId} is ${c.status.toLowerCase()}`, 'INVALID_STATE')
    assertDifferent(c, 'verify')
    c.status = 'Under verification'
    c.verificationStarted = stamp()
    await c.save(sess())
    await log(c.personId, 'PVC_VERIFICATION_STARTED', 'Under verification', `v${c.versionNo} verification started`, { version: certId })
    await refreshCompliance(c.personId)
    return c.toObject()
  })
}
export async function verifyCertificate(certId: string, decision: 'Verified' | 'Rejected', remark?: string) {
  await assertRole('verify')
  return withTransaction(async () => {
    const c = await loadCert(certId)
    if (!['Submitted', 'Under verification'].includes(c.status)) throw conflict(`PVC ${certId} is ${c.status.toLowerCase()}; only submitted PVCs can be verified`, 'INVALID_STATE')
    assertDifferent(c, 'verify')
    if (decision === 'Rejected' && !remark?.trim()) throw badRequest('A reason is required to reject', undefined, 'REASON_REQUIRED')
    const p = await loadPerson(c.personId)
    const before = c.status
    c.verified = stamp()
    if (decision === 'Verified') {
      c.status = 'Verified'
      c.verificationStatus = 'Verified'
    } else {
      c.status = 'Rejected'
      c.verificationStatus = 'Rejected'
      c.rejectionReason = remark!.trim()
    }
    if (remark) c.remark = remark
    await c.save(sess())
    await log(c.personId, decision === 'Verified' ? 'PVC_VERIFIED' : 'PVC_REJECTED', c.status, `v${c.versionNo}: ${before} → ${c.status}`, { version: certId, note: remark })
    await audit({ entity: 'PvcCertificate', ref: certId, action: `PVC ${decision === 'Verified' ? 'verified' : 'rejected at verification'}`, before: { status: before }, after: { status: c.status }, detail: remark })
    await emitWorkflow({ module: 'Legal', event: decision === 'Verified' ? 'Verify' : 'Reject', refId: certId, frId: p.frId, vars: wf(p, c.status), nextAction: decision === 'Verified' ? { title: `Approve PVC for ${p.name}`, dueHours: 48 } : undefined })
    await refreshCompliance(c.personId)
    return c.toObject()
  })
}
/** Final (management) approval: the certificate becomes current and LOCKED; the previous version is superseded. */
export async function approveCertificate(certId: string, decision: 'Approved' | 'Rejected', remark?: string) {
  await assertRole('approve')
  return withTransaction(async () => {
    const c = await loadCert(certId)
    if (c.status !== 'Verified') throw conflict(`PVC ${certId} is ${c.status.toLowerCase()}; it must be verified before approval`, 'INVALID_STATE')
    assertDifferent(c, 'approve')
    if (decision === 'Rejected' && !remark?.trim()) throw badRequest('A reason is required to reject', undefined, 'REASON_REQUIRED')
    const p = await loadPerson(c.personId)
    c.approved = stamp()
    if (decision === 'Approved') {
      const prev = await PvcCertificate.findOne({ personId: c.personId, isCurrent: true, deleted: false }, null, sess())
      if (prev && prev.certId !== c.certId) {
        prev.isCurrent = false
        prev.status = 'Superseded'
        prev.supersededBy = c.certId
        await prev.save(sess())
        await log(c.personId, 'PVC_REPLACED', 'Superseded', `v${prev.versionNo} (${prev.certId}) replaced by v${c.versionNo}`, { version: prev.certId })
      }
      c.status = 'Approved'
      c.approvalStatus = 'Approved'
      c.locked = true
      c.isCurrent = true
      p.reuploadAllowed = false
      await p.save(sess())
    } else {
      c.status = 'Rejected'
      c.approvalStatus = 'Rejected'
      c.rejectionReason = remark!.trim()
    }
    if (remark) c.remark = remark
    await c.save(sess())
    await log(c.personId, decision === 'Approved' ? 'PVC_APPROVED' : 'PVC_REJECTED', c.status, `v${c.versionNo} ${decision === 'Approved' ? `approved · valid ${c.issueDate} → ${c.expiryDate}` : 'rejected at approval'}`, { version: certId, note: remark })
    if (decision === 'Approved') await log(c.personId, 'PVC_LOCKED', 'Locked', `v${c.versionNo} locked: dates, certificate number and file can no longer change`, { version: certId })
    await audit({ entity: 'PvcCertificate', ref: certId, action: `PVC ${decision === 'Approved' ? 'approved and locked' : 'rejected at approval'}`, after: { status: c.status }, detail: remark })
    await emitWorkflow({ module: 'Legal', event: decision === 'Approved' ? 'Approve' : 'Reject', refId: certId, frId: p.frId, vars: wf(p, c.status) })
    // the approved PVC answers the open reminders of the person
    if (decision === 'Approved') await PvcNotification.updateMany({ personId: c.personId, status: { $in: ['Pending', 'Sent', 'Delivered', 'Viewed'] } }, { status: 'Cancelled' }, sess())
    await refreshCompliance(c.personId)
    return c.toObject()
  })
}
/** Management "request modification" (spec §19-20): approved data stays locked; a re-upload is allowed. */
export async function requestModification(certId: string, code: string, remark: string) {
  await assertRole('modify')
  return withTransaction(async () => {
    const c = await loadCert(certId)
    if (!['Approved', 'Expired', 'Verified'].includes(c.status)) throw conflict(`PVC ${certId} is ${c.status.toLowerCase()}`, 'INVALID_STATE')
    // reason code: admin-editable master 'pvcModificationReasons' ('OTHER' locked); a new request needs an ACTIVE code
    code = (await assertMaster('pvcModificationReasons', code, { field: 'code' }))!
    const p = await loadPerson(c.personId)
    const before = c.status
    c.status = 'Modification required'
    c.modificationCode = code
    c.modificationReason = remark
    c.modificationRequested = stamp()
    if (before === 'Verified') c.verificationStatus = 'Pending'
    await c.save(sess())
    p.reuploadAllowed = true
    await p.save(sess())
    await log(c.personId, 'PVC_MODIFICATION_REQUESTED', 'Modification required', `v${c.versionNo}: ${before} → Modification required (${code})`, { version: certId, note: remark })
    await log(c.personId, 'PVC_REUPLOAD_ENABLED', 'Re-upload allowed', `${p.name} may upload a replacement PVC`, { version: certId })
    await audit({ entity: 'PvcCertificate', ref: certId, action: 'PVC modification requested', before: { status: before }, after: { status: c.status }, detail: `${code}: ${remark}` })
    await sendPvcNotification(p.toObject(), { type: 'MANUAL', priority: 'High', certId, dedupeKey: `mod:${certId}:${Date.now()}`, text: `PVC modification required for ${p.name} (${code.replace(/_/g, ' ').toLowerCase()}): ${remark}. Please upload a corrected PVC.` })
    await refreshCompliance(c.personId)
    return c.toObject()
  })
}
/** Only drafts / submitted (not yet verified) certificates can be removed (soft); approved ones never (spec §18). */
export async function deleteCertificate(certId: string, reason: string) {
  return withTransaction(async () => {
    const c = await loadCert(certId)
    if (c.locked || !['Draft', 'Submitted'].includes(c.status)) throw conflict(`PVC ${certId} is ${c.status.toLowerCase()} and cannot be deleted`, 'LOCKED')
    c.deleted = true
    await c.save(sess())
    await log(c.personId, 'PVC_DELETED', 'Deleted', `v${c.versionNo} removed before verification`, { version: certId, note: reason })
    await audit({ entity: 'PvcCertificate', ref: certId, action: 'PVC deleted (soft)', detail: reason })
    await emitWorkflow({ module: 'Legal', event: 'Close', refId: certId })
    await refreshCompliance(c.personId)
    return { deleted: true, certId }
  })
}

// ───────────────────────── overrides ─────────────────────────
export async function createOverride(personId: string, x: { kind: 'Override' | 'Waiver'; reason: string; remarks?: string; startDate?: string; endDate: string }) {
  const policy = await assertRole('override')
  if (!policy.overrideAllowed) throw conflict('Management overrides are switched off in the PVC policy', 'OVERRIDE_DISABLED')
  return withTransaction(async () => {
    const p = await loadPerson(personId)
    const today = istToday()
    const start = x.startDate ?? today
    if (start < today) throw badRequest('An override cannot start in the past', undefined, 'INVALID_DATES')
    if (x.endDate < start) throw badRequest('The override must end on or after its start date', undefined, 'INVALID_DATES')
    if (x.endDate > addDays(start, policy.maxOverrideDays)) throw badRequest(`An override can last at most ${policy.maxOverrideDays} days`, undefined, 'OVERRIDE_TOO_LONG')
    const open = (await PvcOverride.find({ personId }, null, sess()).lean()).find((o) => ['Active', 'Scheduled'].includes(overrideState(o, today)) && !(x.endDate < o.startDate || start > o.endDate))
    if (open) throw conflict(`${p.name} already has an override (${open.overrideId}) for these dates`, 'DUPLICATE')
    const overrideId = await bizId('PVCOVR', 'PVO', 4)
    const [doc] = await PvcOverride.create([{ overrideId, personId, kind: x.kind, reason: x.reason, remarks: x.remarks, startDate: start, endDate: x.endDate, approvedBy: stamp(), status: start > today ? 'Scheduled' : 'Active' }], sess())
    await log(personId, 'PVC_COMPLIANCE_OVERRIDE', x.kind, `${x.kind} ${start} → ${x.endDate} for ${p.name}`, { note: x.reason })
    await audit({ entity: 'PvcOverride', ref: overrideId, action: `PVC compliance ${x.kind.toLowerCase()} granted`, after: doc!.toObject(), detail: x.reason })
    await refreshCompliance(personId, policy, today)
    return doc!.toObject()
  })
}
export async function revokeOverride(overrideId: string, reason: string) {
  await assertRole('override')
  return withTransaction(async () => {
    const o = await PvcOverride.findOne({ overrideId }, null, sess())
    if (!o) throw notFound('Override')
    if (['Revoked', 'Expired'].includes(overrideState(o))) throw conflict(`Override ${overrideId} is no longer active`, 'INVALID_STATE')
    o.status = 'Revoked'
    o.revoked = { ...stamp(), reason }
    await o.save(sess())
    await log(o.personId, 'PVC_OVERRIDE_REVOKED', 'Revoked', `${o.kind} ${overrideId} revoked`, { note: reason })
    await audit({ entity: 'PvcOverride', ref: overrideId, action: 'PVC override revoked', detail: reason })
    await refreshCompliance(o.personId)
    return o.toObject()
  })
}

// ───────────────────────── notifications ─────────────────────────
type Recipient = { userId?: string; email?: string; name?: string }
async function personRecipients(p: PvcPersonDoc): Promise<Recipient[]> {
  if (p.userId) {
    const u = await User.findOne({ userId: p.userId }, { email: 1, name: 1 }).lean()
    if (u) return [{ userId: p.userId, email: u.email, name: u.name }]
  }
  if (p.email) return [{ email: p.email, name: p.name }]
  if (p.frId) return (await User.find({ franchiseId: p.frId, role: 'Franchisee', status: 'Active' }, { userId: 1, email: 1, name: 1 }).lean()).map((u) => ({ userId: u.userId, email: u.email, name: u.name }))
  return []
}
async function employeeRecipients(ids: (string | undefined)[]): Promise<Recipient[]> {
  const list = ids.filter((x): x is string => !!x)
  if (!list.length) return []
  const emps = await Employee.find({ employeeId: { $in: list }, status: 'Active' }).lean()
  const users = await User.find({ employeeId: { $in: list } }, { userId: 1, employeeId: 1 }).lean()
  return emps.map((e) => ({ email: e.email, name: e.name, userId: e.userId ?? users.find((u) => u.employeeId === e.employeeId)?.userId }))
}
async function managerOf(p: PvcPersonDoc) {
  if (p.managerEmployeeId) return p.managerEmployeeId
  if (p.employeeId) return (await Employee.findOne({ employeeId: p.employeeId }, { reportsTo: 1 }).lean())?.reportsTo
  if (p.frId) return (await Franchise.findOne({ frId: p.frId }, { reportingManager: 1 }).lean())?.reportingManager
  return undefined
}
async function inApp(to: Recipient[], refId: string, text: string) {
  const ids: string[] = []
  for (const r of to) {
    if (!r.email && !r.userId) continue
    const notificationId = await nextId('NTF', 6)
    await Notification.create([{ notificationId, at: new Date(), to: r.email ?? '', userId: r.userId, channel: 'In-app', module: 'Legal', refId, text, read: false }], sess())
    ids.push(notificationId)
  }
  return ids
}
const EVENT_OF: Record<PvcNotificationType, string> = { '30_DAY': 'PVC_30_DAY_NOTIFICATION', '15_DAY': 'PVC_15_DAY_NOTIFICATION', '7_DAY': 'PVC_7_DAY_NOTIFICATION', DAILY: 'PVC_DAILY_NOTIFICATION', EXPIRY_DAY: 'PVC_EXPIRED_NOTIFICATION', EXPIRED_DAILY: 'PVC_DAILY_NOTIFICATION', NOT_SUBMITTED: 'PVC_PENDING_NOTIFICATION', MANUAL: 'PVC_NOTIFICATION_SENT' }

/** Send one PVC reminder (idempotent per person + type + dedupeKey). Returns null when it was already sent. */
export async function sendPvcNotification(p: PvcPersonDoc, x: { type: PvcNotificationType; priority: PvcNotificationDoc['priority']; text: string; dedupeKey: string; certId?: string; daysRemaining?: number }) {
  if (await PvcNotification.exists({ personId: p.personId, type: x.type, dedupeKey: x.dedupeKey }).session(sess().session ?? null)) return null
  // UAT 04.12.2026: franchise PVC reminders (30 / 15 / 7 days, daily, after expiry) reach the franchisee AND the
  // franchise's CRM executive (reporting manager) from the first one, not only on escalation.
  const own = await personRecipients(p)
  const crm = p.frId ? await employeeRecipients([await managerOf(p)]) : []
  const recipients = [...own, ...crm.filter((c) => !own.some((o) => (o.userId && o.userId === c.userId) || (o.email && o.email === c.email)))]
  const now = new Date()
  const ids = await inApp(recipients, p.personId, x.text)
  const notificationId = await bizId('PVCNTF', 'PVN', 6)
  const [n] = await PvcNotification.create(
    [{ notificationId, personId: p.personId, certId: x.certId, type: x.type, priority: x.priority, daysRemaining: x.daysRemaining, dedupeKey: x.dedupeKey, text: x.text, recipients, scheduledAt: now, sentAt: ids.length ? now : undefined, deliveredAt: ids.length ? now : undefined, status: ids.length ? 'Delivered' : 'Pending', escalationLevel: 0, escalations: [], inAppIds: ids }],
    sess(),
  )
  await log(p.personId, EVENT_OF[x.type], ids.length ? 'Delivered' : 'No recipient', `${x.priority}: ${x.text}`, { version: x.certId })
  return n!.toObject()
}
/** Escalate an unacknowledged reminder: level 1 = the person's manager, level 2 = compliance (spec §16). */
async function escalate(n: PvcNotificationDoc, level: 1 | 2, policy: PvcPolicyDoc) {
  const p = await PvcPerson.findOne({ personId: n.personId }).lean()
  if (!p || p.status === 'Exited') return false
  const to = level === 1 ? await employeeRecipients([await managerOf(p)]) : await employeeRecipients(policy.complianceEmployeeIds)
  const target = to.length ? to : level === 1 ? await employeeRecipients(policy.complianceEmployeeIds) : []
  const text = `PVC escalation (level ${level}): ${p.name}${p.franchiseName ? ` · ${p.franchiseName}` : ''} has not acknowledged "${n.text}"`
  await inApp(target, p.personId, text)
  await PvcNotification.updateOne({ notificationId: n.notificationId }, { escalationLevel: level, $push: { escalations: { level, at: new Date(), to: target.map((t) => t.name ?? t.email ?? '') } } })
  await log(p.personId, 'PVC_ESCALATED', `Level ${level}`, `${level === 1 ? 'Manager' : 'Compliance'} escalation of ${n.notificationId} → ${target.map((t) => t.name).join(', ') || 'nobody configured'}`)
  if (level === 2 && !(await Task.exists({ refId: p.personId, module: 'Legal', status: { $in: ['Pending', 'In Progress', 'Overdue'] } })))
    await emitWorkflow({ module: 'Legal', event: 'Overdue', refId: p.personId, frId: p.frId, vars: wf(p, p.complianceStatus), nextAction: { title: `PVC compliance follow-up: ${p.name}`, ownerId: policy.complianceEmployeeIds[0], priority: 'Critical', dueHours: 24 } })
  return true
}
/** Mark reminders viewed (the person opened them) — sets Delivered/Sent → Viewed. */
export async function markViewed(filter: { personIds: string[]; notificationId?: string }) {
  await PvcNotification.updateMany({ personId: { $in: filter.personIds }, ...(filter.notificationId ? { notificationId: filter.notificationId } : {}), status: { $in: ['Sent', 'Delivered'] } }, { status: 'Viewed', viewedAt: new Date() })
}
/** In-app bell reads count as viewed. */
async function syncViewed() {
  const open = await PvcNotification.find({ status: { $in: ['Sent', 'Delivered'] }, inAppIds: { $ne: [] } }, { notificationId: 1, inAppIds: 1 }).lean()
  if (!open.length) return
  const read = await Notification.find({ notificationId: { $in: open.flatMap((n) => n.inAppIds) }, read: true }, { notificationId: 1, readAt: 1 }).lean()
  const readIds = new Map(read.map((r) => [r.notificationId, r.readAt ?? new Date()]))
  for (const n of open) {
    const at = n.inAppIds.map((i) => readIds.get(i)).find(Boolean)
    if (at) await PvcNotification.updateOne({ notificationId: n.notificationId }, { status: 'Viewed', viewedAt: at })
  }
}
export async function acknowledge(notificationId: string, allowedPersonIds: string[] | 'any', note?: string) {
  const n = await PvcNotification.findOne({ notificationId })
  if (!n || (allowedPersonIds !== 'any' && !allowedPersonIds.includes(n.personId))) throw notFound('PVC notification')
  if (n.status === 'Acknowledged') return n.toObject()
  if (n.status === 'Cancelled') throw conflict('This reminder is closed', 'INVALID_STATE')
  if (allowedPersonIds === 'any' && !note?.trim()) throw badRequest('Say how the acknowledgement was received', undefined, 'REASON_REQUIRED')
  const a = currentActor()
  n.status = 'Acknowledged'
  n.viewedAt ??= new Date()
  n.acknowledgedAt = new Date()
  n.acknowledgedBy = a.name
  n.acknowledgedNote = note
  await n.save()
  await log(n.personId, 'PVC_NOTIFICATION_ACKNOWLEDGED', 'Acknowledged', `${n.notificationId} (${n.type}) acknowledged by ${a.name}`, { version: n.certId, note })
  return n.toObject()
}
export async function sendManualReminder(personId: string, note?: string) {
  const p = (await PvcPerson.findOne({ personId }).lean()) ?? null
  if (!p) throw notFound('PVC person')
  if (p.status === 'Exited') throw conflict(`${p.name} has exited; reminders are stopped`, 'PERSON_EXITED')
  const c = await evaluateDoc(p)
  const text = `PVC reminder for ${p.name}: ${c.status}${c.expiryDate ? ` (expiry ${c.expiryDate})` : ''}. ${c.message || 'Please keep your police verification certificate valid.'}${note ? ` ${note}` : ''}`
  return sendPvcNotification(p, { type: 'MANUAL', priority: c.compliant ? 'Medium' : 'High', text, certId: c.currentPvcId ?? undefined, dedupeKey: `manual:${Date.now()}` })
}

// ───────────────────────── daily job ─────────────────────────
/**
 * Daily PVC job (spec §37): approved certificates past expiry → Expired; site register Active past expiry →
 * Expired; overrides expire; compliance re-evaluated; 30 / 15 / 7-day and daily reminders (+ after expiry);
 * unacknowledged reminders escalate to the manager, then compliance. Exited persons are skipped.
 */
export async function runPvcDaily(today = istToday(), nowMs = Date.now()) {
  const policy = await getPvcPolicy()
  const out = { expired: 0, siteExpired: 0, overridesExpired: 0, evaluated: 0, reminders: 0, escalated: 0 }
  if (!policy.active) return { ...out, skipped: 'policy inactive' }
  for (const c of await PvcCertificate.find({ status: 'Approved', deleted: false, expiryDate: { $ne: '', $lt: today } }).lean()) {
    await PvcCertificate.updateOne({ certId: c.certId }, { status: 'Expired' })
    await log(c.personId, 'PVC_EXPIRED', 'Expired', `v${c.versionNo} expired on ${c.expiryDate}`, { version: c.certId })
    out.expired++
  }
  for (const s of await LegalPvc.find({ deleted: false, status: 'Active', expiryDate: { $ne: '', $lt: today } }, { pvcId: 1, siteId: 1, expiryDate: 1 }).lean()) {
    await LegalPvc.updateOne({ pvcId: s.pvcId }, { status: 'Expired' })
    await logEvent({ ref: s.pvcId, siteId: s.siteId, event: 'PVC_EXPIRED', outcome: 'Expired', context: `Site PVC expired on ${s.expiryDate}` })
    out.siteExpired++
  }
  for (const o of await PvcOverride.find({ status: { $in: ['Active', 'Scheduled'] } }).lean()) {
    const st = overrideState(o, today)
    if (st !== o.status) {
      await PvcOverride.updateOne({ overrideId: o.overrideId }, { status: st })
      if (st === 'Expired') {
        await log(o.personId, 'PVC_OVERRIDE_EXPIRED', 'Expired', `${o.kind} ${o.overrideId} ended on ${o.endDate}`)
        out.overridesExpired++
      }
    }
  }
  if (policy.mandatory) {
    const persons = await PvcPerson.find({ status: 'Active', pvcMandatory: true }).lean()
    for (const p of persons) {
      try {
        const c = (await refreshCompliance(p.personId, policy, today))!
        out.evaluated++
        if (c.complianceStatus === 'WAIVED') continue
        const r = policy.reminders
        const cur = c.currentPvcId ? await PvcCertificate.findOne({ certId: c.currentPvcId }).lean() : null
        const d = c.daysRemaining
        const send = async (type: PvcNotificationType, priority: PvcNotificationDoc['priority'], dedupeKey: string, text: string) => {
          const n = await sendPvcNotification(p, { type, priority, dedupeKey, text, certId: cur?.certId, daysRemaining: d ?? undefined })
          if (n) out.reminders++
          return n
        }
        const exp = cur?.expiryDate ?? ''
        if (cur && (cur.status === 'Approved' || cur.status === 'Expired') && d !== null) {
          if (d < 0) {
            if (r.afterExpiry) {
              const n = await send('EXPIRED_DAILY', 'Critical', today, `PVC of ${p.name} expired on ${exp} (${-d} day${d === -1 ? '' : 's'} ago). Immediate renewal is required.`)
              if (n && policy.escalationEnabled && n.escalationLevel === 0 && d === -1) await escalate(n, 1, policy).then((e) => e && out.escalated++)
            }
          } else if (d === 0) {
            const n = await send('EXPIRY_DAY', 'Critical', today, `PVC of ${p.name} expires today (${exp}). Immediate renewal is required.`)
            if (n && policy.escalationEnabled) await escalate(n, 1, policy).then((e) => e && out.escalated++)
          } else if (d <= 7) {
            const first = r.d7 ? await send('7_DAY', 'Critical', `cert:${cur.certId}`, `Urgent PVC renewal required: ${p.name}'s PVC expires in ${d} day${d === 1 ? '' : 's'} (${exp}).`) : null
            if (!first && r.daily) await send('DAILY', 'Critical', today, `Urgent PVC renewal required: ${p.name}'s PVC expires in ${d} day${d === 1 ? '' : 's'} (${exp}).`)
          } else if (d <= 15) {
            if (r.d15) await send('15_DAY', 'High', `cert:${cur.certId}`, `PVC renewal required: ${p.name}'s PVC expires in ${d} days (${exp}).`)
          } else if (d <= 30) {
            if (r.d30) await send('30_DAY', 'Medium', `cert:${cur.certId}`, `PVC renewal reminder: ${p.name}'s PVC expires on ${exp} (${d} days).`)
          }
        } else if (!c.compliant && r.notSubmitted && ['PVC_NOT_SUBMITTED', 'PVC_REJECTED', 'PVC_MODIFICATION_REQUIRED'].includes(c.reason ?? '')) {
          await send('NOT_SUBMITTED', 'High', `wk:${Math.floor(Date.parse(today) / (7 * DAY))}`, `${c.message} (${p.name}: ${c.status.toLowerCase()})`)
        }
      } catch (err) {
        logger.error({ err, personId: p.personId }, 'PVC daily evaluation failed')
      }
    }
  }
  if (policy.escalationEnabled && policy.acknowledgementRequired) {
    const after = Math.max(1, policy.escalateAfterDays) * DAY
    for (const n of await PvcNotification.find({ status: { $in: ['Pending', 'Sent', 'Delivered', 'Viewed'] }, escalationLevel: { $lt: 2 } }).lean()) {
      const age = nowMs - (n.sentAt ?? n.scheduledAt).getTime()
      if (n.escalationLevel === 0 && age >= after) out.escalated += (await escalate(n, 1, policy)) ? 1 : 0
      else if (n.escalationLevel === 1 && age >= 2 * after) out.escalated += (await escalate(n, 2, policy)) ? 1 : 0
    }
  }
  if (out.expired || out.reminders || out.escalated) logger.info(out, 'PVC daily run')
  return out
}

// ───────────────────────── listing / reports ─────────────────────────
export type PersonRow = PvcPersonDoc & { compliance: PvcCompliance; current: CertView | null; pending: CertView | null; lastNotification: { type: string; sentAt?: Date; status: string } | null; ackPending: number }
export async function personRows(filter: Record<string, unknown> = {}, today = istToday()): Promise<PersonRow[]> {
  const policy = await getPvcPolicy()
  const persons = await PvcPerson.find(filter).sort('name').lean()
  const ids = persons.map((p) => p.personId)
  const [certs, overrides, notes] = await Promise.all([
    PvcCertificate.find({ personId: { $in: ids }, deleted: false }).lean(),
    PvcOverride.find({ personId: { $in: ids } }).lean(),
    PvcNotification.find({ personId: { $in: ids } }, { personId: 1, type: 1, sentAt: 1, scheduledAt: 1, status: 1 }).sort('-scheduledAt').lean(),
  ])
  return persons.map((p) => {
    const mine = certs.filter((c) => c.personId === p.personId)
    const c = evaluate(p, mine, overrides.filter((o) => o.personId === p.personId), policy, today)
    const cur = mine.find((x) => x.certId === c.currentPvcId)
    const pen = mine.find((x) => x.certId === c.pendingPvcId)
    const pn = notes.filter((n) => n.personId === p.personId)
    return { ...p, compliance: c, current: cur ? certView(cur, policy, today) : null, pending: pen ? certView(pen, policy, today) : null, lastNotification: pn[0] ? { type: pn[0].type, sentAt: pn[0].sentAt, status: pn[0].status } : null, ackPending: pn.filter((n) => ['Sent', 'Delivered', 'Viewed', 'Pending'].includes(n.status)).length }
  })
}

export async function personDetail(personId: string) {
  const p = await PvcPerson.findOne({ personId }).lean()
  if (!p) throw notFound('PVC person')
  const policy = await getPvcPolicy()
  const today = istToday()
  const [certs, overrides, notifications, events] = await Promise.all([
    PvcCertificate.find({ personId, deleted: false }).sort('-versionNo').lean(),
    PvcOverride.find({ personId }).sort('-createdAt').lean(),
    PvcNotification.find({ personId }).sort('-scheduledAt').limit(100).lean(),
    LegalEvent.find({ ref: personId }).sort('-at').limit(300).lean(),
  ])
  const sitePvc = await LegalPvc.find({ deleted: false, $or: [{ personId }, ...(p.frId && OWNER_TYPES.includes(p.personType) ? [{ frId: p.frId }] : [])] }).sort('-createdAt').limit(50).lean()
  return {
    ...p,
    compliance: evaluate(p, certs, overrides, policy, today),
    certificates: certs.map((c) => certView(c, policy, today)),
    overrides: overrides.map((o) => ({ ...o, status: overrideState(o, today) })),
    notifications,
    events,
    sitePvc,
  }
}

export async function dashboard(today = istToday()) {
  const rows = await personRows({ status: 'Active' }, today)
  const app = rows.filter((r) => r.compliance.required)
  const compliant = app.filter((r) => r.compliance.compliant).length
  const certCounts = await PvcCertificate.aggregate([{ $match: { deleted: false } }, { $group: { _id: '$status', n: { $sum: 1 } } }])
  const cc = Object.fromEntries(certCounts.map((x) => [x._id, x.n])) as Record<string, number>
  const openNotes = await PvcNotification.find({ status: { $in: ['Pending', 'Sent', 'Delivered', 'Viewed'] } }, { personId: 1, escalationLevel: 1 }).lean()
  const buckets = { '0-7': 0, '8-15': 0, '16-30': 0, '31-60': 0, expired: 0 }
  for (const r of app) {
    const d = r.compliance.daysRemaining
    if (d === null || !r.current) continue
    if (d < 0) buckets.expired++
    else if (d <= 7) buckets['0-7']++
    else if (d <= 15) buckets['8-15']++
    else if (d <= 30) buckets['16-30']++
    else if (d <= 60) buckets['31-60']++
  }
  const group = (key: (r: PersonRow) => string | undefined, label: (r: PersonRow) => string) => {
    const m = new Map<string, { key: string; label: string; total: number; compliant: number; nonCompliant: number; expiring: number; expired: number; rate: number }>()
    for (const r of app) {
      const k = key(r)
      if (!k) continue
      const g = m.get(k) ?? { key: k, label: label(r), total: 0, compliant: 0, nonCompliant: 0, expiring: 0, expired: 0, rate: 0 }
      g.total++
      if (r.compliance.compliant) g.compliant++
      else g.nonCompliant++
      if (r.compliance.reason === 'PVC_EXPIRING_SOON') g.expiring++
      if (r.compliance.reason === 'PVC_EXPIRED') g.expired++
      m.set(k, g)
    }
    return [...m.values()].map((g) => ({ ...g, rate: g.total ? Math.round((g.compliant / g.total) * 10000) / 100 : 0 })).sort((a, b) => a.rate - b.rate || a.label.localeCompare(b.label))
  }
  return {
    today,
    applicable: app.length,
    compliant,
    nonCompliant: app.length - compliant,
    expiring: app.filter((r) => r.compliance.reason === 'PVC_EXPIRING_SOON').length,
    expired: app.filter((r) => r.compliance.reason === 'PVC_EXPIRED').length,
    rate: app.length ? Math.round((compliant / app.length) * 10000) / 100 : 0,
    pendingUpload: app.filter((r) => r.compliance.reason === 'PVC_NOT_SUBMITTED').length,
    pendingVerification: (cc.Submitted ?? 0) + (cc['Under verification'] ?? 0),
    pendingApproval: cc.Verified ?? 0,
    modificationRequired: cc['Modification required'] ?? 0,
    rejected: app.filter((r) => r.compliance.reason === 'PVC_REJECTED').length,
    critical7: app.filter((r) => r.compliance.daysRemaining !== null && r.compliance.daysRemaining >= 0 && r.compliance.daysRemaining <= 7).length,
    ackPending: openNotes.length,
    escalated: openNotes.filter((n) => n.escalationLevel > 0).length,
    overridesActive: app.filter((r) => r.compliance.override).length,
    exited: await PvcPerson.countDocuments({ status: 'Exited' }),
    buckets,
    byFranchise: group((r) => r.frId, (r) => r.franchiseName ?? r.frId ?? ''),
    byPersonType: group((r) => r.personType, (r) => r.personType),
  }
}

export async function listNotifications(filter: Record<string, unknown>) {
  await syncViewed()
  const rows = await PvcNotification.find(filter).sort('-scheduledAt').limit(2000).lean()
  const persons = await PvcPerson.find({ personId: { $in: [...new Set(rows.map((r) => r.personId))] } }, { personId: 1, name: 1, personType: 1, franchiseName: 1, complianceStatus: 1 }).lean()
  const by = new Map(persons.map((p) => [p.personId, p]))
  return rows.map((r) => ({ ...r, person: by.get(r.personId) ?? null }))
}
export async function listOverrides(filter: Record<string, unknown> = {}) {
  const today = istToday()
  const rows = await PvcOverride.find(filter).sort('-createdAt').limit(2000).lean()
  const persons = await PvcPerson.find({ personId: { $in: [...new Set(rows.map((r) => r.personId))] } }, { personId: 1, name: 1, personType: 1, franchiseName: 1 }).lean()
  const by = new Map(persons.map((p) => [p.personId, p]))
  return rows.map((o) => ({ ...o, status: overrideState(o, today), person: by.get(o.personId) ?? null }))
}

// ───────────────────────── self-service ─────────────────────────
type Me = { userId: string; role: string; employeeId?: string; franchiseId?: string; name: string; email?: string; ownFranchiseOnly?: boolean }
export async function myPerson(me: Me) {
  return (
    (await PvcPerson.findOne({ userId: me.userId }).lean()) ??
    (me.employeeId ? await PvcPerson.findOne({ employeeId: me.employeeId }).lean() : null) ??
    (me.role === 'Franchisee' && me.franchiseId ? await PvcPerson.findOne({ frId: me.franchiseId, personType: 'Franchisee' }).lean() : null)
  )
}
const typeForRole = (role: string): PersonType => (role === 'Franchisee' ? 'FR' : 'Employee')
/** Persons the caller may act for: self, plus (franchisee) the franchise's own staff. */
async function myScope(me: Me, self: PvcPersonDoc | null) {
  const team = me.role === 'Franchisee' && me.franchiseId ? await PvcPerson.find({ frId: me.franchiseId, personId: { $ne: self?.personId ?? '' }, personType: { $in: ['Employee', 'Vendor'] } }).lean() : []
  return { self, team }
}
export async function myPvc(me: Me) {
  const self = await myPerson(me)
  const policy = await getPvcPolicy()
  const today = istToday()
  const { team } = await myScope(me, self)
  const reports = me.employeeId ? await PvcPerson.find({ managerEmployeeId: me.employeeId, status: 'Active' }).lean() : []
  if (self || team.length) await markViewed({ personIds: [...(self ? [self.personId] : []), ...team.map((t) => t.personId)] })
  const ids = [...(self ? [self.personId] : []), ...team.map((t) => t.personId)]
  const [certs, overrides, notifications] = await Promise.all([
    PvcCertificate.find({ personId: { $in: ids }, deleted: false }).sort('-versionNo').lean(),
    PvcOverride.find({ personId: { $in: [...ids, ...reports.map((r) => r.personId)] } }).lean(),
    PvcNotification.find({ personId: { $in: ids }, status: { $ne: 'Cancelled' } }).sort('-scheduledAt').limit(30).lean(),
  ])
  const strip = (c: PvcCertDoc) => certView(c, policy, today)
  const view = (p: PvcPersonDoc, withCerts: boolean) => {
    const mine = certs.filter((c) => c.personId === p.personId)
    return { personId: p.personId, name: p.name, personType: p.personType, status: p.status, pvcMandatory: p.pvcMandatory, reuploadAllowed: p.reuploadAllowed, franchiseName: p.franchiseName, compliance: evaluate(p, mine, overrides.filter((o) => o.personId === p.personId), policy, today), ...(withCerts ? { certificates: mine.map(strip) } : {}) }
  }
  const reportRows = await Promise.all(reports.map(async (r) => ({ personId: r.personId, name: r.name, personType: r.personType, compliance: await evaluateDoc(r, policy, today) })))
  return {
    policy: { mandatory: policy.active && policy.mandatory, expiringSoonDays: policy.expiringSoonDays, acknowledgementRequired: policy.acknowledgementRequired, applicable: policy.applicablePersonTypes.includes(typeForRole(me.role)) },
    person: self ? view(self, true) : null,
    team: team.map((t) => view(t, true)),
    reports: reportRows,
    notifications,
  }
}
/** Self-service upload: own PVC (auto-enrols the person on first upload) or, for a franchisee, a staff member's. */
export async function myUpload(me: Me, input: CertInput & { personId?: string; source?: 'Self-service' | 'Mobile app' }) {
  let self = await myPerson(me)
  let target: PvcPersonDoc | null = self
  if (input.personId && input.personId !== self?.personId) {
    const { team } = await myScope(me, self)
    target = team.find((t) => t.personId === input.personId) ?? null
    if (!target) throw notFound('PVC person')
  }
  if (!target) {
    const type = typeForRole(me.role)
    const emp = me.employeeId ? await Employee.exists({ employeeId: me.employeeId }) : null
    self = await createPerson({ personType: type, name: me.name, email: me.email, employeeId: emp ? me.employeeId : undefined, userId: me.userId, frId: me.role === 'Franchisee' ? me.franchiseId : undefined })
    target = self
  }
  const { personId: _p, source, ...cert } = input
  return submitCertificate(target.personId, cert, { submit: true, source: source ?? 'Self-service' })
}
/** Franchisee adds a staff member of the own franchise (then uploads the staff member's PVC). */
export async function myAddStaff(me: Me, x: { name: string; mobile?: string; personType?: 'Employee' | 'Vendor' }) {
  if (!(me.ownFranchiseOnly ?? me.role === 'Franchisee') || !me.franchiseId) throw forbidden('Only franchise users add franchise staff', 'FRANCHISEE_ONLY')
  return createPerson({ personType: x.personType ?? 'Employee', name: x.name, mobile: x.mobile, frId: me.franchiseId })
}
export async function myAcknowledge(me: Me, notificationId: string, note?: string) {
  const self = await myPerson(me)
  const { team } = await myScope(me, self)
  return acknowledge(notificationId, [...(self ? [self.personId] : []), ...team.map((t) => t.personId)], note)
}
