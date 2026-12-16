import type { Request } from 'express'
import { assignedComplaintsOnly } from '../access/enforce.js'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor, SYSTEM_ACTOR } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { HOUR, MIN } from '../../lib/misc.js'
import { audit } from '../audit/service.js'
import { activeEmployee, emitWorkflow } from '../workflow/service.js'
import { Notification } from '../workflow/model.js'
import { User } from '../users/model.js'
import { Franchise } from '../franchises/model.js'
import { Employee } from '../employees/model.js'
import { assertOwnSite, assertVisible, franchiseName, hist, isFranchisee, resolveSite } from '../opsintel/shared.js'
import {
  APP_AUTHORITIES, channelFor, Complaint, complaintSubject, DEFAULT_COMPONENT, DEPARTMENT_FOR, FlmLog, MaintenanceTask, normalizeAuthority, projectOf, RESPONSE_MIN,
  type ComplaintDoc, type Department, type Priority,
} from './model.js'
import { complaintSiteContext } from './context.js'
import { EmailTemplate } from '../workflow/model.js'
import { complaintSubmitTemplate } from '../workflow/templates.js'
import { complaintSlaHoursFor } from './sla.js'
import { assertComplaintType, priorityOf } from './typeMaster.js'
import { escalationTarget } from './escalation.js'

export type ComplaintInput = {
  atmOrSite: string; category: string; subcategory: string; priority?: Priority; title?: string; details: string; reportingAuthority?: string; component?: string; department?: Department
  impact?: 'Down' | 'Degraded' | 'None'; attachments?: string[]; receivedAt?: Date
  flm?: 'Done' | 'Not Done'; evidenceGeo?: { fileId?: string; kind: 'photo' | 'video'; lat: number; lng: number; accuracyM?: number; at?: Date }[]
  /** Staff only: the CRM Executive submits at once (web form). Default: CRM-raised → submitted, app-raised → CRM check. */
  submit?: boolean
  /** UAT 16.12.2026 (staff only): Save → View → Submit. Saved as a draft awaiting POST /complaints/:id/submit (level-1 e-mail then). */
  draft?: boolean
}
const vars = (c: Pick<ComplaintDoc, 'siteId' | 'atmId' | 'franchiseName' | 'status' | 'subStatus'> & { title?: string }) => ({ Site_ID: c.siteId, ATM_ID: c.atmId, Franchise_Name: c.franchiseName, Current_Status: `${c.status} · ${c.subStatus}`, ...(c.title ? { Email_Subject: c.title } : {}) })

export async function loadComplaint(id: string, req?: Request) {
  const c = await Complaint.findOne({ complaintId: id }, null, sess())
  if (req) assertVisible(req, c, 'Complaint')
  if (!c) throw notFound('Complaint')
  return c
}

/** COMPLAINT_SUBMIT (module Complaint, event Submit, to Hierarchy L1): inserted once, never overwrites edits. */
export async function ensureComplaintSubmitTemplate() {
  const t = complaintSubmitTemplate()
  await EmailTemplate.updateOne({ code: t.code }, { $setOnInsert: { ...t, updatedBy: 'System' } }, { upsert: true, ...sess() })
}

/** The CRM Executive of a franchise (Franchise.reportingManager, id or name), for the app-raised check task. */
async function crmExecutiveOf(frId: string) {
  const ref = (await Franchise.findOne({ frId }, { reportingManager: 1 }, sess()).lean())?.reportingManager?.trim()
  if (!ref) return undefined
  const e = await Employee.findOne({ $or: [{ employeeId: ref }, { name: ref }], status: 'Active' }, { employeeId: 1 }, sess()).lean()
  return e?.employeeId
}

/**
 * Submit (UAT 15.12.2026): the complaint is with Operations from now on and the level-1 e-mail goes out automatically
 * (template COMPLAINT_SUBMIT → escalation level 1 of the Complaint hierarchy + the level-1 escalation contacts). No Admin
 * approval. Runs inside the caller's transaction.
 */
