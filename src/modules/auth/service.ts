// Login / MFA / device / session flow — server-side port of frontend/src/pages/auth/flow.ts (Security Framework §2–§11).
import type { HydratedDocument } from 'mongoose'
import { randomUUID } from 'node:crypto'
import { FIELD_ROLES, type Role } from '../../config/constants.js'
import { nextId } from '../../db/counter.js'
import { withTransaction, sess } from '../../db/transaction.js'
import { AppError, badRequest, conflict, forbidden, unauthorized } from '../../lib/errors.js'
import { DAY, MIN, maskEmail, maskMobile } from '../../lib/misc.js'
import { getContext } from '../../lib/context.js'
import { assertLiveSession } from '../../middleware/auth.js'
import { audit, securityEvent } from '../audit/service.js'
import { effectiveRights } from '../rbac/service.js'
import { Device, LoginEvent, type SecuritySettings } from '../security/model.js'
import { getSettings, raiseAlert, recordLogin } from '../security/service.js'
import { User, publicUser, type UserDoc } from '../users/model.js'
import { burnPasswordCheck, checkPassword, preparePassword } from '../users/password.js'
import { LoginChallenge, Session, type LoginChallengeDoc, type RevokeReason } from './model.js'
import { checkCaptcha, issueOtp, verifyOtp, type IssuedOtp } from './otp.js'
import { hashRefresh, newRefreshToken, refreshMatches, refreshSessionId, signAccessToken } from './tokens.js'

export type ClientInfo = { deviceIdentifier: string; device: string; platform: string; location?: string; rooted?: boolean; ip?: string; userAgent?: string }

export type StepResult =
  | { step: 'mfa'; challengeId: string; method: string; otp: IssuedOtp }
  | { step: 'device_verification'; challengeId: string; otp: IssuedOtp }
  | { step: 'session_conflict'; challengeId: string; transferAllowed: true; activeOn: { device: string; ip?: string; since: Date }[] }
  | { step: 'password_change'; challengeId: string; reason: 'must_change' | 'expired' }
  | ({ step: 'done' } & Awaited<ReturnType<typeof finishLogin>>)

const CHALLENGE_TTL = 15 * MIN
const actorOf = (u: Pick<UserDoc, 'userId' | 'name' | 'role'>) => ({ userId: u.userId, name: u.name, role: u.role })
const isField = (role: Role) => FIELD_ROLES.includes(role)

async function findByIdentity(identity: string) {
  const v = identity.trim()
  const digits = v.replace(/\D/g, '')
  if (/^[6-9]\d{9}$/.test(digits) && !v.includes('@')) return User.findOne({ mobile: digits }).select('+passwordHash +passwordHistory')
  return User.findOne({ email: v.toLowerCase() }).select('+passwordHash +passwordHistory')
}

/**
 * Lockout length: `lockoutMinutes` doubled for every consecutive lockout (exponential back-off), capped at 24 h.
 * 0 → no timed unlock (an Admin unlocks; password reset by OTP also unlocks).
 */
export function lockoutMinutesFor(p: Pick<SecuritySettings, 'lockoutMinutes'>, lockCount = 1) {
  if (p.lockoutMinutes <= 0) return 0
  return Math.min(24 * 60, p.lockoutMinutes * 2 ** Math.max(0, Math.min(10, lockCount - 1)))
}
const lockedUntil = (user: Pick<UserDoc, 'lockedAt' | 'lockCount'>, p: SecuritySettings) => {
  const m = lockoutMinutesFor(p, user.lockCount || 1)
  return m > 0 && user.lockedAt ? new Date(new Date(user.lockedAt).getTime() + m * MIN) : null
}
/** Lock the account after too many failures (consecutive lockouts back off exponentially). */
async function lockAccount(user: UserDoc, reason: string) {
  // RBAC phase 1: the one Super Admin is never locked out (it is the only account that can manage access). Failed
  // attempts still count (CAPTCHA keeps applying) and the security alert is still raised by the caller.
  if (user.role === 'Super Admin' && !user.superAdminConflict) {
    await securityEvent({ entity: 'User', ref: user.userId, action: 'Lockout skipped (Super Admin is never locked)', detail: reason, outcome: 'failure', actor: { userId: user.userId, name: user.name, role: user.role } })
    return
  }
  await User.updateOne({ userId: user.userId }, { $set: { status: 'Locked', lockedAt: new Date(), lockReason: reason }, $inc: { lockCount: 1 } })
}

/** Auto-unlock when the policy has a timed lockout. */
async function applyAutoUnlock(user: UserDoc & { save?: unknown }, p: SecuritySettings) {
  const until = user.status === 'Locked' ? lockedUntil(user, p) : null
  if (until && Date.now() >= until.getTime()) {
    await User.updateOne({ userId: user.userId }, { $set: { status: 'Active', failedAttempts: 0 }, $unset: { lockedAt: 1, lockReason: 1 } })
    await securityEvent({ entity: 'User', ref: user.userId, action: 'Account auto-unlocked', detail: `Lockout period of ${lockoutMinutesFor(p, user.lockCount || 1)} min elapsed`, actor: { userId: 'SYSTEM', name: 'System', role: 'System' } })
    user.status = 'Active'
    user.failedAttempts = 0
  }
}

const loginRecord = (u: UserDoc, c: Pick<ClientInfo, 'ip' | 'location' | 'device'>, status: 'Success' | 'Failed' | 'Blocked' | 'MFA Failed' | 'Locked', reason?: string, sessionId?: string) =>
  recordLogin({ userId: u.userId, name: u.name, ip: c.ip, location: c.location, device: c.device, status, reason, sessionId })

