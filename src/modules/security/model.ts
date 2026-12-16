import mongoose, { Schema } from 'mongoose'
import { ROLES } from '../../config/constants.js'

// ── Central security policy (frontend data/security.ts DEFAULT_POLICY, Security Framework §20/§24) ──
export const SECOND_SYSTEM = ['Replace Previous', 'Approved Session Transfer', 'Block'] as const
export type SecondSystem = (typeof SECOND_SYSTEM)[number]
export type SecuritySettings = {
  _id: string
  minPasswordLength: number
  requireUpper: boolean
  requireLower: boolean
  requireNumber: boolean
  requireSpecial: boolean
  passwordExpiryDays: number
  passwordHistory: number
  maxFailedAttempts: number
  lockoutMinutes: number
  captchaAfterAttempts: number
  otpValidityMinutes: number
  otpResendLimit: number
  otpVerifyAttempts: number
  otpRestrictMinutes: number
  smsOtpEnabled: boolean
  emailOtpEnabled: boolean
  totpEnabled: boolean
  passkeyEnabled: boolean
  mfaRequired: Record<string, boolean>
  /** Per role: may sign in with a one-time code only (no password). Default: Franchisee only. */
  allowOtpOnlyLogin: Record<string, boolean>
  sessionIdleMinutes: number
  accessTokenMinutes: number
  refreshTokenDays: number
  secondSystem: SecondSystem
  deviceBinding: boolean
  deviceChangeNeedsApproval: boolean
  blockRootedDevices: boolean
  ipRiskMonitoring: boolean
  newDeviceVerification: boolean
  watermarkEnabled: boolean
  auditRetentionDays: number
  backupFrequency: 'Hourly' | 'Every 6 hours' | 'Daily' | 'Weekly'
  rpoHours: number
  rtoHours: number
  alertRecipients: string[]
  updatedAt: Date
  updatedBy: string
}

/** Values copied from frontend DEFAULT_POLICY. `secondSystem` is set to "Replace Previous" per the Phase 1 brief
 *  (new login revokes the old session); the frontend default "Block" is still an open client decision (§24). */
export const DEFAULT_SECURITY_SETTINGS: Omit<SecuritySettings, '_id' | 'updatedAt'> = {
  minPasswordLength: 10,
  requireUpper: true,
  requireLower: true,
  requireNumber: true,
  requireSpecial: true,
  passwordExpiryDays: 90,
  passwordHistory: 5,
  maxFailedAttempts: 5,
  /** Temporary lockout (minutes) after maxFailedAttempts; doubles with each consecutive lockout (max 24 h). 0 = until an Admin unlocks. */
  lockoutMinutes: 30,
  captchaAfterAttempts: 3,
  otpValidityMinutes: 5,
  otpResendLimit: 3,
  otpVerifyAttempts: 5,
  otpRestrictMinutes: 15,
  smsOtpEnabled: false,
  emailOtpEnabled: true,
  totpEnabled: true,
  passkeyEnabled: false,
  mfaRequired: Object.fromEntries(ROLES.map((r) => [r, true])),
  allowOtpOnlyLogin: Object.fromEntries(ROLES.map((r) => [r, r === 'Franchisee'])),
  sessionIdleMinutes: 15,
  accessTokenMinutes: 15,
  refreshTokenDays: 7,
  secondSystem: 'Replace Previous',
  deviceBinding: true,
  deviceChangeNeedsApproval: true,
  blockRootedDevices: true,
  ipRiskMonitoring: true,
  newDeviceVerification: true,
  watermarkEnabled: true,
  auditRetentionDays: 2555,
  backupFrequency: 'Daily',
  rpoHours: 24,
  rtoHours: 4,
  alertRecipients: ['security@dexterindia.com', 'parasdubey@gmail.com'],
  updatedBy: 'System default',
}

const SettingsSchema = new Schema<SecuritySettings>(
  {
    _id: { type: String, default: 'default' },
    minPasswordLength: Number,
    requireUpper: Boolean,
    requireLower: Boolean,
    requireNumber: Boolean,
    requireSpecial: Boolean,
    passwordExpiryDays: Number,
    passwordHistory: Number,
    maxFailedAttempts: Number,
    lockoutMinutes: Number,
    captchaAfterAttempts: Number,
    otpValidityMinutes: Number,
    otpResendLimit: Number,
    otpVerifyAttempts: Number,
    otpRestrictMinutes: Number,
    smsOtpEnabled: Boolean,
    emailOtpEnabled: Boolean,
    totpEnabled: Boolean,
    passkeyEnabled: Boolean,
    mfaRequired: { type: Schema.Types.Mixed, default: {} },
    allowOtpOnlyLogin: { type: Schema.Types.Mixed },
    sessionIdleMinutes: Number,
    accessTokenMinutes: Number,
    refreshTokenDays: Number,
    secondSystem: { type: String, enum: SECOND_SYSTEM },
    deviceBinding: Boolean,
    deviceChangeNeedsApproval: Boolean,
    blockRootedDevices: Boolean,
    ipRiskMonitoring: Boolean,
    newDeviceVerification: Boolean,
    watermarkEnabled: Boolean,
    auditRetentionDays: Number,
    backupFrequency: { type: String, enum: ['Hourly', 'Every 6 hours', 'Daily', 'Weekly'] },
    rpoHours: Number,
    rtoHours: Number,
    alertRecipients: [String],
    updatedAt: { type: Date, default: () => new Date() },
    updatedBy: String,
  },
  { versionKey: false, minimize: false },
)
export const SecuritySettingsModel = mongoose.model<SecuritySettings>('SecuritySettings', SettingsSchema, 'security_settings')

