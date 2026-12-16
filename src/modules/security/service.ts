import { SECURITY_ADMIN_ROLES } from '../../config/constants.js'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { providers } from '../../providers/index.js'
import { audit, securityEvent } from '../audit/service.js'
import { Session } from '../auth/model.js'
import { User } from '../users/model.js'
import {
  DEFAULT_SECURITY_SETTINGS, Device, LoginEvent, SecurityAlert, SecuritySettingsModel,
  type LoginEventDoc, type SecurityAlertDoc, type SecuritySettings,
} from './model.js'

let cached: { value: SecuritySettings; at: number } | null = null

export async function getSettings(): Promise<SecuritySettings> {
  if (cached && Date.now() - cached.at < 5_000) return cached.value
  let doc = await SecuritySettingsModel.findById('default').lean()
  if (!doc) {
    await SecuritySettingsModel.updateOne({ _id: 'default' }, { $setOnInsert: { ...DEFAULT_SECURITY_SETTINGS, updatedAt: new Date() } }, { upsert: true })
    doc = await SecuritySettingsModel.findById('default').lean()
  }
  // settings added after the document was first written fall back to their defaults
  const value = { ...DEFAULT_SECURITY_SETTINGS, ...Object.fromEntries(Object.entries(doc!).filter(([, v]) => v !== undefined && v !== null)) } as SecuritySettings
  cached = { value, at: Date.now() }
  return value
}
export const invalidateSettingsCache = () => {
  cached = null
}

export async function updateSettings(patch: Partial<SecuritySettings>) {
  return withTransaction(async () => {
    const before = await getSettings()
    const after = await SecuritySettingsModel.findOneAndUpdate({ _id: 'default' }, { ...patch, updatedAt: new Date(), updatedBy: currentActor().name }, { new: true, upsert: true, ...sess() }).lean()
    await audit({ category: 'security', entity: 'SecuritySettings', ref: 'default', action: 'Security policy changed', before, after })
    invalidateSettingsCache()
    return after!
  })
}

/** Password rules — same list as frontend passwordRules(policy). */
export function passwordRuleFailures(pw: string, p: SecuritySettings): string[] {
  const rules: [string, boolean][] = [
    [`${p.minPasswordLength}+ characters`, pw.length >= p.minPasswordLength],
    ...(p.requireUpper ? [['Uppercase letter', /[A-Z]/.test(pw)] as [string, boolean]] : []),
    ...(p.requireLower ? [['Lowercase letter', /[a-z]/.test(pw)] as [string, boolean]] : []),
    ...(p.requireNumber ? [['Number', /\d/.test(pw)] as [string, boolean]] : []),
    ...(p.requireSpecial ? [['Special character', /[^A-Za-z0-9]/.test(pw)] as [string, boolean]] : []),
    ['Not a common / guessable password', !/^(password|admin|dexter|qwerty|123456|welcome)/i.test(pw)],
  ]
  return rules.filter(([, ok]) => !ok).map(([label]) => label)
}

export async function raiseAlert(a: Pick<SecurityAlertDoc, 'kind' | 'userId' | 'name' | 'detail' | 'severity'>) {
  try {
    const p = await getSettings()
    const alert = await SecurityAlert.create({ alertId: await nextId('ALT', 4, 300), at: new Date(), status: 'Open', notified: [...p.alertRecipients, a.name], ...a })
    if (p.alertRecipients.length) {
      await providers.email.send({ to: p.alertRecipients, subject: `[Security alert] ${a.kind} – ${a.name}`, text: `${a.detail}\nSeverity: ${a.severity}\nAlert: ${alert.alertId}` })
    }
    return alert
  } catch (err) {
    logger.error({ err }, 'failed to raise security alert')
    return null
  }
}

export async function recordLogin(e: Omit<LoginEventDoc, 'at'>) {
  try {
    await LoginEvent.create({ at: new Date(), ...e })
  } catch (err) {
    logger.error({ err }, 'failed to record login event')
  }
}

