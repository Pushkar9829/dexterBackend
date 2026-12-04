import type { Request } from 'express'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor, SYSTEM_ACTOR } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { HOUR, MIN } from '../../lib/misc.js'
import { audit } from '../audit/service.js'
import { activeEmployee, emitWorkflow } from '../workflow/service.js'
import { assertOwnSite, assertVisible, franchiseName, hist, isFranchisee, resolveSite } from '../opsintel/shared.js'
import {
  CATEGORIES, channelFor, Complaint, DEFAULT_COMPONENT, DEPARTMENT_FOR, MaintenanceTask, RESPONSE_MIN,
  type ComplaintDoc, type Department, type Priority,
} from './model.js'
import { complaintSlaHoursFor } from './sla.js'
import { escalationTarget } from './escalation.js'

export type ComplaintInput = {
  atmOrSite: string; category: string; subcategory: string; priority: Priority; title: string; details: string; reportingAuthority?: string; component?: string; department?: Department
  impact?: 'Down' | 'Degraded' | 'None'; attachments?: string[]; receivedAt?: Date
}
const vars = (c: Pick<ComplaintDoc, 'siteId' | 'atmId' | 'franchiseName' | 'status' | 'subStatus'>) => ({ Site_ID: c.siteId, ATM_ID: c.atmId, Franchise_Name: c.franchiseName, Current_Status: `${c.status} · ${c.subStatus}` })

export async function loadComplaint(id: string, req?: Request) {
  const c = await Complaint.findOne({ complaintId: id }, null, sess())
  if (req) assertVisible(req, c, 'Complaint')
  if (!c) throw notFound('Complaint')
  return c
}

export async function createComplaint(input: ComplaintInput, req: Request) {
  return withTransaction(async () => {
    const site = await resolveSite(input.atmOrSite)
    assertOwnSite(req, site)
    if (!CATEGORIES[input.category]) throw badRequest(`Unknown category ${input.category}`, { categories: Object.keys(CATEGORIES) }, 'INVALID_CATEGORY')
    if (!CATEGORIES[input.category]!.includes(input.subcategory)) throw badRequest(`Unknown sub-category ${input.subcategory} for ${input.category}`, { subcategories: CATEGORIES[input.category] }, 'INVALID_SUBCATEGORY')
    const a = currentActor()
    const fr = isFranchisee(req)
    const receivedAt = input.receivedAt && !fr ? input.receivedAt : new Date()
    if (receivedAt.getTime() > Date.now() + MIN) throw badRequest('Received time cannot be in the future', undefined, 'INVALID_DATE')
    const authority = fr ? 'Franchise representative (FR)' : (input.reportingAuthority ?? 'Internal monitoring (NOC)')
    const slaHours = await complaintSlaHoursFor(input.priority)
    const complaintId = await nextId('CMP', 6)
    const [c] = await Complaint.create(
      [{
        complaintId, receivedAt, reportingAuthority: authority, channel: channelFor(authority), raisedVia: fr ? 'Franchise' : 'Staff', raisedBy: a.userId, raisedByName: a.name,
        atmId: site.atmId, siteId: site.siteId, frId: site.frId, franchiseName: await franchiseName(site.frId), state: site.state, component: input.component ?? DEFAULT_COMPONENT[input.subcategory] ?? '',
        category: input.category, subcategory: input.subcategory, priority: input.priority, slaHours, slaStartAt: receivedAt, slaDueAt: new Date(receivedAt.getTime() + slaHours * HOUR),
        responseDueAt: new Date(receivedAt.getTime() + RESPONSE_MIN[input.priority] * MIN), title: input.title.trim(), details: input.details.trim(), attachments: input.attachments ?? [],
        department: input.department ?? DEPARTMENT_FOR[input.category] ?? 'HD Team', docket: `DKT-${complaintId.slice(4)}`, status: 'Open', subStatus: 'New', impact: input.impact ?? 'None',
        updates: [], proposedFix: '', frSignOff: false, hdValidation: false, slaBreached: false, escalationLevel: 1, escalations: [], reopens: [], history: [hist(`Complaint logged via ${channelFor(authority)}`)],
      }],
      sess(),
    )
    await audit({ entity: 'Complaint', ref: complaintId, action: 'Complaint created', after: c!.toObject() })
    await emitWorkflow({ module: 'Complaint', event: 'Submit', refId: complaintId, frId: site.frId, vars: vars(c!), nextAction: { title: `Assign complaint ${complaintId} (${site.atmId} · ${input.subcategory})`, dueHours: Math.max(1, RESPONSE_MIN[input.priority] / 60), priority: input.priority } })
    return c!.toObject()
  })
}

