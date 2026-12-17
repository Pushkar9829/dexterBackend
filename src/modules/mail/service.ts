import { afterCommit, sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { assertMaster } from '../../lib/masters.js'
import { logger } from '../../lib/logger.js'
import { providers } from '../../providers/index.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { bizId, notifyRecipients } from '../projects/common.js'
import { User } from '../users/model.js'
import { escapeRegex } from '../../lib/pagination.js'
import { EmailLog } from '../workflow/model.js'
import { MailMessage, MAIL_PRIORITIES, type MailDoc } from './model.js'

export type ComposeInput = Partial<Pick<MailDoc, 'to' | 'cc' | 'bcc' | 'subject' | 'body' | 'priority' | 'department' | 'attachments' | 'replyTo' | 'link'>> & { scheduledAt?: string }

const norm = (xs?: string[]) => [...new Set((xs ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean))]

async function me() {
  const a = currentActor()
  const u = await User.findOne({ userId: a.userId }, { email: 1, name: 1, employeeId: 1 }, sess()).lean()
  const e = u?.employeeId ? await Employee.findOne({ employeeId: u.employeeId }, { department: 1 }, sess()).lean() : null
  return { userId: a.userId, name: u?.name ?? a.name, email: u?.email ?? '', department: e?.department ?? '' }
}

async function loadOwn(mailId: string) {
  const m = await MailMessage.findOne({ mailId, ownerUserId: currentActor().userId, deleted: false }, null, sess())
  if (!m) throw notFound('Mail')
  return m
}

export async function saveDraft(id: string | null, input: ComposeInput) {
  return withTransaction(async () => {
    const who = await me()
    if (id) {
      const d = await loadOwn(id)
      if (d.folder !== 'drafts') throw conflict('Only drafts can be edited', 'INVALID_STATE')
      if (input.department !== undefined) input.department = await assertMaster('departments', input.department, { allowStored: d.department, field: 'department' })
      Object.assign(d, { ...input, to: input.to ? norm(input.to) : d.to, cc: input.cc ? norm(input.cc) : d.cc, bcc: input.bcc ? norm(input.bcc) : d.bcc, at: new Date() })
      await d.save(sess())
      return d.toObject()
    }
    if (input.department) input.department = await assertMaster('departments', input.department, { field: 'department' })
    const mailId = await bizId('MAIL', 'ML', 6)
    let threadId = mailId
    if (input.replyTo) {
      const parent = await MailMessage.findOne({ mailId: input.replyTo, ownerUserId: who.userId }, { threadId: 1, link: 1 }, sess()).lean()
      if (!parent) throw badRequest('The message being replied to was not found', undefined, 'REPLY_NOT_FOUND')
      threadId = parent.threadId
      input.link = input.link ?? parent.link
    }
    const [d] = await MailMessage.create([{ mailId, ownerUserId: who.userId, folder: 'drafts', threadId, fromName: who.name, fromEmail: who.email, to: norm(input.to), cc: norm(input.cc), bcc: norm(input.bcc), subject: input.subject ?? '', body: input.body ?? '', priority: input.priority ?? 'Normal', department: input.department ?? who.department, attachments: input.attachments ?? [], replyTo: input.replyTo, link: input.link, read: true, externalRecipients: [] }], sess())
    return d!.toObject()
  })
}

export async function deleteDraft(id: string) {
  return withTransaction(async () => {
    const d = await loadOwn(id)
    if (d.folder !== 'drafts') throw conflict('Only drafts can be discarded', 'INVALID_STATE')
    await MailMessage.deleteOne({ mailId: id }, sess())
    return { deleted: true }
  })
}

/** Deliver a message: sender's "sent" copy, an "inbox" copy per internal user, provider email for external addresses. */
async function deliver(m: InstanceType<typeof MailMessage>) {
  const all = norm([...m.to, ...m.cc, ...m.bcc])
  const internal = await User.find({ email: { $in: all }, status: 'Active' }, { userId: 1, email: 1, role: 1 }, sess()).lean()
  const internalEmails = new Set(internal.map((u) => u.email))
  const external = all.filter((e) => !internalEmails.has(e))
  m.msgId = m.msgId ?? m.mailId
  m.mentions = mentionsIn(m.subject, m.body, m.fromEmail, await mentionCandidates())
  m.mentionsScanned = true
  for (const u of internal) {
    if (u.userId === m.ownerUserId) continue
    await MailMessage.create([{ ...m.toObject(), _id: undefined, mailId: await bizId('MAIL', 'ML', 6), ownerUserId: u.userId, folder: 'inbox', bcc: [], read: false, starred: false, archived: false, followUp: false, followUpAt: undefined, sendState: undefined, externalRecipients: [], createdAt: undefined, updatedAt: undefined }], sess())
  }
  m.folder = 'sent'
  m.sendState = 'Sent'
  m.at = new Date()
  m.externalRecipients = external
  await m.save(sess())
  await notifyRecipients({ module: 'Email', refId: m.threadId, text: `New mail from ${m.fromName}: ${m.subject}`, recipients: internal.filter((u) => u.userId !== m.ownerUserId).map((u) => ({ userId: u.userId, email: u.email })) })
  if (external.length) {
    const to = external.filter((e) => m.to.includes(e))
    const cc = external.filter((e) => m.cc.includes(e))
    const bcc = external.filter((e) => m.bcc.includes(e))
    await afterCommit(async () => {
      try {
        await providers.email.send({ to: to.length ? to : cc.length ? cc : bcc, cc: to.length ? cc : [], bcc: to.length || cc.length ? bcc : [], subject: m.subject, text: m.body })
      } catch (err) {
        logger.error({ err }, 'mail provider send failed')
      }
    })
  }
  await audit({ entity: 'Mail', ref: m.mailId, action: 'Mail sent', detail: `${internal.length} internal / ${external.length} external recipient(s)${m.link ? ` · linked ${m.link.module} ${m.link.refId}` : ''}` })
  return { internal: internal.length, external: external.length }
}

/** Send a draft (or a new message). Scheduled messages wait for deliverDue. */
export async function send(draftId: string | null, input: ComposeInput) {
  return withTransaction(async () => {
    const d = draftId ? await loadOwn(draftId) : await MailMessage.findOne({ mailId: (await saveDraft(null, input)).mailId }, null, sess())
    if (!d) throw notFound('Mail')
    if (d.folder !== 'drafts') throw conflict('Message was already sent', 'INVALID_STATE')
    if (draftId && input.department !== undefined) input.department = await assertMaster('departments', input.department, { allowStored: d.department, field: 'department' })
    if (draftId && Object.keys(input).length) Object.assign(d, { ...input, to: input.to ? norm(input.to) : d.to, cc: input.cc ? norm(input.cc) : d.cc, bcc: input.bcc ? norm(input.bcc) : d.bcc })
    if (!d.to.length && !d.cc.length && !d.bcc.length) throw badRequest('Add at least one recipient', undefined, 'NO_RECIPIENTS')
    const bad = [...d.to, ...d.cc, ...d.bcc].filter((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e))
    if (bad.length) throw badRequest(`Invalid address: ${bad.join(', ')}`, undefined, 'INVALID_ADDRESS')
    if (!d.subject.trim()) throw badRequest('Subject is required', undefined, 'SUBJECT_REQUIRED')
    if (input.scheduledAt) {
      const at = new Date(input.scheduledAt)
      if (at.getTime() <= Date.now()) throw badRequest('Schedule time must be in the future', undefined, 'INVALID_SCHEDULE')
      d.folder = 'sent'
      d.sendState = 'Scheduled'
      d.scheduledAt = at
      await d.save(sess())
      await audit({ entity: 'Mail', ref: d.mailId, action: 'Mail scheduled', detail: at.toISOString() })
      return { ...d.toObject(), delivery: null }
    }
    const delivery = await deliver(d)
    return { ...d.toObject(), delivery }
  })
}

export async function deliverDue(now = new Date()) {
  const due = await MailMessage.find({ folder: 'sent', sendState: 'Scheduled', scheduledAt: { $lte: now }, deleted: false }, { mailId: 1 }).lean()
  for (const x of due)
    await withTransaction(async () => {
      const m = await MailMessage.findOne({ mailId: x.mailId }, null, sess())
      if (m?.sendState === 'Scheduled') await deliver(m)
    })
  return { delivered: due.length }
}

export type MailLink = { module: string; refId: string }
export type MailPatch = Partial<Pick<MailDoc, 'read' | 'starred' | 'archived' | 'status' | 'priority'>> & {
  /** Re-link (or unlink with null) this copy to a record after send / receipt. */
  link?: MailLink | null
  /** The caller's own follow-up flag on this copy. */
  followUp?: boolean
  followUpAt?: string | null
  /** Explicit assignee (userId or employeeId) for every copy of the message; null clears it. */
  assignedTo?: string | null
}

export async function updateFlags(mailId: string, patch: MailPatch) {
  return withTransaction(async () => {
    const m = await loadOwn(mailId)
    const { link, followUp, followUpAt, assignedTo, ...flags } = patch
    const before = { read: m.read, starred: m.starred, archived: m.archived, status: m.status, priority: m.priority }
    Object.assign(m, flags)
    if (link !== undefined) {
      const prev = m.link?.refId ? { module: m.link.module, refId: m.link.refId } : null
      const next = link ? { module: link.module.trim(), refId: link.refId.trim() } : null
      if (prev?.refId !== next?.refId || prev?.module !== next?.module) {
        m.link = next ?? undefined
        await audit({ entity: 'Mail', ref: mailId, action: next ? `Mail linked to ${next.module} ${next.refId}` : `Mail unlinked from ${prev!.module} ${prev!.refId}`, before: { link: prev }, after: { link: next } })
      }
    }
    if (followUp !== undefined || followUpAt !== undefined) {
      const on = followUp ?? (followUpAt ? true : m.followUp)
      m.followUp = on
      m.followUpAt = on ? (followUpAt ? new Date(followUpAt) : followUpAt === null ? undefined : m.followUpAt) : undefined
    }
    await m.save(sess())
    if (assignedTo !== undefined) await assign(m, assignedTo)
    if (patch.status && patch.status !== before.status) await audit({ entity: 'Mail', ref: mailId, action: `Mail status ${before.status} → ${patch.status}` })
    return m.toObject()
  })
}

/** Set / clear the assignee (userId or employeeId) on every copy of the message; an assignee without a copy gets one in their inbox. */
async function assign(m: InstanceType<typeof MailMessage>, userId: string | null) {
  if (m.folder === 'drafts') throw conflict('Send the draft before assigning it', 'INVALID_STATE')
  // the assignee may be given as a userId or as an employeeId (the staff people picker lists employees)
  const target = userId ? await User.findOne({ $or: [{ userId }, { employeeId: userId }], status: 'Active' }, { userId: 1, name: 1, email: 1 }, sess()).lean() : null
  if (userId && !target) throw badRequest('Assignee not found or inactive', { assignedTo: 'Pick an active user' }, 'ASSIGNEE_NOT_FOUND')
  if ((m.assignedTo ?? null) === (target?.userId ?? null)) return
  const prev = m.assignedTo ? { userId: m.assignedTo, name: m.assignedToName } : null
  if (!m.msgId) {
    m.msgId = m.mailId
    await m.save(sess())
  }
  const set = target ? { $set: { assignedTo: target.userId, assignedToName: target.name } } : { $unset: { assignedTo: 1, assignedToName: 1 } }
  await MailMessage.updateMany({ msgId: m.msgId }, set, sess())
  m.assignedTo = target?.userId
  m.assignedToName = target?.name
  if (target && !(await MailMessage.findOne({ msgId: m.msgId, ownerUserId: target.userId }, { _id: 1 }, sess()).lean())) {
    await MailMessage.create([{ ...m.toObject(), _id: undefined, mailId: await bizId('MAIL', 'ML', 6), ownerUserId: target.userId, folder: 'inbox', bcc: [], read: false, starred: false, archived: false, followUp: false, followUpAt: undefined, sendState: undefined, scheduledAt: undefined, externalRecipients: [], createdAt: undefined, updatedAt: undefined }], sess())
  }
  if (target && target.userId !== currentActor().userId) await notifyRecipients({ module: 'Email', refId: m.threadId, text: `${currentActor().name} assigned you a mail: ${m.subject}`, recipients: [{ userId: target.userId, email: target.email }] })
  await audit({ entity: 'Mail', ref: m.mailId, action: target ? `Mail assigned to ${target.name}` : 'Mail assignment cleared', before: { assignedTo: prev }, after: { assignedTo: target ? { userId: target.userId, name: target.name } : null } })
}

// ── Mentions ──
type Candidate = { userId: string; email: string; first: RegExp; full: RegExp }
const B = '[\\p{L}\\p{N}_]'
async function mentionCandidates(): Promise<Candidate[]> {
  const users = await User.find({ status: 'Active' }, { userId: 1, name: 1, email: 1 }, sess()).lean()
  return users.flatMap((u) => {
    const full = (u.name ?? '').trim().replace(/\s+/g, ' ')
    if (!full) return []
    const first = full.split(' ')[0]!
    return [{ userId: u.userId, email: (u.email ?? '').toLowerCase(), first: new RegExp(`@${escapeRegex(first)}(?!${B})`, 'iu'), full: new RegExp(`(?<!${B})${escapeRegex(full).replace(/ /g, '\\s+')}(?!${B})`, 'iu') }]
  })
}
/** Users mentioned as @first-name or by full name in the subject / body (HTML stripped); the sender is never "mentioned". */
export function mentionsIn(subject: string, body: string, fromEmail: string | undefined, cands: Candidate[]) {
  const text = `${subject ?? ''}\n${(body ?? '').replace(/<[^>]+>/g, ' ')}`
  const from = (fromEmail ?? '').toLowerCase()
  return cands.filter((c) => c.email !== from && (c.first.test(text) || c.full.test(text))).map((c) => c.userId)
}
/** Lazy backfill: compute `mentions` for this user's delivered mail that predates the field. */
export async function backfillMentions(ownerUserId: string) {
  const todo = await MailMessage.find({ ownerUserId, folder: { $ne: 'drafts' }, mentionsScanned: { $ne: true } }, { mailId: 1, subject: 1, body: 1, fromEmail: 1 }).limit(5000).lean()
  if (!todo.length) return 0
  const cands = await mentionCandidates()
  await MailMessage.bulkWrite(todo.map((x) => ({ updateOne: { filter: { mailId: x.mailId }, update: { $set: { mentions: mentionsIn(x.subject, x.body, x.fromEmail, cands), mentionsScanned: true } } } })))
  return todo.length
}

// ── List filters ──
export type ListQuery = {
  folder: 'inbox' | 'sent' | 'drafts' | 'archived' | 'starred' | 'scheduled'
  status?: string; priority?: string; department?: string; unread?: 'true' | 'false'; refId?: string; q?: string
  assigned?: 'me'; mentions?: 'me'; followUp?: 'true' | 'false'; att?: 'true' | 'false'; tracker?: 'ATM' | 'FIN' | 'LEG'; from?: string; to?: string
}
const FIN = { $or: [{ 'link.refId': /^FIN/i }, { 'link.module': /financ|payment|payout/i }] }
const LEG = { $or: [{ 'link.refId': /^LEG/i }, { 'link.module': /legal/i }] }
const ATM = { $or: [{ 'link.refId': /^(ATM|CMP)/i }, { 'link.module': /complaint|case|atm|site/i }] }
/** Tracker type of the linked record, same precedence as the v2 mailbox: FIN, then LEG, then ATM. */
const TRACKER: Record<'ATM' | 'FIN' | 'LEG', Record<string, unknown>> = { FIN, LEG: { $and: [LEG, { $nor: [FIN] }] }, ATM: { $and: [ATM, { $nor: [FIN, LEG] }] } }

export async function listFilter(userId: string, q: ListQuery) {
  const and: Record<string, unknown>[] = [{ ownerUserId: userId, deleted: false }]
  for (const k of ['status', 'priority', 'department'] as const) if (q[k]) and.push({ [k]: q[k] })
  if (q.unread === 'true') and.push({ read: false })
  if (q.refId) and.push({ 'link.refId': q.refId })
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), 'i')
    and.push({ $or: ['subject', 'fromName', 'fromEmail', 'to', 'body'].map((f) => ({ [f]: rx })) })
  }
  and.push(q.folder === 'archived' ? { archived: true } : q.folder === 'starred' ? { starred: true } : q.folder === 'scheduled' ? { folder: 'sent', sendState: 'Scheduled' } : { folder: q.folder, archived: false })
  if (q.assigned === 'me') {
    const u = await User.findOne({ userId }, { email: 1 }).lean()
    and.push({ $or: [{ assignedTo: userId }, ...(u?.email ? [{ to: u.email.toLowerCase() }] : [])] })
  }
  if (q.mentions === 'me') {
    await backfillMentions(userId)
    and.push({ mentions: userId })
  }
  if (q.followUp) and.push(q.followUp === 'true' ? { followUp: true } : { followUp: { $ne: true } })
  if (q.att) and.push(q.att === 'true' ? { 'attachments.0': { $exists: true } } : { 'attachments.0': { $exists: false } })
  if (q.tracker) and.push(TRACKER[q.tracker])
  if (q.from || q.to) and.push({ at: { ...(q.from ? { $gte: new Date(`${q.from.slice(0, 10)}T00:00:00+05:30`) } : {}), ...(q.to ? { $lte: new Date(`${q.to.slice(0, 10)}T23:59:59.999+05:30`) } : {}) } })
  return { $and: and }
}

