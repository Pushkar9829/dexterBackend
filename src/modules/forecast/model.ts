// Forecasting (Operations §: BM / FFM site cash forecast with required revised indent, and the ALF forecast)
// — frontend pages/payout/business/BmCashForecast.tsx and AlfForecast.tsx.
import mongoose, { Schema } from 'mongoose'

export const FORECAST_STATUSES = ['Draft', 'Submitted', 'Approved', 'Rejected'] as const
export type ForecastStatus = (typeof FORECAST_STATUSES)[number]
/** BM = Business Model, FFM = Full Funding, SF = Self Funding (§1 p1: cash forecast for all three funding models). */
export const FORECAST_KINDS = ['BM', 'FFM', 'SF'] as const
export type ForecastKind = (typeof FORECAST_KINDS)[number]
export const CRA_OPTIONS = ['CMS', 'SIS', 'Writer', 'Brinks', 'Other'] as const

type Maker = { maker: string; makerName: string; checker?: string; checkerName?: string; checkedAt?: Date; log: { at: Date; by: string; text: string }[] }
const MakerDef = { maker: String, makerName: String, checker: String, checkerName: String, checkedAt: Date, log: [{ _id: false, at: Date, by: String, text: String }] }

export type CashForecastDoc = Maker & {
  forecastId: string
  kind: ForecastKind
  date: string
  atmId: string
  siteId: string
  frId: string
  state: string
  city: string
  bank: string
  nodalBranch: string
  craFeasibility: string
  morningBalancePaise: number
  dispensedPaise: number
  todaysIndentPaise: number
  requiredIndentPaise: number
  reason: string
  status: ForecastStatus
}
const CashForecastSchema = new Schema<CashForecastDoc>(
  {
    forecastId: { type: String, required: true, unique: true }, kind: { type: String, enum: FORECAST_KINDS, required: true }, date: { type: String, index: true },
    atmId: { type: String, index: true }, siteId: String, frId: { type: String, index: true }, state: String, city: String, bank: String, nodalBranch: String, craFeasibility: String,
    morningBalancePaise: Number, dispensedPaise: Number, todaysIndentPaise: Number, requiredIndentPaise: Number, reason: { type: String, default: '' },
    status: { type: String, enum: FORECAST_STATUSES, default: 'Draft', index: true }, ...MakerDef,
  },
  { versionKey: false, timestamps: true },
)
CashForecastSchema.index({ kind: 1, date: 1, atmId: 1 }, { unique: true })
export const CashForecast = mongoose.model<CashForecastDoc>('CashForecast', CashForecastSchema, 'cash_forecasts')

/**
 * ALF forecast types. Client UAT 16.12.2026 ("ALF Forecast", merged SF cash forecast + ALF register tile): ALF Type is
 * Monthly / Weekend. "Weekly" stays accepted for records and uploads made before the rename (shown as is).
 */
export const ALF_FC_TYPES = ['Monthly', 'Weekend', 'Weekly'] as const
export const ALF_FC_STATUSES = ['Draft', 'Submitted', 'Approved', 'Rejected', 'Reversed'] as const
export type AlfFcStatus = (typeof ALF_FC_STATUSES)[number]
export const ALF_MAX_DAYS: Record<(typeof ALF_FC_TYPES)[number], number> = { Weekly: 7, Weekend: 7, Monthly: 31 }
/** UAT 16.12.2026: "Requested To" dropdown. */
export const ALF_REQUESTED_TO = ['HPY', 'Bank'] as const
/** Email notification sent on Submit (Pending = queued, Sent / Failed = provider result; "Not sent" = never submitted). */
export const ALF_EMAIL_STATUSES = ['Not sent', 'Pending', 'Sent', 'Failed'] as const
export type AlfEmailStatus = (typeof ALF_EMAIL_STATUSES)[number]
export type AlfForecastDoc = Maker & {
  alfFcId: string
  atmId: string
  siteId: string
  frId: string
  type: (typeof ALF_FC_TYPES)[number]
  start: string
  reversal: string
  amountPaise: number
  purpose: string
  status: AlfFcStatus
  // ── UAT 16.12.2026 (all optional: records made before stay valid and show these blank) ──
  /** FR name / mobile from the Site Master's franchise at save time. */
  frName?: string
  mobile?: string
  /** master 'alfRequestedTo' (admin-editable; ALF_REQUESTED_TO is the seed) */
  requestedTo?: string
  issuedFundPaise?: number
  receivedFundPaise?: number
  emailStatus?: AlfEmailStatus
  emailRef?: string
  emailAt?: Date
  submittedAt?: Date
}
const AlfForecastSchema = new Schema<AlfForecastDoc>(
  {
    alfFcId: { type: String, required: true, unique: true }, atmId: { type: String, index: true }, siteId: String, frId: { type: String, index: true },
    type: { type: String, enum: ALF_FC_TYPES }, start: String, reversal: String, amountPaise: Number, purpose: String,
    status: { type: String, enum: ALF_FC_STATUSES, default: 'Draft', index: true }, ...MakerDef,
    frName: String, mobile: String, requestedTo: String, issuedFundPaise: Number, receivedFundPaise: Number,
    emailStatus: { type: String, enum: ALF_EMAIL_STATUSES }, emailRef: String, emailAt: Date, submittedAt: Date,
  },
  { versionKey: false, timestamps: true },
)
export const AlfForecast = mongoose.model<AlfForecastDoc>('AlfForecast', AlfForecastSchema, 'alf_forecasts')
