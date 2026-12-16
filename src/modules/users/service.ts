import { randomInt } from 'node:crypto'
import { allowed } from '../access/enforce.js'
import type { Role } from '../../config/constants.js'
import { nextId } from '../../db/counter.js'
import { afterCommit, sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { providers } from '../../providers/index.js'
import { audit } from '../audit/service.js'
import { Otp, Session } from '../auth/model.js'
import { Employee } from '../employees/model.js'
import { Franchise } from '../franchises/model.js'
import { getSettings, raiseAlert } from '../security/service.js'
import { User, publicUser, type MfaMethod, type UserDoc } from './model.js'
import { hashPassword, preparePassword } from './password.js'
import { actorIsPermissionAdmin, assertNotProtectedSuperAdmin } from '../access/superAdmin.js'

/** Temporary password that satisfies the default policy (upper, lower, digit, special, 12 chars). */
export function temporaryPassword() {
  const pick = (s: string) => s[randomInt(0, s.length)]!
  const U = 'ABCDEFGHJKLMNPQRSTUVWXYZ', L = 'abcdefghijkmnpqrstuvwxyz', D = '23456789', S = '@#$%&*!?'
  const chars = [pick(U), pick(L), pick(D), pick(S), ...Array.from({ length: 8 }, () => pick(U + L + D))]
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1)
    ;[chars[i], chars[j]] = [chars[j]!, chars[i]!]
  }
  return `Tx${chars.join('')}`
}

const PRIVILEGED: Role[] = ['Super Admin', 'Admin']
async function assertCanAssignRole(role: Role) {
  const actor = currentActor()
  // RBAC phase 1: exactly one Super Admin — the role moves only by the OTP-confirmed transfer (/access/super-admin/transfer)
  if (role === 'Super Admin') throw forbidden('There is exactly one Super Admin. Use Identity & Access › Access control › Super Admin › Transfer.', 'SUPER_ADMIN_UNIQUE')
  // phase 4: giving an administrative role = identity.admin-accounts · Edit (legacy: Super Admin / Admin)
  if (PRIVILEGED.includes(role) && !(await allowed(actor, 'identity.admin-accounts', 'Edit'))) throw forbidden('Only Super Admin / Admin can grant administrative roles', 'ROLE_ESCALATION')
}

async function assertFranchise(role: Role, franchiseId?: string) {
  if (role === 'Franchisee' && !franchiseId) throw badRequest('Franchisee users must be linked to a franchise (franchiseId)', undefined, 'FRANCHISE_REQUIRED')
  if (franchiseId && !(await Franchise.exists({ frId: franchiseId }))) throw badRequest(`Franchise ${franchiseId} not found`, undefined, 'FRANCHISE_NOT_FOUND')
}

export type CreateUserInput = { name: string; email: string; mobile: string; role: Role; franchiseId?: string; employeeId?: string; mfaMethod?: MfaMethod; temporaryPassword?: string }

export async function createUser(input: CreateUserInput) {
  await assertCanAssignRole(input.role)
  await assertFranchise(input.role, input.franchiseId)
  const temp = input.temporaryPassword ?? temporaryPassword()
  if (input.temporaryPassword) await preparePassword(temp, {}, await getSettings())
  return withTransaction(async () => {
    if (input.employeeId && !(await Employee.findOne({ employeeId: input.employeeId }, null, sess()))) throw badRequest('Employee not found', undefined, 'EMPLOYEE_NOT_FOUND')
    if (input.employeeId && (await User.findOne({ employeeId: input.employeeId }, { _id: 1 }, sess()).lean())) throw conflict('That employee is already linked to another login', 'EMPLOYEE_LINKED')
    const [u] = await User.create(
      [{ userId: await nextId('USR', 3), name: input.name, email: input.email, mobile: input.mobile, role: input.role, franchiseId: input.franchiseId, employeeId: input.employeeId, mfaMethod: input.mfaMethod ?? 'Email OTP', passwordHash: await hashPassword(temp), mustChangePassword: true, createdBy: currentActor().userId }],
      sess(),
    )
    if (input.employeeId) await Employee.updateOne({ employeeId: input.employeeId }, { userId: u!.userId }, sess())
    await audit({ entity: 'User', ref: u!.userId, action: 'User created', after: publicUser(u!.toObject()) })
    return { user: publicUser(u!.toObject()), temporaryPassword: temp }
  })
}