/** Blocked (admin block, with reason) and Disabled accounts cannot sign in. */
async function assertActive(user: UserDoc, client: Pick<ClientInfo, 'ip' | 'location' | 'device'>) {
  if (user.status === 'Active') return
  await loginRecord(user, client, 'Blocked', `Account ${user.status}`)
  if (user.status === 'Blocked') throw forbidden('Your account has been blocked by your Admin. Contact your Admin.', 'ACCOUNT_BLOCKED')
  throw forbidden(`Your account is ${user.status.toLowerCase()}. Contact your Admin.`, 'ACCOUNT_INACTIVE')
}

/** In-memory failure counter for unknown identities (decoy for the account-enumeration case; 15-min window). */
const decoyFailures = new Map<string, { n: number; at: number }>()
function decoyFailure(identity: string): number {
  const k = identity.trim().toLowerCase().slice(0, 120)
  const now = Date.now()
  const cur = decoyFailures.get(k)
  const n = cur && now - cur.at < 15 * MIN ? cur.n + 1 : 1
  decoyFailures.set(k, { n, at: now })
  if (decoyFailures.size > 10_000) for (const [key, v] of decoyFailures) if (now - v.at > 15 * MIN) decoyFailures.delete(key)
  return n
}

/** Decoy OTP-login challenges (never sent anywhere), so verify answers like a real one. */
const decoyChallenges = new Map<string, { n: number; until: number }>()
function rememberDecoy(id: string, validityMinutes: number) {
  const now = Date.now()
  decoyChallenges.set(id, { n: 0, until: now + validityMinutes * MIN })
  if (decoyChallenges.size > 10_000) for (const [k, v] of decoyChallenges) if (v.until < now) decoyChallenges.delete(k)
}

// ── Step 1: password ────────────────────────────────────────────────────
export async function login(input: { identity: string; password: string; captchaId?: string; captchaAnswer?: string }, client: ClientInfo): Promise<StepResult> {
  const p = await getSettings()
  const user = await findByIdentity(input.identity)
  if (!user) {
    await burnPasswordCheck(input.password)
    await securityEvent({ entity: 'Login', ref: input.identity.slice(0, 80), action: 'Login failed – unknown account', outcome: 'failure', actor: { userId: 'ANONYMOUS', name: 'Anonymous', role: 'System' } })
    // Same countdown / CAPTCHA hints as a real account, so responses don't reveal whether the account exists.
    const n = decoyFailure(input.identity)
    throw unauthorized('Incorrect mobile / email or password', 'INVALID_CREDENTIALS', { attemptsLeft: Math.max(0, p.maxFailedAttempts - n), captchaRequired: n >= p.captchaAfterAttempts })
  }
  await applyAutoUnlock(user, p)
  if (user.status === 'Locked') {
    // no account enumeration / lock probing: a locked account answers like a wrong password unless the password is right
    if (!(await checkPassword(input.password, user.passwordHash))) {
      await loginRecord(user, client, 'Locked', 'Account locked (wrong password)')
      throw unauthorized('Incorrect mobile / email or password', 'INVALID_CREDENTIALS', { attemptsLeft: 0 })
    }
    await loginRecord(user, client, 'Locked', 'Account locked')
    const until = lockedUntil(user, p)
    throw new AppError(423, 'ACCOUNT_LOCKED', until ? `Account locked until ${until.toISOString()}` : 'Your account is locked. Contact your Admin to unlock it, or reset your password.', { until, reason: user.lockReason })
  }
  await assertActive(user, client)
  const captchaRequired = user.failedAttempts >= p.captchaAfterAttempts
  if (captchaRequired) {
    if (!input.captchaId && !input.captchaAnswer) throw badRequest('Please complete the CAPTCHA', { captchaRequired: true }, 'CAPTCHA_REQUIRED')
    if (!(await checkCaptcha(input.captchaId, input.captchaAnswer, client.ip))) throw badRequest('CAPTCHA answer is incorrect', { captchaRequired: true }, 'CAPTCHA_INVALID')
  }
  if (!(await checkPassword(input.password, user.passwordHash))) {
    const updated = await User.findOneAndUpdate({ userId: user.userId }, { $inc: { failedAttempts: 1 } }, { new: true })
    const n = updated!.failedAttempts
    if (n >= p.maxFailedAttempts) {
      await lockAccount(user, `${n} failed password attempts`)
      await loginRecord(user, client, 'Locked', 'Max failed attempts reached')
      await raiseAlert({ kind: 'Repeated failed logins', userId: user.userId, name: user.name, detail: `${n} wrong passwords from ${client.ip ?? 'unknown IP'} — account locked for ${lockoutMinutesFor(p, (user.lockCount ?? 0) + 1) || 'until unlocked'} min`, severity: 'High' })
      await securityEvent({ entity: 'User', ref: user.userId, action: 'Account locked', detail: `${n} failed password attempts`, outcome: 'failure', actor: actorOf(user) })
      // same answer as any wrong password (the lock is only revealed to someone who knows the password)
      throw unauthorized('Incorrect mobile / email or password', 'INVALID_CREDENTIALS', { attemptsLeft: 0, captchaRequired: n >= p.captchaAfterAttempts })
    }
    await loginRecord(user, client, 'Failed', 'Wrong password')
    await securityEvent({ entity: 'Login', ref: user.userId, action: 'Login failed – wrong password', outcome: 'failure', actor: actorOf(user) })
    throw unauthorized('Incorrect mobile / email or password', 'INVALID_CREDENTIALS', { attemptsLeft: p.maxFailedAttempts - n, captchaRequired: n >= p.captchaAfterAttempts })
  }
  if (user.failedAttempts || user.lockCount) await User.updateOne({ userId: user.userId }, { failedAttempts: 0, lockCount: 0 })
  const ch = await LoginChallenge.create({
    challengeId: randomUUID(), userId: user.userId, deviceIdentifier: client.deviceIdentifier, device: client.device, platform: client.platform,
    ip: client.ip, userAgent: client.userAgent, location: client.location, expiresAt: new Date(Date.now() + CHALLENGE_TTL),
    flags: client.rooted ? ['rooted'] : [],
  })
  return nextStep(ch, (await User.findOne({ userId: user.userId }).select('+passwordHash +passwordHistory').lean())!)
}

