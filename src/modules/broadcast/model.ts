import mongoose, { Schema } from 'mongoose'

// Broadcasts (frontend data/broadcasts.ts) + push campaigns (data/pushNotifications.ts).

export const BROADCAST_PRIORITIES = ['Critical', 'Urgent', 'Important', 'Normal'] as const
export const BROADCAST_STATUSES = ['Draft', 'Pending Approval', 'Changes Requested', 'Rejected', 'Approved', 'Scheduled', 'Published', 'Cancelled'] as const
export type BroadcastStatus = (typeof BROADCAST_STATUSES)[number]
export const CHANNELS = ['In-App', 'Email', 'WhatsApp', 'SMS', 'Push', 'All Channels'] as const
export type Audience = { allStaff: boolean; allFranchisees: boolean; roles: string[]; departments: string[]; franchiseIds: string[]; states: string[] }
export type BroadcastDoc = {
  broadcastId: string
  title: string
  subject: string
  type: string
  audienceLabel: string
  audience: Audience
  recipientsCount: number
  priority: (typeof BROADCAST_PRIORITIES)[number]
  language: string
  message: string
  attachment?: { fileId?: string; name: string; sizeKb: number }
  publishType: 'Instant' | 'Scheduled'
  scheduledFor?: Date
  status: BroadcastStatus
  channels: string[]
  ackRequired: boolean
  approvalLevel?: string
  createdBy: string
  createdByName: string
  submittedAt?: Date
  reviewedBy?: string
  reviewedByUserId?: string
  reviewedAt?: Date
  reviewerRemarks?: string
  /** Set when the approver approves (status 'Approved' is stored before publish / schedule). */
  approvedBy?: string
  approvedByUserId?: string
  approvedAt?: Date
  publishedAt?: Date
  /** Set when a Scheduled / Approved broadcast is cancelled before it goes out. */
  cancelledBy?: string
  cancelledByUserId?: string
  cancelledAt?: Date
  cancelReason?: string
  history: { at: Date; by: string; action: string; detail?: string }[]
  createdAt: Date
  updatedAt: Date
}
const BroadcastSchema = new Schema<BroadcastDoc>(
  {
    broadcastId: { type: String, required: true, unique: true },
    title: { type: String, required: true },
    subject: String,
    type: String,
    audienceLabel: String,
    audience: { allStaff: Boolean, allFranchisees: Boolean, roles: [String], departments: [String], franchiseIds: [String], states: [String] },
    recipientsCount: { type: Number, default: 0 },
    priority: { type: String, enum: BROADCAST_PRIORITIES, default: 'Normal' },
    language: { type: String, default: 'English' },
    message: String,
    attachment: new Schema({ fileId: String, name: String, sizeKb: Number }, { _id: false }),
    publishType: { type: String, enum: ['Instant', 'Scheduled'], default: 'Instant' },
    scheduledFor: { type: Date, index: true },
    status: { type: String, enum: BROADCAST_STATUSES, default: 'Draft', index: true },
    channels: [String],
    ackRequired: { type: Boolean, default: false },
    approvalLevel: String,
    createdBy: String,
    createdByName: String,
    submittedAt: Date,
    reviewedBy: String,
    reviewedByUserId: String,
    reviewedAt: Date,
    reviewerRemarks: String,
    approvedBy: String,
    approvedByUserId: String,
    approvedAt: Date,
    publishedAt: Date,
    cancelledBy: String,
    cancelledByUserId: String,
    cancelledAt: Date,
    cancelReason: String,
    history: [{ _id: false, at: Date, by: String, action: String, detail: String }],
  },
  { versionKey: false, timestamps: true },
)
export const Broadcast = mongoose.model<BroadcastDoc>('Broadcast', BroadcastSchema, 'broadcasts')

/** One row per recipient at publish time (read / acknowledgement tracking). */
export type DeliveryDoc = { broadcastId: string; userId: string; name: string; email: string; role: string; frId?: string; deliveredAt: Date; readAt?: Date; ackAt?: Date }
const DeliverySchema = new Schema<DeliveryDoc>({ broadcastId: { type: String, required: true }, userId: { type: String, required: true, index: true }, name: String, email: String, role: String, frId: String, deliveredAt: Date, readAt: Date, ackAt: Date }, { versionKey: false })
DeliverySchema.index({ broadcastId: 1, userId: 1 }, { unique: true })
export const BroadcastDelivery = mongoose.model<DeliveryDoc>('BroadcastDelivery', DeliverySchema, 'broadcast_deliveries')

export type PushCampaignDoc = {
  campaignId: string
  campaignName: string
  title: string
  description: string
  organizationUnits: string[]
  departments: string[]
  designations: string[]
  audience: string
  fromDate: string
  toDate: string
  enabled: boolean
  priority: 'High' | 'Normal' | 'Critical'
  sentAt?: Date
  sentCount: number
  deleted: boolean
  createdBy: string
  createdAt: Date
  updatedAt: Date
}
const PushCampaignSchema = new Schema<PushCampaignDoc>(
  {
    campaignId: { type: String, required: true, unique: true },
    campaignName: String,
    title: String,
    description: String,
    organizationUnits: [String],
    departments: [String],
    designations: [String],
    audience: String,
    fromDate: String,
    toDate: String,
    enabled: { type: Boolean, default: true },
    priority: { type: String, enum: ['High', 'Normal', 'Critical'], default: 'High' },
    sentAt: Date,
    sentCount: { type: Number, default: 0 },
    deleted: { type: Boolean, default: false },
    createdBy: String,
  },
  { versionKey: false, timestamps: true },
)
export const PushCampaign = mongoose.model<PushCampaignDoc>('PushCampaign', PushCampaignSchema, 'push_campaigns')
