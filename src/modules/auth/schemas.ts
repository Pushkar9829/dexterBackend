import { z } from 'zod'

const otp = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code')
const challengeId = z.string().uuid()

export const loginBody = z.object({
  identity: z.string().trim().min(3).max(120),
  password: z.string().min(1).max(200),
  deviceId: z.string().trim().min(3).max(120),
  deviceName: z.string().trim().max(120).optional(),
  platform: z.enum(['Android', 'iOS', 'Windows', 'macOS', 'Linux', 'Web']).default('Web'),
  location: z.string().trim().max(200).optional(),
  rooted: z.boolean().optional(),
  captchaId: z.string().max(64).optional(),
  captchaAnswer: z.string().max(10).optional(),
})
export const otpBody = z.object({ challengeId, code: otp })
export const challengeBody = z.object({ challengeId })
export const resendBody = z.object({ challengeId, purpose: z.enum(['mfa', 'device', 'login']).default('mfa') })
export const otpLoginStartBody = loginBody.omit({ password: true, captchaId: true, captchaAnswer: true })
export const changeOnLoginBody = z.object({ challengeId, newPassword: z.string().min(1).max(200) })
export const refreshBody = z.object({ refreshToken: z.string().min(10).max(300) })
export const changePasswordBody = z.object({ currentPassword: z.string().min(1).max(200), newPassword: z.string().min(1).max(200) })
export const policyCheckBody = z.object({ password: z.string().max(200) })
export const forgotBody =z.object({ identity: z.string().trim().min(3).max(120) })
export const resetBody = z.object({ identity: z.string().trim().min(3).max(120), code: otp, newPassword: z.string().min(1).max(200) })
