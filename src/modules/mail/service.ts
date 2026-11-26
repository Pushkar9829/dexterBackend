import { afterCommit, sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { providers } from '../../providers/index.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { bizId, notifyRecipients } from '../projects/common.js'
import { User } from '../users/model.js'
import { EmailLog } from '../workflow/model.js'
import { MailMessage, type MailDoc } from './model.js'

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
      Object.assign(d, { ...input, to: input.to ? norm(input.to) : d.to, cc: input.cc ? norm(input.cc) : d.cc, bcc: input.bcc ? norm(input.bcc) : d.bcc, at: new Date() })
      await d.save(sess())
      return d.toObject()
    }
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
  for (const u of internal) {
    if (u.userId === m.ownerUserId) continue
    await MailMessage.create([{ ...m.toObject(), _id: undefined, mailId: await bizId('MAIL', 'ML', 6), ownerUserId: u.userId, folder: 'inbox', bcc: [], read: false, starred: false, archived: false, sendState: undefined, externalRecipients: [], createdAt: undefined, updatedAt: undefined }], sess())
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

export async function updateFlags(mailId: string, patch: Partial<Pick<MailDoc, 'read' | 'starred' | 'archived' | 'status' | 'priority'>>) {
  return withTransaction(async () => {
    const m = await loadOwn(mailId)
    const before = { read: m.read, starred: m.starred, archived: m.archived, status: m.status, priority: m.priority }
    Object.assign(m, patch)
    await m.save(sess())
    if (patch.status && patch.status !== before.status) await audit({ entity: 'Mail', ref: mailId, action: `Mail status ${before.status} → ${patch.status}` })
    return m.toObject()
  })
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