export async function assignComplaint(id: string, employeeId: string, note?: string) {
  return withTransaction(async () => {
    const c = await loadComplaint(id)
    if (c.status !== 'Open') throw conflict(`Complaint is ${c.status}`, 'INVALID_STATE')
    const e = await activeEmployee(employeeId)
    if (!e) throw badRequest('Assignee is not an active employee', undefined, 'INVALID_ASSIGNEE')
    const prev = c.ownerName
    c.owner = e.employeeId
    c.ownerName = e.name
    c.assignedAt = new Date()
    c.subStatus = 'Assigned'
    c.respondedAt ??= new Date()
    c.history.push(hist(`${prev ? `Reassigned ${prev} →` : 'Assigned to'} ${e.name}${note ? ` — ${note}` : ''}`))
    await c.save(sess())
    await audit({ entity: 'Complaint', ref: c.complaintId, action: 'Complaint assigned', detail: `${e.employeeId} ${e.name}` })
    const hoursLeft = Math.max(1, Math.round((c.slaDueAt.getTime() - Date.now()) / HOUR))
    await emitWorkflow({ module: 'Complaint', event: 'Assign', refId: c.complaintId, frId: c.frId, vars: vars(c), nextAction: { title: `Resolve complaint ${c.complaintId}: ${c.title}`.slice(0, 200), ownerId: e.employeeId, dueHours: hoursLeft, priority: c.priority } })
    return c.toObject()
  })
}

/** Engineer / field updates. Engineers may only update complaints assigned to them. */
export async function addUpdate(id: string, u: { kind: ComplaintDoc['updates'][number]['kind']; text: string; subStatus?: string; proposedFix?: string; impact?: ComplaintDoc['impact']; fileIds?: string[] }, req: Request) {
  return withTransaction(async () => {
    const c = await loadComplaint(id, req)
    if (c.status !== 'Open') throw conflict(`Complaint is ${c.status} — reopen it to add updates`, 'INVALID_STATE')
    const a = currentActor()
    if (a.role === 'Engineer' && c.owner !== a.employeeId) throw forbidden('Only the assigned engineer can update this complaint', 'NOT_ASSIGNED')
    if (isFranchisee(req) && u.kind !== 'Note') throw forbidden('Franchise users can only add notes', 'FORBIDDEN')
    c.updates.push({ at: new Date(), by: a.name, byRole: a.role, kind: u.kind, text: u.text.trim(), subStatus: u.subStatus, fileIds: u.fileIds ?? [] })
    if (u.subStatus) c.subStatus = u.subStatus
    if (u.proposedFix !== undefined) c.proposedFix = u.proposedFix
    if (u.impact) c.impact = u.impact
    if (!isFranchisee(req)) c.respondedAt ??= new Date()
    c.history.push(hist(`${u.kind} update${u.subStatus ? ` → ${u.subStatus}` : ''}`))
    await c.save(sess())
    await audit({ entity: 'Complaint', ref: c.complaintId, action: `Complaint ${u.kind.toLowerCase()} update`, detail: u.text.slice(0, 300) })
    return c.toObject()
  })
}

export async function resolveComplaint(id: string, r: { outcome: 'Resolved' | 'Partially resolved' | 'Not resolved'; note: string; replacement?: string; downtimeH?: number }) {
  return withTransaction(async () => {
    const c = await loadComplaint(id)
    if (c.status !== 'Open') throw conflict(`Complaint is ${c.status}`, 'INVALID_STATE')
    if (!c.owner) throw conflict('Assign the complaint before resolving it', 'NOT_ASSIGNED')
    const a = currentActor()
    if (a.role === 'Engineer' && c.owner !== a.employeeId) throw forbidden('Only the assigned engineer can resolve this complaint', 'NOT_ASSIGNED')
    c.resolution = { ...r, at: new Date(), by: a.name, byId: a.userId }
    c.status = 'Resolved'
    c.subStatus = 'Pending CRM verification'
    c.history.push(hist(`Resolved (${r.outcome}): ${r.note}`))
    await c.save(sess())
    await audit({ entity: 'Complaint', ref: c.complaintId, action: 'Complaint resolved', detail: r.outcome })
    await emitWorkflow({ module: 'Complaint', event: 'Verify', refId: c.complaintId, frId: c.frId, vars: vars(c), nextAction: { title: `CRM verify resolution of complaint ${c.complaintId} (close or return)`, dueHours: 24, priority: c.priority } })
    return c.toObject()
  })
}