export type UpdateUserInput = Partial<Pick<UserDoc, 'name' | 'email' | 'mobile' | 'role' | 'franchiseId' | 'mfaMethod' | 'employeeId'>>

/** Fields only a security admin (Super Admin / Admin) may change on any account. */
const PRIVILEGED_FIELDS = ['role', 'employeeId', 'franchiseId', 'mfaMethod'] as const
const CONTACT_FIELDS = ['email', 'mobile'] as const
/** Target account is administrative (Super Admin / Admin login role) — a property of the account, not a permission. */
const isSecAdmin = (role: string) => PRIVILEGED.includes(role as Role)

/**
 * Edit a user account. Guards (account-takeover / privilege escalation):
 * - accounts with an administrative role (Admin / Super Admin) are edited only by Super Admin / Admin (SA only for SA);
 * - privileged fields (role, employeeId, franchiseId, mfaMethod) are changed only by Super Admin / Admin;
 * - nobody changes their own role or employeeId;
 * - an employeeId already linked to another login cannot be re-used (no inheriting another person's Operations role);
 * - a contact change (email / mobile) is security-admin only; on another user it ends all of their sessions, raises a
 *   security alert and notifies the previous email / mobile.
 */
export async function updateUser(userId: string, patch: UpdateUserInput) {
  const notices: { email?: string; mobile?: string; text: string }[] = []
  const result = await withTransaction(async () => {
    const u = await User.findOne({ userId }, null, sess())
    if (!u) throw notFound('User')
    const before = publicUser(u.toObject())
    const actor = currentActor()
    const self = userId === actor.userId
    const changed = (k: keyof UpdateUserInput) => patch[k] !== undefined && patch[k] !== (u as unknown as Record<string, unknown>)[k]
    if (u.role === 'Super Admin' && actor.role !== 'Super Admin') throw forbidden('Only a Super Admin can edit a Super Admin account', 'ROLE_ESCALATION')
    if (isSecAdmin(u.role) && !(await allowed(actor, 'identity.admin-accounts', 'Edit'))) throw forbidden('Only Super Admin / Admin can edit an administrative account', 'ROLE_ESCALATION')
    if (patch.role && patch.role !== u.role) {
      if (self) throw forbidden('You cannot change your own role', 'SELF_ROLE_CHANGE')
      assertNotProtectedSuperAdmin(u, 'demoted')
      // RBAC phase 1: role changes are permission management — Super Admin, or a user granted Manage permissions
      if (!(await actorIsPermissionAdmin())) throw forbidden('Only the Super Admin (or a user granted Access Control › Manage permissions) can change roles.', 'PERMISSION_ADMIN_REQUIRED')
      await assertCanAssignRole(patch.role)
    }
    if (self && changed('employeeId')) throw forbidden('You cannot change your own employee link', 'SELF_EMPLOYEE_CHANGE')
    const privileged = PRIVILEGED_FIELDS.filter((k) => changed(k))
    if (privileged.length && !(await allowed(actor, 'identity.user-security', 'Edit'))) throw forbidden(`Only Super Admin / Admin can change ${privileged.join(', ')}`, 'PRIVILEGED_FIELD')
    const contact = CONTACT_FIELDS.filter((k) => changed(k))
    if (contact.length && !(await allowed(actor, 'identity.user-security', 'Edit'))) throw forbidden('Only Super Admin / Admin can change a sign-in email / mobile', 'CONTACT_CHANGE_RESTRICTED')
    if (changed('employeeId') && patch.employeeId) {
      if (!(await Employee.findOne({ employeeId: patch.employeeId }, { _id: 1 }, sess()).lean())) throw badRequest('Employee not found', undefined, 'EMPLOYEE_NOT_FOUND')
      if (await User.findOne({ employeeId: patch.employeeId, userId: { $ne: userId } }, { _id: 1 }, sess()).lean()) throw conflict('That employee is already linked to another login', 'EMPLOYEE_LINKED')
    }
    const role = patch.role ?? u.role
    await assertFranchise(role, patch.franchiseId ?? u.franchiseId)
    const oldEmployeeId = u.employeeId
    Object.assign(u, patch)
    await u.save(sess())
    if (patch.employeeId !== undefined && patch.employeeId !== oldEmployeeId) {
      if (oldEmployeeId) await Employee.updateOne({ employeeId: oldEmployeeId, userId }, { $unset: { userId: 1 } }, sess())
      if (patch.employeeId) await Employee.updateOne({ employeeId: patch.employeeId }, { userId }, sess())
    }
    const roleChanged = !!patch.role && patch.role !== before.role
    let sessionsEnded = 0
    if (roleChanged || (contact.length && !self) || (privileged.includes('mfaMethod') && !self)) {
      const r = await Session.updateMany({ userId, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'ADMIN_TERMINATED' }, sess())
      sessionsEnded = r.modifiedCount
    }
    const after = publicUser(u.toObject())
    await audit({ category: contact.length || privileged.length ? 'security' : 'data', entity: 'User', ref: userId, action: roleChanged ? `Role changed ${before.role} → ${patch.role}` : contact.length ? 'Sign-in contact changed' : 'User updated', before, after })
    if (contact.length) {
      const what = contact.join(' and ')
      const text = `The sign-in ${what} of your Dexter account (${u.userId}) was changed by ${actor.name}. If you did not expect this, contact your administrator immediately.`
      if (contact.includes('email') && before.email) notices.push({ email: before.email, text })
      if (contact.includes('mobile') && before.mobile) notices.push({ mobile: before.mobile, text })
      await afterCommit(() => raiseAlert({ kind: 'Contact change', userId, name: u.name, detail: `Sign-in ${what} changed by ${actor.name} (${actor.userId})${sessionsEnded ? ` — ${sessionsEnded} session(s) ended` : ''}`, severity: 'High' }))
    }
    return { ...after, ...(sessionsEnded ? { sessionsEnded } : {}) }
  })
  for (const n of notices) {
    try {
      if (n.email) await providers.email.send({ to: [n.email], subject: '[Dexter] Your sign-in contact was changed', text: n.text })
      if (n.mobile) await providers.sms.send({ to: n.mobile, text: n.text, templateId: 'SECURITY_NOTICE' })
    } catch (err) {
      logger.error({ err }, 'failed to notify previous contact')
    }
  }
  return result
}

