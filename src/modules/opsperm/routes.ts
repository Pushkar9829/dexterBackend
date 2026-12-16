import { Router } from 'express'
import { z } from 'zod'
import { validate } from '../../lib/validate.js'
import { requireAccessReader } from '../../middleware/rbac.js'
import { requirePermissionAdmin } from '../access/superAdmin.js'
import { OPS_ACTIONS, OPS_MODULES, OPS_ROLES } from '../rbac/defaults.js'
import { Employee } from '../employees/model.js'
import { addOpsOverride, getOpsPermissions, setOpsCell, setOpsUserRoles } from '../rbac/service.js'
import { notFound } from '../../lib/errors.js'
import { ROLES } from '../../config/constants.js'
import { User } from '../users/model.js'
import { effectiveOpsRights, opsAllowed, removeOpsOverride, resetOpsDefaults } from './service.js'

/** /ops-permissions — §17 matrix: effective rights for anyone, administration for Super Admin / Admin (audited). */
export const opsPermRouter = Router()

opsPermRouter.get('/me', async (req, res) => {
  res.json(await effectiveOpsRights({ role: req.auth!.role, employeeId: req.auth!.employeeId }))
})

// reads: Super Admin / Admin (+ permission managers); writes: Super Admin or Access Control › Manage permissions (RBAC phase 1)
opsPermRouter.use(requireAccessReader)

opsPermRouter.get('/', async (_req, res) => {
  res.json({ ...(await getOpsPermissions()), meta: { roles: OPS_ROLES, modules: OPS_MODULES, actions: OPS_ACTIONS } })
})
opsPermRouter.get('/employees/:employeeId', async (req, res) => {
  const e = await Employee.findOne({ employeeId: String(req.params.employeeId) }).lean()
  if (!e) throw notFound('Employee')
  const u = e.userId ? await User.findOne({ userId: e.userId }).lean() : null
  res.json(await effectiveOpsRights({ role: u?.role ?? 'Operations Team', employeeId: e.employeeId }))
})
opsPermRouter.post(
  '/check',
  validate({ body: z.object({ role: z.enum(ROLES), employeeId: z.string().optional(), module: z.enum(OPS_MODULES), action: z.enum(OPS_ACTIONS) }) }),
  async (req, res) => {
    const b = req.valid.body
    res.json({ allowed: await opsAllowed({ role: b.role, employeeId: b.employeeId }, b.module, b.action) })
  },
)
opsPermRouter.put(
  '/matrix/:module/:opsRole',
  requirePermissionAdmin,
  validate({ params: z.object({ module: z.enum(OPS_MODULES), opsRole: z.enum(OPS_ROLES) }), body: z.object({ actions: z.array(z.enum(OPS_ACTIONS)) }) }),
  async (req, res) => {
    res.json(await setOpsCell(req.valid.params.module, req.valid.params.opsRole, req.valid.body.actions))
  },
)
opsPermRouter.put('/user-roles/:employeeId', requirePermissionAdmin, validate({ body: z.object({ roles: z.array(z.enum(OPS_ROLES)) }) }), async (req, res) => {
  const id = String(req.params.employeeId)
  if (!(await Employee.exists({ employeeId: id }))) throw notFound('Employee')
  res.json(await setOpsUserRoles(id, req.valid.body.roles))
})
opsPermRouter.post(
  '/overrides',
  requirePermissionAdmin,
  validate({ body: z.object({ employeeId: z.string().min(1), module: z.enum(OPS_MODULES), action: z.enum(OPS_ACTIONS), effect: z.enum(['Grant', 'Revoke']), reason: z.string().trim().min(3).max(300) }) }),
  async (req, res) => {
    if (!(await Employee.exists({ employeeId: req.valid.body.employeeId }))) throw notFound('Employee')
    res.status(201).json(await addOpsOverride(req.valid.body))
  },
)
opsPermRouter.delete('/overrides/:overrideId', requirePermissionAdmin, validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await removeOpsOverride(String(req.params.overrideId), req.valid.body.reason))
})
opsPermRouter.post('/reset', requirePermissionAdmin, validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await resetOpsDefaults(req.valid.body.reason))
})
