import mongoose, { Schema } from 'mongoose'
import { HistSchema, type Hist } from './shared.js'

/** RP (receipt-paper) rolls dispatch register (frontend data/rpRolls.ts). */
export const RP_DELIVERY_STATUSES = ['Delivered', 'In Transit', 'Dispatched', 'Out for Delivery', 'Pending', 'Delayed', 'RTO'] as const
/** client UAT 16.12.2026: machine type on the dispatch (defaults from the Site Master machine). */
export const RP_MACHINE_TYPES = ['NCR', 'CRM', 'Perto'] as const
export type RpMachineType = (typeof RP_MACHINE_TYPES)[number]
/** client UAT 16.12.2026: suggested logistics companies (the form also accepts a new name). */
export const RP_COURIERS = ['DTDC', 'Blue Dart', 'Delhivery', 'India Post', 'Speed Post', 'Professional Couriers', 'Trackon', 'Ekart', 'Ecom Express', 'Tirupati Courier', 'Other'] as const
export type RpRollDoc = {
  rpId: string
  atmId: string
  siteId: string
  frId: string
  franchiseeName: string
  hubLocation: string
  frAddressWithPin: string
  frNumber: string
  state: string
  pinCode: string
  /** Shown as "POD Number" since client UAT 16.12.2026 (stored field kept; the API also returns it as podNumber). */
  despatchChallanNo: string
  /** Logistics company (free text; RP_COURIERS are suggestions). */
  courierName: string
  machineType?: RpMachineType | ''
  docketNo: string
  rolls: number
  dispatchDate: string
  deliveryStatus: (typeof RP_DELIVERY_STATUSES)[number]
  deliveryStatusDate: string
  remarks: string
  documentFileId?: string
  createdBy: string
  /** Who raised it: CRM dispatch entry on the web, or a franchise request from the app (client UAT sheet 14.12.2026). */
  source?: 'CRM' | 'Franchise App'
  /** Franchise request (source 'Franchise App'): date asked, by whom, and the franchise's note. */
  requestedDate?: string
  requestedBy?: string
  requestNote?: string
  /** Soft delete (admin): kept for audit, hidden from lists. */
  deleted?: boolean
  deletedAt?: Date
  deletedBy?: string
  deleteReason?: string
  history: Hist[]
}
const RpSchema = new Schema<RpRollDoc>(
  {
    rpId: { type: String, required: true, unique: true },
    atmId: { type: String, required: true, index: true },
    siteId: String,
    frId: { type: String, index: true },
    franchiseeName: String,
    hubLocation: String,
    frAddressWithPin: String,
    frNumber: String,
    state: String,
    pinCode: String,
    despatchChallanNo: String,
    courierName: String,
    machineType: { type: String, enum: [...RP_MACHINE_TYPES, ''] },
    docketNo: String,
    rolls: { type: Number, min: 1, default: 1 },
    dispatchDate: { type: String, index: true },
    deliveryStatus: { type: String, enum: RP_DELIVERY_STATUSES },
    deliveryStatusDate: String,
    remarks: String,
    documentFileId: String,
    createdBy: String,
    source: { type: String, enum: ['CRM', 'Franchise App'] },
    requestedDate: String,
    requestedBy: String,
    requestNote: String,
    deleted: { type: Boolean, default: false, index: true },
    deletedAt: Date,
    deletedBy: String,
    deleteReason: String,
    history: [HistSchema],
  },
  { versionKey: false, timestamps: true },
)
export const RpRoll = mongoose.model<RpRollDoc>('RpRoll', RpSchema, 'rp_rolls')

/** HAMP report rows (frontend data/hampReport.ts): HAMP counter update follow-up per ATM / CRM. */
export const HAMP_STATUSES = ['Hamp Updated', 'HAMP Not Open', 'FR Wrong Feeding', 'Counter Not Received', 'Discussion Pending at FR End', 'Manually can add by setup', ''] as const
export type HampRowDoc = { hampId: string; type: 'ATM' | 'CRM'; spoc: string; atmId: string; siteId: string; frId: string; franchiseeName: string; cbrDate: string; counterDate: string; status: string; remarks: string; date: string; history: Hist[] }
const HampSchema = new Schema<HampRowDoc>(
  {
    hampId: { type: String, required: true, unique: true },
    type: { type: String, enum: ['ATM', 'CRM'], index: true },
    spoc: String,
    atmId: { type: String, index: true },
    siteId: String,
    frId: { type: String, index: true },
    franchiseeName: String,
    cbrDate: String,
    counterDate: String,
    status: { type: String, index: true },
    remarks: String,
    date: { type: String, index: true },
    history: [HistSchema],
  },
  { versionKey: false, timestamps: true },
)
export const HampRow = mongoose.model<HampRowDoc>('HampRow', HampSchema, 'hamp_rows')
