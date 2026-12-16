// Phase 1 — one protected Super Admin for the whole software.
//  - Exactly one active Super Admin. Nobody can create a second one, delete / disable / block / demote / lock it,
//    reject or deactivate its devices, or take its rights away. The role moves only by an OTP-confirmed transfer.
//  - A database that already has more than one Super Admin is NOT changed silently: on boot the keeper (USR-001 when
//    present, else the oldest) stays the Super Admin and the others are flagged `superAdminConflict` (logged, audited,
//    security alert). Flagged accounts keep their login role but cannot manage permissions until the Super Admin
//    resolves them (POST /access/super-admin/conflicts/:userId/resolve → new role).
import { randomUUID } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import type { Role } from '../../config/constants.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor, SYSTEM_ACTOR } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { MIN } from '../../lib/misc.js'
import { audit } from '../audit/service.js'
import { Session } from '../auth/model.js'
import { issueOtp, verifyOtp } from '../auth/otp.js'
import { getSettings, raiseAlert } from '../security/service.js'
import { User, publicUser, type UserDoc } from '../users/model.js'
import { MANAGE_PERMISSIONS } from './catalog.js'
import { can, invalidateAccessCache } from './engine.js'
import { SaTransfer } from './model.js'
import { recordVersion, type Manager } from './store.js'

export const SUPER_ADMIN: Role = 'Super Admin'
export const SEEDED_SUPER_ADMIN = 'USR-001'

/** The one Super Admin all protections apply to (a flagged duplicate is not protected). */
export const isProtectedSuperAdmin = (u: Pick<UserDoc, 'role'> & { superAdminConflict?: boolean } | null | undefined) => !!u && u.role === SUPER_ADMIN && !u.superAdminConflict

export function assertNotProtectedSuperAdmin(u: Pick<UserDoc, 'role'> & { superAdminConflict?: boolean } | null | undefined, what: string) {
  if (isProtectedSuperAdmin(u)) throw forbidden(`The Super Admin account cannot be ${what}. Transfer the Super Admin role first (Identity & Access › Access control › Super Admin).`, 'SUPER_ADMIN_PROTECTED')
}

export async function currentSuperAdmin() {
  return User.findOne({ role: SUPER_ADMIN, superAdminConflict: { $ne: true } }, null, sess()).sort({ createdAt: 1 }).lean()
}

/** Boot check: exactly one unflagged Super Admin. Flags extras, never changes a role. Idempotent. */
export async function enforceSingleSuperAdmin() {
  const all = await User.find({ role: SUPER_ADMIN }).sort({ createdAt: 1, userId: 1 }).lean()
  if (!all.length) return { superAdmin: null, conflicts: [] as string[] }
  const unflagged = all.filter((u) => !u.superAdminConflict)
  const keeper = unflagged.length === 1 ? unflagged[0]! : (all.find((u) => u.userId === SEEDED_SUPER_ADMIN) ?? unflagged[0] ?? all[0]!)
  if (keeper.superAdminConflict) await User.updateOne({ userId: keeper.userId }, { $unset: { superAdminConflict: 1, superAdminConflictAt: 1 } })
  const flagged: string[] = []
  for (const u of all) {
    if (u.userId === keeper.userId || u.superAdminConflict) continue
    await User.updateOne({ userId: u.userId }, { $set: { superAdminConflict: true, superAdminConflictAt: new Date() } })
    flagged.push(u.userId)
  }
  if (flagged.length) {
    logger.warn({ keeper: keeper.userId, flagged }, 'more than one Super Admin: extra accounts flagged superAdminConflict (roles unchanged)')
    await audit({ category: 'security', entity: 'User', ref: flagged.join(','), action: 'Super Admin conflict flagged', detail: `Only ${keeper.userId} (${keeper.name}) is the Super Admin. ${flagged.join(', ')} keep their role but cannot manage permissions until the Super Admin resolves them.`, actor: SYSTEM_ACTOR })
    await raiseAlert({ kind: 'Privilege conflict', userId: keeper.userId, name: keeper.name, detail: `More than one Super Admin found: ${flagged.join(', ')} flagged for review`, severity: 'High' }).catch(() => undefined)
  }
  return { superAdmin: keeper.userId, conflicts: [...all.filter((u) => u.superAdminConflict).map((u) => u.userId), ...flagged] }
}

export async function enforceSingleSuperAdminOnStartup() {
  try {
    await enforceSingleSuperAdmin()
  } catch (err) {
    logger.error({ err }, 'Super Admin uniqueness check failed')
  }
}

