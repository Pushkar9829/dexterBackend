// Regression tests for the security review fixes (platform part): user takeover / escalation, file IDOR,
// OTP races + per-identity limits, lockout back-off + CAPTCHA provider, enumeration, refresh rotation race,
// CSV formula injection, XLSX bombs, RazorpayX attempt references.
import express from 'express'
import request from 'supertest'
import { deflateRawSync } from 'node:zlib'
import ExcelJS from 'exceljs'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { csvCell, formulaSafe } from '../src/lib/csv.js'
import { assertRowCap, assertSafeXlsx } from '../src/lib/xlsxGuard.js'
import { Otp, Session } from '../src/modules/auth/model.js'
import { identityLimiter } from '../src/modules/auth/routes.js'
import { lockoutMinutesFor } from '../src/modules/auth/service.js'
import { bindFiles, domainOf, newFileId } from '../src/modules/files/access.js'
import { StoredFile } from '../src/modules/files/model.js'
import { Employee } from '../src/modules/employees/model.js'
import { parseXlsx } from '../src/modules/payout/monthly/csv.js'
import { SecurityAlert } from '../src/modules/security/model.js'
import { getSettings, invalidateSettingsCache, updateSettings } from '../src/modules/security/service.js'
import { User } from '../src/modules/users/model.js'
import { buildNeftCsv, mapRazorpayStatus, parseReferenceId, RazorpayXPayout } from '../src/providers/bankpayout.js'
import { DevArithmeticCaptcha, SiteVerifyCaptcha, selectCaptcha } from '../src/providers/captcha.js'
import { ConsoleEmailProvider } from '../src/providers/email.js'
import { providers, setProviders } from '../src/providers/index.js'
import { parseEnv } from '../src/config/env.js'
import { EMAIL, P, api, auth, login, startLogin, useSeededDb } from './helpers.js'

useSeededDb({ withNetwork: false })

const PDF = Buffer.from('%PDF-1.4\n% test document\n')
const upload = async (token: string, meta: Record<string, string> = {}) => {
  let r = api().post(`${P}/files`).set(auth(token))
  for (const [k, v] of Object.entries(meta)) r = r.field(k, v)
  const res = await r.attach('file', PDF, 'doc.pdf')
  expect(res.status).toBe(201)
  return res.body.fileId as string
}

let sa: string, admin: string, sub: string, fin: string, legal: string
beforeAll(async () => {
  ;[sa, admin, sub, fin, legal] = (await Promise.all([EMAIL.superAdmin, EMAIL.admin, EMAIL.subAdmin, EMAIL.finance, EMAIL.legal].map(async (e) => (await login(e)).token))) as [string, string, string, string, string]
})

describe('#1 user edit: no takeover / privilege escalation by a Sub-Admin', () => {
  it('Sub-Admin cannot edit an Admin account (contact, MFA) nor link itself to another employee', async () => {
    expect((await api().patch(`${P}/users/USR-002`).set(auth(sub)).send({ email: 'attacker@evil.test' })).body.error.code).toBe('ROLE_ESCALATION')
    expect((await api().patch(`${P}/users/USR-002`).set(auth(sub)).send({ mfaMethod: 'SMS OTP' })).body.error.code).toBe('ROLE_ESCALATION')
    expect((await api().patch(`${P}/users/USR-007`).set(auth(sub)).send({ employeeId: 'EMP-001' })).body.error.code).toBe('SELF_EMPLOYEE_CHANGE')
    expect((await User.findOne({ userId: 'USR-002' }).lean())!.email).toBe(EMAIL.admin)
  })

  it('Sub-Admin may edit plain fields of a non-admin user, but not privileged fields or the sign-in contact', async () => {
    expect((await api().patch(`${P}/users/USR-008`).set(auth(sub)).send({ name: 'Deepak J' })).status).toBe(200)
    expect((await api().patch(`${P}/users/USR-008`).set(auth(sub)).send({ mfaMethod: 'SMS OTP' })).body.error.code).toBe('PRIVILEGED_FIELD')
    expect((await api().patch(`${P}/users/USR-008`).set(auth(sub)).send({ employeeId: 'EMP-005' })).body.error.code).toBe('PRIVILEGED_FIELD')
    expect((await api().patch(`${P}/users/USR-008`).set(auth(sub)).send({ email: 'deepak.new@dexterindia.in' })).body.error.code).toBe('CONTACT_CHANGE_RESTRICTED')
  })

  it('an employee already linked to a login cannot be linked again; admins cannot change their own employee link', async () => {
    expect((await api().patch(`${P}/users/USR-008`).set(auth(admin)).send({ employeeId: 'EMP-001' })).body.error.code).toBe('EMPLOYEE_LINKED')
    expect((await api().patch(`${P}/users/USR-002`).set(auth(admin)).send({ employeeId: 'EMP-005' })).body.error.code).toBe('SELF_EMPLOYEE_CHANGE')
  })

  it('security-admin contact change: sessions ended, High alert, previous email notified', async () => {
    const mail = new ConsoleEmailProvider()
    const prev = providers.email
    setProviders({ email: mail })
    try {
      const mis = await login(EMAIL.mis)
      const r = await api().patch(`${P}/users/USR-008`).set(auth(admin)).send({ email: 'deepak.joshi2@dexterindia.in' })
      expect(r.status).toBe(200)
      expect(r.body.sessionsEnded).toBeGreaterThanOrEqual(1)
      expect((await Session.findOne({ sessionId: mis.sessionId }).lean())!.status).toBe('Revoked')
      expect(await SecurityAlert.countDocuments({ kind: 'Contact change', userId: 'USR-008', severity: 'High' })).toBe(1)
      expect(mail.outbox.some((m) => m.to.includes(EMAIL.mis) && /sign-in email/.test(m.text))).toBe(true)
      await api().patch(`${P}/users/USR-008`).set(auth(admin)).send({ email: EMAIL.mis }).expect(200)
    } finally {
      setProviders({ email: prev })
    }
  })
})