async function markSubmitted(c: InstanceType<typeof Complaint>, how: string) {
  const a = currentActor()
  const wasDraft = c.draft === true
  if (wasDraft) c.draft = undefined
  c.crmCheck = 'Submitted'
  c.submittedAt = new Date()
  c.submittedBy = a.userId
  c.submittedByName = a.name
  if (c.subStatus === 'Pending CRM check') c.subStatus = c.owner ? 'Assigned' : 'New'
  c.history.push(hist(how))
  await c.save(sess())
  await ensureComplaintSubmitTemplate()
  const l1 = await escalationTarget(c, 1)
  await emitWorkflow({
    module: 'Complaint', event: 'Submit', refId: c.complaintId, frId: c.frId, vars: { ...vars(c), Pending_Action: `Assign and resolve complaint ${c.complaintId}` }, cc: l1.contacts,
    nextAction: c.owner ? undefined : { title: `Assign complaint ${c.complaintId} (${c.atmId} · ${c.subcategory})`, dueHours: Math.max(1, RESPONSE_MIN[c.priority] / 60), priority: c.priority },
  })
  await audit({ entity: 'Complaint', ref: c.complaintId, action: 'Complaint submitted (level-1 e-mail)', detail: `${how} · L1 ${l1.to}${l1.contacts.length ? ` · cc ${l1.contacts.join(', ')}` : ''}` })
  // UAT 16.12.2026: a saved draft registers with the franchise only when it is submitted
  if (wasDraft) {
    const frUsers = await User.find({ franchiseId: c.frId, role: 'Franchisee', status: 'Active' }, { userId: 1, email: 1 }).lean()
    for (const u of frUsers) await Notification.create([{ notificationId: await nextId('NTF', 6), at: new Date(), to: u.email ?? '', userId: u.userId, channel: 'In-app', module: 'Complaint', refId: c.complaintId, text: `Your complaint has been registered: ${c.complaintId} · ${c.atmId} · ${c.subcategory}. The ticket number follows by e-mail within 3–5 hours.`, read: false }], sess())
  }
}

