import { env } from '../../config/env.js'
import { moduleRight } from '../access/enforce.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { assertMaster, assertMasterList } from '../../lib/masters.js'
import { escapeRegex, textFilter } from '../../lib/pagination.js'
import { logger } from '../../lib/logger.js'
import { pushProvider } from '../../providers/push.js'
import { providers } from '../../providers/index.js'
import { afterCommit } from '../../db/transaction.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { Franchise } from '../franchises/model.js'
import { bizId, isoDay, notifyRecipients } from '../projects/common.js'
import { User } from '../users/model.js'
import { assertNotOwnRecord } from '../workflow/service.js'
import { Broadcast, BroadcastDelivery, PushCampaign, type Audience, type BroadcastDoc, type PushCampaignDoc } from './model.js'

/** Resolve the audience to active users (staff by role / department, franchisees by franchise / state). */
export async function resolveAudience(a: Audience) {
  const or: Record<string, unknown>[] = []
  if (a.allStaff) or.push({ role: { $ne: 'Franchisee' } })
  if (a.allFranchisees) or.push({ role: 'Franchisee' })
  if (a.roles.length) or.push({ role: { $in: a.roles } })
  if (a.departments.length) {
    const emps = await Employee.find({ department: { $in: a.departments }, status: 'Active' }, { employeeId: 1 }, sess()).lean()
    or.push({ employeeId: { $in: emps.map((e) => e.employeeId) } })
  }
  if (a.franchiseIds.length) or.push({ role: 'Franchisee', franchiseId: { $in: a.franchiseIds } })
  if (a.states.length) {
    const frs = await Franchise.find({ state: { $in: a.states } }, { frId: 1 }, sess()).lean()
    or.push({ role: 'Franchisee', franchiseId: { $in: frs.map((f) => f.frId) } })
  }
  if (!or.length) return []
  return User.find({ status: 'Active', $or: or }, { userId: 1, name: 1, email: 1, role: 1, franchiseId: 1 }, sess()).lean()
}

async function load(id: string) {
  const b = await Broadcast.findOne({ broadcastId: id }, null, sess())
  if (!b) throw notFound('Broadcast')
  return b
}
const hist = (action: string, detail?: string) => ({ at: new Date(), by: currentActor().name, action, detail })

export type BroadcastInput = Pick<BroadcastDoc, 'title' | 'subject' | 'type' | 'audienceLabel' | 'audience' | 'priority' | 'language' | 'message' | 'publishType' | 'channels' | 'ackRequired'> & { approvalLevel?: string; attachment?: BroadcastDoc['attachment']; scheduledFor?: string; submit?: boolean }

function checkSchedule(input: Pick<BroadcastInput, 'publishType' | 'scheduledFor'>) {
  if (input.publishType === 'Scheduled') {
    if (!input.scheduledFor) throw badRequest('Scheduled broadcasts need scheduledFor', undefined, 'SCHEDULE_REQUIRED')
    if (new Date(input.scheduledFor).getTime() <= Date.now()) throw badRequest('Schedule time must be in the future', undefined, 'INVALID_SCHEDULE')
  }
}

/** Master-valued fields of a broadcast (admin-editable lists). `stored` = the record being edited (its unchanged values stay valid). */
async function checkMasters(input: Partial<BroadcastInput>, stored?: Pick<BroadcastDoc, 'type' | 'language' | 'audience'> & { approvalLevel?: string }) {
  if (input.type !== undefined) input.type = (await assertMaster('broadcastTypes', input.type, { allowStored: stored?.type, field: 'type' }))!
  if (input.language !== undefined) input.language = (await assertMaster('broadcastLanguages', input.language, { allowStored: stored?.language, field: 'language' }))!
  if (input.approvalLevel !== undefined) input.approvalLevel = await assertMaster('broadcastApprovalLevels', input.approvalLevel, { allowStored: stored?.approvalLevel, field: 'approvalLevel' })
  if (input.audience) {
    input.audience.departments = (await assertMasterList('departments', input.audience.departments, { allowStored: stored?.audience?.departments, field: 'audience.departments' }))!
  }
}

