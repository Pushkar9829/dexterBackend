// /support — support tickets. Mounted for every signed-in user (Franchisee included: they raise and see only their own
// tickets). Desk-only routes (assign, export) are guarded with the catalogue key comm.support-desk (Assign / Export); the rest decide per ticket
// in service.ts (see the rules at the top of that file).
import { Router } from 'express'
import { z } from 'zod'
import { sendCsv } from '../projects/common.js'
import { validate } from '../../lib/validate.js'
import { notFound } from '../../lib/errors.js'
import { allowed, limitedTo, requireAccess } from '../access/enforce.js'
import { providers } from '../../providers/index.js'
import { audit } from '../audit/service.js'
import { masterOptions, masterValues, zMaster } from '../../lib/masters.js'
import { PRIORITY_SLA_HOURS, REOPEN_WINDOW_DAYS, SUPPORT_ROLES, TICKET_PRIORITIES, TICKET_STATUSES } from './model.js'
import { addComment, assignTicket, attachmentOf, changeStatus, createTicket, deskUsers, exportRows, isDesk, listTickets, loadVisible, view, type Me } from './service.js'

export const supportRouter = Router()
/** The caller, with the desk flag decided through the access flag (comm.support-desk · View). */
const me = async (req: { auth?: Me }): Promise<Me> => ({ ...(req.auth as Me), desk: await allowed(req.auth!, 'comm.support-desk', 'View') })
const deskOnly = (action: 'Assign' | 'Export') => requireAccess('comm.support-desk', action, limitedTo(SUPPORT_ROLES))

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date as YYYY-MM-DD')
const SORTS = ['createdAt', '-createdAt', 'lastActivityAt', '-lastActivityAt', 'dueAt', '-dueAt', 'priorityRank', '-priorityRank', 'ticketNo', '-ticketNo', 'status', '-status'] as const
const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  sort: z.enum(SORTS).optional(),
  q: z.string().trim().max(100).optional(),
  status: z.enum(TICKET_STATUSES).optional().or(z.literal('').transform(() => undefined)),
  priority: z.enum(TICKET_PRIORITIES).optional().or(z.literal('').transform(() => undefined)),
  category: z.string().trim().max(120).optional().or(z.literal('').transform(() => undefined)),
  /** Desk only: `me`, `none` (unassigned) or a user id. */
  assigned: z.string().trim().max(40).optional(),
  mine: z.enum(['true', 'false', '1', '0']).optional().transform((v) => v === 'true' || v === '1'),
  from: day.optional().or(z.literal('').transform(() => undefined)),
  to: day.optional().or(z.literal('').transform(() => undefined)),
})
const fileIds = z.array(z.string().trim().min(1).max(40)).max(10).optional()
const createBody = z
  .object({
    subject: z.string().trim().min(3, 'Subject: at least 3 characters').max(160),
    category: zMaster('ticketCategories'),
    priority: z.enum(TICKET_PRIORITIES).default('Medium'),
    description: z.string().trim().max(4000).default(''),
    contactName: z.string().trim().max(80).optional(),
    employeeCode: z.string().trim().max(40).optional(),
    attachments: fileIds,
  })
  .strict()
const commentBody = z.object({ text: z.string().trim().min(1, 'Write a reply').max(4000), internal: z.boolean().optional(), attachments: fileIds }).strict()
const statusBody = z.object({ status: z.enum(TICKET_STATUSES), note: z.string().trim().max(1000).optional() }).strict()
const assignBody = z.object({ userId: z.string().trim().min(1).max(40).nullable(), note: z.string().trim().max(1000).optional() }).strict()
const ticketParam = z.object({ ticketNo: z.string().trim().regex(/^TKT-\d{4}-\d{4,}$/, 'Ticket number like TKT-2026-0001') })