export async function createComplaint(input: ComplaintInput, req: Request) {
  return withTransaction(async () => {
    const site = await resolveSite(input.atmOrSite)
    assertOwnSite(req, site)
    // Setup › Complaint Type Master: a new complaint must use an ACTIVE category / type row (canonical spelling stored)
    const type = (await assertComplaintType(input.category, input.subcategory))!
    input = { ...input, category: type.category, subcategory: type.type }
    const a = currentActor()
    const fr = isFranchisee(req)
    const receivedAt = input.receivedAt && !fr ? input.receivedAt : new Date()
    if (receivedAt.getTime() > Date.now() + MIN) throw badRequest('Received time cannot be in the future', undefined, 'INVALID_DATE')
    // UAT 15.12.2026: Franchise (by App) / CRM Executive (by CRM) / Field Officer (by App); old values are mapped
    const authority = fr ? 'Franchise (by App)' : (normalizeAuthority(input.reportingAuthority) ?? 'CRM Executive (by CRM)')
    // app complaints land with the CRM Executive (check / edit / submit); CRM complaints are submitted at once
    // UAT 16.12.2026: a staff draft (Save → View → Submit) also waits for POST /:id/submit
    const draft = !fr && input.draft === true && input.submit !== true
    const pendingCheck = fr || draft || (APP_AUTHORITIES.includes(authority) && input.submit !== true)
    // priority "as per issue" (Complaint Type Master) unless given
    const priority = input.priority ?? priorityOf(type)
    const ctx = await complaintSiteContext({ siteId: site.siteId })
    const slaHours = await complaintSlaHoursFor(priority)
    const complaintId = await nextId('CMP', 6)
    const title = input.title?.trim() || complaintSubject(site.siteId, site.atmId, input.subcategory, receivedAt)
    const [c] = await Complaint.create(
      [{
        complaintId, receivedAt, reportingAuthority: authority, channel: channelFor(authority), raisedVia: fr ? 'Franchise' : 'Staff', raisedBy: a.userId, raisedByName: a.name,
        atmId: site.atmId, siteId: site.siteId, frId: site.frId, franchiseName: await franchiseName(site.frId), state: site.state, component: input.component ?? DEFAULT_COMPONENT[input.subcategory] ?? '', // field no longer on the form (UAT 15.12.2026); kept for reports
        frMobile: ctx?.frMobile, frEmail: ctx?.frEmail, project: ctx?.project ?? projectOf(site.siteType), machineType: site.machineType || undefined, contacts: ctx?.contacts ?? {},
        category: input.category, subcategory: input.subcategory, priority, slaHours, slaStartAt: receivedAt, slaDueAt: new Date(receivedAt.getTime() + slaHours * HOUR),
        responseDueAt: new Date(receivedAt.getTime() + RESPONSE_MIN[priority] * MIN), title, details: (input.details ?? '').trim(), attachments: input.attachments ?? [],
        department: input.department ?? type.department ?? DEPARTMENT_FOR[input.category] ?? 'HD Team', docket: `DKT-${complaintId.slice(4)}`, status: 'Open', subStatus: pendingCheck ? 'Pending CRM check' : 'New', impact: input.impact ?? 'None',
        ...(input.flm ? { flm: input.flm } : {}), evidenceGeo: (input.evidenceGeo ?? []).map((g) => ({ ...g, at: g.at ?? new Date() })),
        crmCheck: pendingCheck ? 'Pending' : undefined,
        ...(draft ? { draft: true } : {}),
        updates: [], proposedFix: '', frSignOff: false, hdValidation: false, slaBreached: false, escalationLevel: 1, escalations: [], reopens: [], history: [hist(draft ? `Complaint saved as draft via ${channelFor(authority)} (${authority}) — not yet submitted` : `Complaint logged via ${channelFor(authority)} (${authority})`)],
      }],
      sess(),
    )
    await audit({ entity: 'Complaint', ref: complaintId, action: draft ? 'Complaint draft saved' : 'Complaint created', after: c!.toObject() })
    // a draft is the maker's own work in progress: no CRM-check task and no franchise alert until it is submitted
    if (draft) return (await Complaint.findOne({ complaintId }, null, sess()))!.toObject()
    if (pendingCheck) {
      // with the CRM Executive (franchise reporting manager, else the Complaint module owner) to check / edit / submit
      await emitWorkflow({ module: 'Complaint', event: 'Pending', refId: complaintId, frId: site.frId, vars: { ...vars(c!), Pending_Action: 'CRM check, edit if required and submit' }, nextAction: { title: `Check and submit complaint ${complaintId} (${site.atmId} · ${input.subcategory}) raised in the app`, ownerId: await crmExecutiveOf(site.frId), dueHours: Math.max(1, RESPONSE_MIN[priority] / 60), priority } })
    } else await markSubmitted(c!, `Submitted by ${a.name} (${authority})`)
    // UAT 04.12.2026: the franchisee gets an in-app alert as soon as the complaint is registered.
    const frUsers = await User.find({ franchiseId: site.frId, role: 'Franchisee', status: 'Active' }, { userId: 1, email: 1 }).lean()
    for (const u of frUsers) {
      await Notification.create([{ notificationId: await nextId('NTF', 6), at: new Date(), to: u.email ?? '', userId: u.userId, channel: 'In-app', module: 'Complaint', refId: complaintId, text: `Your complaint has been registered: ${complaintId} · ${site.atmId} · ${input.subcategory}. The ticket number follows by e-mail within 3–5 hours.`, read: false }], sess())
    }
    return (await Complaint.findOne({ complaintId }, null, sess()))!.toObject()
  })
}

export type SubmitPatch = { category?: string; subcategory?: string; details?: string; flm?: 'Done' | 'Not Done'; reportingAuthority?: string; department?: Department; impact?: ComplaintDoc['impact']; note?: string }
/**
 * CRM Executive checks an app-raised complaint, modifies it if required and submits it (UAT 15.12.2026). A changed
 * issue category re-derives the priority / SLA / department and regenerates the auto e-mail subject.
 */
