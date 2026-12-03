import mongoose, { Schema } from 'mongoose'

// Internal mailbox + case email (frontend data/email.ts, pages/email/*). One document per mailbox copy:
// the sender keeps a "sent" (or "drafts") copy, every internal recipient gets an "inbox" copy.

export const MAIL_FOLDERS = ['inbox', 'sent', 'drafts'] as const
export const MAIL_PRIORITIES = ['High', 'Medium', 'Normal', 'Low'] as const
export const MAIL_STATUSES = ['Open', 'Pending', 'Resolved'] as const
export type MailDoc = {
  mailId: string
  ownerUserId: string
  folder: (typeof MAIL_FOLDERS)[number]
  threadId: string
  fromName: string
  fromEmail: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  at: Date
  read: boolean
  starred: boolean
  archived: boolean
  deleted: boolean
  priority: (typeof MAIL_PRIORITIES)[number]
  department: string
  status: (typeof MAIL_STATUSES)[number]
  attachments: { fileId?: string; name: string; size: number }[]
  sendState?: 'Sent' | 'Scheduled'
  scheduledAt?: Date
  replyTo?: string
  /** Case email: the record this mail belongs to (e.g. { module: 'Complaint', refId: 'CMP-0012' }). */
  link?: { module: string; refId: string }
  externalRecipients: string[]
  /** Groups the copies of one delivered message (the sender copy's mailId). Missing on mail delivered before it existed. */
  msgId?: string
  /** Per-copy follow-up flag (the owner's own reminder). */
  followUp: boolean
  followUpAt?: Date
  /** Explicit assignee (userId), shared by every copy of the message; set with PATCH /mail/:id. */
  assignedTo?: string
  assignedToName?: string
  /** Users mentioned in the subject / body (@first-name or full name), computed at delivery; backfilled lazily. */
  mentions: string[]
  mentionsScanned?: boolean
  createdAt: Date
  updatedAt: Date
}
const MailSchema = new Schema<MailDoc>(
  {
    mailId: { type: String, required: true, unique: true },
    ownerUserId: { type: String, required: true, index: true },
    folder: { type: String, enum: MAIL_FOLDERS, required: true },
    threadId: { type: String, index: true },
    fromName: String,
    fromEmail: String,
    to: [String],
    cc: [String],
    bcc: [String],
    subject: { type: String, default: '' },
    body: { type: String, default: '' },
    at: { type: Date, default: () => new Date(), index: true },
    read: { type: Boolean, default: false },
    starred: { type: Boolean, default: false },
    archived: { type: Boolean, default: false },
    deleted: { type: Boolean, default: false },
    priority: { type: String, enum: MAIL_PRIORITIES, default: 'Normal' },
    department: { type: String, default: '' },
    status: { type: String, enum: MAIL_STATUSES, default: 'Open' },
    attachments: [{ _id: false, fileId: String, name: String, size: Number }],
    sendState: { type: String, enum: ['Sent', 'Scheduled'] },
    scheduledAt: Date,
    replyTo: String,
    link: new Schema({ module: String, refId: String }, { _id: false }),
    externalRecipients: [String],
    msgId: { type: String, index: true },
    followUp: { type: Boolean, default: false },
    followUpAt: Date,
    assignedTo: { type: String, index: true },
    assignedToName: String,
    mentions: { type: [String], index: true },
    mentionsScanned: Boolean,
  },
  { versionKey: false, timestamps: true },
)
MailSchema.index({ ownerUserId: 1, folder: 1, at: -1 })
MailSchema.index({ 'link.refId': 1 })
export const MailMessage = mongoose.model<MailDoc>('MailMessage', MailSchema, 'mail_messages')
