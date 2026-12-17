// Support tickets: rules, writes, notifications and audit.
//
// Who sees what
//  - Support desk (SUPPORT_ROLES = Super Admin / Admin / Sub-Admin): every ticket, internal notes, assign, any status
//    change, CSV export.
//  - Everyone else (all other staff roles and Franchisee users): raise tickets; list / open / reply to their OWN
//    tickets only (someone else's ticket answers 404). Internal notes and internal attachments are never shown to them.
//
// Status rules
//  - Desk: any status → any other status (note optional; a reopen to Open from Resolved / Closed counts as a reopen).
//  - Requester: close their own ticket from any status except Closed; reopen their own Resolved / Closed ticket
//    within REOPEN_WINDOW_DAYS (7) of it being resolved / closed — a reason is required; it goes back to Open.
//  - A requester reply on a "Waiting on user" ticket moves it back to In Progress. Replies on a Closed ticket are
//    refused (reopen first). A desk public reply on an Open ticket moves it to In Progress and records the first
//    response time.
//
// Notifications (in-app via projects/common notifyRecipients)
//  - New ticket → every active desk user (except the requester).
//  - Desk public reply / status change → the requester (not for internal notes, not when the requester did it).
//  - Requester reply / close / reopen → the assignee, or every desk user when unassigned.
//  - Assignment → the new assignee.
import { assertMaster } from '../../lib/masters.js'
import { allowed } from '../access/enforce.js'
import type { AuthInfo } from '../../middleware/auth.js'
import { nextSeq } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { escapeRegex } from '../../lib/pagination.js'
import { audit } from '../audit/service.js'
import { bindFiles } from '../files/access.js'
import { StoredFile } from '../files/model.js'
import { notifyRecipients } from '../projects/common.js'
import { User } from '../users/model.js'
import {
  PRIORITY_RANK,
  PRIORITY_SLA_HOURS,
  REOPEN_WINDOW_DAYS,
  SUPPORT_ROLES,
  SupportTicket,
  TICKET_STATUSES,
  type SupportTicketDoc,
  type TicketAttachment,
  type TicketCategory,
  type TicketHistory,
  type TicketPriority,
  type TicketStatus,
} from './model.js'

export type Me = Pick<AuthInfo, 'userId' | 'name' | 'role' | 'email' | 'employeeId' | 'franchiseId'> & {
  /** Support desk (catalogue key comm.support-desk · View, decided per request by the routes through the access flag). */
  desk?: boolean
}
/** Desk = comm.support-desk · View (routes set `desk`); without it the legacy role list applies. */
export const isDesk = (me: Pick<Me, 'role' | 'desk'>) => me.desk ?? SUPPORT_ROLES.includes(me.role)
const DAY = 24 * 3600_000
const MODULE = 'Support'

// ── reading ──

/** Base filter for the caller: everything for the desk, own tickets for everyone else. */
export const visibility = (me: Me): Record<string, unknown> => (isDesk(me) ? {} : { 'raisedBy.userId': me.userId })

/** The ticket as this caller may see it (internal notes / attachments / history removed for non-desk). */
export function view(t: SupportTicketDoc, me: Me) {
  const desk = isDesk(me)
  const { _id, ...rest } = t as SupportTicketDoc & { _id?: unknown }
  void _id
  const own = t.raisedBy?.userId === me.userId
  const reopenUntil = t.status === 'Resolved' || t.status === 'Closed' ? new Date((t.closedAt ?? t.resolvedAt ?? t.updatedAt).getTime() + REOPEN_WINDOW_DAYS * DAY) : null
  return {
    ...rest,
    comments: (t.comments ?? []).filter((c) => desk || !c.internal),
    attachments: (t.attachments ?? []).filter((a) => desk || !a.internal),
    history: (t.history ?? []).filter((h) => desk || !h.internal),
    overdue: !['Resolved', 'Closed'].includes(t.status) && t.dueAt ? t.dueAt.getTime() < Date.now() : false,
    can: {
      comment: t.status !== 'Closed' && (desk || own),
      internalNote: desk,
      assign: desk,
      changeStatus: desk,
      close: !desk && own && t.status !== 'Closed',
      reopen: (desk && (t.status === 'Resolved' || t.status === 'Closed')) || (!desk && own && !!reopenUntil && reopenUntil.getTime() >= Date.now()),
    },
    reopenUntil,
  }
}

