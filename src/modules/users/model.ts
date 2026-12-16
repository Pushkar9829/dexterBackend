import mongoose, { Schema } from 'mongoose'
import { ROLES, type Role } from '../../config/constants.js'

export const USER_STATUSES = ['Active', 'Locked', 'Blocked', 'Disabled'] as const
export type UserStatus = (typeof USER_STATUSES)[number]
export const MFA_METHODS = ['Email OTP', 'SMS OTP'] as const
export type MfaMethod = (typeof MFA_METHODS)[number]

export type UserDoc = {
  userId: string
  name: string
  email: string
  mobile: string
  role: Role
  status: UserStatus
  passwordHash: string
  passwordHistory: string[]
  passwordChangedAt: Date
  mustChangePassword: boolean
  failedAttempts: number
  lockedAt?: Date
  lockReason?: string
  /** Consecutive lockouts (exponential back-off); reset on a successful sign-in / password reset / admin unlock. */
  lockCount?: number
  mfaMethod: MfaMethod
  mfaEnrolled: boolean
  /** Set by an admin MFA reset; cleared when the user completes the next OTP verification (re-enrolment). */
  mfaResetAt?: Date
  mfaResetBy?: string
  /** Administrative block (distinct from Locked = failed attempts, and Disabled = account switched off). */
  blockedAt?: Date
  blockedBy?: string
  blockReason?: string
  otpRestrictedUntil?: Date
  lastLoginAt?: Date
  employeeId?: string
  /** Franchise scope for Franchisee users (Franchise data scope). */
  franchiseId?: string
  /** Set on boot when more than one Super Admin exists: this one is a duplicate awaiting resolution (access/superAdmin.ts). */
  superAdminConflict?: boolean
  superAdminConflictAt?: Date
  createdBy?: string
  createdAt: Date
  updatedAt: Date
}

const UserSchema = new Schema<UserDoc>(
  {
    userId: { type: String, required: true, unique: true },
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    mobile: { type: String, required: true, unique: true, trim: true },
    role: { type: String, enum: ROLES, required: true, index: true },
    status: { type: String, enum: USER_STATUSES, default: 'Active', index: true },
    passwordHash: { type: String, required: true, select: false },
    passwordHistory: { type: [String], default: [], select: false },
    passwordChangedAt: { type: Date, default: () => new Date() },
    mustChangePassword: { type: Boolean, default: false },
    failedAttempts: { type: Number, default: 0 },
    lockedAt: Date,
    lockReason: String,
    lockCount: { type: Number, default: 0 },
    mfaMethod: { type: String, enum: MFA_METHODS, default: 'Email OTP' },
    mfaEnrolled: { type: Boolean, default: true },
    mfaResetAt: Date,
    mfaResetBy: String,
    blockedAt: Date,
    blockedBy: String,
    blockReason: String,
    otpRestrictedUntil: Date,
    lastLoginAt: Date,
    employeeId: { type: String, index: true, sparse: true },
    franchiseId: { type: String, index: true, sparse: true },
    superAdminConflict: Boolean,
    superAdminConflictAt: Date,
    createdBy: String,
  },
  {
    versionKey: false,
    timestamps: true,
    toJSON: {
      transform: (_doc, ret: any) => {
        delete ret.passwordHash
        delete ret.passwordHistory
        delete ret._id
        return ret
      },
    },
  },
)

export const User = mongoose.model<UserDoc>('User', UserSchema)

/** Public projection of a user (never includes password material). */
export function publicUser(u: Partial<UserDoc>) {
  const { passwordHash: _h, passwordHistory: _p, ...rest } = u as any
  delete rest._id
  return rest as Omit<UserDoc, 'passwordHash' | 'passwordHistory'>
}
