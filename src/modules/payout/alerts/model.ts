import mongoose, { Schema } from 'mongoose'

/**
 * Review decisions on the payout analytics alerts (Payout overview › Rule-based insights › Alerts, spec §11.4).
 * The alerts themselves are computed by fixed rules in the browser; only the human decision is stored here, keyed by
 * the alert id (`type|month|ref`). A review records a decision only — it never changes a payout, account or rule.
 */
export const ALERT_REVIEW_STATUSES = ['Acknowledged', 'Dismissed'] as const
export type AlertReviewStatus = (typeof ALERT_REVIEW_STATUSES)[number]

export type PayoutAlertReviewDoc = {
  alertId: string
  status: AlertReviewStatus
  type: string
  month: string
  ref: string
  note?: string
  reviewer: { userId: string; name: string }
  at: Date
}

const PayoutAlertReviewSchema = new Schema<PayoutAlertReviewDoc>(
  {
    alertId: { type: String, required: true, unique: true },
    status: { type: String, enum: ALERT_REVIEW_STATUSES, required: true },
    type: { type: String, default: '' },
    month: { type: String, default: '' },
    ref: { type: String, default: '' },
    note: String,
    reviewer: { type: new Schema({ userId: String, name: String }, { _id: false }), required: true },
    at: { type: Date, required: true },
  },
  { versionKey: false },
)

export const PayoutAlertReview = mongoose.model<PayoutAlertReviewDoc>('PayoutAlertReview', PayoutAlertReviewSchema, 'payout_alert_reviews')