// ── who may manage permissions ──
export async function managerOf(subj: { userId: string; role: Role; name?: string; employeeId?: string }): Promise<Manager | null> {
  const u = await User.findOne({ userId: subj.userId }, { userId: 1, name: 1, role: 1, superAdminConflict: 1, employeeId: 1 }).lean()
  if (!u) return null
  if (u.role === SUPER_ADMIN) return u.superAdminConflict ? null : { userId: u.userId, name: u.name, isSuperAdmin: true }
  const ok = await can({ userId: u.userId, role: u.role, employeeId: u.employeeId }, MANAGE_PERMISSIONS.key, MANAGE_PERMISSIONS.action)
  return ok ? { userId: u.userId, name: u.name, isSuperAdmin: false } : null
}

declare module 'express-serve-static-core' {
  interface Request {
    manager?: Manager
  }
}

/** Route guard: the Super Admin, or a user holding Access Control › Manage permissions. */
export async function requirePermissionAdmin(req: Request, _res: Response, next: NextFunction) {
  const a = req.auth
  if (!a) throw unauthorized()
  const m = await managerOf(a)
  if (!m) {
    const u = await User.findOne({ userId: a.userId }, { superAdminConflict: 1 }).lean()
    if (u?.superAdminConflict) throw forbidden('Your Super Admin account is flagged as a duplicate. The Super Admin must resolve it before you can manage permissions.', 'SUPER_ADMIN_CONFLICT')
    throw forbidden('Only the Super Admin (or a user granted Access Control › Manage permissions) can change roles and permissions.', 'PERMISSION_ADMIN_REQUIRED')
  }
  req.manager = m
  next()
}

/** Route guard: the (protected) Super Admin only. */
export async function requireSuperAdmin(req: Request, _res: Response, next: NextFunction) {
  const a = req.auth
  if (!a) throw unauthorized()
  const m = await managerOf(a)
  if (!m?.isSuperAdmin) throw forbidden('Only the Super Admin can do this.', 'SUPER_ADMIN_ONLY')
  req.manager = m
  next()
}

/** True when the actor in context may manage permissions (used by services outside a route guard). */
export async function actorIsPermissionAdmin() {
  const a = currentActor()
  if (a.role === 'System') return true
  return !!(await managerOf({ userId: a.userId, role: a.role as Role }))
}

// ── transfer (OTP to the current Super Admin) ──
const TRANSFER_MINUTES = 15

export async function superAdminInfo() {
  const sa = await currentSuperAdmin()
  const conflicts = await User.find({ role: SUPER_ADMIN, superAdminConflict: true }).lean()
  const pending = sa ? await SaTransfer.findOne({ fromUserId: sa.userId, status: 'Pending', expiresAt: { $gt: new Date() } }).lean() : null
  return {
    superAdmin: sa ? { userId: sa.userId, name: sa.name, email: sa.email, mobile: sa.mobile, employeeId: sa.employeeId, status: sa.status, lastLoginAt: sa.lastLoginAt } : null,
    conflicts: conflicts.map((u) => ({ userId: u.userId, name: u.name, email: u.email, flaggedAt: u.superAdminConflictAt })),
    pendingTransfer: pending ? { transferId: pending.transferId, toUserId: pending.toUserId, expiresAt: pending.expiresAt } : null,
  }
}

export async function startTransfer(fromUserId: string, toUserId: string, reason?: string) {
  const from = await User.findOne({ userId: fromUserId })
  if (!from || !isProtectedSuperAdmin(from)) throw forbidden('Only the Super Admin can transfer the Super Admin role.', 'SUPER_ADMIN_ONLY')
  if (toUserId === fromUserId) throw badRequest('Choose another user to receive the Super Admin role.', undefined, 'SAME_USER')
  const to = await User.findOne({ userId: toUserId }).lean()
  if (!to) throw notFound('User')
  if (to.status !== 'Active') throw badRequest(`${to.name} is ${to.status}; only an active account can become Super Admin.`, undefined, 'TARGET_INACTIVE')
  if (to.role === 'Franchisee') throw badRequest('A franchise login cannot become Super Admin.', undefined, 'TARGET_FRANCHISEE')
  await SaTransfer.updateMany({ fromUserId, status: 'Pending' }, { $set: { status: 'Cancelled' } })
  const transferId = `SAT-${randomUUID().slice(0, 8).toUpperCase()}`
  await SaTransfer.create({ transferId, fromUserId, toUserId, reason, status: 'Pending', expiresAt: new Date(Date.now() + TRANSFER_MINUTES * MIN) })
  const otp = await issueOtp(from.toObject(), 'transfer', await getSettings())
  await audit({ category: 'security', entity: 'SuperAdmin', ref: transferId, action: 'Super Admin transfer requested', detail: `${fromUserId} → ${toUserId}${reason ? `: ${reason}` : ''}` })
  return { transferId, toUserId, toName: to.name, expiresAt: new Date(Date.now() + TRANSFER_MINUTES * MIN), otp }
}