async function loadChallenge(challengeId: string) {
  const ch = await LoginChallenge.findOne({ challengeId })
  if (!ch || ch.expiresAt.getTime() < Date.now()) throw unauthorized('Your sign-in attempt has expired. Please sign in again.', 'CHALLENGE_EXPIRED')
  const user = await User.findOne({ userId: ch.userId }).select('+passwordHash +passwordHistory').lean()
  if (!user || user.status !== 'Active') {
    await ch.deleteOne()
    if (user?.status === 'Blocked') throw forbidden('Your account has been blocked by your Admin. Contact your Admin.', 'ACCOUNT_BLOCKED')
    throw forbidden('Your account is not active', 'ACCOUNT_INACTIVE')
  }
  return { ch, user }
}

type Ch = HydratedDocument<LoginChallengeDoc>
const once = async (ch: Ch, flag: string, fn: () => Promise<unknown>) => {
  if (ch.flags.includes(flag)) return
  ch.flags.push(flag)
  await fn()
}

/** Active sessions of the account on OTHER devices (same device = same session slot). */
async function conflictingSessions(userId: string, deviceIdentifier: string, p: SecuritySettings) {
  const since = new Date(Date.now() - p.sessionIdleMinutes * MIN)
  return Session.find({ userId, status: 'Active', lastSeenAt: { $gte: since }, deviceIdentifier: { $ne: deviceIdentifier } }).lean()
}

/** Decide (and perform the one-shot side effects of) the next step. Mirrors frontend `nextRoute`. */
async function nextStep(ch: Ch, user: UserDoc): Promise<StepResult> {
  const p = await getSettings()
  const client = { ip: ch.ip, location: ch.location, device: ch.device }
  try {
    // 1) MFA
    if (!ch.mfaDone) {
      // an admin MFA reset (mfaEnrolled = false) forces the OTP step even when the policy skips MFA for the role
      if ((p.mfaRequired[user.role] ?? true) || user.mfaEnrolled === false) {
        let otp: IssuedOtp | undefined
        await once(ch, 'mfa-sent', async () => {
          otp = await issueOtp(user, 'mfa', p)
        })
        await ch.save()
        return { step: 'mfa', challengeId: ch.challengeId, method: user.mfaMethod, otp: otp ?? { channel: 'Email', sentTo: '', expiresAt: new Date(), resendsLeft: 0 } }
      }
      ch.mfaDone = true
      ch.mfaMethod = 'Not required by policy'
    }
    // 2) Device binding
    if (!ch.deviceDone) {
      const r = await resolveDevice(ch, user, p)
      if (r) {
        await ch.save()
        return r
      }
    }
    // 3) Single active session
    if (!ch.sessionDone) {
      const others = await conflictingSessions(user.userId, ch.deviceIdentifier, p)
      if (others.length) {
        const first = others[0]!
        if (p.secondSystem === 'Block') {
          await once(ch, 'second-system', async () => {
            await loginRecord(user, client, 'Blocked', `Second-system login blocked — active on ${first.device}`)
            await raiseAlert({ kind: 'Second-system login', userId: user.userId, name: user.name, detail: `Sign-in attempt from ${ch.device} (${ch.ip}) while active on ${first.device} (${first.ip}) — blocked`, severity: 'High' })
          })
          throw conflict('You are already signed in on another system. Sign out there first.', 'SESSION_CONFLICT', { transferAllowed: false, activeOn: others.map((o) => ({ device: o.device, ip: o.ip, since: o.startedAt })) })
        }
        if (p.secondSystem === 'Approved Session Transfer' && !ch.flags.includes('transfer-approved')) {
          await ch.save()
          return { step: 'session_conflict', challengeId: ch.challengeId, transferAllowed: true, activeOn: others.map((o) => ({ device: o.device, ip: o.ip, since: o.startedAt })) }
        }
        await once(ch, 'second-system', () =>
          raiseAlert({ kind: 'Second-system login', userId: user.userId, name: user.name, detail: `New sign-in on ${ch.device} (${ch.ip}); previous session on ${first.device} ended`, severity: 'Medium' }),
        )
      }
      ch.sessionDone = true
    }
    // 4) Forced / expired password change
    const expired = p.passwordExpiryDays > 0 && Date.now() - new Date(user.passwordChangedAt).getTime() > p.passwordExpiryDays * DAY
    if (!ch.pwChanged && (user.mustChangePassword || expired)) {
      await ch.save()
      return { step: 'password_change', challengeId: ch.challengeId, reason: user.mustChangePassword ? 'must_change' : 'expired' }
    }
    const done = await finishLogin(ch, user)
    return { step: 'done', ...done }
  } catch (err) {
    if (err instanceof AppError && !ch.$isDeleted()) await ch.save().catch(() => undefined)
    throw err
  }
}

