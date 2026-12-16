import type { NextFunction, Request, Response } from 'express'
import type { Role } from '../config/constants.js'
import { getContext } from '../lib/context.js'
import { unauthorized } from '../lib/errors.js'
import { MIN } from '../lib/misc.js'
import { Session, type RevokeReason } from '../modules/auth/model.js'
import { verifyAccessToken } from '../modules/auth/tokens.js'
import { getSettings } from '../modules/security/service.js'
import { User } from '../modules/users/model.js'

export type AuthInfo = {
  userId: string
  name: string
  role: Role
  email: string
  sessionId: string
  employeeId?: string
  franchiseId?: string
  /** Own-franchise data scope (RBAC phase 4; legacy: role Franchisee). Set by authenticate. */
  ownFranchiseOnly?: boolean
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthInfo
  }
}

const REVOKE_MESSAGES: Record<RevokeReason, string> = {
  LOGOUT: 'You have signed out. Please sign in again.',
  LOGGED_IN_ELSEWHERE: 'You were signed out because your account signed in on another system.',
  IDLE_TIMEOUT: 'Your session ended after a period of inactivity.',
  ADMIN_TERMINATED: 'Your session was ended by an administrator.',
  REFRESH_REUSE: 'Your session was ended for security reasons. Please sign in again.',
  PASSWORD_CHANGED: 'Your password was changed. Please sign in again.',
  USER_DISABLED: 'Your account is not active.',
  USER_BLOCKED: 'Your account has been blocked by your Admin.',
  MFA_RESET: 'Your two-step verification was reset by an administrator. Please sign in again.',
  EXPIRED: 'Your session has expired.',
}

/** Throws when the session is not usable; also enforces the idle timeout (revoking the session). */
export async function assertLiveSession(sessionId: string) {
  const s = await Session.findOne({ sessionId }).lean()
  if (!s) throw unauthorized('Session not found', 'SESSION_INVALID')
  if (s.status !== 'Active') {
    const reason = s.revokedReason ?? 'EXPIRED'
    throw unauthorized(REVOKE_MESSAGES[reason], reason === 'LOGGED_IN_ELSEWHERE' ? 'LOGGED_IN_ELSEWHERE' : 'SESSION_REVOKED', { reason })
  }
  const policy = await getSettings()
  if (Date.now() - new Date(s.lastSeenAt).getTime() > policy.sessionIdleMinutes * MIN) {
    await Session.updateOne({ sessionId, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'IDLE_TIMEOUT' })
    throw unauthorized(REVOKE_MESSAGES.IDLE_TIMEOUT, 'SESSION_IDLE', { reason: 'IDLE_TIMEOUT' })
  }
  return s
}

/** Requires a valid access token bound to a live (non-revoked, non-idle) session. */
export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  const header = req.header('authorization') ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!token) throw unauthorized()
  let claims
  try {
    claims = verifyAccessToken(token)
  } catch (err) {
    throw unauthorized((err as Error).name === 'TokenExpiredError' ? 'Access token expired' : 'Invalid access token', (err as Error).name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID')
  }
  const s = await assertLiveSession(claims.sid)
  const user = await User.findOne({ userId: claims.sub }).lean()
  if (!user || user.status !== 'Active') {
    await Session.updateOne({ sessionId: claims.sid }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'USER_DISABLED' })
    throw unauthorized('Your account is not active', 'ACCOUNT_INACTIVE')
  }
  // sliding idle window (written at most every 15 s)
  if (Date.now() - new Date(s.lastSeenAt).getTime() > 15_000) await Session.updateOne({ sessionId: s.sessionId }, { lastSeenAt: new Date() })
  const who = { userId: user.userId, role: user.role, employeeId: user.employeeId }
  const { ownFranchiseOnly: scoped } = await import('../modules/access/enforce.js')
  const ownFranchiseOnly = await scoped(who)
  req.auth = { userId: user.userId, name: user.name, role: user.role, email: user.email, sessionId: s.sessionId, employeeId: user.employeeId, franchiseId: user.franchiseId, ownFranchiseOnly }
  const ctx = getContext()
  if (ctx) ctx.actor = { userId: user.userId, name: user.name, role: user.role, employeeId: user.employeeId, franchiseId: user.franchiseId, ownFranchiseOnly }
  next()
}