export async function setUserStatus(userId: string, status: 'Active' | 'Disabled', reason?: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    if (userId === actor.userId) throw forbidden('You cannot change your own account status', 'SELF_STATUS_CHANGE')
    const u = await User.findOne({ userId }, null, sess())
    if (!u) throw notFound('User')
    if (u.role === 'Super Admin' && actor.role !== 'Super Admin') throw forbidden('Only a Super Admin can disable a Super Admin', 'ROLE_ESCALATION')
    if (status === 'Disabled') assertNotProtectedSuperAdmin(u, 'disabled')
    if (u.status === status) throw conflict(`User is already ${status}`, 'INVALID_STATE')
    if (u.status === 'Blocked') throw conflict('This account is blocked — use unblock (with a reason) instead', 'USE_UNBLOCK')
    const before = u.status
    u.status = status
    if (status === 'Active') u.failedAttempts = 0
    await u.save(sess())
    if (status === 'Disabled') await Session.updateMany({ userId, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'USER_DISABLED' }, sess())
    await audit({ category: 'security', entity: 'User', ref: userId, action: status === 'Disabled' ? 'User disabled' : 'User enabled', detail: reason, before: { status: before }, after: { status } })
    return publicUser(u.toObject())
  })
}

/** Admin password reset: issues a temporary password (shown once) and forces a change at next sign-in. */
export async function adminResetPassword(userId: string) {
  return withTransaction(async () => {
    const u = await User.findOne({ userId }, null, sess())
    if (!u) throw notFound('User')
    if (u.role === 'Super Admin' && currentActor().role !== 'Super Admin') throw forbidden('Only a Super Admin can reset a Super Admin password', 'ROLE_ESCALATION')
    const temp = temporaryPassword()
    u.passwordHash = await hashPassword(temp)
    u.mustChangePassword = true
    u.passwordChangedAt = new Date()
    await u.save(sess())
    await Session.updateMany({ userId, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'PASSWORD_CHANGED' }, sess())
    await audit({ category: 'security', entity: 'User', ref: userId, action: 'Password reset by admin' })
    return { userId, temporaryPassword: temp, mustChangePassword: true }
  })
}