/** Device binding (§8). Returns a step when the device needs verification; throws when blocked. */
async function resolveDevice(ch: Ch, user: UserDoc, p: SecuritySettings): Promise<StepResult | null> {
  if (!p.deviceBinding) {
    ch.deviceDone = true
    return null
  }
  const client = { ip: ch.ip, location: ch.location, device: ch.device }
  if (ch.flags.includes('rooted') && p.blockRootedDevices) {
    await once(ch, 'device-rooted', async () => {
      await loginRecord(user, client, 'Blocked', 'Rooted / jail-broken device')
      await raiseAlert({ kind: 'Unauthorized device change', userId: user.userId, name: user.name, detail: `Sign-in from a rooted device (${ch.device}, ${ch.ip})`, severity: 'High' })
    })
    throw forbidden('Sign-in from rooted or jail-broken devices is not allowed.', 'DEVICE_ROOTED')
  }
  const devs = await Device.find({ userId: user.userId, deviceIdentifier: ch.deviceIdentifier }).lean()
  const reg = devs.find((d) => d.status === 'Registered')
  if (reg) {
    await Device.updateOne({ deviceId: reg.deviceId }, { lastSeenAt: new Date() })
    ch.deviceDone = true
    return null
  }
  if (devs.some((d) => d.status === 'Rejected' || d.status === 'Deactivated')) {
    await once(ch, 'device-rejected', async () => {
      await loginRecord(user, client, 'Blocked', 'Device rejected / deactivated by Admin')
      await raiseAlert({ kind: 'Unauthorized device change', userId: user.userId, name: user.name, detail: `Sign-in from a rejected / deactivated device (${ch.device}, ${ch.ip})`, severity: 'High' })
    })
    throw forbidden('This device was rejected or deactivated by your Admin.', 'DEVICE_REJECTED')
  }
  const pending = devs.some((d) => d.status === 'Pending Approval')
  const field = isField(user.role)
  const waiting = async (): Promise<never> => {
    await once(ch, 'device-waiting', async () => {
      await loginRecord(user, client, 'Blocked', 'Device awaiting Admin approval')
      const hasOther = await Device.exists({ userId: user.userId, status: 'Registered' })
      if (hasOther) await raiseAlert({ kind: 'Unauthorized device change', userId: user.userId, name: user.name, detail: `New device ${ch.device} tried to sign in; waiting for Admin approval`, severity: 'Medium' })
    })
    throw forbidden('This device is waiting for Admin approval. Try again after it is approved.', 'DEVICE_APPROVAL_PENDING')
  }
  if (pending && p.deviceChangeNeedsApproval && field) return waiting()
  if (p.newDeviceVerification && !ch.deviceVerified) {
    let otp: IssuedOtp | undefined
    await once(ch, 'device-new', async () => {
      await raiseAlert({ kind: 'New device', userId: user.userId, name: user.name, detail: `Sign-in from a new device: ${ch.device} · ${ch.ip} · ${ch.location ?? 'location n/a'}`, severity: 'Medium' })
      otp = await issueOtp(user, 'device', p)
    })
    return { step: 'device_verification', challengeId: ch.challengeId, otp: otp ?? { channel: 'Email', sentTo: '', expiresAt: new Date(), resendsLeft: 0 } }
  }
  const addDevice = async (status: 'Registered' | 'Pending Approval', approvedBy?: string) => {
    const d = await Device.create({
      deviceId: await nextId('DEV', 4, 100), userId: user.userId, deviceIdentifier: ch.deviceIdentifier, platform: ch.platform, model: ch.device,
      attestation: 'Not supported', rooted: false, status, approvedBy, registeredAt: new Date(), lastSeenAt: new Date(),
    })
    await securityEvent({ entity: 'Device', ref: d.deviceId, action: status === 'Registered' ? 'Device registered' : 'Device registration requested', detail: `${ch.device} · ${ch.deviceIdentifier}`, actor: actorOf(user) })
  }
  if (!p.deviceChangeNeedsApproval) {
    await addDevice('Registered', p.newDeviceVerification ? 'Self (OTP verified)' : 'Auto (policy)')
    ch.deviceDone = true
    return null
  }
  if (!pending) await addDevice('Pending Approval')
  if (field) return waiting()
  ch.deviceDone = true // office role: continue; device stays Pending Approval for the Admin
  return null
}

