// Company settings: one document (_id 'company') with the company's own particulars, used wherever the apps used to
// hard-code them — the GST invoice bill-to block and SAC/HSN, the e-invoice buyer GSTIN, payout debit accounts, the
// bank-name list and the financial-year options.
import mongoose, { Schema } from 'mongoose'
import { DEXTER_GSTIN } from '../finance/shared.js'

export const ACCOUNT_PURPOSES = ['Payout source', 'Operations', 'Collections', 'Settlement', 'Other'] as const
export type CompanyBankAccount = { bank: string; accountName: string; accountNo: string; ifsc: string; purpose: (typeof ACCOUNT_PURPOSES)[number] }

export type CompanySettings = {
  _id: string
  legalName: string
  address: string
  gstin: string
  pan: string
  state: string
  stateCode: string
  email: string
  phone: string
  /** SAC / HSN printed on invoices for ATM operating services; `hsnConfirmed` stays false until finance confirms it. */
  sacCode: string
  hsnConfirmed: boolean
  bankAccounts: CompanyBankAccount[]
  banks: string[]
  fyOptions: string[]
  updatedAt: Date
  updatedBy?: string
  updatedByName?: string
}

/**
 * Defaults = the values the apps hard-coded before this document existed: v1 payout COMPANY_ACCOUNTS / BANKS /
 * FY_OPTIONS (frontend/src/pages/payout/monthly/lib.ts, frontend/src/data/payout.ts), SAC 99940 from the invoice
 * template and the company GSTIN (DEXTER_GSTIN) used as the e-invoice buyer. Address / contact were never on record.
 */
export const DEFAULT_COMPANY_SETTINGS: Omit<CompanySettings, '_id' | 'updatedAt'> = {
  legalName: 'Dexter India Pvt Ltd',
  address: '',
  gstin: DEXTER_GSTIN,
  pan: /^\d{2}([A-Z]{5}\d{4}[A-Z])/.exec(DEXTER_GSTIN)?.[1] ?? '',
  state: 'Uttar Pradesh',
  stateCode: DEXTER_GSTIN.slice(0, 2),
  email: '',
  phone: '',
  sacCode: '99940',
  hsnConfirmed: false,
  bankAccounts: [
    { bank: '', accountName: 'Dexter Ops Account', accountNo: '1234567890', ifsc: '', purpose: 'Operations' },
    { bank: '', accountName: 'Dexter Payout Account', accountNo: '5012004471', ifsc: '', purpose: 'Payout source' },
  ],
  banks: ['HDFC Bank', 'ICICI Bank', 'Axis Bank', 'State Bank of India', 'Kotak Mahindra Bank', 'Bank of Baroda', 'Punjab National Bank', 'Yes Bank'],
  fyOptions: ['2025-26', '2026-27', '2027-28'],
}

const schema = new Schema<CompanySettings>(
  {
    _id: { type: String },
    legalName: String,
    address: String,
    gstin: String,
    pan: String,
    state: String,
    stateCode: String,
    email: String,
    phone: String,
    sacCode: String,
    hsnConfirmed: Boolean,
    bankAccounts: [{ _id: false, bank: String, accountName: String, accountNo: String, ifsc: String, purpose: { type: String, enum: ACCOUNT_PURPOSES } }],
    banks: [String],
    fyOptions: [String],
    updatedAt: { type: Date, default: () => new Date() },
    updatedBy: String,
    updatedByName: String,
  },
  { versionKey: false, minimize: false },
)

export const CompanySettingsModel = (mongoose.models.CompanySettings as mongoose.Model<CompanySettings>) ?? mongoose.model<CompanySettings>('CompanySettings', schema, 'company_settings')
