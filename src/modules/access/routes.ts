// /access — unified permission catalogue, effective permissions, Super Admin administration (RBAC phases 1-3).
//   anyone signed in : GET /catalog, GET /me
//   readers          : Super Admin / Admin (identity.roles View) / permission managers — roles, grants, users, versions
//   writers          : Super Admin, or a user granted Access Control › Manage permissions (requirePermissionAdmin)
//   Super Admin only : rollback, engine settings, Super Admin transfer, conflict resolution
import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { ROLES } from '../../config/constants.js'
import { forbidden, notFound, unauthorized } from '../../lib/errors.js'
import { validate } from '../../lib/validate.js'
import { User } from '../users/model.js'
import { ACCESS_ACTIONS, CATALOG, PANELS, publicCatalog } from './catalog.js'
import { can, effectivePermissions, userAccessOf } from './engine.js'
import { ACCESS_DATA_SCOPES, AccessGrant, AccessRole, AccessShadowLog, AccessUser, AccessVersion, ENGINE_MODES } from './model.js'
import * as store from './store.js'
import { CHAIN_DEFS, defaultSteps } from './chainCatalog.js'
import { chainsOf, defaultStepsOf, getChain, previewChain, signoffsOf } from './chains.js'
import { AccessChain } from './model.js'
import * as sa from './superAdmin.js'

export const accessRouter = Router()

const reason = z.string().trim().min(3).max(500)

async function subjectOf(userId: string) {
  const u = await User.findOne({ userId }).lean()
  if (!u) throw notFound('User')
  return { user: u, subj: { userId: u.userId, role: u.role, employeeId: u.employeeId, superAdminConflict: u.superAdminConflict } }
}

accessRouter.get('/catalog', (_req, res) => {
  res.json(publicCatalog())
})

accessRouter.get('/me', async (req, res) => {
  const { user, subj } = await subjectOf(req.auth!.userId)
  const eff = await effectivePermissions(subj)
  const manager = await sa.managerOf(req.auth!)
  // RBAC phase 6: approval-chain transitions this user may act on (chain-aware buttons), for the current flag mode
  const chains = await chainsOf({ userId: user.userId, role: user.role, employeeId: user.employeeId, franchiseId: user.franchiseId, name: user.name })
  res.json({ ...eff, chains, canManagePermissions: !!manager, isSuperAdmin: !!manager?.isSuperAdmin })
})

/**
 * Sign-offs collected on a record of an approval chain (RBAC phase 6, record pages). Staff only (own-franchise users
 * never see approver names): the Super Admin, anyone who may view the chain's module, or anyone who may act on a step.
 */
accessRouter.get('/chains/:key/signoffs/:refId', async (req, res) => {
  const a = req.auth
  if (!a) throw unauthorized()
  const key = String(req.params.key)
  const def = CHAIN_DEFS.find((d) => d.key === key)
  if (!def) throw notFound(`Approval chain ${key}`)
  if (a.role !== 'Super Admin') {
    const { allowed, ownFranchiseOnly } = await import('./enforce.js')
    if (await ownFranchiseOnly(a)) throw forbidden('Approval sign-offs are visible to staff only.', 'CHAIN_SIGNOFFS_FORBIDDEN')
    const steps = (await chainsOf(a))[key] ?? {}
    if (!Object.values(steps).some(Boolean) && !(await allowed(a, def.module, 'View', `GET /access/chains/${key}/signoffs`))) throw forbidden(`Your access does not include ${def.label}.`, 'CHAIN_SIGNOFFS_FORBIDDEN')
  }
  res.json(await signoffsOf(key, String(req.params.refId), a))
})

/** Readers of the access configuration: Super Admin, holders of identity.roles View (Admin by default), permission managers. */
async function requireReader(req: Request, _res: Response, next: NextFunction) {
  const a = req.auth
  if (!a) throw unauthorized()
  if (a.role === 'Super Admin' || (await sa.managerOf(a))) return next()
  const { subj } = await subjectOf(a.userId)
  if (await can(subj, 'identity.roles', 'View')) return next()
  throw forbidden('Roles & permissions are visible to the Super Admin and administrators only.', 'ACCESS_READ_FORBIDDEN')
}