/** Create the session (revoking any other one — single active session) and issue tokens. */
async function finishLogin(ch: Ch, user: UserDoc) {
  const p = await getSettings()
  const sessionId = await nextId('SES', 6, 7000)
  const refresh = newRefreshToken(sessionId)
  await withTransaction(async () => {
    const revoked = await Session.updateMany(
      { userId: user.userId, status: 'Active' },
      { status: 'Revoked', revokedAt: new Date(), revokedReason: 'LOGGED_IN_ELSEWHERE' satisfies RevokeReason },
      sess(),
    )
    await Session.create(
      [{
        sessionId, userId: user.userId, name: user.name, role: user.role, deviceIdentifier: ch.deviceIdentifier, device: ch.device, ip: ch.ip, userAgent: ch.userAgent,
        location: ch.location, mfaMethod: ch.mfaMethod, startedAt: new Date(), lastSeenAt: new Date(), refreshHash: refresh.hash,
        refreshExpiresAt: new Date(Date.now() + p.refreshTokenDays * DAY), status: 'Active',
      }],
      sess(),
    )
    await User.updateOne({ userId: user.userId }, { lastLoginAt: new Date(), failedAttempts: 0 }, sess())
    // the challenge is consumed exactly once: a parallel request finishing the same challenge gets no second session
    const consumed = await LoginChallenge.deleteOne({ challengeId: ch.challengeId }, sess())
    if (!consumed.deletedCount) throw unauthorized('Your sign-in attempt has expired. Please sign in again.', 'CHALLENGE_EXPIRED')
    await audit({
      category: 'security', entity: 'Session', ref: sessionId, action: 'Signed in',
      detail: `2nd factor: ${ch.mfaMethod ?? '—'} · ${ch.device}${revoked.modifiedCount ? ` · ended ${revoked.modifiedCount} previous session(s)` : ''}`, actor: actorOf(user),
    })
  })
  await loginRecord(user, { ip: ch.ip, location: ch.location, device: ch.device }, 'Success', undefined, sessionId)
  const ctx = getContext()
  if (ctx) ctx.auditWritten = true
  const accessToken = signAccessToken({ sub: user.userId, sid: sessionId, role: user.role, name: user.name }, p.accessTokenMinutes)
  return {
    accessToken,
    refreshToken: refresh.token,
    tokenType: 'Bearer' as const,
    expiresIn: p.accessTokenMinutes * 60,
    sessionId,
    idleTimeoutMinutes: p.sessionIdleMinutes,
    user: publicUser(user),
    // `user` was loaded before this sign-in, so its lastLoginAt is the previous sign-in (shown as "Last login").
    previousLoginAt: user.lastLoginAt ?? null,
    rights: await effectiveRights(user.role),
  }
}

// ── Steps 2–4 ───────────────────────────────────────────────────────────
export async function verifyMfa(challengeId: string, code: string) {
  const { ch, user } = await loadChallenge(challengeId)
  if (ch.mfaDone) return nextStep(ch, user)
  const p = await getSettings()
  try {
    await verifyOtp(user, 'mfa', code, p)
  } catch (err) {
    await loginRecord(user, ch, 'MFA Failed', (err as AppError).code ?? 'Wrong OTP')
    throw err
  }
  ch.mfaDone = true
  ch.mfaMethod = user.mfaMethod
  await reEnrolIfReset(user)
  return nextStep(ch, user)
}

/** First successful OTP verification after an admin MFA reset re-enrols the user. */
async function reEnrolIfReset(user: UserDoc) {
  if (user.mfaEnrolled !== false) return
  await User.updateOne({ userId: user.userId }, { $set: { mfaEnrolled: true }, $unset: { mfaResetAt: 1, mfaResetBy: 1 } })
  await securityEvent({ entity: 'User', ref: user.userId, action: 'MFA re-enrolled', detail: user.mfaMethod, actor: actorOf(user) })
  user.mfaEnrolled = true
}

// ── OTP-only sign-in (no password; only for roles allowed by policy `allowOtpOnlyLogin`) ──
export type OtpLoginStart = { step: 'otp_login'; challengeId: string; otp: IssuedOtp }
const otpLoginAllowed = (p: SecuritySettings, role: Role) => p.allowOtpOnlyLogin?.[role] ?? false
const OTP_LOGIN_OFF = 'Sign-in with a one-time code is not enabled for your account. Use your password.'

/**
 * Step 1 of OTP-only sign-in: the identity gets a one-time code (SMS / email, as for MFA). Unknown identities get an
 * indistinguishable response (no challenge is created). Locked / blocked / inactive accounts and roles whose policy
 * does not allow OTP-only sign-in are refused. The code replaces password + MFA; the device, single-session and
 * forced-password-change steps that follow are the normal ones.
 */
export async function startOtpLogin(identity: string, client: ClientInfo): Promise<OtpLoginStart> {
  const p = await getSettings()
  const user = await findByIdentity(identity)
  // Unknown, locked, blocked / inactive accounts all get the same decoy challenge (no enumeration); the real reason is logged.
  const decoy = () => {
    const email = identity.includes('@')
    const challengeId = randomUUID()
    rememberDecoy(challengeId, p.otpValidityMinutes)
    return { step: 'otp_login' as const, challengeId, otp: { channel: email ? ('Email' as const) : ('SMS' as const), sentTo: email ? maskEmail(identity.trim().toLowerCase()) : maskMobile(identity.replace(/\D/g, '').slice(-10)), expiresAt: new Date(Date.now() + p.otpValidityMinutes * MIN), resendsLeft: p.otpResendLimit } }
  }
  if (!user) {
    await securityEvent({ entity: 'Login', ref: identity.slice(0, 80), action: 'OTP sign-in requested – unknown account', outcome: 'failure', actor: { userId: 'ANONYMOUS', name: 'Anonymous', role: 'System' } })
    return decoy()
  }
  await applyAutoUnlock(user, p)
  if (user.status === 'Locked') {
    await loginRecord(user, client, 'Locked', 'OTP sign-in requested on a locked account')
    return decoy()
  }
  if (user.status !== 'Active') {
    await loginRecord(user, client, 'Blocked', `OTP sign-in requested – account ${user.status}`)
    return decoy()
  }
  if (!otpLoginAllowed(p, user.role)) {
    await loginRecord(user, client, 'Blocked', 'OTP-only sign-in not allowed for this role')
    return decoy() // the role's policy is not revealed; staff sign in with password + OTP
  }
  const ch = await LoginChallenge.create({
    challengeId: randomUUID(), userId: user.userId, deviceIdentifier: client.deviceIdentifier, device: client.device, platform: client.platform,
    ip: client.ip, userAgent: client.userAgent, location: client.location, expiresAt: new Date(Date.now() + CHALLENGE_TTL),
    flags: ['otp-login', ...(client.rooted ? ['rooted'] : [])],
  })
  const otp = await issueOtp(user.toObject(), 'login', p)
  await securityEvent({ entity: 'User', ref: user.userId, action: 'OTP sign-in code issued', detail: `${otp.channel} → ${otp.sentTo}`, actor: actorOf(user) })
  return { step: 'otp_login', challengeId: ch.challengeId, otp }
}