/** Closure needs HD validation; the SLA is judged on the resolution time. The resolver cannot close their own resolution. */
export async function closeComplaint(id: string, b: { hdValidation: boolean; frSignOff: boolean; note?: string }) {
  return withTransaction(async () => {
    const c = await loadComplaint(id)
    if (c.status !== 'Resolved') throw conflict('Resolve the complaint before closing it', 'INVALID_STATE')
    if (!b.hdValidation) throw badRequest('HD validation is required to close a complaint', undefined, 'VALIDATION_REQUIRED')
    if (c.resolution?.outcome === 'Not resolved' && !b.note) throw badRequest('Closing an unresolved complaint needs a note', undefined, 'NOTE_REQUIRED')
    const a = currentActor()
    // maker-checker: whoever resolved the complaint cannot verify / close it (any role)
    if ((c.resolution?.byId && c.resolution.byId === a.userId) || (!c.resolution?.byId && c.resolution?.by === a.name)) throw forbidden('Maker-checker: the user who resolved the complaint cannot verify and close it', 'MAKER_CHECKER')
    c.status = 'Closed'
    c.hdValidation = true
    c.frSignOff = b.frSignOff
    c.closedAt = new Date()
    c.closedBy = a.name
    c.slaMet = (c.resolution?.at ?? c.closedAt).getTime() <= c.slaDueAt.getTime()
    c.subStatus = 'Closed'
    c.history.push(hist(`CRM verified and closed${b.frSignOff ? ' with FR sign-off' : ''}${b.note ? ` — ${b.note}` : ''} · SLA ${c.slaMet ? 'met' : 'missed'}`))
    await c.save(sess())
    await audit({ entity: 'Complaint', ref: c.complaintId, action: 'Complaint closed', detail: `SLA ${c.slaMet ? 'met' : 'missed'}` })
    await emitWorkflow({ module: 'Complaint', event: 'Close', refId: c.complaintId, frId: c.frId, vars: vars(c) })
    return c.toObject()
  })
}

/** CRM verification returns the resolution to Operations (reason mandatory): back to Open, SLA keeps running. */
export async function returnComplaint(id: string, reason: string) {
  return withTransaction(async () => {
    const c = await loadComplaint(id)
    if (c.status !== 'Resolved') throw conflict('Only a resolved complaint can be returned', 'INVALID_STATE')
    if (reason.trim().length < 3) throw badRequest('A reason is mandatory to return the resolution', undefined, 'REASON_REQUIRED')
    const a = currentActor()
    if (c.resolution?.byId && c.resolution.byId === a.userId) throw forbidden('Maker-checker: the user who resolved the complaint cannot verify it', 'MAKER_CHECKER')
    c.crmReturns = [...(c.crmReturns ?? []), { at: new Date(), by: a.name, byId: a.userId, reason: reason.trim(), resolution: c.toObject().resolution }]
    c.status = 'Open'
    c.subStatus = 'Returned by CRM'
    c.resolution = undefined
    c.history.push(hist(`Returned by CRM verification: ${reason.trim()}`))
    await c.save(sess())
    await audit({ entity: 'Complaint', ref: c.complaintId, action: 'Complaint returned by CRM verification', detail: reason.trim() })
    const hoursLeft = Math.max(1, Math.round((c.slaDueAt.getTime() - Date.now()) / HOUR))
    await emitWorkflow({ module: 'Complaint', event: 'Return', refId: c.complaintId, frId: c.frId, vars: vars(c), nextAction: { title: `Rework complaint ${c.complaintId} (returned by CRM): ${reason.trim()}`.slice(0, 200), ownerId: c.owner, dueHours: hoursLeft, priority: c.priority } })
    return c.toObject()
  })
}

/** Reopen (franchise for its own complaints, or staff) — the SLA restarts. */
export async function reopenComplaint(id: string, reason: string, req: Request) {
  return withTransaction(async () => {
    const c = await loadComplaint(id, req)
    if (c.status === 'Open') throw conflict('Complaint is already open', 'INVALID_STATE')
    const now = new Date()
    const a = currentActor()
    c.reopens.push({ at: now, by: a.name, reason })
    c.status = 'Open'
    c.subStatus = c.owner ? 'Assigned' : 'New'
    c.resolution = undefined
    c.closedAt = undefined
    c.closedBy = undefined
    c.slaMet = undefined
    c.hdValidation = false
    c.frSignOff = false
    c.slaStartAt = now
    c.slaHours = await complaintSlaHoursFor(c.priority) // a reopen restarts the clock on the current rule
    c.slaDueAt = new Date(now.getTime() + c.slaHours * HOUR)
    c.slaBreached = false
    c.escalationLevel = 1
    c.history.push(hist(`Reopened: ${reason}`))
    await c.save(sess())
    await audit({ entity: 'Complaint', ref: c.complaintId, action: 'Complaint reopened', detail: reason })
    await emitWorkflow({ module: 'Complaint', event: 'Return', refId: c.complaintId, frId: c.frId, vars: vars(c), nextAction: { title: `Reopened complaint ${c.complaintId}: ${reason}`.slice(0, 200), ownerId: c.owner, dueHours: c.slaHours, priority: c.priority } })
    return c.toObject()
  })
}

