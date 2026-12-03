// Master Data (Site Master + hub) UI state that the current app kept only in the browser:
// - SiteMetaConfig: org-wide Admin-defined custom site fields (columns) + hidden list columns + "stuck" day threshold.
// - SiteCustomValue: the value of each custom field per site.
// - MasterReminder: reminders the Task department sends for pending Master Data work (Overview › Pending alerts).
// - MasterDraft: unsent form drafts (new site, mapping forms, categories), per user.
import mongoose, { Schema } from 'mongoose'

export const DEPARTMENTS = ['Project', 'Legal', 'Finance', 'Operations', 'Technical'] as const
export const CONFIG_KEY = 'default'
export const DEFAULT_STUCK_DAYS = 30

export type CustomColumn = { key: string; label: string; createdOn: Date; createdBy: string }
export type SiteMetaConfigDoc = { key: string; custom: CustomColumn[]; hidden: string[]; stuckDays: number; updatedBy?: string; updatedAt?: Date }
const ColumnSchema = new Schema<CustomColumn>({ key: { type: String, required: true }, label: { type: String, required: true }, createdOn: { type: Date, required: true }, createdBy: { type: String, default: '' } }, { _id: false })
const SiteMetaConfigSchema = new Schema<SiteMetaConfigDoc>(
  {
    key: { type: String, required: true, unique: true },
    custom: { type: [ColumnSchema], default: [] },
    hidden: { type: [String], default: [] },
    stuckDays: { type: Number, default: DEFAULT_STUCK_DAYS, min: 1, max: 365 },
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const SiteMetaConfig = mongoose.model<SiteMetaConfigDoc>('SiteMetaConfig', SiteMetaConfigSchema)

export type SiteCustomValueDoc = { siteId: string; values: Record<string, string>; updatedBy?: string; updatedAt?: Date }
const SiteCustomValueSchema = new Schema<SiteCustomValueDoc>(
  { siteId: { type: String, required: true, unique: true }, values: { type: Schema.Types.Mixed, default: {} }, updatedBy: String },
  { versionKey: false, timestamps: true, minimize: false },
)
export const SiteCustomValue = mongoose.model<SiteCustomValueDoc>('SiteCustomValue', SiteCustomValueSchema)

export type MasterReminderDoc = {
  reminderId: string
  at: Date
  from: string
  sentBy: string
  sentById: string
  to: string
  siteId: string
  dept: (typeof DEPARTMENTS)[number]
  work: string
  pendingDays: number
  /** The recipient: picked in the UI (toUserId sent), or the one active user whose name matched "to" exactly. */
  toUserId?: string
  notificationId?: string
  /** One-time import of a reminder kept in a browser before the server stored them (the local id; never notifies). */
  importKey?: string
}
const MasterReminderSchema = new Schema<MasterReminderDoc>(
  {
    reminderId: { type: String, required: true, unique: true },
    at: { type: Date, required: true, index: true },
    from: { type: String, default: 'Task Department' },
    sentBy: { type: String, required: true },
    sentById: { type: String, required: true },
    to: { type: String, required: true },
    siteId: { type: String, required: true, index: true },
    dept: { type: String, enum: DEPARTMENTS, required: true },
    work: { type: String, required: true },
    pendingDays: { type: Number, default: 0 },
    toUserId: String,
    notificationId: String,
    importKey: String,
  },
  { versionKey: false },
)
MasterReminderSchema.index({ importKey: 1 }, { unique: true, partialFilterExpression: { importKey: { $type: 'string' } } })
export const MasterReminder = mongoose.model<MasterReminderDoc>('MasterReminder', MasterReminderSchema)

export type MasterDraftDoc = { userId: string; key: string; data: Record<string, string>; updatedAt?: Date }
const MasterDraftSchema = new Schema<MasterDraftDoc>(
  { userId: { type: String, required: true }, key: { type: String, required: true }, data: { type: Schema.Types.Mixed, default: {} } },
  { versionKey: false, timestamps: true, minimize: false },
)
MasterDraftSchema.index({ userId: 1, key: 1 }, { unique: true })
export const MasterDraft = mongoose.model<MasterDraftDoc>('MasterDraft', MasterDraftSchema)
