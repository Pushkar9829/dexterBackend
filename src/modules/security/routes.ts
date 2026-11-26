import { Router } from 'express'
import { z } from 'zod'
import { ROLES } from '../../config/constants.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireSecurityAdmin } from '../../middleware/rbac.js'
import { Session } from '../auth/model.js'
import { Device, DEVICE_STATUSES, LoginEvent, SECOND_SYSTEM, SecurityAlert } from './model.js'
import * as svc from './service.js'

/** Security administration — Super Admin / Admin only (routeBlock /governance/security-admin). */
export const securityRouter = Router()
securityRouter.use(requireSecurityAdmin)

const settingsPatch = z
  .object({
    minPasswordLength: z.number().int().min(8).max(64),
    requireUpper: z.boolean(),
    requireLower: z.boolean(),
    requireNumber: z.boolean(),
    requireSpecial: z.boolean(),
    passwordExpiryDays: z.number().int().min(0).max(3650),
    passwordHistory: z.number().int().min(0).max(24),
    maxFailedAttempts: z.number().int().min(1).max(20),
    lockoutMinutes: z.number().int().min(0).max(10080),
    captchaAfterAttempts: z.number().int().min(1).max(20),
    otpValidityMinutes: z.number().int().min(1).max(5), // spec: max 5
    otpResendLimit: z.number().int().min(0).max(10),
    otpVerifyAttempts: z.number().int().min(1).max(10),
    otpRestrictMinutes: z.number().int().min(1).max(1440),
    smsOtpEnabled: z.boolean(),
    emailOtpEnabled: z.boolean(),
    totpEnabled: z.boolean(),
    passkeyEnabled: z.boolean(),
    mfaRequired: z.record(z.string(), z.boolean()),
    allowOtpOnlyLogin: z.record(z.enum(ROLES), z.boolean()),
    sessionIdleMinutes: z.number().int().min(1).max(480),
    accessTokenMinutes: z.number().int().min(1).max(120),
    refreshTokenDays: z.number().int().min(1).max(90),
    secondSystem: z.enum(SECOND_SYSTEM),
    deviceBinding: z.boolean(),
    deviceChangeNeedsApproval: z.boolean(),
    blockRootedDevices: z.boolean(),
    ipRiskMonitoring: z.boolean(),
    newDeviceVerification: z.boolean(),
    watermarkEnabled: z.boolean(),
    auditRetentionDays: z.number().int().min(365).max(36500),
    backupFrequency: z.enum(['Hourly', 'Every 6 hours', 'Daily', 'Weekly']),
    rpoHours: z.number().min(0).max(168),
    rtoHours: z.number().min(0).max(168),
    alertRecipients: z.array(z.string().email()).max(20),
  })
  .partial()
  .strict()

securityRouter.get('/settings', async (_req, res) => {
  res.json(await svc.getSettings())
})
securityRouter.patch('/settings', validate({ body: settingsPatch }), async (req, res) => {
  res.json(await svc.updateSettings(req.valid.body))
})

securityRouter.post('/users/:userId/unlock', validate({ body: z.object({ reason: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(await svc.unlockUser(String(req.params.userId), req.valid.body.reason))
})

const deviceQuery = paginationQuery.extend({ userId: z.string().optional(), status: z.enum(DEVICE_STATUSES).optional() })
securityRouter.get('/devices', validate({ query: deviceQuery }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(Device, { ...pickFilters(q, ['userId', 'status']), ...textFilter(q.q, ['model', 'deviceIdentifier', 'deviceId']) }, q, { defaultSort: '-registeredAt' }))
})
const decision = validate({ body: z.object({ note: z.string().max(300).optional() }) })
securityRouter.post('/devices/:deviceId/approve', decision, async (req, res) => {
  res.json(await svc.decideDevice(String(req.params.deviceId), 'approve', req.valid.body.note))
})
securityRouter.post('/devices/:deviceId/reject', decision, async (req, res) => {
  res.json(await svc.decideDevice(String(req.params.deviceId), 'reject', req.valid.body.note))
})
securityRouter.post('/devices/:deviceId/deactivate', decision, async (req, res) => {
  res.json(await svc.decideDevice(String(req.params.deviceId), 'deactivate', req.valid.body.note))
})

const sessionQuery = paginationQuery.extend({ userId: z.string().optional(), status: z.enum(['Active', 'Revoked']).optional() })
securityRouter.get('/sessions', validate({ query: sessionQuery }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(Session, { ...pickFilters(q, ['userId', 'status']), ...textFilter(q.q, ['name', 'device', 'ip']) }, q, { defaultSort: '-startedAt' }))
})
securityRouter.post('/sessions/:sessionId/terminate', async (req, res) => {
  res.json(await svc.terminateSession(String(req.params.sessionId)))
})

const loginQuery = paginationQuery.extend({ userId: z.string().optional(), status: z.enum(['Success', 'Failed', 'Blocked', 'MFA Failed', 'Locked']).optional() })
securityRouter.get('/login-events', validate({ query: loginQuery }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(LoginEvent, { ...pickFilters(q, ['userId', 'status']), ...textFilter(q.q, ['name', 'ip', 'device']) }, q, { defaultSort: '-at' }))
})

const alertQuery = paginationQuery.extend({ status: z.enum(['Open', 'Acknowledged', 'Resolved']).optional(), severity: z.enum(['High', 'Medium', 'Low']).optional(), userId: z.string().optional() })
securityRouter.get('/alerts', validate({ query: alertQuery }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(SecurityAlert, { ...pickFilters(q, ['status', 'severity', 'userId']), ...textFilter(q.q, ['name', 'detail', 'kind']) }, q, { defaultSort: '-at' }))
})
securityRouter.patch('/alerts/:alertId', validate({ body: z.object({ status: z.enum(['Acknowledged', 'Resolved']) }) }), async (req, res) => {
  res.json(await svc.updateAlert(String(req.params.alertId), req.valid.body.status))
})