export async function createBroadcast(input: BroadcastInput) {
  return withTransaction(async () => {
    checkSchedule(input)
    await checkMasters(input)
    const a = currentActor()
    const recipients = await resolveAudience(input.audience)
    if (!recipients.length) throw badRequest('The selected audience has no active recipients', undefined, 'EMPTY_AUDIENCE')
    const { submit, scheduledFor, ...rest } = input
    const [b] = await Broadcast.create([{ ...rest, broadcastId: await bizId('BROADCAST', 'BR', 4, 1040), scheduledFor: scheduledFor ? new Date(scheduledFor) : undefined, recipientsCount: recipients.length, status: submit ? 'Pending Approval' : 'Draft', createdBy: a.userId, createdByName: a.name, submittedAt: submit ? new Date() : undefined, history: [hist(submit ? 'Created and submitted for approval' : 'Draft created')] }], sess())
    await audit({ entity: 'Broadcast', ref: b!.broadcastId, action: submit ? 'Broadcast submitted for approval' : 'Broadcast drafted', after: b!.toObject() })
    return b!.toObject()
  })
}

export async function updateBroadcast(id: string, patch: Partial<BroadcastInput>) {
  return withTransaction(async () => {
    const b = await load(id)
    if (!['Draft', 'Changes Requested', 'Rejected'].includes(b.status)) throw conflict(`A ${b.status} broadcast cannot be edited`, 'LOCKED')
    if (b.createdBy !== currentActor().userId) throw conflict('Only the author can edit a broadcast', 'NOT_OWNER')
    const before = b.toObject()
    await checkMasters(patch, before)
    const { submit, scheduledFor, ...rest } = patch
    Object.assign(b, rest)
    if (scheduledFor !== undefined) b.scheduledFor = scheduledFor ? new Date(scheduledFor) : undefined
    checkSchedule({ publishType: b.publishType, scheduledFor: b.scheduledFor?.toISOString() })
    b.recipientsCount = (await resolveAudience(b.audience)).length
    if (!b.recipientsCount) throw badRequest('The selected audience has no active recipients', undefined, 'EMPTY_AUDIENCE')
    if (submit) {
      b.status = 'Pending Approval'
      b.submittedAt = new Date()
    }
    b.history.push(hist(submit ? 'Edited and resubmitted' : 'Edited'))
    await b.save(sess())
    await audit({ entity: 'Broadcast', ref: id, action: submit ? 'Broadcast resubmitted' : 'Broadcast edited', before, after: b.toObject() })
    return b.toObject()
  })
}

/** Deliver: one delivery row per recipient, in-app notification + push (after commit) + email for the Email channel. */
async function publish(b: InstanceType<typeof Broadcast>) {
  const recipients = await resolveAudience(b.audience)
  const now = new Date()
  for (const r of recipients) await BroadcastDelivery.updateOne({ broadcastId: b.broadcastId, userId: r.userId }, { $setOnInsert: { name: r.name, email: r.email, role: r.role, frId: r.franchiseId, deliveredAt: now } }, { upsert: true, ...sess() })
  const wantPush = b.channels.some((c) => c === 'Push' || c === 'In-App' || c === 'All Channels')
  await notifyRecipients({ module: 'Broadcast', refId: b.broadcastId, text: `${b.priority === 'Critical' ? '[Critical] ' : ''}${b.title}`, recipients: recipients.map((r) => ({ userId: r.userId, email: r.email })), push: wantPush })
  if (b.channels.some((c) => c === 'Email' || c === 'All Channels')) {
    const to = recipients.map((r) => r.email).filter(Boolean)
    await afterCommit(async () => {
      try {
        await providers.email.send({ to: [env.EMAIL_FROM], bcc: to, subject: b.subject || b.title, text: b.message })
      } catch (err) {
        logger.error({ err }, 'broadcast email failed')
      }
    })
  }
  b.status = 'Published'
  b.publishedAt = now
  b.recipientsCount = recipients.length
  b.history.push(hist('Published', `${recipients.length} recipient(s) via ${b.channels.join(', ')}`))
}