/** Options for the screens: statuses, categories, priorities with SLA, the rules, and (desk) the assignee list. */
supportRouter.get('/meta', async (req, res) => {
  const desk = isDesk(await me(req))
  res.json({
    statuses: TICKET_STATUSES,
    categories: await masterValues('ticketCategories'),
    categoryOptions: (await masterOptions('ticketCategories')).filter((o) => o.active).map((o) => ({ value: o.value, label: o.label })),
    priorities: TICKET_PRIORITIES.map((p) => ({ value: p, slaHours: PRIORITY_SLA_HOURS[p] })),
    reopenWindowDays: REOPEN_WINDOW_DAYS,
    isDesk: desk,
    deskRoles: SUPPORT_ROLES,
    agents: desk ? await deskUsers() : [],
  })
})

supportRouter.get('/tickets', validate({ query: listQuery }), async (req, res) => {
  res.json(await listTickets(req.valid.query, (await me(req))))
})

supportRouter.get('/tickets/export.csv', deskOnly('Export'), validate({ query: listQuery }), async (req, res) => {
  const rows = await exportRows(req.valid.query, (await me(req)))
  const d = (v?: Date | null) => (v ? new Date(v).toISOString() : '')
  await audit({ entity: 'SupportTicket', ref: 'export', action: 'Tickets exported', detail: `${rows.length} row(s)` })
  sendCsv(
    res,
    `support-tickets-${new Date().toISOString().slice(0, 10)}`,
    ['Ticket No', 'Subject', 'Category', 'Priority', 'Status', 'Raised By', 'Role', 'Contact Name', 'Employee Code', 'Assigned To', 'Created', 'Due', 'First Response', 'Resolved', 'Closed', 'Replies', 'Reopened'],
    rows.map((t) => [t.ticketNo, t.subject, t.category, t.priority, t.status, t.raisedBy?.name, t.raisedBy?.role, t.contactName, t.employeeCode, t.assignedTo?.name ?? '', d(t.createdAt), d(t.dueAt), d(t.firstResponseAt), d(t.resolvedAt), d(t.closedAt), t.replyCount ?? 0, t.reopenCount ?? 0]),
  )
})

supportRouter.post('/tickets', validate({ body: createBody }), async (req, res) => {
  const m = (await me(req))
  res.status(201).json(view(await createTicket(req.valid.body, m), m))
})

supportRouter.get('/tickets/:ticketNo', validate({ params: ticketParam }), async (req, res) => {
  const m = (await me(req))
  res.json(view(await loadVisible(req.valid.params.ticketNo, m), m))
})

supportRouter.post('/tickets/:ticketNo/comments', validate({ params: ticketParam, body: commentBody }), async (req, res) => {
  const m = (await me(req))
  res.status(201).json(view(await addComment(req.valid.params.ticketNo, req.valid.body, m), m))
})

supportRouter.post('/tickets/:ticketNo/status', validate({ params: ticketParam, body: statusBody }), async (req, res) => {
  const m = (await me(req))
  res.json(view(await changeStatus(req.valid.params.ticketNo, req.valid.body, m), m))
})

supportRouter.post('/tickets/:ticketNo/assign', deskOnly('Assign'), validate({ params: ticketParam, body: assignBody }), async (req, res) => {
  const m = (await me(req))
  res.json(view(await assignTicket(req.valid.params.ticketNo, req.valid.body, m), m))
})

/** Download an attachment of a ticket the caller can see (internal ones: desk only). */
supportRouter.get('/tickets/:ticketNo/attachments/:fileId', validate({ params: ticketParam.extend({ fileId: z.string().trim().min(1).max(40) }) }), async (req, res) => {
  const f = await attachmentOf(req.valid.params.ticketNo, req.valid.params.fileId, (await me(req)))
  const body = await providers.storage.get(f.storageKey).catch((e: { code?: string }) => {
    if (e?.code === 'ENOENT') throw notFound('File content', 'FILE_CONTENT_MISSING')
    throw e
  })
  res.setHeader('Content-Type', f.mimeType)
  res.setHeader('Content-Disposition', `attachment; filename="${f.originalName.replace(/"/g, '')}"`)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.send(body)
})