export async function submitComplaint(id: string, p: SubmitPatch) {
  return withTransaction(async () => {
    const c = await loadComplaint(id)
    if (c.status !== 'Open') throw conflict(`Complaint is ${c.status}`, 'INVALID_STATE')
    if (c.crmCheck !== 'Pending') throw conflict('This complaint is already submitted', 'ALREADY_SUBMITTED')
    const changes: { field: string; from: unknown; to: unknown }[] = []
    const setF = <K extends keyof ComplaintDoc>(k: K, v: ComplaintDoc[K] | undefined) => {
      if (v === undefined || v === c[k]) return
      changes.push({ field: String(k), from: c[k], to: v })
      ;(c as any)[k] = v
    }
    if (p.category || p.subcategory) {
      const row = await assertComplaintType(p.category ?? c.category, p.subcategory ?? c.subcategory, { category: c.category, subcategory: c.subcategory })
      const category = row?.category ?? p.category ?? c.category
      const sub = row?.type ?? p.subcategory ?? c.subcategory
      if (category !== c.category || sub !== c.subcategory) {
        const autoTitle = c.title === complaintSubject(c.siteId, c.atmId, c.subcategory, c.receivedAt)
        setF('category', category)
        setF('subcategory', sub)
        const priority = priorityOf(row, category)
        if (priority !== c.priority) {
          setF('priority', priority)
          c.slaHours = await complaintSlaHoursFor(priority)
          c.slaDueAt = new Date(c.slaStartAt.getTime() + c.slaHours * HOUR)
          c.responseDueAt = new Date(c.receivedAt.getTime() + RESPONSE_MIN[priority] * MIN)
        }
        if (!p.department) setF('department', row?.department ?? DEPARTMENT_FOR[category] ?? c.department)
        if (autoTitle) setF('title', complaintSubject(c.siteId, c.atmId, sub, c.receivedAt))
      }
    }
    if (p.details !== undefined) setF('details', p.details.trim())
    setF('flm', p.flm)
    setF('department', p.department)
    setF('impact', p.impact)
    const auth = normalizeAuthority(p.reportingAuthority)
    if (auth && auth !== c.reportingAuthority) {
      setF('reportingAuthority', auth)
      c.channel = channelFor(auth)
    }
    if (changes.length) c.history.push(hist(`CRM check: changed ${changes.map((x) => x.field).join(', ')}`, changes))
    await markSubmitted(c, `Checked and submitted by ${currentActor().name}${p.note ? ` — ${p.note}` : ''}`)
    if (changes.length) await audit({ entity: 'Complaint', ref: c.complaintId, action: 'Complaint modified at CRM check', before: Object.fromEntries(changes.map((x) => [x.field, x.from])), after: Object.fromEntries(changes.map((x) => [x.field, x.to])) })
    return c.toObject()
  })
}

/** CRM records the external ticket number received by e-mail (stops the 4-hour "no ticket" alert). */
export async function setTicketNo(id: string, ticketNo: string) {
  return withTransaction(async () => {
    const c = await loadComplaint(id)
    const prev = c.ticketNo
    c.ticketNo = ticketNo.trim()
    c.ticketAt = new Date()
    c.history.push(hist(prev ? `Ticket number changed ${prev} → ${c.ticketNo}` : `Ticket number ${c.ticketNo} received`))
    await c.save(sess())
    await audit({ entity: 'Complaint', ref: c.complaintId, action: 'Ticket number recorded', before: { ticketNo: prev }, after: { ticketNo: c.ticketNo } })
    const frUsers = await User.find({ franchiseId: c.frId, role: 'Franchisee', status: 'Active' }, { userId: 1, email: 1 }).lean()
    for (const u of frUsers) await Notification.create([{ notificationId: await nextId('NTF', 6), at: new Date(), to: u.email ?? '', userId: u.userId, channel: 'In-app', module: 'Complaint', refId: c.complaintId, text: `Ticket number ${c.ticketNo} received for complaint ${c.complaintId} (${c.atmId}).`, read: false }], sess())
    return c.toObject()
  })
}

/**
 * Every 15 min (UAT 04.12.2026): an open complaint with no ticket number 4 h after it was raised → alert the CRM
 * (the owner if assigned, plus the franchise's CRM executive / reporting manager) once, so they send a reminder.
 */
