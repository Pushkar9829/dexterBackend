import mongoose, { Schema } from 'mongoose'

/**
 * Complaints › Operations dashboard work items (frontend data/complaints.ts CTask / CVisit / CVendor / CSpare).
 * One collection, one document per item; `kind` says which of the four it is. Each item hangs off a complaint
 * (complaintId) and is listed / updated from /operations/complaints/operations.
 */
export const OPS_KINDS = ['task', 'visit', 'vendor', 'spare'] as const
export type OpsKind = (typeof OPS_KINDS)[number]
export const VISIT_STATUSES = ['Scheduled', 'Awaiting confirmation', 'Awaiting spare', 'Confirmed', 'Completed'] as const
export const VENDOR_STATUSES = ['Pending', 'Received'] as const
export const SPARE_STATUSES = ['Awaiting approval', 'Approved', 'In transit', 'Delivered'] as const
/** Allowed spare moves (one step forward at a time, as on the dashboard). */
export const SPARE_NEXT: Record<string, string | undefined> = { 'Awaiting approval': 'Approved', Approved: 'In transit', 'In transit': 'Delivered' }

export type OpsItemDoc = {
  itemId: string
  kind: OpsKind
  complaintId: string
  // task
  title?: string
  owner?: string
  due?: Date
  dependency?: string
  done?: boolean
  doneAt?: Date
  doneBy?: string
  // visit
  at?: Date
  purpose?: string
  engineer?: string
  note?: string
  // vendor
  vendor?: string
  item?: string
  lastChased?: Date
  expectedBy?: Date
  log?: string[]
  // spare
  part?: string
  model?: string
  depot?: string
  eta?: Date
  costPaise?: number
  // shared
  status?: string
  createdBy: string
  createdByName: string
  updatedBy?: string
  updatedByName?: string
  createdAt: Date
  updatedAt: Date
}

const OpsItemSchema = new Schema<OpsItemDoc>(
  {
    itemId: { type: String, required: true, unique: true },
    kind: { type: String, enum: OPS_KINDS, required: true, index: true },
    complaintId: { type: String, required: true, index: true },
    title: String,
    owner: { type: String, index: true },
    due: Date,
    dependency: String,
    done: Boolean,
    doneAt: Date,
    doneBy: String,
    at: Date,
    purpose: String,
    engineer: String,
    note: String,
    vendor: String,
    item: String,
    lastChased: Date,
    expectedBy: Date,
    log: { type: [String], default: undefined },
    part: String,
    model: String,
    depot: String,
    eta: Date,
    costPaise: { type: Number, min: 0, validate: Number.isInteger },
    status: String,
    createdBy: String,
    createdByName: String,
    updatedBy: String,
    updatedByName: String,
  },
  { versionKey: false, timestamps: true },
)
OpsItemSchema.index({ complaintId: 1, kind: 1 })
export const OpsItem = mongoose.model<OpsItemDoc>('OpsItem', OpsItemSchema, 'ops_dash_items')

/** Business-id prefix per kind (complaint follow-up task, field visit, vendor dependency, spare part). */
export const ID_PREFIX: Record<OpsKind, string> = { task: 'CFT', visit: 'FV', vendor: 'VD', spare: 'SP' }