describe('#4 file downloads are authorised by the owning module; new ids are not guessable', () => {
  it('new file ids look like FIL-<12 base32>; generator is random', async () => {
    const id = await upload(fin, { purpose: 'ac-change-request' })
    expect(id).toMatch(/^FIL-[A-Z0-9]{12}$/)
    expect(new Set(Array.from({ length: 50 }, newFileId)).size).toBe(50)
  })

  it('finance document: uploader / Finance / security admin can read; Legal cannot; legacy sequential ids still resolve', async () => {
    const id = await upload(fin, { purpose: 'ac-change-request', entity: 'FinanceRecord' })
    expect((await api().get(`${P}/files/${id}/download`).set(auth(fin))).status).toBe(200)
    expect((await api().get(`${P}/files/${id}/download`).set(auth(admin))).status).toBe(200)
    const denied = await api().get(`${P}/files/${id}/download`).set(auth(legal))
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe('FILE_FORBIDDEN')
    expect((await api().get(`${P}/files/${id}`).set(auth(legal))).status).toBe(403)
    expect((await api().get(`${P}/files/${id}/url`).set(auth(legal))).status).toBe(403)
    // a legacy id (sequential) keeps working for an allowed reader
    await StoredFile.updateOne({ fileId: id }, { fileId: 'FIL-000777' })
    expect((await api().get(`${P}/files/FIL-000777/download`).set(auth(fin))).status).toBe(200)
  })

  it('legal document: Legal can read, Finance cannot', async () => {
    const id = await upload(legal, { purpose: 'legal', entity: 'LegalDocument' })
    expect((await api().get(`${P}/files/${id}/download`).set(auth(fin))).status).toBe(403)
    expect((await api().get(`${P}/files/${id}/download`).set(auth(legal))).status).toBe(200)
  })

  it('unknown owner: only the uploader and security admins (others get 404); bindFiles tags untagged files once', async () => {
    const id = await upload(fin)
    expect((await api().get(`${P}/files/${id}/download`).set(auth(legal))).status).toBe(404)
    expect((await api().get(`${P}/files/${id}/download`).set(auth(sub))).status).toBe(404)
    expect((await api().get(`${P}/files/${id}/download`).set(auth(sa))).status).toBe(200)
    await bindFiles([id], 'FinanceRecord', 'GST-1')
    await bindFiles([id], 'LegalDocument', 'LEG-1') // never re-tags
    const f = (await StoredFile.findOne({ fileId: id }).lean())!
    expect(f).toMatchObject({ entity: 'FinanceRecord', ref: 'GST-1' })
    expect(domainOf(f)!.name).toBe('Finance')
    expect((await api().get(`${P}/files/${id}/download`).set(auth(legal))).status).toBe(403)
  })
})