/** Step 2 of OTP-only sign-in. Wrong codes count towards the account lockout (maxFailedAttempts) like wrong passwords. */
export async function verifyOtpLogin(challengeId: string, code: string) {
  const raw = await LoginChallenge.findOne({ challengeId }, { flags: 1 }).lean()
  if (!raw || !raw.flags.includes('otp-login')) {
    // Decoy challenges (unknown / locked / inactive accounts) answer exactly like a real wrong code, incl. the lockout.
    const d = decoyChallenges.get(challengeId)
    if (d) {
      const p = await getSettings()
      d.n += 1
      if (d.n >= p.maxFailedAttempts) {
        decoyChallenges.delete(challengeId)
        const mins = lockoutMinutesFor(p, 1)
        throw new AppError(423, 'ACCOUNT_LOCKED', mins > 0 ? `Too many failed attempts. Account locked for ${mins} minutes.` : 'Too many failed attempts. Your account is locked — contact your Admin.', { reason: 'max_failed_attempts' })
      }
      throw new AppError(400, 'OTP_INVALID', 'Incorrect code', { attemptsLeft: Math.max(0, p.otpVerifyAttempts - d.n), accountAttemptsLeft: p.maxFailedAttempts - d.n })
    }
    throw badRequest('Incorrect code', undefined, 'OTP_INVALID')
  }
  const { ch, user } = await loadChallenge(challengeId)
  if (ch.mfaDone) return nextStep(ch, user)
  const p = await getSettings()
  if (!otpLoginAllowed(p, user.role)) throw forbidden(OTP_LOGIN_OFF, 'OTP_LOGIN_NOT_ALLOWED')
  const client = { ip: ch.ip, location: ch.location, device: ch.device }
  try {
    await verifyOtp(user, 'login', code, p)
  } catch (err) {
    await loginRecord(user, client, 'Failed', `OTP sign-in: ${(err as AppError).code ?? 'wrong code'}`)
    if (err instanceof AppError && err.code === 'OTP_INVALID') {
      const n = (await User.findOneAndUpdate({ userId: user.userId }, { $inc: { failedAttempts: 1 } }, { new: true }))!.failedAttempts
      if (n >= p.maxFailedAttempts) {
        await lockAccount(user, `${n} failed sign-in attempts (OTP)`)
        await loginRecord(user, client, 'Locked', 'Max failed attempts reached (OTP sign-in)')
        await raiseAlert({ kind: 'Repeated failed logins', userId: user.userId, name: user.name, detail: `${n} wrong sign-in codes from ${ch.ip ?? 'unknown IP'} — account locked`, severity: 'High' })
        await securityEvent({ entity: 'User', ref: user.userId, action: 'Account locked', detail: `${n} failed sign-in attempts (OTP)`, outcome: 'failure', actor: actorOf(user) })
        await ch.deleteOne()
        const mins = lockoutMinutesFor(p, (user.lockCount ?? 0) + 1)
        throw new AppError(423, 'ACCOUNT_LOCKED', mins > 0 ? `Too many failed attempts. Account locked for ${mins} minutes.` : 'Too many failed attempts. Your account is locked — contact your Admin.', { reason: 'max_failed_attempts' })
      }
      throw new AppError(400, 'OTP_INVALID', 'Incorrect code', { ...((err.details as object | undefined) ?? {}), accountAttemptsLeft: p.maxFailedAttempts - n })
    }
    throw err
  }
  if (user.failedAttempts) await User.updateOne({ userId: user.userId }, { failedAttempts: 0 })
  ch.mfaDone = true
  ch.mfaMethod = `OTP-only sign-in (${user.mfaMethod})`
  await reEnrolIfReset(user)
  return nextStep(ch, user)
}

export async function verifyDevice(challengeId: string, code: string) {
  const { ch, user } = await loadChallenge(challengeId)
  if (!ch.mfaDone) throw badRequest('Complete the MFA step first', undefined, 'STEP_ORDER')
  const p = await getSettings()
  await verifyOtp(user, 'device', code, p)
  ch.deviceVerified = true
  return nextStep(ch, user)
}

export async function resendOtp(challengeId: string, purpose: 'mfa' | 'device' | 'login') {
  const { ch, user } = await loadChallenge(challengeId)
  if (purpose === 'login' && (!ch.flags.includes('otp-login') || ch.mfaDone)) throw badRequest('No sign-in code pending', undefined, 'STEP_ORDER')
  if (purpose === 'mfa' && ch.flags.includes('otp-login')) throw badRequest('Use purpose "login" for an OTP sign-in', undefined, 'STEP_ORDER')
  if (purpose === 'mfa' && ch.mfaDone) throw badRequest('MFA already completed', undefined, 'STEP_ORDER')
  if (purpose === 'device' && (!ch.mfaDone || ch.deviceDone)) throw badRequest('No device verification pending', undefined, 'STEP_ORDER')
  return { challengeId, otp: await issueOtp(user, purpose, await getSettings()) }
}