/** SLA breach escalation: L2 at breach, L3 once half the SLA again has passed. Idempotent. */
export async function runComplaintSla(nowMs = Date.now()) {
  const due = await Complaint.find({ status: 'Open', slaDueAt: { $lte: new Date(nowMs) }, escalationLevel: { $lt: 3 } }, { complaintId: 1 }).lean()
  let escalated = 0
  for (const { complaintId } of due) {
    try {
      const did = await withTransaction(async () => {
        const c = await Complaint.findOne({ complaintId, status: 'Open' }, null, sess())
        if (!c) return false
        const late = nowMs - c.slaDueAt.getTime()
        const level = late >= (c.slaHours / 2) * HOUR ? 3 : 2
        if (level <= c.escalationLevel) return false
        // central hierarchy: the level-th person up the owner's reporting chain + Complaint escalation contacts
        const target = await escalationTarget(c, level)
        const to = target.to
        const note = `SLA (${c.slaHours} h) breached by ${Math.round(late / HOUR)} h — escalated to L${level} (${to})${target.contacts.length ? ` · contacts ${target.contacts.join(', ')}` : ''}`
        c.slaBreached = true
        c.escalationLevel = level
        c.escalations.push({ level, at: new Date(nowMs), note, to })
        c.history.push({ at: new Date(nowMs), by: 'System', text: note })
        await c.save(sess())
        await audit({ entity: 'Complaint', ref: complaintId, action: 'Complaint SLA escalation', detail: note, actor: SYSTEM_ACTOR })
        await emitWorkflow({ module: 'Complaint', event: 'Overdue', refId: complaintId, frId: c.frId, vars: vars(c), nextAction: { title: `SLA BREACH L${level}: complaint ${complaintId} (${c.atmId})`, ownerId: target.ownerId, dueHours: 4, priority: 'Critical' } })
        return true
      })
      if (did) escalated++
    } catch (err) {
      logger.error({ err, complaintId }, 'complaint SLA escalation failed')
    }
  }
  return { scanned: due.length, escalated }
}

export async function createMaintenance(input: { atmOrSite: string; title: string; ownerId: string; due: string; source?: string; complaintId?: string }) {
  return withTransaction(async () => {
    const site = await resolveSite(input.atmOrSite)
    const e = await activeEmployee(input.ownerId)
    if (!e) throw badRequest('Owner is not an active employee', undefined, 'INVALID_ASSIGNEE')
    if (input.complaintId && !(await Complaint.exists({ complaintId: input.complaintId, atmId: site.atmId }).session(sess().session ?? null))) throw badRequest('Complaint not found for this ATM', undefined, 'COMPLAINT_NOT_FOUND')
    const maintenanceId = await nextId('MNT', 5)
    const a = currentActor()
    const [m] = await MaintenanceTask.create(
      [{ maintenanceId, atmId: site.atmId, siteId: site.siteId, frId: site.frId, title: input.title, owner: e.employeeId, ownerName: e.name, due: input.due, source: input.source ?? 'Manual', complaintId: input.complaintId, status: 'Open', createdBy: a.userId, history: [hist('Created')] }],
      sess(),
    )
    await audit({ entity: 'MaintenanceTask', ref: maintenanceId, action: 'Maintenance task created', after: m!.toObject() })
    const dueHours = Math.max(1, Math.round((Date.parse(`${input.due}T18:00:00+05:30`) - Date.now()) / HOUR))
    await emitWorkflow({ module: 'Complaint', event: 'Assign', refId: maintenanceId, frId: site.frId, vars: { Site_ID: site.siteId, ATM_ID: site.atmId, Current_Status: 'Maintenance scheduled' }, nextAction: { title: `Maintenance: ${input.title} (${site.atmId})`, ownerId: e.employeeId, dueHours } })
    return m!.toObject()
  })
}
