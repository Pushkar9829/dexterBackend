import { Router } from 'express'
import { z } from 'zod'
import { ACTIONS, APP_MODULES, DATA_SCOPES, MASTER_ACCESS_LEVELS, ROLES } from '../../config/constants.js'
import { validate } from '../../lib/validate.js'
import { requireAccessReader } from '../../middleware/rbac.js'
import { requirePermissionAdmin } from '../access/superAdmin.js'
import { OPS_ACTIONS, OPS_MODULES, OPS_ROLES } from './defaults.js'
import * as svc from './service.js'

export const rbacRouter = Router()

/** Effective rights of the signed-in user (any role) — drives UI gating. */
rbacRouter.get('/me', async (req, res) => {
  res.json(await svc.effectiveRights(req.auth!.role))
})

// Governance › Roles & Permissions — read: Super Admin / Admin (+ permission managers); every write: the Super Admin or a
// user granted Access Control › Manage permissions (RBAC phase 1; Admin no longer edits permissions by default).
rbacRouter.use(requireAccessReader)

rbacRouter.get('/meta', (_req, res) => {
  res.json({ roles: ROLES, actions: ACTIONS, modules: APP_MODULES, masterAccess: MASTER_ACCESS_LEVELS, dataScopes: DATA_SCOPES, ops: svc.OPS_META })
})
rbacRouter.get('/roles', async (_req, res) => {
  res.json({ items: await svc.listRoles() })
})
const roleParam = z.object({ role: z.enum(ROLES) })
rbacRouter.put('/roles/:role/actions', requirePermissionAdmin, validate({ params: roleParam, body: z.object({ actions: z.array(z.enum(ACTIONS)) }) }), async (req, res) => {
  res.json(await svc.setRoleActions(req.valid.params.role, req.valid.body.actions))
})
rbacRouter.patch(
  '/roles/:role',
  requirePermissionAdmin,
  validate({ params: roleParam, body: z.object({ masterAccess: z.enum(MASTER_ACCESS_LEVELS).optional(), dataScope: z.enum(DATA_SCOPES).optional() }).strict() }),
  async (req, res) => {
    res.json(await svc.setRoleMeta(req.valid.params.role, req.valid.body))
  },
)
rbacRouter.get('/module-rights', async (_req, res) => {
  res.json(await svc.getMatrix())
})
rbacRouter.put(
  '/module-rights/:module/:role',
  requirePermissionAdmin,
  validate({ params: z.object({ module: z.enum(APP_MODULES), role: z.enum(ROLES) }), body: z.object({ actions: z.array(z.enum(ACTIONS)) }) }),
  async (req, res) => {
    res.json(await svc.setModuleRight(req.valid.params.module, req.valid.params.role, req.valid.body.actions))
  },
)
rbacRouter.post('/reset-defaults', requirePermissionAdmin, async (_req, res) => {
  await svc.resetRbacDefaults()
  res.json({ reset: true })
})

// Operations permission matrix (§17)
rbacRouter.get('/ops', async (_req, res) => {
  res.json(await svc.getOpsPermissions())
})
rbacRouter.put(
  '/ops/matrix/:module/:opsRole',
  requirePermissionAdmin,
  validate({ params: z.object({ module: z.enum(OPS_MODULES), opsRole: z.enum(OPS_ROLES) }), body: z.object({ actions: z.array(z.enum(OPS_ACTIONS)) }) }),
  async (req, res) => {
    res.json(await svc.setOpsCell(req.valid.params.module, req.valid.params.opsRole, req.valid.body.actions))
  },
)
rbacRouter.put('/ops/user-roles/:employeeId', requirePermissionAdmin, validate({ body: z.object({ roles: z.array(z.enum(OPS_ROLES)) }) }), async (req, res) => {
  res.json(await svc.setOpsUserRoles(String(req.params.employeeId), req.valid.body.roles))
})
rbacRouter.post(
  '/ops/overrides',
  requirePermissionAdmin,
  validate({ body: z.object({ employeeId: z.string().min(1), module: z.enum(OPS_MODULES), action: z.enum(OPS_ACTIONS), effect: z.enum(['Grant', 'Revoke']), reason: z.string().min(3).max(300) }) }),
  async (req, res) => {
    res.status(201).json(await svc.addOpsOverride(req.valid.body))
  },
)