// ── Admin operations ──
export async function unlockUser(userId: string, reason?: string) {
  return withTransaction(async () => {
    const before = await User.findOne({ userId }, null, sess()).lean()
    if (!before) throw notFound('User')
    if (before.status !== 'Locked' && before.failedAttempts === 0 && !before.otpRestrictedUntil) throw conflict('User is not locked', 'NOT_LOCKED')
    const after = await User.findOneAndUpdate(
      { userId },
      { $set: { status: before.status === 'Locked' ? 'Active' : before.status, failedAttempts: 0, lockCount: 0 }, $unset: { lockedAt: 1, lockReason: 1, otpRestrictedUntil: 1 } },
      { new: true, ...sess() },
    ).lean()
    await audit({ category: 'security', entity: 'User', ref: userId, action: 'Account unlocked', detail: reason, before: { status: before.status, failedAttempts: before.failedAttempts }, after: { status: after!.status, failedAttempts: 0 } })
    return after
  })
}

export async function decideDevice(deviceId: string, decision: 'approve' | 'reject' | 'deactivate', note?: string) {
  return withTransaction(async () => {
    const dev = await Device.findOne({ deviceId }, null, sess())
    if (!dev) throw notFound('Device')
    const actor = currentActor()
    if (dev.userId === actor.userId) throw forbidden('You cannot approve or reject your own device', 'MAKER_CHECKER')
    if (decision !== 'approve') {
      const owner = await User.findOne({ userId: dev.userId }, { role: 1, superAdminConflict: 1 }, sess()).lean()
      if (owner?.role === 'Super Admin' && !owner.superAdminConflict) throw forbidden('A device of the Super Admin cannot be rejected or deactivated. Transfer the Super Admin role first.', 'SUPER_ADMIN_PROTECTED')
    }
    const before = dev.toObject()
    if (decision === 'approve') {
      if (dev.status !== 'Pending Approval') throw conflict(`Device is ${dev.status}`, 'INVALID_STATE')
      dev.status = 'Registered'
      dev.approvedBy = actor.name
    } else if (decision === 'reject') {
      if (dev.status !== 'Pending Approval') throw conflict(`Device is ${dev.status}`, 'INVALID_STATE')
      dev.status = 'Rejected'
    } else {
      if (dev.status === 'Deactivated') throw conflict('Device already deactivated', 'INVALID_STATE')
      dev.status = 'Deactivated'
      // end sessions running on that device
      await Session.updateMany({ userId: dev.userId, deviceIdentifier: dev.deviceIdentifier, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'ADMIN_TERMINATED' }, sess())
    }
    dev.decidedAt = new Date()
    dev.decisionNote = note
    await dev.save(sess())
    await audit({ category: 'security', entity: 'Device', ref: deviceId, action: `Device ${decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'deactivated'}`, detail: note, before, after: dev.toObject() })
    return dev.toObject()
  })
}

export async function terminateSession(sessionId: string, reason = 'ADMIN_TERMINATED' as const) {
  return withTransaction(async () => {
    const s = await Session.findOne({ sessionId }, null, sess())
    if (!s) throw notFound('Session')
    if (s.status !== 'Active') throw conflict('Session already ended', 'INVALID_STATE')
    s.status = 'Revoked'
    s.revokedAt = new Date()
    s.revokedReason = reason
    await s.save(sess())
    await LoginEvent.updateOne({ sessionId, logoutAt: { $exists: false } }, { logoutAt: new Date() }, sess())
    await audit({ category: 'security', entity: 'Session', ref: sessionId, action: 'Session terminated by admin', detail: `${s.name} · ${s.device}` })
    return s.toObject()
  })
}

export async function updateAlert(alertId: string, status: 'Acknowledged' | 'Resolved') {
  return withTransaction(async () => {
    const a = await SecurityAlert.findOne({ alertId }, null, sess())
    if (!a) throw notFound('Alert')
    if (a.status === 'Resolved') throw badRequest('Alert already resolved')
    const before = a.status
    a.status = status
    a.handledBy = currentActor().name
    a.handledAt = new Date()
    await a.save(sess())
    await audit({ category: 'security', entity: 'SecurityAlert', ref: alertId, action: `Alert ${status.toLowerCase()}`, before: { status: before }, after: { status } })
    return a.toObject()
  })
}

export const isSecurityAdmin = (role: string) => (SECURITY_ADMIN_ROLES as string[]).includes(role)
export { securityEvent }