export async function ticketOverdueJob(nowMs = Date.now()) {
  const due = await Complaint.find({ status: 'Open', draft: { $ne: true }, ticketNo: { $in: [null, ''] }, ticketAlertAt: null, receivedAt: { $lte: new Date(nowMs - 4 * HOUR) } }).limit(500)
  let sent = 0
  for (const c of due) {
    const fr = await Franchise.findOne({ frId: c.frId }, { reportingManager: 1 }).lean()
    const ids = [...new Set([c.owner, fr?.reportingManager].filter((x): x is string => !!x))]
    const emps = ids.length ? await Employee.find({ employeeId: { $in: ids } }, { employeeId: 1, email: 1, userId: 1 }).lean() : []
    const text = `No ticket number yet for complaint ${c.complaintId} (${c.atmId} · ${c.subcategory}) — 4 hours since it was raised. Send a reminder to the bank / vendor.`
    for (const e of emps) {
      await Notification.create({ notificationId: await nextId('NTF', 6), at: new Date(), to: e.email ?? '', userId: (e as { userId?: string }).userId, channel: 'In-app', module: 'Complaint', refId: c.complaintId, text, read: false })
      sent++
    }
    c.ticketAlertAt = new Date(nowMs)
    c.history.push(hist('No ticket number after 4 h — CRM alerted'))
    await c.save()
  }
  if (due.length) logger.info({ complaints: due.length, alerts: sent }, 'complaints: ticket-overdue alerts')
  return { complaints: due.length, alerts: sent }
}

/** FLM fixed it: no complaint, no ticket, no visit — only a log line per ATM (UAT 04.12.2026). */
export async function logFlm(input: { atmOrSite: string; category: string; subcategory: string; engineer?: string; engineerType?: string; remark: string }, req: Request) {
  return withTransaction(async () => {
    const site = await resolveSite(input.atmOrSite)
    assertOwnSite(req, site)
    const a = currentActor()
    const flmId = await nextId('FLM', 6)
    const [d] = await FlmLog.create([{ flmId, atmId: site.atmId, siteId: site.siteId, frId: site.frId, franchiseName: await franchiseName(site.frId), category: input.category, subcategory: input.subcategory, engineer: input.engineer, engineerType: input.engineerType, remark: input.remark.trim(), resolved: true, at: new Date(), by: a.userId, byName: a.name }], sess())
    await audit({ entity: 'FlmLog', ref: flmId, action: 'FLM resolved on call', after: d!.toObject() })
    return d!.toObject()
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
    // assigning an app-raised complaint that is still with the CRM check submits it (level-1 e-mail)
    if (c.crmCheck === 'Pending') await markSubmitted(c, `Submitted by ${currentActor().name} on assignment`)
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
    if ((await assignedComplaintsOnly(a)) && c.owner !== a.employeeId) throw forbidden('Only the assigned engineer can update this complaint', 'NOT_ASSIGNED')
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
    if ((await assignedComplaintsOnly(a)) && c.owner !== a.employeeId) throw forbidden('Only the assigned engineer can resolve this complaint', 'NOT_ASSIGNED')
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

/**
 * Re-Open (franchise for its own complaints, or staff with the Verify right — same as close): from the complaint record's
 * closure section and from the complaints report (MIS & Reports). Reason mandatory; the SLA restarts; history + audit.
 */
export async function reopenComplaint(id: string, reason: string, req: Request) {
  return withTransaction(async () => {
    const c = await loadComplaint(id, req)
    if (c.status === 'Open') throw conflict('Complaint is already open', 'INVALID_STATE')
    const now = new Date()
    const a = currentActor()
    c.reopens.push({ at: now, by: a.name, reason })
    c.status = 'Open'
    c.subStatus = 'Reopened' // UAT 15.12.2026: closed → Open / Reopened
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
  const due = await Complaint.find({ status: 'Open', draft: { $ne: true }, slaDueAt: { $lte: new Date(nowMs) }, escalationLevel: { $lt: 3 } }, { complaintId: 1 }).lean()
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
