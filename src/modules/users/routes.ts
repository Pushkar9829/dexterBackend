import { Router } from 'express'
import { limitedTo, requireAccess } from '../access/enforce.js'
import { z } from 'zod'
import { ROLES } from '../../config/constants.js'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { MFA_METHODS, USER_STATUSES, User, publicUser } from './model.js'
import * as svc from './service.js'

export const usersRouter = Router()

const mobile = z.string().trim().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit Indian mobile number')
const createBody = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().email(),
  mobile,
  role: z.enum(ROLES),
  franchiseId: z.string().trim().max(40).optional(),
  employeeId: z.string().trim().max(40).optional(),
  mfaMethod: z.enum(MFA_METHODS).optional(),
  temporaryPassword: z.string().min(8).max(200).optional(),
})
const updateBody = createBody.omit({ temporaryPassword: true }).partial().strict()

usersRouter.get('/', requireRight('Users', 'View'), validate({ query: paginationQuery.extend({ role: z.enum(ROLES).optional(), status: z.enum(USER_STATUSES).optional(), franchiseId: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(User, { ...pickFilters(q, ['role', 'status', 'franchiseId']), ...textFilter(q.q, ['name', 'email', 'mobile', 'userId']) }, q, { defaultSort: 'userId' }))
})
usersRouter.get('/:userId', requireRight('Users', 'View'), async (req, res) => {
  const u = await User.findOne({ userId: String(req.params.userId) }).lean()
  if (!u) throw notFound('User')
  res.json(publicUser(u))
})
usersRouter.post('/', requireRight('Users', 'Create'), validate({ body: createBody }), async (req, res) => {
  res.status(201).json(await svc.createUser(req.valid.body))
})
usersRouter.patch('/:userId', requireRight('Users', 'Edit'), validate({ body: updateBody }), async (req, res) => {
  res.json(await svc.updateUser(String(req.params.userId), req.valid.body))
})
const reason = validate({ body: z.object({ reason: z.string().max(300).optional() }) })
// phase 4: account security through identity.user-security (Control = disable / enable / block / unblock, Edit = MFA / password reset)
const ACCOUNT_CONTROL = requireAccess('identity.user-security', 'Control', limitedTo(['Super Admin', 'Admin']))
const CREDENTIAL_RESET = requireAccess('identity.user-security', 'Edit', limitedTo(['Super Admin', 'Admin']))
usersRouter.post('/:userId/disable', ACCOUNT_CONTROL, reason, async (req, res) => {
  res.json(await svc.setUserStatus(String(req.params.userId), 'Disabled', req.valid.body.reason))
})
usersRouter.post('/:userId/enable', ACCOUNT_CONTROL, reason, async (req, res) => {
  res.json(await svc.setUserStatus(String(req.params.userId), 'Active', req.valid.body.reason))
})
const mandatoryReason = validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) })
usersRouter.post('/:userId/block', ACCOUNT_CONTROL, mandatoryReason, async (req, res) => {
  res.json(await svc.blockUser(String(req.params.userId), req.valid.body.reason))
})
usersRouter.post('/:userId/unblock', ACCOUNT_CONTROL, mandatoryReason, async (req, res) => {
  res.json(await svc.unblockUser(String(req.params.userId), req.valid.body.reason))
})
usersRouter.post('/:userId/mfa/reset', CREDENTIAL_RESET, validate({ body: z.object({ reason: z.string().trim().min(3).max(300), mfaMethod: z.enum(MFA_METHODS).optional() }) }), async (req, res) => {
  res.json(await svc.resetMfa(String(req.params.userId), req.valid.body))
})
usersRouter.post('/:userId/reset-password', CREDENTIAL_RESET, async (req, res) => {
  res.json(await svc.adminResetPassword(String(req.params.userId)))
})
