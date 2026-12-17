// Support tickets (/support): replaces the hard-coded v1 page /user/tickets. Any signed-in user (staff or Franchisee)
// raises tickets and sees only their own; the support desk (Super Admin / Admin / Sub-Admin) sees and works all of them.
import mongoose, { Schema } from 'mongoose'
import type { Role } from '../../config/constants.js'

export const TICKET_STATUSES = ['Open', 'In Progress', 'Waiting on user', 'Resolved', 'Closed'] as const
export type TicketStatus = (typeof TICKET_STATUSES)[number]
/** Ticket types of the v1 page (frontend/src/pages/user/SupportTickets.tsx "Ticket Type"). */
export const TICKET_CATEGORIES = ['Operations & CBR', 'Account Mapping', 'Settlement & Payout', 'ATM Terminal Error', 'KYC & Verification', 'General Support'] as const
/** Masters: 'ticketCategories' (admin-editable; TICKET_CATEGORIES is its seed). */
export type TicketCategory = string
/** Priorities and their response SLA (v1 form: High 4h, Medium 24h, Low 48h). */
export const TICKET_PRIORITIES = ['High', 'Medium', 'Low'] as const
export type TicketPriority = (typeof TICKET_PRIORITIES)[number]
export const PRIORITY_SLA_HOURS: Record<TicketPriority, number> = { High: 4, Medium: 24, Low: 48 }
export const PRIORITY_RANK: Record<TicketPriority, number> = { High: 1, Medium: 2, Low: 3 }
/** The support desk: sees every ticket, replies, writes internal notes, assigns, changes status, exports. */
export const SUPPORT_ROLES: Role[] = ['Super Admin', 'Admin', 'Sub-Admin']
/** A requester may reopen their own Resolved / Closed ticket within this many days. */
export const REOPEN_WINDOW_DAYS = 7

export type TicketPerson = { userId: string; name: string; role?: string; email?: string; employeeId?: string; franchiseId?: string }
export type TicketAttachment = { fileId: string; name: string; size: number; mimeType: string; uploadedBy: string; uploadedByName: string; at: Date; internal: boolean; commentId?: string }
export type TicketComment = { commentId: string; authorId: string; authorName: string; authorRole: string; staff: boolean; text: string; internal: boolean; at: Date; attachments: string[] }
export type TicketHistory = { at: Date; byId: string; byName: string; action: string; from?: string; to?: string; note?: string; internal: boolean }

export type SupportTicketDoc = {
  ticketNo: string
  subject: string
  category: TicketCategory
  priority: TicketPriority
  priorityRank: number
  description: string
  status: TicketStatus
  raisedBy: TicketPerson
  /** Contact name / employee code as entered on the form (default: the signed-in user). */
  contactName: string
  employeeCode: string
  assignedTo?: TicketPerson | null
  comments: TicketComment[]
  attachments: TicketAttachment[]
  history: TicketHistory[]
  /** Public (non-internal) replies, for the list. */
  replyCount: number
  dueAt: Date
  firstResponseAt?: Date
  resolvedAt?: Date
  closedAt?: Date
  reopenCount: number
  lastActivityAt: Date
  createdAt: Date
  updatedAt: Date
}

const Person = new Schema<TicketPerson>({ userId: String, name: String, role: String, email: String, employeeId: String, franchiseId: String }, { _id: false })

const schema = new Schema<SupportTicketDoc>(
  {
    ticketNo: { type: String, required: true, unique: true },
    subject: { type: String, required: true },
    category: { type: String, required: true, index: true },
    priority: { type: String, enum: TICKET_PRIORITIES, required: true, index: true },
    priorityRank: Number,
    description: { type: String, default: '' },
    status: { type: String, enum: TICKET_STATUSES, default: 'Open', index: true },
    raisedBy: { type: Person, required: true },
    contactName: String,
    employeeCode: String,
    assignedTo: { type: Person, default: null },
    comments: [
      new Schema<TicketComment>(
        { commentId: String, authorId: String, authorName: String, authorRole: String, staff: Boolean, text: String, internal: { type: Boolean, default: false }, at: Date, attachments: [String] },
        { _id: false },
      ),
    ],
    attachments: [
      new Schema<TicketAttachment>(
        { fileId: String, name: String, size: Number, mimeType: String, uploadedBy: String, uploadedByName: String, at: Date, internal: { type: Boolean, default: false }, commentId: String },
        { _id: false },
      ),
    ],
    history: [new Schema<TicketHistory>({ at: Date, byId: String, byName: String, action: String, from: String, to: String, note: String, internal: { type: Boolean, default: false } }, { _id: false })],
    replyCount: { type: Number, default: 0 },
    dueAt: Date,
    firstResponseAt: Date,
    resolvedAt: Date,
    closedAt: Date,
    reopenCount: { type: Number, default: 0 },
    lastActivityAt: { type: Date, default: () => new Date(), index: true },
  },
  { versionKey: false, timestamps: true },
)
schema.index({ 'raisedBy.userId': 1, createdAt: -1 })
schema.index({ 'assignedTo.userId': 1 })

export const SupportTicket = (mongoose.models.SupportTicket as mongoose.Model<SupportTicketDoc>) ?? mongoose.model<SupportTicketDoc>('SupportTicket', schema, 'support_tickets')