/** Approve (maker-checker): instant → published now; scheduled → Scheduled until due. */
export async function decideBroadcast(id: string, decision: 'Approve' | 'Reject' | 'Request Changes', remarks?: string) {
  return withTransaction(async () => {
    const b = await load(id)
    if (b.status !== 'Pending Approval') throw conflict(`Broadcast is ${b.status}`, 'INVALID_STATE')
    assertNotOwnRecord({ createdBy: b.createdBy }, 'a broadcast')
    if (decision !== 'Approve' && !remarks?.trim()) throw badRequest('Remarks are required', undefined, 'REASON_REQUIRED')
    const a = currentActor()
    const before = b.status
    b.reviewedBy = a.name
    b.reviewedByUserId = a.userId
    b.reviewedAt = new Date()
    b.reviewerRemarks = remarks
    if (decision === 'Reject') {
      b.status = 'Rejected'
      b.history.push(hist('Rejected', remarks))
    } else if (decision === 'Request Changes') {
      b.status = 'Changes Requested'
      b.history.push(hist('Changes requested', remarks))
    } else {
      // Approved is a real, stored status (approvedBy / At) — then the same action moves it on:
      // instant → Published; scheduled → Scheduled until due. history shows every transition.
      b.status = 'Approved'
      b.approvedBy = a.name
      b.approvedByUserId = a.userId
      b.approvedAt = b.reviewedAt
      b.history.push(hist('Approved', remarks ? `Pending Approval → Approved · ${remarks}` : 'Pending Approval → Approved'))
      if (b.publishType === 'Scheduled' && b.scheduledFor && b.scheduledFor.getTime() > Date.now()) {
        b.status = 'Scheduled'
        b.history.push(hist('Scheduled', `Approved → Scheduled for ${b.scheduledFor.toISOString()}`))
      } else await publish(b)
    }
    await b.save(sess())
    await audit({
      entity: 'Broadcast', ref: id, action: `Broadcast ${decision === 'Approve' ? 'approved' : decision.toLowerCase()}`, detail: remarks, before: { status: before },
      after: decision === 'Approve' ? { status: b.status, approvedStatus: 'Approved', approvedBy: b.approvedBy, approvedAt: b.approvedAt } : { status: b.status },
    })
    const author = await User.findOne({ userId: b.createdBy }, { email: 1 }, sess()).lean()
    await notifyRecipients({ module: 'Broadcast', refId: id, text: `Your broadcast "${b.title}" is ${b.status}${remarks ? `: ${remarks}` : ''}`, recipients: [{ userId: b.createdBy, email: author?.email }] })
    return b.toObject()
  })
}

/** Before publish, a Scheduled / Approved broadcast may be moved or cancelled by its author or a Broadcast approver. */
async function assertCanChangeSchedule(b: InstanceType<typeof Broadcast>) {
  if (b.status !== 'Scheduled' && b.status !== 'Approved') throw conflict(b.status === 'Published' ? 'Broadcast is already published' : `A ${b.status} broadcast cannot be rescheduled or cancelled`, 'INVALID_STATE')
  const a = currentActor()
  if (b.createdBy !== a.userId && !(await moduleRight(a, 'Broadcast', 'Approve'))) throw forbidden('Only the author or a Broadcast approver can reschedule or cancel this broadcast', 'NOT_ALLOWED')
}

/** Move the publish time. Only the time changes (content untouched), so the approval is kept and it stays Scheduled. */
export async function rescheduleBroadcast(id: string, publishAt: string, reason: string) {
  return withTransaction(async () => {
    const b = await load(id)
    await assertCanChangeSchedule(b)
    const at = new Date(publishAt)
    if (Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) throw badRequest('Publish time must be in the future', undefined, 'INVALID_SCHEDULE')
    const before = { status: b.status, publishType: b.publishType, scheduledFor: b.scheduledFor }
    b.publishType = 'Scheduled'
    b.scheduledFor = at
    b.status = 'Scheduled'
    b.history.push(hist('Rescheduled', `${before.scheduledFor ? before.scheduledFor.toISOString() : 'Instant'} → ${at.toISOString()} · ${reason} · approval by ${b.approvedBy ?? 'approver'} kept (content unchanged)`))
    await b.save(sess())
    await audit({ entity: 'Broadcast', ref: id, action: 'Broadcast rescheduled', detail: reason, before, after: { status: b.status, publishType: b.publishType, scheduledFor: at, approvedBy: b.approvedBy, approvedAt: b.approvedAt } })
    return b.toObject()
  })
}

/** Cancel before it goes out: nothing is delivered; the record stays for the history. */
export async function cancelBroadcast(id: string, reason: string) {
  return withTransaction(async () => {
    const b = await load(id)
    await assertCanChangeSchedule(b)
    const a = currentActor()
    const before = b.status
    b.status = 'Cancelled'
    b.cancelledBy = a.name
    b.cancelledByUserId = a.userId
    b.cancelledAt = new Date()
    b.cancelReason = reason
    b.history.push(hist('Cancelled', `${before} → Cancelled · ${reason}`))
    await b.save(sess())
    await audit({ entity: 'Broadcast', ref: id, action: 'Broadcast cancelled', detail: reason, before: { status: before, scheduledFor: b.scheduledFor }, after: { status: b.status } })
    if (b.createdBy !== a.userId) {
      const author = await User.findOne({ userId: b.createdBy }, { email: 1 }, sess()).lean()
      await notifyRecipients({ module: 'Broadcast', refId: id, text: `Your broadcast "${b.title}" was cancelled by ${a.name}: ${reason}`, recipients: [{ userId: b.createdBy, email: author?.email }] })
    }
    return b.toObject()
  })
}

