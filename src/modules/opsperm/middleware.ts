import type { NextFunction, Request, Response } from 'express'
import { forbidden, unauthorized } from '../../lib/errors.js'
import type { OpsAction, OpsModule } from '../rbac/defaults.js'
import { opsAllowed } from './service.js'

/**
 * Operations route guard: passes when the user holds ANY of `actions` on `module` in the §17 matrix (+ per-user
 * overrides) AND the matching global action right (OPS_TO_GLOBAL ceiling).
 */
export function requireOps(module: OpsModule, ...actions: OpsAction[]) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = req.auth
    if (!a) throw unauthorized()
    for (const act of actions) if (await opsAllowed({ role: a.role, employeeId: a.employeeId }, module, act)) return next()
    throw forbidden(`Your Operations role cannot ${actions.join(' / ').toLowerCase()} in ${module}.`, 'OPS_FORBIDDEN', { module, actions })
  }
}

/** Same check, inline (for actions decided inside a handler). */
export async function assertOps(req: Request, module: OpsModule, ...actions: OpsAction[]) {
  const a = req.auth
  if (!a) throw unauthorized()
  for (const act of actions) if (await opsAllowed({ role: a.role, employeeId: a.employeeId }, module, act)) return
  throw forbidden(`Your Operations role cannot ${actions.join(' / ').toLowerCase()} in ${module}.`, 'OPS_FORBIDDEN', { module, actions })
}

export async function hasOps(req: Request, module: OpsModule, action: OpsAction) {
  const a = req.auth
  return !!a && opsAllowed({ role: a.role, employeeId: a.employeeId }, module, action)
}