export async function loadVisible(ticketNo: string, me: Me) {
  const t = await SupportTicket.findOne({ ticketNo, ...visibility(me) }, null, sess()).lean<SupportTicketDoc>()
  if (!t) throw notFound('Ticket', 'TICKET_NOT_FOUND')
  return t
}

export type ListQuery = {
  page: number
  limit: number
  sort?: string
  q?: string
  status?: TicketStatus
  priority?: TicketPriority
  category?: TicketCategory
  assigned?: string
  mine?: boolean
  from?: string
  to?: string
}

/** Mongo filter for the list / export; `status` is left out when `withStatus` is false (for the status counts). */
export function listFilter(q: ListQuery, me: Me, withStatus = true): Record<string, unknown> {
  const f: Record<string, unknown> = { ...visibility(me) }
  if (q.mine) f['raisedBy.userId'] = me.userId
  if (withStatus && q.status) f.status = q.status
  if (q.priority) f.priority = q.priority
  if (q.category) f.category = q.category
  if (q.assigned && isDesk(me)) {
    if (q.assigned === 'none') f.$and = [{ $or: [{ assignedTo: null }, { 'assignedTo.userId': { $exists: false } }] }]
    else f['assignedTo.userId'] = q.assigned === 'me' ? me.userId : q.assigned
  }
  if (q.from || q.to) {
    // IST calendar days
    const range: Record<string, Date> = {}
    if (q.from) range.$gte = new Date(`${q.from}T00:00:00+05:30`)
    if (q.to) range.$lte = new Date(`${q.to}T23:59:59.999+05:30`)
    f.createdAt = range
  }
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), 'i')
    const or = [{ ticketNo: rx }, { subject: rx }, { description: rx }, { contactName: rx }, { employeeCode: rx }, { 'raisedBy.name': rx }, { 'assignedTo.name': rx }]
    f.$and = [...((f.$and as unknown[]) ?? []), { $or: or }]
  }
  return f
}

const LIST_PROJECTION = { comments: 0, history: 0, _id: 0 } as const

