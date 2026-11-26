import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { env } from '../config/env.js'

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url')
export const sixDigitCode = () => String(randomInt(100000, 1000000))
/** HMAC-SHA256 with the server pepper — for OTPs, captcha answers and refresh tokens (short-lived or high-entropy values). */
export const hmac = (value: string) => createHmac('sha256', env.OTP_PEPPER).update(value).digest('hex')
export function safeEqualHex(a: string, b: string) {
  const ab = Buffer.from(a, 'hex')
  const bb = Buffer.from(b, 'hex')
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}