/** Page of mail; sort "unread" (unread first, newest first) and "priority" (High → Low, newest first) are server-side too. */
export async function listPage(filter: Record<string, unknown>, p: { page: number; limit: number; sort?: string }) {
  const skip = (p.page - 1) * p.limit
  const total = await MailMessage.countDocuments(filter)
  let items: unknown[]
  if (p.sort === 'priority') {
    items = await MailMessage.aggregate([{ $match: filter }, { $addFields: { _rank: { $indexOfArray: [[...MAIL_PRIORITIES], '$priority'] } } }, { $sort: { _rank: 1, at: -1 } }, { $skip: skip }, { $limit: p.limit }, { $project: { _rank: 0 } }])
  } else {
    const sort = p.sort === 'unread' ? { read: 1 as const, at: -1 as const } : p.sort ?? '-at'
    items = await MailMessage.find(filter).sort(sort).skip(skip).limit(p.limit).lean()
  }
  return { items, page: p.page, limit: p.limit, total, pages: Math.max(1, Math.ceil(total / p.limit)) }
}

export async function trash(mailId: string) {
  return withTransaction(async () => {
    const m = await loadOwn(mailId)
    m.deleted = true
    await m.save(sess())
    await audit({ entity: 'Mail', ref: mailId, action: 'Mail moved to trash' })
    return { deleted: true }
  })
}