export async function listTickets(q: ListQuery, me: Me) {
  const filter = listFilter(q, me)
  const sort = q.sort ?? '-createdAt'
  const [items, total, counts] = await Promise.all([
    SupportTicket.find(filter, LIST_PROJECTION).sort(sort).skip((q.page - 1) * q.limit).limit(q.limit).lean<SupportTicketDoc[]>(),
    SupportTicket.countDocuments(filter),
    SupportTicket.aggregate<{ _id: TicketStatus; n: number }>([{ $match: listFilter(q, me, false) }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
  ])
  const byStatus = Object.fromEntries(TICKET_STATUSES.map((s) => [s, counts.find((c) => c._id === s)?.n ?? 0])) as Record<TicketStatus, number>
  const now = Date.now()
  return {
    items: items.map((t) => ({ ...t, attachments: (t.attachments ?? []).filter((a) => isDesk(me) || !a.internal), overdue: !['Resolved', 'Closed'].includes(t.status) && !!t.dueAt && new Date(t.dueAt).getTime() < now })),
    page: q.page,
    limit: q.limit,
    total,
    pages: Math.max(1, Math.ceil(total / q.limit)),
    counts: byStatus,
  }
}

export async function exportRows(q: ListQuery, me: Me) {
  const rows = await SupportTicket.find(listFilter(q, me), LIST_PROJECTION).sort(q.sort ?? '-createdAt').limit(10_000).lean<SupportTicketDoc[]>()
  return rows
}

/** Active desk users (assignee picker, new-ticket notifications). */
export async function deskUsers() {
  // phase 4: a desk user = may be the assignee (comm.support-desk · Edit; legacy: Super Admin / Admin / Sub-Admin)
  const all = await User.find({ role: { $ne: 'Franchisee' }, status: 'Active' }, { userId: 1, name: 1, email: 1, role: 1, employeeId: 1, _id: 0 }, sess()).sort({ name: 1 }).lean()
  const users = []
  for (const u of all) if (await allowed(u, 'comm.support-desk', 'Edit')) users.push(u)
  return users.map((u) => ({ userId: u.userId, name: u.name, email: u.email, role: u.role, employeeId: u.employeeId }))
}

// ── writing helpers ──

const person = (me: Me) => ({ userId: me.userId, name: me.name, role: me.role, email: me.email, employeeId: me.employeeId, franchiseId: me.franchiseId })
const hist = (me: Me, action: string, extra: Partial<TicketHistory> = {}): TicketHistory => ({ at: new Date(), byId: me.userId, byName: me.name, action, internal: false, ...extra })

/** The caller's own uploads (POST /files) attached to the ticket; anyone else's file id is refused. */
async function ownFiles(fileIds: string[] | undefined, me: Me, internal: boolean, commentId?: string): Promise<TicketAttachment[]> {
  const ids = [...new Set((fileIds ?? []).filter(Boolean))]
  if (!ids.length) return []
  const docs = await StoredFile.find({ fileId: { $in: ids } }, null, sess()).lean()
  const out: TicketAttachment[] = []
  for (const id of ids) {
    const d = docs.find((x) => x.fileId === id)
    if (!d) throw badRequest(`Attachment ${id} was not found — upload it again`, { fileId: id }, 'ATTACHMENT_NOT_FOUND')
    if (d.uploadedBy !== me.userId) throw forbidden('You can only attach files you uploaded yourself', 'ATTACHMENT_NOT_OWN')
    out.push({ fileId: d.fileId, name: d.originalName, size: d.size, mimeType: d.mimeType, uploadedBy: me.userId, uploadedByName: me.name, at: new Date(), internal, commentId })
  }
  return out
}

async function notify(ticketNo: string, text: string, recipients: { userId?: string; email?: string }[], exceptUserId: string) {
  const seen = new Set<string>()
  const list = recipients.filter((r) => r.userId && r.userId !== exceptUserId && !seen.has(r.userId) && (seen.add(r.userId), true))
  if (list.length) await notifyRecipients({ module: MODULE, refId: ticketNo, text, recipients: list })
}
async function notifyDeskOrAssignee(t: SupportTicketDoc, text: string, me: Me) {
  const to = t.assignedTo?.userId ? [{ userId: t.assignedTo.userId, email: t.assignedTo.email }] : await deskUsers()
  await notify(t.ticketNo, text, to, me.userId)
}
const notifyRequester = (t: SupportTicketDoc, text: string, me: Me) => notify(t.ticketNo, text, [{ userId: t.raisedBy.userId, email: t.raisedBy.email }], me.userId)

/** Apply an update only if the ticket is still in the status the decision was based on. */
async function applyUpdate(t: SupportTicketDoc, update: Record<string, unknown>) {
  const next = await SupportTicket.findOneAndUpdate({ ticketNo: t.ticketNo, status: t.status }, update, { new: true, ...sess() }).lean<SupportTicketDoc>()
  if (!next) throw conflict('The ticket was changed by someone else — reload and try again', 'TICKET_CHANGED')
  return next
}

// ── create ──

export type CreateInput = { subject: string; category: TicketCategory; priority: TicketPriority; description: string; contactName?: string; employeeCode?: string; attachments?: string[] }

export async function createTicket(input: CreateInput, me: Me) {
  // Masters: the ticket type is an active value of the admin-editable 'ticketCategories' list
  input = { ...input, category: (await assertMaster('ticketCategories', input.category, { field: 'category' }))! }
  return withTransaction(async () => {
    const year = new Date().getFullYear()
    const n = await nextSeq(`TKT-${year}`)
    const ticketNo = `TKT-${year}-${String(n).padStart(4, '0')}`
    const now = new Date()
    const attachments = await ownFiles(input.attachments, me, false)
    const [doc] = await SupportTicket.create(
      [
        {
          ticketNo,
          subject: input.subject,
          category: input.category,
          priority: input.priority,
          priorityRank: PRIORITY_RANK[input.priority],
          description: input.description,
          status: 'Open',
          raisedBy: person(me),
          contactName: input.contactName || me.name,
          employeeCode: input.employeeCode || me.employeeId || me.franchiseId || '',
          assignedTo: null,
          comments: [],
          attachments,
          history: [hist(me, 'Ticket raised', { to: 'Open' })],
          replyCount: 0,
          dueAt: new Date(now.getTime() + PRIORITY_SLA_HOURS[input.priority] * 3600_000),
          reopenCount: 0,
          lastActivityAt: now,
        },
      ],
      sess(),
    )
    await bindFiles(attachments.map((a) => a.fileId), 'SupportTicket', ticketNo)
    const t = doc!.toObject() as SupportTicketDoc
    await audit({ entity: 'SupportTicket', ref: ticketNo, action: 'Ticket raised', detail: `${input.category} · ${input.priority} · ${input.subject}`, after: { subject: t.subject, category: t.category, priority: t.priority, status: t.status } })
    await notify(ticketNo, `New support ticket ${ticketNo} (${input.priority}) from ${me.name}: ${input.subject}`, await deskUsers(), me.userId)
    return t
  })
}

// ── comment ──

export async function addComment(ticketNo: string, input: { text: string; internal?: boolean; attachments?: string[] }, me: Me) {
  return withTransaction(async () => {
    const t = await loadVisible(ticketNo, me)
    const desk = isDesk(me)
    const internal = !!input.internal
    if (internal && !desk) throw forbidden('Only the support desk can add internal notes', 'INTERNAL_NOTE_DESK_ONLY')
    if (t.status === 'Closed') throw conflict('This ticket is closed — reopen it to reply', 'TICKET_CLOSED')
    const commentId = `C${(t.comments?.length ?? 0) + 1}`
    const attachments = await ownFiles(input.attachments, me, internal, commentId)
    const now = new Date()
    const comment = { commentId, authorId: me.userId, authorName: me.name, authorRole: me.role, staff: desk, text: input.text, internal, at: now, attachments: attachments.map((a) => a.fileId) }
    const isRequester = t.raisedBy.userId === me.userId
    // status side effects of a reply
    let to: TicketStatus | undefined
    if (!internal && desk && !isRequester && t.status === 'Open') to = 'In Progress'
    if (!internal && isRequester && t.status === 'Waiting on user') to = 'In Progress'
    const set: Record<string, unknown> = { lastActivityAt: now }
    if (to) set.status = to
    if (!internal && desk && !isRequester && !t.firstResponseAt) set.firstResponseAt = now
    const history = [hist(me, internal ? 'Internal note added' : desk && !isRequester ? 'Support replied' : 'Requester replied', { internal })]
    if (to) history.push(hist(me, 'Status changed', { from: t.status, to, note: 'Automatic on reply' }))
    const next = await applyUpdate(t, { $set: set, $push: { comments: comment, attachments: { $each: attachments }, history: { $each: history } }, $inc: { replyCount: internal ? 0 : 1 } })
    await bindFiles(attachments.map((a) => a.fileId), 'SupportTicket', ticketNo)
    await audit({ entity: 'SupportTicket', ref: ticketNo, action: internal ? 'Internal note added' : 'Reply added', detail: `${commentId}${attachments.length ? ` · ${attachments.length} attachment(s)` : ''}${to ? ` · status ${t.status} → ${to}` : ''}` })
    if (!internal) {
      if (desk && !isRequester) await notifyRequester(t, `Support replied on ${ticketNo}: ${input.text.slice(0, 120)}`, me)
      else await notifyDeskOrAssignee(t, `${me.name} replied on ${ticketNo}: ${input.text.slice(0, 120)}`, me)
    }
    return next
  })
}

// ── status ──

export async function changeStatus(ticketNo: string, input: { status: TicketStatus; note?: string }, me: Me) {
  return withTransaction(async () => {
    const t = await loadVisible(ticketNo, me)
    const desk = isDesk(me)
    const to = input.status
    const note = input.note?.trim() || undefined
    if (t.status === to) throw badRequest(`The ticket is already ${to}`, undefined, 'STATUS_UNCHANGED')
    const reopening = (t.status === 'Resolved' || t.status === 'Closed') && !['Resolved', 'Closed'].includes(to)
    if (!desk) {
      if (t.raisedBy.userId !== me.userId) throw notFound('Ticket', 'TICKET_NOT_FOUND')
      if (to === 'Closed') {
        // requester may close their own ticket from any open state
      } else if (to === 'Open' && reopening) {
        const since = (t.closedAt ?? t.resolvedAt ?? t.updatedAt).getTime()
        if (Date.now() - since > REOPEN_WINDOW_DAYS * DAY) throw forbidden(`A ticket can be reopened within ${REOPEN_WINDOW_DAYS} days of being resolved or closed — raise a new ticket`, 'REOPEN_WINDOW_PASSED')
        if (!note || note.length < 3) throw badRequest('Give a reason to reopen the ticket', undefined, 'REASON_REQUIRED')
      } else throw forbidden('You can close your ticket or reopen it; other status changes are made by the support desk', 'STATUS_DESK_ONLY')
    }
    const now = new Date()
    const set: Record<string, unknown> = { status: to, lastActivityAt: now }
    if (to === 'Resolved') set.resolvedAt = now
    if (to === 'Closed') set.closedAt = now
    const unset: Record<string, ''> = {}
    if (reopening) {
      unset.resolvedAt = ''
      unset.closedAt = ''
      // a reopened ticket gets a fresh SLA clock
      set.dueAt = new Date(now.getTime() + PRIORITY_SLA_HOURS[t.priority] * 3600_000)
    }
    const action = reopening ? 'Ticket reopened' : to === 'Closed' ? 'Ticket closed' : to === 'Resolved' ? 'Ticket resolved' : 'Status changed'
    const next = await applyUpdate(t, {
      $set: set,
      ...(Object.keys(unset).length ? { $unset: unset } : {}),
      $push: { history: hist(me, action, { from: t.status, to, note }) },
      ...(reopening ? { $inc: { reopenCount: 1 } } : {}),
    })
    await audit({ entity: 'SupportTicket', ref: ticketNo, action, detail: `${t.status} → ${to}${note ? ` · ${note}` : ''}`, before: { status: t.status }, after: { status: to } })
    if (t.raisedBy.userId !== me.userId) await notifyRequester(t, `Your ticket ${ticketNo} is now ${to}${note ? `: ${note}` : ''}`, me)
    else await notifyDeskOrAssignee(t, `${me.name} ${reopening ? 'reopened' : `set ${to} on`} ticket ${ticketNo}${note ? `: ${note}` : ''}`, me)
    return next
  })
}

// ── assign ──

export async function assignTicket(ticketNo: string, input: { userId: string | null; note?: string }, me: Me) {
  return withTransaction(async () => {
    const t = await loadVisible(ticketNo, me)
    let to: SupportTicketDoc['assignedTo'] = null
    if (input.userId) {
      const u = await User.findOne({ userId: input.userId }, null, sess()).lean()
      if (!u || u.status !== 'Active' || !(await allowed(u, 'comm.support-desk', 'Edit'))) throw badRequest('Tickets can be assigned to an active Super Admin, Admin or Sub-Admin user', { userId: input.userId }, 'ASSIGNEE_NOT_DESK')
      to = { userId: u.userId, name: u.name, role: u.role, email: u.email, employeeId: u.employeeId }
    }
    if ((t.assignedTo?.userId ?? null) === (to?.userId ?? null)) throw badRequest(to ? `The ticket is already assigned to ${to.name}` : 'The ticket is not assigned', undefined, 'ASSIGNEE_UNCHANGED')
    if (t.status === 'Closed') throw conflict('This ticket is closed — reopen it before assigning', 'TICKET_CLOSED')
    const note = input.note?.trim() || undefined
    const next = await applyUpdate(t, {
      $set: { assignedTo: to, lastActivityAt: new Date() },
      $push: { history: hist(me, to ? 'Assigned' : 'Unassigned', { from: t.assignedTo?.name, to: to?.name, note }) },
    })
    await audit({ entity: 'SupportTicket', ref: ticketNo, action: to ? 'Ticket assigned' : 'Ticket unassigned', detail: `${t.assignedTo?.name ?? 'Unassigned'} → ${to?.name ?? 'Unassigned'}`, before: { assignedTo: t.assignedTo?.userId ?? null }, after: { assignedTo: to?.userId ?? null } })
    if (to) await notify(ticketNo, `Ticket ${ticketNo} (${t.priority}) was assigned to you: ${t.subject}`, [{ userId: to.userId, email: to.email }], me.userId)
    return next
  })
}

/** An attachment of a visible ticket (internal ones for the desk only). */
export async function attachmentOf(ticketNo: string, fileId: string, me: Me) {
  const t = await loadVisible(ticketNo, me)
  const a = (t.attachments ?? []).find((x) => x.fileId === fileId && (isDesk(me) || !x.internal))
  if (!a) throw notFound('Attachment', 'ATTACHMENT_NOT_FOUND')
  const f = await StoredFile.findOne({ fileId }).lean()
  if (!f) throw notFound('Attachment', 'ATTACHMENT_NOT_FOUND')
  return f
}