describe('#6 OTP verification is race-safe; per-identity limiter', () => {
  it('parallel wrong guesses never exceed otpVerifyAttempts; the right code is refused afterwards', async () => {
    const p = await getSettings()
    const s = await startLogin(EMAIL.projectHead)
    expect(s.body.step).toBe('mfa')
    const wrong = s.body.otp.devOtp === '000000' ? '111111' : '000000'
    const rs = await Promise.all(Array.from({ length: 20 }, () => api().post(`${P}/auth/mfa/verify`).send({ challengeId: s.body.challengeId, code: wrong })))
    const invalid = rs.filter((r) => r.body.error?.code === 'OTP_INVALID').length
    expect(invalid).toBeLessThanOrEqual(p.otpVerifyAttempts - 1)
    expect(rs.every((r) => ['OTP_INVALID', 'OTP_RESTRICTED', 'OTP_USED'].includes(r.body.error?.code))).toBe(true)
    const otp = (await Otp.findOne({ userId: 'USR-006', purpose: 'mfa' }).lean())!
    expect(otp.attempts).toBeLessThanOrEqual(p.otpVerifyAttempts)
    expect((await api().post(`${P}/auth/mfa/verify`).send({ challengeId: s.body.challengeId, code: s.body.otp.devOtp })).status).toBe(429)
    await User.updateOne({ userId: 'USR-006' }, { $unset: { otpRestrictedUntil: 1 } })
  })

  it('a correct code is accepted only once even when sent in parallel', async () => {
    const s = await startLogin(EMAIL.projectHead)
    const rs = await Promise.all(Array.from({ length: 5 }, () => api().post(`${P}/auth/mfa/verify`).send({ challengeId: s.body.challengeId, code: s.body.otp.devOtp })))
    expect(rs.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1)
  })

  it('identityLimiter keys on the account (email / mobile / challenge), not the IP', async () => {
    const app = express()
    app.use(express.json())
    app.post('/x', identityLimiter(2, 60_000), (_req, res) => {
      res.json({ ok: true })
    })
    const hit = (body: object) => request(app).post('/x').send(body)
    expect((await hit({ identity: 'A@x.in' })).status).toBe(200)
    expect((await hit({ identity: ' a@x.in ' })).status).toBe(200)
    const third = await hit({ identity: 'a@X.in' })
    expect(third.status).toBe(429)
    expect(third.body.error.code).toBe('RATE_LIMITED')
    expect((await hit({ identity: 'b@x.in' })).status).toBe(200)
    expect((await hit({ identity: '9876543210' })).status).toBe(200)
    expect((await hit({ identity: '+91 98765 43210' })).status).toBe(200)
    expect((await hit({ identity: '98765-43210' })).status).toBe(429)
    expect((await hit({ challengeId: 'c1' })).status).toBe(200)
  })

  it('TRUST_PROXY defaults to false', () => {
    const e = parseEnv({ JWT_ACCESS_SECRET: 'x'.repeat(40), OTP_PEPPER: 'y'.repeat(20) })
    expect(e.success && e.data.TRUST_PROXY).toBe(false)
  })
})