export async function confirmTransfer(fromUserId: string, transferId: string, code: string) {
  const t = await SaTransfer.findOne({ transferId }).lean()
  if (!t || t.fromUserId !== fromUserId) throw notFound('Transfer')
  if (t.status !== 'Pending') throw conflict(`This transfer is ${t.status.toLowerCase()}.`, 'INVALID_STATE')
  if (new Date(t.expiresAt).getTime() <= Date.now()) {
    await SaTransfer.updateOne({ transferId }, { $set: { status: 'Expired' } })
    throw badRequest('This transfer request expired. Start again.', undefined, 'TRANSFER_EXPIRED')
  }
  const from = await User.findOne({ userId: fromUserId }).lean()
  if (!from || !isProtectedSuperAdmin(from)) throw forbidden('Only the Super Admin can transfer the Super Admin role.', 'SUPER_ADMIN_ONLY')
  await verifyOtp(from, 'transfer', code, await getSettings())
  return withTransaction(async () => {
    const to = await User.findOne({ userId: t.toUserId }, null, sess())
    if (!to || to.status !== 'Active') throw badRequest('The receiving account is no longer active.', undefined, 'TARGET_INACTIVE')
    const toBefore = to.role
    // old Super Admin → Admin first (keeps "exactly one" true at every step inside the transaction)
    await User.updateOne({ userId: fromUserId }, { $set: { role: 'Admin' }, $unset: { superAdminConflict: 1, superAdminConflictAt: 1 } }, sess())
    to.role = SUPER_ADMIN
    ;(to as unknown as { superAdminConflict?: boolean }).superAdminConflict = undefined
    await to.save(sess())
    await SaTransfer.updateOne({ transferId }, { $set: { status: 'Confirmed', confirmedAt: new Date() } }, sess())
    const ended = await Session.updateMany({ userId: { $in: [fromUserId, to.userId] }, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'ADMIN_TERMINATED' }, sess())
    await audit({ category: 'security', entity: 'SuperAdmin', ref: transferId, action: 'Super Admin transferred', detail: `${from.name} (${fromUserId}) → ${to.name} (${to.userId}); ${fromUserId} is now Admin, ${to.userId} was ${toBefore}`, before: { superAdmin: fromUserId, [to.userId]: toBefore }, after: { superAdmin: to.userId, [fromUserId]: 'Admin' } })
    await recordVersion('role', `Super Admin transferred ${fromUserId} → ${to.userId}`).catch(() => null)
    invalidateAccessCache()
    return { superAdmin: publicUser(to.toObject()), previous: { userId: fromUserId, role: 'Admin' }, sessionsEnded: ended.modifiedCount }
  })
}

export async function cancelTransfer(fromUserId: string, transferId: string) {
  const r = await SaTransfer.updateOne({ transferId, fromUserId, status: 'Pending' }, { $set: { status: 'Cancelled' } })
  if (!r.modifiedCount) throw notFound('Pending transfer')
  await audit({ category: 'security', entity: 'SuperAdmin', ref: transferId, action: 'Super Admin transfer cancelled' })
  return { cancelled: true }
}

/** Resolve a flagged duplicate Super Admin: give it another login role (never Super Admin). */
export async function resolveConflict(userId: string, role: Role, reason: string) {
  if (role === SUPER_ADMIN) throw badRequest('Choose a role other than Super Admin; use Transfer to hand over the Super Admin role.', undefined, 'SUPER_ADMIN_UNIQUE')
  return withTransaction(async () => {
    const u = await User.findOne({ userId }, null, sess())
    if (!u) throw notFound('User')
    if (!(u as unknown as { superAdminConflict?: boolean }).superAdminConflict) throw conflict('This account is not a flagged duplicate Super Admin.', 'NOT_CONFLICT')
    const before = u.role
    u.role = role
    ;(u as unknown as { superAdminConflict?: boolean }).superAdminConflict = undefined
    await u.save(sess())
    await Session.updateMany({ userId, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'ADMIN_TERMINATED' }, sess())
    await audit({ category: 'security', entity: 'User', ref: userId, action: `Super Admin conflict resolved: ${before} → ${role}`, detail: reason, before: { role: before }, after: { role } })
    invalidateAccessCache()
    return publicUser(u.toObject())
  })
}