accessRouter.get('/super-admin', async (_req, res) => {
  // who the Super Admin is is not secret (every user may need to know whom to ask)
  const info = await sa.superAdminInfo()
  res.json({ superAdmin: info.superAdmin ? { userId: info.superAdmin.userId, name: info.superAdmin.name, email: info.superAdmin.email } : null })
})

accessRouter.use(requireReader)

accessRouter.get('/super-admin/details', async (_req, res) => {
  res.json(await sa.superAdminInfo())
})
accessRouter.get('/roles', async (_req, res) => {
  const [roles, counts] = await Promise.all([AccessRole.find().sort({ level: 1, key: 1 }).lean(), User.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$role', n: { $sum: 1 } } }])])
  const extra = await AccessUser.aggregate<{ _id: string; n: number }>([{ $unwind: '$roles' }, { $group: { _id: '$roles', n: { $sum: 1 } } }])
  const n = new Map([...counts, ...extra].map((c) => [c._id, c.n]))
  res.json({ items: roles.map((r) => ({ ...r, users: n.get(r.key) ?? 0 })), meta: { dataScopes: ACCESS_DATA_SCOPES, panels: PANELS, loginRoles: ROLES } })
})
accessRouter.get('/grants', validate({ query: z.object({ roleKey: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query as { roleKey?: string }
  const rows = await AccessGrant.find(q.roleKey ? { roleKey: q.roleKey } : {}).lean()
  const out: Record<string, Record<string, string[]>> = {}
  for (const g of rows) (out[g.roleKey] ??= {})[g.key] = g.actions
  // the Super Admin role is all rights by definition
  if (!q.roleKey || q.roleKey === 'Super Admin') out['Super Admin'] = Object.fromEntries(CATALOG.map((m) => [m.key, [...m.actions]]))
  res.json({ grants: out })
})
accessRouter.get('/users/:userId', async (req, res) => {
  const { user, subj } = await subjectOf(String(req.params.userId))
  const ua = await userAccessOf(subj)
  res.json({ user: { userId: user.userId, name: user.name, email: user.email, role: user.role, status: user.status, employeeId: user.employeeId, franchiseId: user.franchiseId, superAdminConflict: !!user.superAdminConflict }, access: ua, effective: await effectivePermissions(subj) })
})
/** "View as this user": effective permissions + pages the menu would show. */
accessRouter.get('/preview/:userId', async (req, res) => {
  const { subj } = await subjectOf(String(req.params.userId))
  res.json(await effectivePermissions(subj))
})
accessRouter.get('/versions', validate({ query: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }) }), async (req, res) => {
  const items = await AccessVersion.find({}, { snapshot: 0 }).sort({ version: -1 }).limit(req.valid.query.limit).lean()
  res.json({ items: items.map((v) => ({ ...v, changeCount: v.changes?.length ?? 0, changes: (v.changes ?? []).slice(0, 200) })) })
})
accessRouter.get('/versions/:version', async (req, res) => {
  const v = await AccessVersion.findOne({ version: Number(req.params.version) }, { snapshot: 0 }).lean()
  if (!v) throw notFound('Version')
  res.json(v)
})
accessRouter.get('/settings', async (_req, res) => {
  const s = await store.getAccessSettings()
  const mismatches = await AccessShadowLog.countDocuments({ at: { $gte: new Date(Date.now() - 7 * 864e5) } })
  res.json({ ...s, shadowMismatches7d: mismatches })
})
accessRouter.get('/shadow-log', async (_req, res) => {
  res.json({ items: await AccessShadowLog.find().sort({ at: -1 }).limit(200).lean() })
})

// ── approval chains (phase 5): read = readers, edit = Super Admin only ──
accessRouter.get('/chains', async (_req, res) => {
  const docs = new Map((await AccessChain.find().lean()).map((d) => [d.key, d]))
  const items = []
  for (const def of CHAIN_DEFS) {
    const d = docs.get(def.key)
    // legacyRoles chains: default = the stored Finance approval chain / PVC policy roles; `followsStore` until saved here
    const defaults = def.legacyRoles ? await defaultStepsOf(def) : defaultSteps(def)
    items.push({ ...def, steps: await getChain(def.key), defaults, followsStore: !!def.legacyRoles && !d, updatedBy: d?.updatedBy, updatedAt: d?.updatedAt })
  }
  res.json({ items })
})
const notify = z.object({ roles: z.array(z.string().min(1)).max(30).default([]), levels: z.array(z.number().int().min(1).max(5)).max(5).default([]) })
const stepBody = z.object({
  id: z.string().max(80).optional(),
  step: z.string().min(1).max(40),
  label: z.string().trim().max(80).default(''),
  roleKeys: z.array(z.string().min(1)).max(30).default([]),
  alternatively: z.array(z.object({ key: z.string().min(1), action: z.enum(ACCESS_ACTIONS) })).max(20).default([]),
  minDistinctFromPrevious: z.boolean().default(true),
  minAmountPaise: z.number().int().min(0).max(1e13).nullable().optional(),
  notify: notify.default({ roles: [], levels: [] }),
})
accessRouter.get('/chains/:key/preview', async (req, res) => {
  res.json(await previewChain(String(req.params.key)))
})
accessRouter.post('/chains/:key/preview', validate({ body: z.object({ steps: z.array(stepBody).min(1).max(20) }) }), async (req, res) => {
  const { validateSteps } = await import('./chains.js')
  res.json(await previewChain(String(req.params.key), await validateSteps(String(req.params.key), req.valid.body.steps)))
})

// ── writes: Super Admin or Manage permissions ──
const action = z.enum(ACCESS_ACTIONS)
accessRouter.put(
  '/grants',
  sa.requirePermissionAdmin,
  validate({ body: z.object({ changes: z.array(z.object({ roleKey: z.string().min(1), key: z.string().min(1), actions: z.array(action) })).min(1).max(5000), reason }) }),
  async (req, res) => {
    res.json(await store.setGrants(req.manager!, req.valid.body.changes, req.valid.body.reason))
  },
)
const roleBody = z.object({
  key: z.string().trim().max(60).optional(),
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).optional(),
  department: z.string().trim().max(80).optional(),
  parentRole: z.string().trim().max(80).optional(),
  level: z.number().int().min(1).max(20).optional(),
  panels: z.array(z.enum(PANELS)).optional(),
  dataScope: z.enum(ACCESS_DATA_SCOPES).optional(),
})
accessRouter.post('/roles', sa.requirePermissionAdmin, validate({ body: roleBody.extend({ copyFrom: z.string().optional(), reason }) }), async (req, res) => {
  const { reason: why, ...input } = req.valid.body
  res.status(201).json(await store.createRole(req.manager!, input, why))
})
accessRouter.post('/roles/:key/copy', sa.requirePermissionAdmin, validate({ body: z.object({ name: z.string().trim().min(2).max(80), key: z.string().trim().max(60).optional(), reason }) }), async (req, res) => {
  const src = await AccessRole.findOne({ key: String(req.params.key) }).lean()
  if (!src) throw notFound('Role')
  const b = req.valid.body
  res.status(201).json(await store.createRole(req.manager!, { name: b.name, key: b.key, description: src.description, department: src.department, parentRole: src.parentRole, level: src.level, panels: src.panels, dataScope: src.dataScope, copyFrom: src.key }, b.reason))
})
accessRouter.patch('/roles/:key', sa.requirePermissionAdmin, validate({ body: roleBody.partial().omit({ key: true }).extend({ reason }) }), async (req, res) => {
  const { reason: why, ...patch } = req.valid.body
  res.json(await store.updateRole(req.manager!, String(req.params.key), patch, why))
})
accessRouter.post('/roles/:key/deactivate', sa.requirePermissionAdmin, validate({ body: z.object({ reason }) }), async (req, res) => {
  res.json(await store.setRoleActive(req.manager!, String(req.params.key), false, req.valid.body.reason))
})
accessRouter.post('/roles/:key/activate', sa.requirePermissionAdmin, validate({ body: z.object({ reason }) }), async (req, res) => {
  res.json(await store.setRoleActive(req.manager!, String(req.params.key), true, req.valid.body.reason))
})
accessRouter.put('/users/:userId/roles', sa.requirePermissionAdmin, validate({ body: z.object({ roles: z.array(z.string().min(1)).max(20), reason }) }), async (req, res) => {
  res.json(await store.setUserRoles(req.manager!, String(req.params.userId), req.valid.body.roles, req.valid.body.reason))
})
accessRouter.post(
  '/users/:userId/overrides',
  sa.requirePermissionAdmin,
  validate({ body: z.object({ key: z.string().min(1), action, effect: z.enum(['Grant', 'Revoke']), reason, expiresAt: z.coerce.date().optional() }) }),
  async (req, res) => {
    res.status(201).json(await store.addUserOverride(req.manager!, String(req.params.userId), req.valid.body))
  },
)
accessRouter.delete('/users/:userId/overrides/:id', sa.requirePermissionAdmin, validate({ body: z.object({ reason }) }), async (req, res) => {
  res.json(await store.removeUserOverride(req.manager!, String(req.params.userId), String(req.params.id), req.valid.body.reason))
})

// ── Super Admin only ──
accessRouter.put('/chains/:key', sa.requireSuperAdmin, validate({ body: z.object({ steps: z.array(stepBody).min(1).max(20), reason }) }), async (req, res) => {
  res.json(await store.setChain(req.manager!, String(req.params.key), req.valid.body.steps, req.valid.body.reason))
})
accessRouter.post('/versions/:version/rollback', sa.requireSuperAdmin, validate({ body: z.object({ reason }) }), async (req, res) => {
  res.json(await store.rollbackTo(Number(req.params.version), req.valid.body.reason))
})
accessRouter.put('/settings', sa.requireSuperAdmin, validate({ body: z.object({ engine: z.enum(ENGINE_MODES).optional(), ceiling: z.boolean().optional(), reason }) }), async (req, res) => {
  const { reason: why, ...patch } = req.valid.body
  res.json(await store.setAccessSettings(patch, why))
})
accessRouter.post('/super-admin/transfer', sa.requireSuperAdmin, validate({ body: z.object({ toUserId: z.string().min(1), reason: z.string().trim().max(300).optional() }) }), async (req, res) => {
  res.status(201).json(await sa.startTransfer(req.auth!.userId, req.valid.body.toUserId, req.valid.body.reason))
})
accessRouter.post('/super-admin/transfer/confirm', sa.requireSuperAdmin, validate({ body: z.object({ transferId: z.string().min(1), code: z.string().trim().min(4).max(10) }) }), async (req, res) => {
  res.json(await sa.confirmTransfer(req.auth!.userId, req.valid.body.transferId, req.valid.body.code))
})
accessRouter.post('/super-admin/transfer/cancel', sa.requireSuperAdmin, validate({ body: z.object({ transferId: z.string().min(1) }) }), async (req, res) => {
  res.json(await sa.cancelTransfer(req.auth!.userId, req.valid.body.transferId))
})
accessRouter.post('/super-admin/conflicts/:userId/resolve', sa.requireSuperAdmin, validate({ body: z.object({ role: z.enum(ROLES), reason }) }), async (req, res) => {
  res.json(await sa.resolveConflict(String(req.params.userId), req.valid.body.role, req.valid.body.reason))
})