describe('#7 lockout: temporary with exponential back-off; reset by OTP unlocks; CAPTCHA provider', () => {
  it('back-off doubles per consecutive lockout, capped at 24 h; 0 = admin unlock only', () => {
    expect(lockoutMinutesFor({ lockoutMinutes: 30 }, 1)).toBe(30)
    expect(lockoutMinutesFor({ lockoutMinutes: 30 }, 2)).toBe(60)
    expect(lockoutMinutesFor({ lockoutMinutes: 30 }, 3)).toBe(120)
    expect(lockoutMinutesFor({ lockoutMinutes: 30 }, 20)).toBe(1440)
    expect(lockoutMinutesFor({ lockoutMinutes: 0 }, 3)).toBe(0)
  })

  it('locks for 30 min, auto-unlocks after it, second lockout lasts 60 min; OTP password reset unlocks', async () => {
    expect((await getSettings()).lockoutMinutes).toBe(30)
    const id = EMAIL.engineer
    const fail = async () => {
      for (let i = 0; i < 5; i++) {
        let extra = {}
        const u = (await User.findOne({ email: id }).lean())!
        if (u.failedAttempts >= 3) {
          const c = await api().get(`${P}/auth/captcha`)
          extra = { captchaId: c.body.captchaId, captchaAnswer: c.body.devAnswer }
        }
        const r = await startLogin(id, { password: 'Wrong@pass123', extra })
        expect(r.status).toBe(401) // the lock itself is never revealed to a wrong password (#9)
      }
    }
    await fail()
    let u = (await User.findOne({ email: id }).lean())!
    expect(u).toMatchObject({ status: 'Locked', lockCount: 1 })
    const locked = await startLogin(id)
    expect(locked.status).toBe(423)
    const until = new Date(locked.body.error.details.until).getTime()
    expect(Math.round((until - new Date(u.lockedAt!).getTime()) / 60_000)).toBe(30)
    // lockout elapsed without a successful sign-in → the next lockout is twice as long
    await User.updateOne({ email: id }, { lockedAt: new Date(Date.now() - 31 * 60_000) })
    await fail()
    u = (await User.findOne({ email: id }).lean())!
    expect(u).toMatchObject({ status: 'Locked', lockCount: 2 })
    const again = await startLogin(id)
    expect(again.status).toBe(423)
    expect(Math.round((new Date(again.body.error.details.until).getTime() - new Date(u.lockedAt!).getTime()) / 60_000)).toBe(60)
    // reset password with the emailed code → unlocked
    const f = await api().post(`${P}/auth/password/forgot`).send({ identity: id })
    const r = await api().post(`${P}/auth/password/reset`).send({ identity: id, code: f.body.devOtp, newPassword: 'Engineer#Reset2026' })
    expect(r.body).toMatchObject({ reset: true, stillLocked: false, unlocked: true })
    u = (await User.findOne({ email: id }).lean())!
    expect(u).toMatchObject({ status: 'Active', failedAttempts: 0, lockCount: 0 })
    expect((await startLogin(id, { password: 'Engineer#Reset2026' })).status).toBe(200)
  })

  it('CAPTCHA providers: dev arithmetic (single use) and siteverify (Turnstile / reCAPTCHA) fail closed', async () => {
    const dev = new DevArithmeticCaptcha()
    const c = await dev.challenge()
    expect(c).toMatchObject({ provider: 'dev', question: expect.stringMatching(/^What is \d+ \+ \d+\?$/) })
    expect(await dev.verify({ captchaId: c.captchaId, answer: c.devAnswer })).toBe(true)
    expect(await dev.verify({ captchaId: c.captchaId, answer: c.devAnswer })).toBe(false)
    const calls: { url: string; body: string }[] = []
    const fetchOk = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: String(init?.body) })
      return new Response(JSON.stringify({ success: String(init?.body).includes('response=good') }), { status: 200 })
    })
    const t = new SiteVerifyCaptcha('turnstile', { siteKey: 'site', secretKey: 'secret' }, fetchOk)
    expect(await t.challenge()).toEqual({ provider: 'turnstile', siteKey: 'site' })
    expect(await t.verify({ answer: 'good', ip: '1.2.3.4' })).toBe(true)
    expect(await t.verify({ answer: 'bad' })).toBe(false)
    expect(await t.verify({})).toBe(false)
    expect(calls[0]!.url).toContain('challenges.cloudflare.com')
    expect(calls[0]!.body).toContain('secret=secret')
    const broken = new SiteVerifyCaptcha('recaptcha', { siteKey: 's', secretKey: 'k', minScore: 0.5 }, vi.fn(async () => { throw new Error('network down') }))
    expect(await broken.verify({ answer: 'x' })).toBe(false)
    const lowScore = new SiteVerifyCaptcha('recaptcha', { siteKey: 's', secretKey: 'k', minScore: 0.5 }, vi.fn(async () => new Response(JSON.stringify({ success: true, score: 0.2 }))))
    expect(await lowScore.verify({ answer: 'x' })).toBe(false)
    const base = { JWT_ACCESS_SECRET: 'x'.repeat(40), OTP_PEPPER: 'y'.repeat(20) }
    expect(selectCaptcha(parseEnv(base).data!)).toBeInstanceOf(DevArithmeticCaptcha)
    expect(parseEnv({ ...base, CAPTCHA_PROVIDER: 'turnstile' }).success).toBe(false)
    expect(selectCaptcha(parseEnv({ ...base, CAPTCHA_PROVIDER: 'turnstile', CAPTCHA_SITE_KEY: 'a', CAPTCHA_SECRET_KEY: 'b' }).data!)).toBeInstanceOf(SiteVerifyCaptcha)
  })
})