/** Case timeline for a record: the user's linked mails plus the workflow engine's system emails for the same ref. */
export async function caseTimeline(refId: string) {
  const a = currentActor()
  const [mails, system] = await Promise.all([
    MailMessage.find({ ownerUserId: a.userId, deleted: false, 'link.refId': refId }).sort('at').lean(),
    EmailLog.find({ refId }, { emailId: 1, at: 1, subject: 1, to: 1, status: 1, event: 1, module: 1 }).sort('at').lean(),
  ])
  const items = [
    ...mails.map((m) => ({ at: m.sendState === 'Scheduled' ? m.scheduledAt : m.at, kind: m.folder === 'inbox' ? 'received' : m.sendState === 'Scheduled' ? 'scheduled' : m.folder === 'drafts' ? 'draft' : 'sent', title: m.subject, detail: m.folder === 'inbox' ? `From ${m.fromName}` : `To ${m.to.join(', ')}`, mailId: m.mailId })),
    ...system.map((e) => ({ at: e.at, kind: 'event', title: e.subject, detail: `${e.module} · ${e.event} → ${e.to.join(', ')} (${e.status})`, emailId: e.emailId })),
  ].sort((x, y) => new Date(x.at ?? 0).getTime() - new Date(y.at ?? 0).getTime())
  return { refId, items, mails }
}