/**
 * Administrative block (distinct from Locked = failed attempts and Disabled = account off): a reason is mandatory,
 * every session ends at once and sign-in is refused with ACCOUNT_BLOCKED until a security admin unblocks it.
 */
export async function blockUser(userId: string, reason: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    if (userId === actor.userId) throw forbidden('You cannot block your own account', 'SELF_STATUS_CHANGE')
    const u = await User.findOne({ userId }, null, sess())
    if (!u) throw notFound('User')
    if (u.role === 'Super Admin' && actor.role !== 'Super Admin') throw forbidden('Only a Super Admin can block a Super Admin', 'ROLE_ESCALATION')
    assertNotProtectedSuperAdmin(u, 'blocked')
    if (u.status === 'Blocked') throw conflict('User is already blocked', 'INVALID_STATE')
    const before = { status: u.status }
    u.status = 'Blocked'
    u.blockedAt = new Date()
    u.blockedBy = actor.userId
    u.blockReason = reason
    await u.save(sess())
    await Session.updateMany({ userId, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'USER_BLOCKED' }, sess())
    await audit({ category: 'security', entity: 'User', ref: userId, action: 'User blocked', detail: reason, before, after: { status: 'Blocked', blockReason: reason } })
    return publicUser(u.toObject())
  })
}

export async function unblockUser(userId: string, reason: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    if (userId === actor.userId) throw forbidden('You cannot unblock your own account', 'SELF_STATUS_CHANGE')
    const u = await User.findOne({ userId }, null, sess())
    if (!u) throw notFound('User')
    if (u.role === 'Super Admin' && actor.role !== 'Super Admin') throw forbidden('Only a Super Admin can unblock a Super Admin', 'ROLE_ESCALATION')
    if (u.status !== 'Blocked') throw conflict(`User is ${u.status}, not Blocked`, 'INVALID_STATE')
    const before = { status: u.status, blockReason: u.blockReason }
    u.status = 'Active'
    u.failedAttempts = 0
    u.blockedAt = undefined
    u.blockedBy = undefined
    u.blockReason = undefined
    await u.save(sess())
    await audit({ category: 'security', entity: 'User', ref: userId, action: 'User unblocked', detail: reason, before, after: { status: 'Active' } })
    return publicUser(u.toObject())
  })
}

/**
 * Security-admin MFA reset: clears the enrolment (and any pending OTP chains / OTP restriction), optionally switches the
 * OTP channel, and ends the user's sessions. At the next sign-in the OTP step is always required (even when the policy
 * would skip MFA for the role) and completing it re-enrols the user.
 */
export async function resetMfa(userId: string, input: { reason: string; mfaMethod?: MfaMethod }) {
  return withTransaction(async () => {
    const actor = currentActor()
    if (userId === actor.userId) throw forbidden('Ask another security admin to reset your own MFA', 'SELF_MFA_RESET')
    const u = await User.findOne({ userId }, null, sess())
    if (!u) throw notFound('User')
    if (u.role === 'Super Admin' && actor.role !== 'Super Admin') throw forbidden('Only a Super Admin can reset the MFA of a Super Admin', 'ROLE_ESCALATION')
    const before = { mfaEnrolled: u.mfaEnrolled, mfaMethod: u.mfaMethod }
    u.mfaEnrolled = false
    u.mfaResetAt = new Date()
    u.mfaResetBy = actor.userId
    u.otpRestrictedUntil = undefined
    if (input.mfaMethod) u.mfaMethod = input.mfaMethod
    await u.save(sess())
    await Otp.deleteMany({ userId }, sess())
    const ended = await Session.updateMany({ userId, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'MFA_RESET' }, sess())
    await audit({ category: 'security', entity: 'User', ref: userId, action: 'MFA reset by admin', detail: input.reason, before, after: { mfaEnrolled: false, mfaMethod: u.mfaMethod, sessionsEnded: ended.modifiedCount } })
    return { user: publicUser(u.toObject()), mfaEnrolled: false, mustReEnrol: true, sessionsEnded: ended.modifiedCount }
  })
}
