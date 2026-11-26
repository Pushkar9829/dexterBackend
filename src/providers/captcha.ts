// CAPTCHA provider used by the login step after `captchaAfterAttempts` failures.
//  - dev (default): a simple arithmetic question (GET /auth/captcha) — a DEVELOPMENT PLACEHOLDER only; it stops
//    naive scripts, not a determined attacker. Use a real provider in production.
//  - turnstile (Cloudflare) / recaptcha (Google): the browser widget produces a token which the client sends as
//    `captchaAnswer`; the server verifies it with the provider's siteverify endpoint (CAPTCHA_SECRET_KEY).
import { env, type Env } from '../config/env.js'
import { hmac, randomToken, safeEqualHex } from '../lib/crypto.js'
import { logger } from '../lib/logger.js'
import { MIN } from '../lib/misc.js'
import { Captcha } from '../modules/auth/model.js'
import type { FetchLike } from './http.js'

export type CaptchaChallenge = { provider: string; captchaId?: string; question?: string; siteKey?: string; expiresInSeconds?: number; devAnswer?: string }
export interface CaptchaProvider {
  readonly name: 'dev' | 'turnstile' | 'recaptcha'
  /** What the client needs to render the CAPTCHA (dev: a question; real providers: the public site key). */
  challenge(): Promise<CaptchaChallenge>
  /** Verify the user's answer / widget token. Single use. */
  verify(input: { captchaId?: string; answer?: string; ip?: string }): Promise<boolean>
}

/** Development placeholder: arithmetic question, answer stored as an HMAC, single use, 5 minutes. */
export class DevArithmeticCaptcha implements CaptchaProvider {
  readonly name = 'dev' as const
  async challenge(): Promise<CaptchaChallenge> {
    const a = 2 + Math.floor(Math.random() * 9)
    const b = 1 + Math.floor(Math.random() * 9)
    const captchaId = randomToken(12)
    await Captcha.create({ captchaId, answerHash: hmac(`captcha:${captchaId}:${a + b}`), expiresAt: new Date(Date.now() + 5 * MIN) })
    return { provider: this.name, captchaId, question: `What is ${a} + ${b}?`, expiresInSeconds: 300, ...(env.EXPOSE_DEV_OTP ? { devAnswer: String(a + b) } : {}) }
  }
  async verify({ captchaId, answer }: { captchaId?: string; answer?: string }) {
    if (!captchaId || !answer) return false
    const c = await Captcha.findOneAndUpdate({ captchaId, used: false, expiresAt: { $gt: new Date() } }, { used: true })
    return !!c && safeEqualHex(hmac(`captcha:${captchaId}:${answer.trim()}`), c.answerHash)
  }
}

const VERIFY_URL = {
  turnstile: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
  recaptcha: 'https://www.google.com/recaptcha/api/siteverify',
} as const

/** Cloudflare Turnstile / Google reCAPTCHA token verification (form-encoded POST to siteverify). */
export class SiteVerifyCaptcha implements CaptchaProvider {
  constructor(
    readonly name: 'turnstile' | 'recaptcha',
    private readonly o: { siteKey: string; secretKey: string; verifyUrl?: string; minScore?: number; timeoutMs?: number },
    private readonly fetchImpl: FetchLike = fetch,
  ) {}
  async challenge(): Promise<CaptchaChallenge> {
    return { provider: this.name, siteKey: this.o.siteKey }
  }
  async verify({ answer, ip }: { captchaId?: string; answer?: string; ip?: string }) {
    if (!answer) return false
    const body = new URLSearchParams({ secret: this.o.secretKey, response: answer, ...(ip ? { remoteip: ip } : {}) })
    try {
      const r = await this.fetchImpl(this.o.verifyUrl ?? VERIFY_URL[this.name], { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString(), signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000) })
      const j = (await r.json()) as { success?: boolean; score?: number }
      if (!j.success) return false
      return typeof j.score === 'number' && this.o.minScore !== undefined ? j.score >= this.o.minScore : true
    } catch (err) {
      logger.error({ err: (err as Error).message, provider: this.name }, 'CAPTCHA verification failed')
      return false // fail closed
    }
  }
}

export function selectCaptcha(e: Env = env, fetchImpl: FetchLike = fetch): CaptchaProvider {
  if (e.CAPTCHA_PROVIDER === 'turnstile' || e.CAPTCHA_PROVIDER === 'recaptcha')
    return new SiteVerifyCaptcha(e.CAPTCHA_PROVIDER, { siteKey: e.CAPTCHA_SITE_KEY ?? '', secretKey: e.CAPTCHA_SECRET_KEY ?? '', minScore: e.CAPTCHA_MIN_SCORE }, fetchImpl)
  return new DevArithmeticCaptcha()
}
let current: CaptchaProvider | undefined
export const captchaProvider = () => (current ??= selectCaptcha())
export function setCaptchaProvider(p: CaptchaProvider | undefined) {
  current = p
}