/** Approved Session Transfer: end the session on the other system and continue here. */
export async function transferSession(challengeId: string) {
  const { ch, user } = await loadChallenge(challengeId)
  const p = await getSettings()
  if (p.secondSystem !== 'Approved Session Transfer') throw forbidden('Session transfer is not allowed by the security policy', 'TRANSFER_NOT_ALLOWED')
  if (!ch.mfaDone || !ch.deviceDone) throw badRequest('Complete the earlier sign-in steps first', undefined, 'STEP_ORDER')
  if (!ch.flags.includes('transfer-approved')) ch.flags.push('transfer-approved')
  await securityEvent({ entity: 'User', ref: user.userId, action: 'Session transfer confirmed', detail: `→ ${ch.device} (${ch.ip})`, actor: actorOf(user) })
  return nextStep(ch, user)
}

export async function changePasswordOnLogin(challengeId: string, newPassword: string) {
  const { ch, user } = await loadChallenge(challengeId)
  if (!ch.mfaDone || !ch.deviceDone || !ch.sessionDone) throw badRequest('Complete the earlier sign-in steps first', undefined, 'STEP_ORDER')
  const p = await getSettings()
  const { hash, history } = await preparePassword(newPassword, user, p)
  await User.updateOne({ userId: user.userId }, { passwordHash: hash, passwordHistory: history, passwordChangedAt: new Date(), mustChangePassword: false })
  await securityEvent({ entity: 'User', ref: user.userId, action: 'Password changed at sign-in', actor: actorOf(user) })
  ch.pwChanged = true
  return nextStep(ch, { ...user, mustChangePassword: false, passwordChangedAt: new Date() })
}

// ── Tokens / sessions ───────────────────────────────────────────────────
export async function refresh(refreshToken: string) {
  const sessionId = refreshSessionId(refreshToken)
  const s = await Session.findOne({ sessionId }).select('+refreshHash +prevRefreshHash')
  if (!s) throw unauthorized('Invalid refresh token', 'TOKEN_INVALID')
  if (s.status === 'Active' && s.prevRefreshHash && refreshMatches(refreshToken, s.prevRefreshHash)) {
    // a rotated-out token was presented again → token theft suspected: kill the session
    s.status = 'Revoked'
    s.revokedAt = new Date()
    s.revokedReason = 'REFRESH_REUSE'
    await s.save()
    await raiseAlert({ kind: 'Suspicious session', userId: s.userId, name: s.name, detail: `Refresh token reuse detected on session ${s.sessionId} — session ended`, severity: 'High' })
    await securityEvent({ entity: 'Session', ref: s.sessionId, action: 'Refresh token reuse – session revoked', outcome: 'failure', actor: { userId: s.userId, name: s.name, role: s.role } })
    throw unauthorized('Your session was ended for security reasons. Please sign in again.', 'SESSION_REVOKED', { reason: 'REFRESH_REUSE' })
  }
  await assertLiveSession(sessionId)
  if (!refreshMatches(refreshToken, s.refreshHash)) throw unauthorized('Invalid refresh token', 'TOKEN_INVALID')
  if (s.refreshExpiresAt && s.refreshExpiresAt.getTime() < Date.now()) {
    await Session.updateOne({ sessionId }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'EXPIRED' })
    throw unauthorized('Your session has expired. Please sign in again.', 'SESSION_REVOKED', { reason: 'EXPIRED' })
  }
  const user = await User.findOne({ userId: s.userId }).lean()
  if (!user || user.status !== 'Active') throw unauthorized('Your account is not active', 'ACCOUNT_INACTIVE')
  const p = await getSettings()
  const next = newRefreshToken(sessionId)
  // atomic rotation: only the request that still sees the presented token as current wins; a concurrent second use
  // of the same token finds it rotated out and is treated as token reuse (session revoked)
  const rotated = await Session.findOneAndUpdate({ sessionId, status: 'Active', refreshHash: hashRefresh(refreshToken) }, { $set: { refreshHash: next.hash, prevRefreshHash: hashRefresh(refreshToken), lastSeenAt: new Date() } })
  if (!rotated) {
    await Session.updateOne({ sessionId, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'REFRESH_REUSE' })
    await raiseAlert({ kind: 'Suspicious session', userId: s.userId, name: s.name, detail: `Concurrent refresh token use on session ${s.sessionId} — session ended`, severity: 'High' })
    await securityEvent({ entity: 'Session', ref: s.sessionId, action: 'Refresh token reuse – session revoked', outcome: 'failure', actor: { userId: s.userId, name: s.name, role: s.role } })
    throw unauthorized('Your session was ended for security reasons. Please sign in again.', 'SESSION_REVOKED', { reason: 'REFRESH_REUSE' })
  }
  return {
    accessToken: signAccessToken({ sub: user.userId, sid: sessionId, role: user.role, name: user.name }, p.accessTokenMinutes),
    refreshToken: next.token,
    tokenType: 'Bearer' as const,
    expiresIn: p.accessTokenMinutes * 60,
  }
}

export async function logout(sessionId: string) {
  await withTransaction(async () => {
    await Session.updateOne({ sessionId, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'LOGOUT' }, sess())
    await LoginEvent.updateOne({ sessionId, logoutAt: { $exists: false } }, { logoutAt: new Date() }, sess())
    await audit({ category: 'security', entity: 'Session', ref: sessionId, action: 'Signed out' })
  })
}

