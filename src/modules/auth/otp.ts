import { env } from '../../config/env.js'
import { sess } from '../../db/transaction.js'
import { hmac, safeEqualHex, sixDigitCode } from '../../lib/crypto.js'
import { AppError, badRequest } from '../../lib/errors.js'
import { MIN, maskEmail, maskMobile } from '../../lib/misc.js'
import { captchaProvider } from '../../providers/captcha.js'
import { providers } from '../../providers/index.js'
import { securityEvent } from '../audit/service.js'
import type { SecuritySettings } from '../security/model.js'
import { raiseAlert } from '../security/service.js'
import { User, type UserDoc } from '../users/model.js'
import { Otp, type OtpPurpose } from './model.js'

const PURPOSE_TEXT: Record<OtpPurpose, string> = {
  mfa: 'sign-in verification',
  device: 'new device verification',
  reset: 'password reset',
  login: 'sign-in',
  transfer: 'Super Admin transfer confirmation',
}

export type IssuedOtp = { channel: 'Email' | 'SMS'; sentTo: string; expiresAt: Date; resendsLeft: number; devOtp?: string }

const restricted = (u: Pick<UserDoc, 'otpRestrictedUntil'>) => !!u.otpRestrictedUntil && new Date(u.otpRestrictedUntil).getTime() > Date.now()

/** Issue (or re-issue) an OTP. Resends are counted per chain; a chain restarts after use or 15 minutes. */
export async function issueOtp(user: UserDoc, purpose: OtpPurpose, p: SecuritySettings): Promise<IssuedOtp> {
  if (restricted(user)) throw new AppError(429, 'OTP_RESTRICTED', `Verification is temporarily restricted until ${new Date(user.otpRestrictedUntil!).toISOString()}.`, { until: user.otpRestrictedUntil })
  const prev = await Otp.findOne({ userId: user.userId, purpose }, null, sess()).lean()
  const now = new Date()
  const continuing = !!prev && !prev.used && now.getTime() - new Date(prev.chainStartedAt).getTime() < 15 * MIN
  const sends = continuing ? prev!.sends + 1 : 1
  if (sends - 1 > p.otpResendLimit) throw new AppError(429, 'OTP_RESEND_LIMIT', `Resend limit reached (${p.otpResendLimit}). Wait a few minutes or contact your Admin.`)
  const code = sixDigitCode()
  const useSms = p.smsOtpEnabled && user.mfaMethod === 'SMS OTP'
  if (!useSms && !p.emailOtpEnabled) throw badRequest('No OTP channel is enabled in the security policy', undefined, 'OTP_CHANNEL_DISABLED')
  const expiresAt = new Date(now.getTime() + p.otpValidityMinutes * MIN)
  await Otp.updateOne(
    { userId: user.userId, purpose },
    {
      $set: {
        codeHash: hmac(`${user.userId}:${purpose}:${code}`), channel: useSms ? 'SMS' : 'Email', issuedAt: now, expiresAt, sends, used: false,
        chainStartedAt: continuing ? prev!.chainStartedAt : now, ...(continuing ? {} : { attempts: 0 }),
      },
    },
    { upsert: true, ...sess() },
  )
  const text = `Your Dexter India ERP ${PURPOSE_TEXT[purpose]} code is ${code}. It is valid for ${p.otpValidityMinutes} minutes. Never share this code.`
  if (useSms) await providers.sms.send({ to: user.mobile, text, templateId: 'OTP', vars: { otp: code, minutes: String(p.otpValidityMinutes) } }) // DLT template key (MSG91_TEMPLATE_IDS)
  else await providers.email.send({ to: [user.email], subject: `Dexter India ERP – ${PURPOSE_TEXT[purpose]} code`, text })
  return {
    channel: useSms ? 'SMS' : 'Email',
    sentTo: useSms ? maskMobile(user.mobile) : maskEmail(user.email),
    expiresAt,
    resendsLeft: Math.max(0, p.otpResendLimit - (sends - 1)),
    ...(env.EXPOSE_DEV_OTP ? { devOtp: code } : {}),
  }
}

/**
 * Verify an OTP; after `otpVerifyAttempts` wrong codes the account's OTP verification is restricted.
 * Race-safe: the attempt is counted atomically (findOneAndUpdate with `attempts < max` and `used: false`) BEFORE the
 * code is compared, and a correct code is consumed atomically — parallel requests cannot get more than
 * `otpVerifyAttempts` guesses per code, and a code is accepted at most once.
 */
export async function verifyOtp(user: UserDoc, purpose: OtpPurpose, code: string, p: SecuritySettings) {
  if (restricted(user)) throw new AppError(429, 'OTP_RESTRICTED', 'Verification is temporarily restricted. Try again later.', { until: user.otpRestrictedUntil })
  const now = new Date()
  const ch = await Otp.findOneAndUpdate({ userId: user.userId, purpose, used: false, expiresAt: { $gt: now }, attempts: { $lt: p.otpVerifyAttempts } }, { $inc: { attempts: 1 } }, { new: true })
  if (!ch) {
    const cur = await Otp.findOne({ userId: user.userId, purpose }).lean()
    if (!cur) throw badRequest('No verification code was issued. Request a new code.', undefined, 'OTP_MISSING')
    if (cur.used) throw badRequest('This code was already used. Request a new code.', undefined, 'OTP_USED')
    if (now.getTime() > new Date(cur.expiresAt).getTime()) throw badRequest('The code has expired. Request a new code.', undefined, 'OTP_EXPIRED')
    return restrict(user, purpose, p) // attempts exhausted by concurrent guesses
  }
  if (!safeEqualHex(hmac(`${user.userId}:${purpose}:${code}`), ch.codeHash)) {
    if (ch.attempts < p.otpVerifyAttempts) throw badRequest('Incorrect code', { attemptsLeft: p.otpVerifyAttempts - ch.attempts }, 'OTP_INVALID')
    return restrict(user, purpose, p)
  }
  const consumed = await Otp.findOneAndUpdate({ _id: ch._id, used: false }, { $set: { used: true, attempts: 0 } })
  if (!consumed) throw badRequest('This code was already used. Request a new code.', undefined, 'OTP_USED')
}

async function restrict(user: UserDoc, purpose: OtpPurpose, p: SecuritySettings): Promise<never> {
  await Otp.updateOne({ userId: user.userId, purpose }, { $set: { used: true, attempts: 0 } })
  const until = new Date(Date.now() + p.otpRestrictMinutes * MIN)
  await User.updateOne({ userId: user.userId }, { otpRestrictedUntil: until })
  await raiseAlert({ kind: 'Attempt limit exceeded', userId: user.userId, name: user.name, detail: `${p.otpVerifyAttempts} wrong verification codes (${purpose}) — verification restricted for ${p.otpRestrictMinutes} min`, severity: 'High' })
  await securityEvent({ entity: 'User', ref: user.userId, action: 'OTP verification restricted', detail: purpose, outcome: 'failure', actor: { userId: user.userId, name: user.name, role: user.role } })
  throw new AppError(429, 'OTP_RESTRICTED', `Too many wrong codes. Verification is restricted for ${p.otpRestrictMinutes} minutes.`, { until })
}

// ── CAPTCHA (providers/captcha.ts: dev arithmetic placeholder | Cloudflare Turnstile | Google reCAPTCHA) ──
export const createCaptcha = () => captchaProvider().challenge()
export const checkCaptcha = (captchaId?: string, answer?: string, ip?: string) => captchaProvider().verify({ captchaId, answer, ip })
