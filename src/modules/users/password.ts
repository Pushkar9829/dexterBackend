import bcrypt from 'bcryptjs'
import { env } from '../../config/env.js'
import { badRequest } from '../../lib/errors.js'
import type { SecuritySettings } from '../security/model.js'
import { passwordRuleFailures } from '../security/service.js'

export const hashPassword = (pw: string) => bcrypt.hash(pw, env.BCRYPT_ROUNDS)
export const checkPassword = (pw: string, hash: string) => bcrypt.compare(pw, hash)

/** A dummy hash so unknown-user logins take as long as real ones (no account enumeration by timing). */
let dummy: string | null = null
export async function burnPasswordCheck(pw: string) {
  dummy ??= await bcrypt.hash('dummy-password-for-timing', env.BCRYPT_ROUNDS)
  await bcrypt.compare(pw, dummy)
}

/**
 * Validate a new password against the policy and the last `passwordHistory` passwords (incl. current).
 * Returns the new hash and the updated history list.
 */
export async function preparePassword(pw: string, current: { passwordHash?: string; passwordHistory?: string[] }, p: SecuritySettings) {
  const failures = passwordRuleFailures(pw, p)
  if (failures.length) throw badRequest('Password does not meet the policy', { failures }, 'PASSWORD_POLICY')
  const recent = [current.passwordHash, ...(current.passwordHistory ?? [])].filter(Boolean).slice(0, Math.max(1, p.passwordHistory)) as string[]
  for (const h of recent) if (await bcrypt.compare(pw, h)) throw badRequest(`You cannot reuse any of your last ${Math.max(1, p.passwordHistory)} passwords`, undefined, 'PASSWORD_REUSED')
  const hash = await hashPassword(pw)
  const history = [current.passwordHash, ...(current.passwordHistory ?? [])].filter(Boolean).slice(0, 24) as string[]
  return { hash, history }
}