export async function changePassword(userId: string, sessionId: string, currentPassword: string, newPassword: string) {
  const user = await User.findOne({ userId }).select('+passwordHash +passwordHistory').lean()
  if (!user) throw unauthorized()
  if (!(await checkPassword(currentPassword, user.passwordHash))) throw badRequest('Current password is incorrect', undefined, 'INVALID_CURRENT_PASSWORD')
  const p = await getSettings()
  const { hash, history } = await preparePassword(newPassword, user, p)
  await withTransaction(async () => {
    await User.updateOne({ userId }, { passwordHash: hash, passwordHistory: history, passwordChangedAt: new Date(), mustChangePassword: false }, sess())
    await Session.updateMany({ userId, status: 'Active', sessionId: { $ne: sessionId } }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'PASSWORD_CHANGED' }, sess())
    await audit({ category: 'security', entity: 'User', ref: userId, action: 'Password changed' })
  })
}

const FORGOT_RESPONSE = { sent: true as const, message: 'If an active account matches, a verification code has been sent to its registered email / mobile.' }
/** Always the same response shape (no channel / masked address) — unknown, inactive and active accounts look alike. */
export async function forgotPassword(identity: string) {
  const user = await findByIdentity(identity)
  if (!user || !['Active', 'Locked'].includes(user.status)) {
    await securityEvent({ entity: 'Login', ref: identity.slice(0, 80), action: 'Password reset requested – unknown / inactive account', outcome: 'failure', actor: { userId: 'ANONYMOUS', name: 'Anonymous', role: 'System' } })
    return { ...FORGOT_RESPONSE }
  }
  try {
    const otp = await issueOtp(user.toObject(), 'reset', await getSettings())
    await securityEvent({ entity: 'User', ref: user.userId, action: 'Password reset code issued', detail: `${otp.channel} → ${otp.sentTo}`, actor: actorOf(user) })
    return { ...FORGOT_RESPONSE, ...(otp.devOtp ? { devOtp: otp.devOtp } : {}) }
  } catch (err) {
    // resend limit / OTP restriction would reveal the account — log it, answer the same way
    await securityEvent({ entity: 'User', ref: user.userId, action: 'Password reset code not issued', detail: (err as AppError).code ?? (err as Error).message, outcome: 'failure', actor: actorOf(user) })
    return { ...FORGOT_RESPONSE }
  }
}

const RESET_FAILED = () => badRequest('Invalid or expired code', undefined, 'OTP_INVALID')
/**
 * Reset with the emailed / SMS code. Every failure (unknown account, no / used / expired / wrong code, restriction)
 * answers with the same OTP_INVALID error. Wrong codes count per code (otpVerifyAttempts → restriction) AND towards
 * the account's maxFailedAttempts. A successful reset unlocks a locked account.
 */
export async function resetPassword(identity: string, code: string, newPassword: string) {
  const user = await findByIdentity(identity)
  if (!user || !['Active', 'Locked'].includes(user.status)) throw RESET_FAILED()
  const p = await getSettings()
  try {
    await verifyOtp(user.toObject(), 'reset', code, p)
  } catch (err) {
    if (err instanceof AppError && err.code === 'OTP_INVALID') {
      const n = (await User.findOneAndUpdate({ userId: user.userId }, { $inc: { failedAttempts: 1 } }, { new: true }))!.failedAttempts
      if (n >= p.maxFailedAttempts && user.status !== 'Locked') {
        await lockAccount(user, `${n} failed attempts (password reset code)`)
        await raiseAlert({ kind: 'Repeated failed logins', userId: user.userId, name: user.name, detail: `${n} wrong password-reset codes — account locked`, severity: 'High' })
      }
    }
    await securityEvent({ entity: 'User', ref: user.userId, action: 'Password reset failed', detail: (err as AppError).code ?? 'error', outcome: 'failure', actor: actorOf(user) })
    throw RESET_FAILED()
  }
  const { hash, history } = await preparePassword(newPassword, user, p)
  await withTransaction(async () => {
    await User.updateOne(
      { userId: user.userId },
      { $set: { passwordHash: hash, passwordHistory: history, passwordChangedAt: new Date(), mustChangePassword: false, failedAttempts: 0, lockCount: 0, ...(user.status === 'Locked' ? { status: 'Active' } : {}) }, $unset: { lockedAt: 1, lockReason: 1, otpRestrictedUntil: 1 } },
      sess(),
    )
    await Session.updateMany({ userId: user.userId, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'PASSWORD_CHANGED' }, sess())
    await audit({ category: 'security', entity: 'User', ref: user.userId, action: user.status === 'Locked' ? 'Password reset with OTP (account unlocked)' : 'Password reset with OTP', actor: actorOf(user) })
  })
  return { reset: true as const, stillLocked: false, unlocked: user.status === 'Locked' }
}

export async function me(userId: string, sessionId: string) {
  const user = await User.findOne({ userId }).lean()
  if (!user) throw unauthorized()
  const s = await Session.findOne({ sessionId }).lean()
  const p = await getSettings()
  return {
    user: publicUser(user),
    rights: await effectiveRights(user.role),
    session: s && { sessionId: s.sessionId, device: s.device, ip: s.ip, startedAt: s.startedAt, lastSeenAt: s.lastSeenAt, idleTimeoutMinutes: p.sessionIdleMinutes },
    watermark: p.watermarkEnabled ? `${user.name} · ${user.userId}` : null,
  }
}