describe('#9 account enumeration', () => {
  it('forgot-password answers with the same shape for known and unknown identities', async () => {
    const known = await api().post(`${P}/auth/password/forgot`).send({ identity: EMAIL.legal })
    const unknown = await api().post(`${P}/auth/password/forgot`).send({ identity: 'ghost@nowhere.in' })
    const strip = (b: Record<string, unknown>) => {
      const { devOtp: _d, ...rest } = b
      return rest
    }
    expect(strip(known.body)).toEqual(unknown.body)
    expect(known.body.channel).toBeUndefined()
    expect(known.body.sentTo).toBeUndefined()
  })

  it('password reset fails uniformly (unknown account / wrong code / no code)', async () => {
    const a = await api().post(`${P}/auth/password/reset`).send({ identity: 'ghost@nowhere.in', code: '123456', newPassword: 'Ghost#Pass2026x' })
    const b = await api().post(`${P}/auth/password/reset`).send({ identity: EMAIL.legal, code: '000001', newPassword: 'Legal#Pass2026x' })
    const c = await api().post(`${P}/auth/password/reset`).send({ identity: EMAIL.projectHead, code: '000001', newPassword: 'Head#Pass2026xx' })
    for (const r of [a, b, c]) {
      expect(r.status).toBe(400)
      expect(r.body.error).toMatchObject({ code: 'OTP_INVALID', message: 'Invalid or expired code' })
    }
  })

  it('a locked account answers a wrong password like any wrong password', async () => {
    await User.updateOne({ email: EMAIL.ops }, { status: 'Locked', lockedAt: new Date(), lockCount: 1 })
    const wrong = await startLogin(EMAIL.ops, { password: 'Wrong@pass123' })
    expect(wrong.status).toBe(401)
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS')
    expect((await startLogin(EMAIL.ops)).status).toBe(423)
    await User.updateOne({ email: EMAIL.ops }, { status: 'Active', failedAttempts: 0, lockCount: 0, $unset: { lockedAt: 1 } })
  })
})

describe('#13 refresh rotation is atomic', () => {
  it('two concurrent uses of one refresh token: one wins, the other is treated as reuse (session revoked)', async () => {
    const s = await login(EMAIL.projectHead)
    const [a, b] = await Promise.all([0, 1].map(() => api().post(`${P}/auth/refresh`).send({ refreshToken: s.refreshToken })))
    const statuses = [a!.status, b!.status].sort()
    expect(statuses).toEqual([200, 401])
    const loser = a!.status === 401 ? a! : b!
    expect(loser.body.error.details.reason).toBe('REFRESH_REUSE')
    expect((await Session.findOne({ sessionId: s.sessionId }).lean())!.status).toBe('Revoked')
  })
})

describe('#11 CSV formula injection', () => {
  it('shared guard prefixes = + - @ TAB CR; plain numbers stay numeric; NEFT file uses it', () => {
    expect(formulaSafe('=1+1')).toBe("'=1+1")
    expect(formulaSafe('+91')).toBe("'+91")
    expect(formulaSafe('@SUM(A1)')).toBe("'@SUM(A1)")
    expect(formulaSafe('\tcmd')).toBe("'\tcmd")
    expect(formulaSafe('-12.50')).toBe('-12.50')
    expect(csvCell('-cmd|calc')).toBe("'-cmd|calc")
    expect(csvCell('a,"b"')).toBe('"a,""b"""')
    const csv = buildNeftCsv({ batchRef: 'B1', debitAccount: '123', paymentMode: 'NEFT', valueDate: '2026-11-26', items: [{ ref: 'PL1', beneficiaryName: '=HYPERLINK("http://x")', accountNo: '123456789012', ifsc: 'HDFC0000001', amountPaise: 150000, narration: '@evil' }] })
    const row = csv.split('\n')[1]!
    expect(row).toContain(`"'=HYPERLINK(""http://x"")"`)
    expect(row).toContain("'@evil")
    expect(row).toContain('1500.00')
  })
})