// ── Devices (§8) ──
export const DEVICE_STATUSES = ['Registered', 'Pending Approval', 'Deactivated', 'Rejected'] as const
export type DeviceStatus = (typeof DEVICE_STATUSES)[number]
export type DeviceDoc = {
  deviceId: string
  userId: string
  deviceIdentifier: string
  platform: string
  model: string
  imei?: string
  attestation: 'Passed' | 'Failed' | 'Not supported'
  rooted: boolean
  status: DeviceStatus
  registeredAt: Date
  approvedBy?: string
  decidedAt?: Date
  decisionNote?: string
  lastSeenAt: Date
}
const DeviceSchema = new Schema<DeviceDoc>(
  {
    deviceId: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    deviceIdentifier: { type: String, required: true },
    platform: { type: String, default: 'Windows' },
    model: { type: String, default: 'Web browser' },
    imei: String,
    attestation: { type: String, enum: ['Passed', 'Failed', 'Not supported'], default: 'Not supported' },
    rooted: { type: Boolean, default: false },
    status: { type: String, enum: DEVICE_STATUSES, required: true, index: true },
    registeredAt: { type: Date, default: () => new Date() },
    approvedBy: String,
    decidedAt: Date,
    decisionNote: String,
    lastSeenAt: { type: Date, default: () => new Date() },
  },
  { versionKey: false, timestamps: true },
)
DeviceSchema.index({ userId: 1, deviceIdentifier: 1 })
export const Device = mongoose.model<DeviceDoc>('Device', DeviceSchema)

// ── Login history (§7) ──
export type LoginEventDoc = {
  userId: string
  name: string
  at: Date
  ip?: string
  location?: string
  device?: string
  sessionId?: string
  status: 'Success' | 'Failed' | 'Blocked' | 'MFA Failed' | 'Locked'
  reason?: string
  logoutAt?: Date
}
const LoginEventSchema = new Schema<LoginEventDoc>(
  {
    userId: { type: String, index: true },
    name: String,
    at: { type: Date, default: () => new Date(), index: true },
    ip: String,
    location: String,
    device: String,
    sessionId: String,
    status: { type: String, enum: ['Success', 'Failed', 'Blocked', 'MFA Failed', 'Locked'], required: true },
    reason: String,
    logoutAt: Date,
  },
  { versionKey: false },
)
export const LoginEvent = mongoose.model<LoginEventDoc>('LoginEvent', LoginEventSchema)

// ── Security alerts (§13) ──
export const ALERT_KINDS = ['New device', 'Unusual IP', 'Unusual location', 'Repeated failed logins', 'Multiple unauthorized attempts', 'Suspicious session', 'Unauthorized device change', 'Attempt limit exceeded', 'Second-system login', 'Contact change', 'Payout account change', 'Privilege conflict'] as const
export type SecurityAlertDoc = {
  alertId: string
  at: Date
  kind: (typeof ALERT_KINDS)[number]
  userId: string
  name: string
  detail: string
  severity: 'High' | 'Medium' | 'Low'
  status: 'Open' | 'Acknowledged' | 'Resolved'
  notified: string[]
  handledBy?: string
  handledAt?: Date
}
const AlertSchema = new Schema<SecurityAlertDoc>(
  {
    alertId: { type: String, required: true, unique: true },
    at: { type: Date, default: () => new Date(), index: true },
    kind: { type: String, enum: ALERT_KINDS, required: true },
    userId: { type: String, index: true },
    name: String,
    detail: String,
    severity: { type: String, enum: ['High', 'Medium', 'Low'], default: 'Medium' },
    status: { type: String, enum: ['Open', 'Acknowledged', 'Resolved'], default: 'Open', index: true },
    notified: [String],
    handledBy: String,
    handledAt: Date,
  },
  { versionKey: false },
)
export const SecurityAlert = mongoose.model<SecurityAlertDoc>('SecurityAlert', AlertSchema)