/** List / export filter: status (one or several), priority, type, free text, audience. */
export function listFilter(q: { status?: string[]; priority?: string; type?: string; q?: string; audience?: string }) {
  const filter: Record<string, unknown> = {}
  if (q.status?.length) filter.status = q.status.length === 1 ? q.status[0] : { $in: q.status }
  if (q.priority) filter.priority = q.priority
  if (q.type) filter.type = q.type
  const and: Record<string, unknown>[] = []
  const text = textFilter(q.q, ['broadcastId', 'title', 'subject', 'audienceLabel', 'createdByName'])
  if (text.$or) and.push(text)
  const aud = audienceFilter(q.audience)
  if (aud) and.push(aud)
  if (and.length) filter.$and = and
  return filter
}
/** "staff" = goes to all staff; "franchisees" = all franchisees or a franchise / state pick; anything else is a
 * department (optionally "dept:<name>"), matched when it is named or the broadcast goes to all staff. */
export function audienceFilter(raw?: string): Record<string, unknown> | undefined {
  const v = raw?.trim()
  if (!v) return undefined
  const k = v.toLowerCase()
  if (k === 'staff' || k === 'all staff' || k === 'allstaff') return { 'audience.allStaff': true }
  if (k === 'franchisees' || k === 'all franchisees' || k === 'allfranchisees') return { $or: [{ 'audience.allFranchisees': true }, { 'audience.states.0': { $exists: true } }, { 'audience.franchiseIds.0': { $exists: true } }] }
  const dept = v.replace(/^dept:/i, '').trim()
  return { $or: [{ 'audience.allStaff': true }, { 'audience.departments': new RegExp(`^${escapeRegex(dept)}$`, 'i') }] }
}

/** Publish every Scheduled broadcast whose time has come (run by a job / admin trigger). */
export async function publishDue(now = new Date()) {
  // Scheduled ones whose time has come, plus any approved-but-unpublished broadcast that is due (or has no schedule).
  const due = await Broadcast.find({ $or: [{ status: 'Scheduled', scheduledFor: { $lte: now } }, { status: 'Approved', $or: [{ scheduledFor: { $exists: false } }, { scheduledFor: null }, { scheduledFor: { $lte: now } }] }] }, { broadcastId: 1 }).lean()
  let published = 0
  for (const d of due)
    await withTransaction(async () => {
      const b = await load(d.broadcastId)
      if (b.status !== 'Scheduled' && b.status !== 'Approved') return
      await publish(b)
      await b.save(sess())
      await audit({ entity: 'Broadcast', ref: b.broadcastId, action: 'Scheduled broadcast published', actor: { userId: 'SYSTEM', name: 'System', role: 'System' } })
      published++
    })
  return { due: due.length, published }
}

export async function markRead(id: string, userId: string, ack: boolean) {
  return withTransaction(async () => {
    const b = await Broadcast.findOne({ broadcastId: id, status: 'Published' }, { ackRequired: 1 }, sess()).lean()
    if (!b) throw notFound('Broadcast')
    const d = await BroadcastDelivery.findOne({ broadcastId: id, userId }, null, sess())
    if (!d) throw notFound('Broadcast')
    const now = new Date()
    if (!d.readAt) d.readAt = now
    if (ack) {
      if (d.ackAt) throw conflict('Already acknowledged', 'ALREADY_ACKNOWLEDGED')
      d.ackAt = now
    }
    await d.save(sess())
    if (ack) await audit({ entity: 'Broadcast', ref: id, action: 'Broadcast acknowledged' })
    return d.toObject()
  })
}

export async function stats(id: string) {
  const [total, read, acked] = await Promise.all([BroadcastDelivery.countDocuments({ broadcastId: id }), BroadcastDelivery.countDocuments({ broadcastId: id, readAt: { $exists: true } }), BroadcastDelivery.countDocuments({ broadcastId: id, ackAt: { $exists: true } })])
  return { recipients: total, read, acknowledged: acked, readPercentage: total ? Math.round((read / total) * 100) : 0, ackPercentage: total ? Math.round((acked / total) * 100) : 0 }
}

