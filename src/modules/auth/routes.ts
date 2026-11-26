import { Router, type Request } from 'express'
import rateLimit from 'express-rate-limit'
import { env } from '../../config/env.js'
import { getContext } from '../../lib/context.js'
import { validate } from '../../lib/validate.js'
import { authenticate } from '../../middleware/auth.js'
import { getSettings, passwordRuleFailures } from '../security/service.js'
import { createCaptcha } from './otp.js'
import * as schemas from './schemas.js'
import * as svc from './service.js'

export const authRouter = Router()

const limiter = rateLimit({
  windowMs: env.AUTH_RATE_LIMIT_WINDOW_MIN * 60_000,
  limit: env.AUTH_RATE_LIMIT_MAX,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many attempts. Please wait and try again.' } }),
})

/**
 * Per-identity limiter (in addition to the per-IP one): keyed by the normalised email / mobile, or by the login
 * challenge id for the code steps — distributed guessing against one account is throttled even from many IPs.
 */
export function identityLimiter(max = env.AUTH_IDENTITY_RATE_LIMIT_MAX, windowMs = env.AUTH_RATE_LIMIT_WINDOW_MIN * 60_000) {
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => {
      const b = (req.body ?? {}) as { identity?: unknown; challengeId?: unknown }
      if (typeof b.identity === 'string' && b.identity.trim()) {
        const v = b.identity.trim().toLowerCase()
        const digits = v.replace(/\D/g, '')
        return `id:${!v.includes('@') && /^[6-9]\d{9}$/.test(digits.slice(-10)) ? digits.slice(-10) : v}`
      }
      if (typeof b.challengeId === 'string' && b.challengeId) return `ch:${b.challengeId}`
      return 'anon'
    },
    skip: (req) => !(req.body && (typeof req.body.identity === 'string' || typeof req.body.challengeId === 'string')),
    handler: (_req, res) => res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many attempts for this account. Please wait and try again.' } }),
  })
}
const perIdentity = identityLimiter()

const client = (req: Request): svc.ClientInfo => {
  const b = req.valid.body
  const ctx = getContext()
  if (ctx) ctx.deviceId = b.deviceId
  return {
    deviceIdentifier: b.deviceId,
    device: b.deviceName ?? `${b.platform} · ${(req.header('user-agent') ?? 'client').slice(0, 60)}`,
    platform: b.platform,
    location: b.location ?? 'Location permission not granted',
    rooted: b.rooted,
    ip: req.ip,
    userAgent: req.header('user-agent')?.slice(0, 300),
  }
}

authRouter.get('/captcha', limiter, async (_req, res) => {
  res.json(await createCaptcha())
})

/** Public password policy (for the create/change password screens). */
authRouter.get('/password-policy', async (_req, res) => {
  const p = await getSettings()
  res.json({
    minPasswordLength: p.minPasswordLength, requireUpper: p.requireUpper, requireLower: p.requireLower, requireNumber: p.requireNumber,
    requireSpecial: p.requireSpecial, passwordHistory: p.passwordHistory, passwordExpiryDays: p.passwordExpiryDays,
  })
})
authRouter.post('/password-policy/check', validate({ body: schemas.policyCheckBody }), async (req, res) => {
  res.json({ failures: passwordRuleFailures(req.valid.body.password, await getSettings()) })
})

authRouter.post('/login', limiter, perIdentity, validate({ body: schemas.loginBody }), async (req, res) => {
  const b = req.valid.body
  res.json(await svc.login({ identity: b.identity, password: b.password, captchaId: b.captchaId, captchaAnswer: b.captchaAnswer }, client(req)))
})
/** OTP-only sign-in (policy `allowOtpOnlyLogin`, default Franchisee only): code → the same device / session steps. */
authRouter.post('/otp-login/start', limiter, perIdentity, validate({ body: schemas.otpLoginStartBody }), async (req, res) => {
  res.json(await svc.startOtpLogin(req.valid.body.identity, client(req)))
})
authRouter.post('/otp-login/verify', limiter, perIdentity, validate({ body: schemas.otpBody }), async (req, res) => {
  res.json(await svc.verifyOtpLogin(req.valid.body.challengeId, req.valid.body.code))
})
authRouter.post('/mfa/verify', limiter, perIdentity, validate({ body: schemas.otpBody }), async (req, res) => {
  res.json(await svc.verifyMfa(req.valid.body.challengeId, req.valid.body.code))
})
authRouter.post('/device/verify', limiter, perIdentity, validate({ body: schemas.otpBody }), async (req, res) => {
  res.json(await svc.verifyDevice(req.valid.body.challengeId, req.valid.body.code))
})
authRouter.post('/otp/resend', limiter, validate({ body: schemas.resendBody }), async (req, res) => {
  res.json(await svc.resendOtp(req.valid.body.challengeId, req.valid.body.purpose))
})
authRouter.post('/session/transfer', limiter, validate({ body: schemas.challengeBody }), async (req, res) => {
  res.json(await svc.transferSession(req.valid.body.challengeId))
})
authRouter.post('/password/change-on-login', limiter, validate({ body: schemas.changeOnLoginBody }), async (req, res) => {
  res.json(await svc.changePasswordOnLogin(req.valid.body.challengeId, req.valid.body.newPassword))
})
authRouter.post('/refresh', limiter, validate({ body: schemas.refreshBody }), async (req, res) => {
  res.json(await svc.refresh(req.valid.body.refreshToken))
})
authRouter.post('/password/forgot', limiter, perIdentity, validate({ body: schemas.forgotBody }), async (req, res) => {
  res.json(await svc.forgotPassword(req.valid.body.identity))
})
authRouter.post('/password/reset', limiter, perIdentity, validate({ body: schemas.resetBody }), async (req, res) => {
  res.json(await svc.resetPassword(req.valid.body.identity, req.valid.body.code, req.valid.body.newPassword))
})

// authenticated
authRouter.post('/logout', authenticate, async (req, res) => {
  await svc.logout(req.auth!.sessionId)
  res.status(204).end()
})
authRouter.get('/me', authenticate, async (req, res) => {
  res.json(await svc.me(req.auth!.userId, req.auth!.sessionId))
})
authRouter.post('/password/change', authenticate, validate({ body: schemas.changePasswordBody }), async (req, res) => {
  await svc.changePassword(req.auth!.userId, req.auth!.sessionId, req.valid.body.currentPassword, req.valid.body.newPassword)
  res.json({ changed: true })
})
/** Lightweight keep-alive used by the UI to keep the idle timer honest. */
authRouter.post('/heartbeat', authenticate, async (req, res) => {
  res.json({ ok: true, sessionId: req.auth!.sessionId })
})
