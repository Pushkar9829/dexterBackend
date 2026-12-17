// Axis Indent — shown as "WLA Indent" until the client renamed it (UAT WhatsApp 17.12.2026: "WLA Indent ka name badal kar
// Axis Indent hoga"). Internal keys stay: collection wla_indents, API /wla-indents, Operations matrix module 'WLA Indent',
// access key ops.wla-indent. Client spec "Final Draft for Web CRM – 14.11.2026", Operations: cash indent requests per ATM
// and Indent Date, with the 100 / 200 / 500 note counts. Lifecycle (Save → View → Submit):
//   Draft ──submit──▶ Raised ──approve──▶ Approved ──issue──▶ Issued ──withdraw──▶ Withdrawn
//             ▲          └──reject──▶ Rejected ──edit──┘ (back to Draft)
// Every change is kept in the row history (who / when / what) and audited.
import mongoose, { Schema } from 'mongoose'
import { HistSchema, type Hist } from '../opsintel/shared.js'

export const INDENT_STATUSES = ['Draft', 'Raised', 'Approved', 'Issued', 'Withdrawn', 'Rejected'] as const
export type IndentStatus = (typeof INDENT_STATUSES)[number]
/** Default WLA operator (HPY = Hitachi Payment Services, the WLA of the network: complaints project HPY-WLA). Free text. */
export const DEFAULT_WLA = 'HPY'
/** Note denominations counted on an indent (₹). */
export const DENOMS = [100, 200, 500] as const
export type Denominations = { d100: number; d200: number; d500: number }

export type WlaIndentDoc = {
  indentId: string
  indentDate: string // YYYY-MM-DD
  atmId: string
  siteId: string
  frId: string
  franchiseeName: string
  /** FR mobile (franchise contact mobile) — snapshot taken when the ATM is set (17.12.2026 list column "Mobile"). */
  frMobile?: string
  /** Bank branch / SOL ID of the site's Axis Indent account mapping (17.12.2026 list columns "Branch", "Sol ID"). */
  branch?: string
  solId?: string
  siteType: string
  wla: string
  indentAmountPaise: number
  /** "Revised Requested Amount" (17.12.2026): a revised ask after the indent was raised; issue is capped by it when set. */
  revisedRequestedAmountPaise?: number
  denominations: Denominations
  requestedBy: string
  status: IndentStatus
  /** Shown as "Revised Issued Amount" (17.12.2026). */
  issuedAmountPaise?: number
  issuedDate?: string
  withdrawnAmountPaise?: number
  withdrawnDate?: string
  referenceNo: string
  remarks: string
  documentFileIds: string[]
  reviewedByName?: string
  reviewedAt?: Date
  reviewNote?: string
  submittedBy?: string
  approvedBy?: string
  approvedByName?: string
  approvedAt?: Date
  rejectReason?: string
  createdBy: string
  createdByName: string
  updatedByName?: string
  history: Hist[]
  createdAt?: Date
  updatedAt?: Date
}

const WlaIndentSchema = new Schema<WlaIndentDoc>(
  {
    indentId: { type: String, required: true, unique: true },
    indentDate: { type: String, required: true, index: true },
    atmId: { type: String, required: true, index: true },
    siteId: String,
    frId: { type: String, index: true },
    franchiseeName: String,
    frMobile: String,
    branch: String,
    solId: String,
    siteType: String,
    wla: { type: String, default: DEFAULT_WLA, index: true },
    indentAmountPaise: { type: Number, required: true },
    revisedRequestedAmountPaise: Number,
    denominations: { _id: false, d100: { type: Number, default: 0 }, d200: { type: Number, default: 0 }, d500: { type: Number, default: 0 } },
    requestedBy: { type: String, default: '' },
    status: { type: String, enum: INDENT_STATUSES, default: 'Draft', index: true },
    issuedAmountPaise: Number,
    issuedDate: String,
    withdrawnAmountPaise: Number,
    withdrawnDate: String,
    referenceNo: { type: String, default: '' },
    remarks: { type: String, default: '' },
    documentFileIds: { type: [String], default: [] },
    reviewedByName: String,
    reviewedAt: Date,
    reviewNote: String,
    submittedBy: String,
    approvedBy: String,
    approvedByName: String,
    approvedAt: Date,
    rejectReason: String,
    createdBy: String,
    createdByName: String,
    updatedByName: String,
    history: [HistSchema],
  },
  { versionKey: false, timestamps: true },
)
WlaIndentSchema.index({ atmId: 1, indentDate: 1 })
export const WlaIndent = mongoose.model<WlaIndentDoc>('WlaIndent', WlaIndentSchema, 'wla_indents')