describe('#12 XLSX decompression bomb', () => {
  /** Minimal zip writer (deflate) — optionally lies about the uncompressed size in the headers. */
  function zip(entries: { name: string; data: Buffer; claimSize?: number }[]) {
    const locals: Buffer[] = []
    const centrals: Buffer[] = []
    let offset = 0
    for (const e of entries) {
      const comp = deflateRawSync(e.data)
      const name = Buffer.from(e.name)
      const size = e.claimSize ?? e.data.length
      const lh = Buffer.alloc(30)
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(name.length, 26)
      locals.push(lh, name, comp)
      const ch = Buffer.alloc(46)
      ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42)
      centrals.push(ch, name)
      offset += 30 + name.length + comp.length
    }
    const cd = Buffer.concat(centrals)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
    return Buffer.concat([...locals, cd, eocd])
  }

  it('refuses a workbook that inflates beyond 50 MB — even when the headers lie about the size', async () => {
    const big = Buffer.alloc(60 * 1024 * 1024)
    const honest = zip([{ name: '[Content_Types].xml', data: Buffer.from('<x/>') }, { name: 'xl/worksheets/sheet1.xml', data: big }])
    expect(() => assertSafeXlsx(honest)).toThrow(/expands beyond/)
    const liar = zip([{ name: 'xl/worksheets/sheet1.xml', data: big, claimSize: 1000 }])
    expect(() => assertSafeXlsx(liar)).toThrow(/expands beyond/)
    await expect(parseXlsx(liar)).rejects.toMatchObject({ code: 'XLSX_TOO_LARGE' })
    const manySheets = zip(Array.from({ length: 51 }, (_, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from('<x/>') })))
    expect(() => assertSafeXlsx(manySheets)).toThrow(/too many sheets/)
    expect(() => assertRowCap(50_001)).toThrow(/too many rows/)
    expect(() => assertRowCap(50_000)).not.toThrow()
  })

  it('a normal workbook still parses', async () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Payout')
    ws.addRow(['ATM ID', 'Cash'])
    ws.addRow(['DXAB1234', 1500])
    const buf = Buffer.from(await wb.xlsx.writeBuffer())
    expect(assertSafeXlsx(buf).sheets).toBe(1)
    expect(await parseXlsx(buf)).toEqual([['ATM ID', 'Cash'], ['DXAB1234', '1500']])
  })
})

describe('#8 RazorpayX: one reference per attempt', () => {
  it('reference_id carries the attempt; provider payout id per attempt; webhook / poll statuses carry both', async () => {
    expect(parseReferenceId('PL0000001:2')).toEqual({ ref: 'PL0000001', attempt: 2 })
    expect(parseReferenceId('PL0000001')).toEqual({ ref: 'PL0000001' })
    expect(mapRazorpayStatus({ id: 'pout_1', reference_id: 'PL0000001:3', status: 'reversed' })).toMatchObject({ ref: 'PL0000001', attempt: 3, providerPayoutId: 'pout_1', status: 'Failed' })
    const sent: any[] = []
    const rzp = new RazorpayXPayout({ keyId: 'k', keySecret: 's', accountNumber: '2323230000000000', baseUrl: 'https://rzp.test/v1' }, vi.fn(async (_url: string, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body))
      sent.push(b)
      return new Response(JSON.stringify({ id: `pout_${b.reference_id}`, status: 'queued' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    const f = await rzp.submit({ batchRef: 'B1', debitAccount: 'x', paymentMode: 'NEFT', valueDate: '2026-11-26', items: [{ ref: 'PL0000001', beneficiaryName: 'A', accountNo: '123456789012', ifsc: 'HDFC0000001', amountPaise: 100, narration: 'n', attempt: 2 }] })
    expect(sent[0].reference_id).toBe('PL0000001:2')
    expect(f.providerIds).toEqual({ PL0000001: 'pout_PL0000001:2' })
  })
})

describe('employees linked when created (#1 follow-up)', () => {
  it('creating a user for an employee that already has a login is refused', async () => {
    const e = (await Employee.findOne({ employeeId: 'EMP-001' }).lean())!
    expect(e).toBeTruthy()
    const r = await api().post(`${P}/users`).set(auth(admin)).send({ name: 'Twin Login', email: 'twin@dexterindia.in', mobile: '9811100099', role: 'MIS Team', employeeId: 'EMP-001' })
    expect(r.body.error.code).toBe('EMPLOYEE_LINKED')
  })
  it('settings cache helper still works after the test mutations', async () => {
    await updateSettings({ lockoutMinutes: 30 })
    invalidateSettingsCache()
    expect((await getSettings()).lockoutMinutes).toBe(30)
  })
})