/** User inbox: published broadcasts delivered to the user. */
export async function inbox(userId: string) {
  const ds = await BroadcastDelivery.find({ userId }).sort('-deliveredAt').limit(200).lean()
  const bs = new Map((await Broadcast.find({ broadcastId: { $in: ds.map((d) => d.broadcastId) } }, { history: 0, audience: 0 }).lean()).map((b) => [b.broadcastId, b]))
  return ds.map((d) => ({ ...bs.get(d.broadcastId), readAt: d.readAt, ackAt: d.ackAt, deliveredAt: d.deliveredAt })).filter((x) => x.broadcastId)
}

// ── Push campaigns ──
export const campaignStatus = (c: Pick<PushCampaignDoc, 'enabled' | 'fromDate' | 'toDate'>, today = isoDay()) => (!c.enabled ? 'Expired' : c.toDate < today ? 'Expired' : c.fromDate > today ? 'Scheduled' : 'Active')

export async function createCampaign(input: Omit<PushCampaignDoc, 'campaignId' | 'enabled' | 'sentAt' | 'sentCount' | 'deleted' | 'createdBy' | 'createdAt' | 'updatedAt'>) {
  return withTransaction(async () => {
    if (input.toDate < input.fromDate) throw badRequest('toDate is before fromDate', undefined, 'INVALID_RANGE')
    // master-valued targets ('All …' are the "everyone" sentinels, not master values)
    const real = (xs: string[]) => xs.filter((x) => !x.startsWith('All '))
    await assertMasterList('departments', real(input.departments), { field: 'departments' })
    await assertMasterList('designations', real(input.designations), { field: 'designations' })
    input.audience = (await assertMaster('pushAudiences', input.audience, { field: 'audience' }))!
    const campaignId = `PN-${new Date().getFullYear()}-${(await bizId('PUSHCAMP', 'X', 3)).slice(2)}`
    const c = new PushCampaign({ ...input, organizationUnits: input.organizationUnits.length ? input.organizationUnits : ['All Organization Units'], departments: input.departments.length ? input.departments : ['All Departments'], designations: input.designations.length ? input.designations : ['All Designations'], campaignId, enabled: true, sentCount: 0, deleted: false, createdBy: currentActor().userId })
    if (campaignStatus(c) === 'Active') await sendCampaign(c)
    await c.save(sess())
    await audit({ entity: 'PushCampaign', ref: campaignId, action: 'Push campaign created', after: c.toObject() })
    return { ...c.toObject(), status: campaignStatus(c) }
  })
}
async function sendCampaign(c: InstanceType<typeof PushCampaign>) {
  const topics = [`audience:${c.audience}`, ...c.departments.filter((d) => !d.startsWith('All ')).map((d) => `dept:${d}`), ...c.organizationUnits.filter((d) => !d.startsWith('All ')).map((d) => `unit:${d}`)]
  c.sentAt = new Date()
  c.sentCount = topics.length
  await afterCommit(async () => {
    try {
      await pushProvider().send({ to: topics, title: c.title, body: c.description, priority: c.priority === 'Normal' ? 'normal' : 'high', data: { campaignId: c.campaignId } })
    } catch (err) {
      logger.error({ err }, 'push campaign failed')
    }
  })
}
export async function toggleCampaign(id: string) {
  return withTransaction(async () => {
    const c = await PushCampaign.findOne({ campaignId: id, deleted: false }, null, sess())
    if (!c) throw notFound('Push campaign')
    c.enabled = !c.enabled
    if (c.enabled && !c.sentAt && campaignStatus(c) === 'Active') await sendCampaign(c)
    await c.save(sess())
    await audit({ entity: 'PushCampaign', ref: id, action: c.enabled ? 'Push campaign enabled' : 'Push campaign disabled' })
    return { ...c.toObject(), status: campaignStatus(c) }
  })
}
export async function deleteCampaign(id: string) {
  return withTransaction(async () => {
    const c = await PushCampaign.findOne({ campaignId: id, deleted: false }, null, sess())
    if (!c) throw notFound('Push campaign')
    c.deleted = true
    await c.save(sess())
    await audit({ entity: 'PushCampaign', ref: id, action: 'Push campaign deleted (soft)' })
    return { deleted: true }
  })
}
