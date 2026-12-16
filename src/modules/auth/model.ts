import mongoose, { Schema } from 'mongoose'
import type { Role } from '../../config/constants.js'

// ── Sessions (single active session, idle timeout, rotating refresh token) ──
export const REVOKE_REASONS = ['LOGOUT', 'LOGGED_IN_ELSEWHERE', 'IDLE_TIMEOUT', 'ADMIN_TERMINATED', 'REFRESH_REUSE', 'PASSWORD_CHANGED', 'USER_DISABLED', 'USER_BLOCKED', 'MFA_RESET', 'EXPIRED'] as const
export type RevokeReason = (typeof REVOKE_REASONS)[number]
export type SessionDoc = {
  sessionId: string
  userId: string
  name: string
  role: Role
  deviceIdentifier: string
  device: string
  ip?: string
  userAgent?: string
  location?: string
  mfaMethod?: string
  startedAt: Date
  lastSeenAt: Date
  refreshHash: string
  prevRefreshHash?: string
  refreshExpiresAt: Date
  status: 'Active' | 'Revoked'
  revokedAt?: Date
  revokedReason?: RevokeReason
}
const SessionSchema = new Schema<SessionDoc>(
  {
    sessionId: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    name: String,
    role: String,
    deviceIdentifier: String,
    device: String,
    ip: String,
    userAgent: String,
    location: String,
    mfaMethod: String,
    startedAt: { type: Date, default: () => new Date() },
    lastSeenAt: { type: Date, default: () => new Date() },
    refreshHash: { type: String, required: true, select: false },
    prevRefreshHash: { type: String, select: false },
    refreshExpiresAt: Date,
    status: { type: String, enum: ['Active', 'Revoked'], default: 'Active', index: true },
    revokedAt: Date,
    revokedReason: { type: String, enum: REVOKE_REASONS },
  },
  { versionKey: false },
)
export const Session = mongoose.model<SessionDoc>('Session', SessionSchema)

// ── Pending login (between password and session) ──
export type LoginChallengeDoc = {
  challengeId: string
  userId: string
  deviceIdentifier: string
  device: string
  platform: string
  ip?: string
  userAgent?: string
  location?: string
  mfaDone: boolean
  mfaMethod?: string
  deviceDone: boolean
  deviceVerified: boolean
  sessionDone: boolean
  pwChanged: boolean
  flags: string[]
  expiresAt: Date
}
const ChallengeSchema = new Schema<LoginChallengeDoc>(
  {
    challengeId: { type: String, required: true, unique: true },
    userId: { type: String, required: true },
    deviceIdentifier: String,
    device: String,
    platform: String,
    ip: String,
    userAgent: String,
    location: String,
    mfaDone: { type: Boolean, default: false },
    mfaMethod: String,
    deviceDone: { type: Boolean, default: false },
    deviceVerified: { type: Boolean, default: false },
    sessionDone: { type: Boolean, default: false },
    pwChanged: { type: Boolean, default: false },
    flags: { type: [String], default: [] },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
)
ChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })
export const LoginChallenge = mongoose.model<LoginChallengeDoc>('LoginChallenge', ChallengeSchema)

// ── OTP challenges ──
export const OTP_PURPOSES = ['mfa', 'device', 'reset', 'login', 'transfer'] as const
export type OtpPurpose = (typeof OTP_PURPOSES)[number]
export type OtpDoc = {
  userId: string
  purpose: OtpPurpose
  codeHash: string
  channel: 'Email' | 'SMS'
  issuedAt: Date
  expiresAt: Date
  chainStartedAt: Date
  sends: number
  attempts: number
  used: boolean
}
const OtpSchema = new Schema<OtpDoc>(
  {
    userId: { type: String, required: true },
    purpose: { type: String, enum: OTP_PURPOSES, required: true },
    codeHash: { type: String, required: true },
    channel: { type: String, enum: ['Email', 'SMS'], default: 'Email' },
    issuedAt: Date,
    expiresAt: Date,
    chainStartedAt: Date,
    sends: { type: Number, default: 1 },
    attempts: { type: Number, default: 0 },
    used: { type: Boolean, default: false },
  },
  { versionKey: false },
)
OtpSchema.index({ userId: 1, purpose: 1 }, { unique: true })
export const Otp = mongoose.model<OtpDoc>('Otp', OtpSchema)

// ── CAPTCHA (after N failed attempts) ──
export type CaptchaDoc = { captchaId: string; answerHash: string; expiresAt: Date; used: boolean }
const CaptchaSchema = new Schema<CaptchaDoc>(
  { captchaId: { type: String, unique: true }, answerHash: String, expiresAt: Date, used: { type: Boolean, default: false } },
  { versionKey: false },
)
CaptchaSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })
export const Captcha = mongoose.model<CaptchaDoc>('Captcha', CaptchaSchema)
