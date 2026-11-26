import jwt from 'jsonwebtoken'
import { env } from '../../config/env.js'
import type { Role } from '../../config/constants.js'
import { hmac, randomToken, safeEqualHex } from '../../lib/crypto.js'

export type AccessClaims = { sub: string; sid: string; role: Role; name: string }

export function signAccessToken(c: AccessClaims, minutes: number) {
  return jwt.sign({ sid: c.sid, role: c.role, name: c.name }, env.JWT_ACCESS_SECRET, {
    subject: c.sub,
    issuer: env.JWT_ISSUER,
    expiresIn: Math.max(60, Math.round(minutes * 60)),
    algorithm: 'HS256',
  })
}

export function verifyAccessToken(token: string): AccessClaims {
  const p = jwt.verify(token, env.JWT_ACCESS_SECRET, { issuer: env.JWT_ISSUER, algorithms: ['HS256'] }) as jwt.JwtPayload
  return { sub: String(p.sub), sid: String(p.sid), role: p.role as Role, name: String(p.name) }
}

/** Opaque refresh token "<sessionId>.<secret>"; only an HMAC of the whole token is stored. */
export function newRefreshToken(sessionId: string) {
  const token = `${sessionId}.${randomToken(32)}`
  return { token, hash: hmac(token) }
}
export const refreshSessionId = (token: string) => token.split('.')[0] ?? ''
export const refreshMatches = (token: string, hash?: string) => !!hash && safeEqualHex(hmac(token), hash)
export const hashRefresh = (token: string) => hmac(token)
