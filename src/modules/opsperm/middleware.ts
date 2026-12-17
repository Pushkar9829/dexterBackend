import type { NextFunction, Request, Response } from 'express'
import { forbidden, unauthorized } from '../../lib/errors.js'
import type { OpsAction, OpsModule } from '../rbac/defaults.js'
import { opsAllowed } from './service.js'
import { flagged } from '../../middleware/rbac.js'
import { LEGACY_OPS_KEY } from '../access/catalog.js'

/** Legacy Operations answer, passed through the ACCESS_ENGINE flag (legacy / shadow / new). Use for every request-time ops check. */
export async function opsDecision(a: NonNullable<Request['auth']>, module: OpsModule, act: OpsAction, key = LEGACY_OPS_KEY[module]) {
  // `key`: a catalogue key with the same Operations legacy source (e.g. ops.rp-rolls on MIS & Reports)
  return flagged(a, key, act, await opsAllowed({ role: a.role, employeeId: a.employeeId }, module, act), `requireOps ${module}/${act}`)
}

/**
 * Operations route guard: passes when the user holds ANY of `actions` on `module` in the §17 matrix (+ per-user
 * overrides) AND the matching global action right (OPS_TO_GLOBAL ceiling).
 */
export function requireOps(module: OpsModule, ...actions: OpsAction[]) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = req.auth
    if (!a) throw unauthorized()
    for (const act of actions) if (await opsDecision(a, module, act)) return next()
    throw forbidden(`Your Operations role cannot ${actions.join(' / ').toLowerCase()} in ${module}.`, 'OPS_FORBIDDEN', { module, actions })
  }
}

/** Same check, inline (for actions decided inside a handler). */
export async function assertOps(req: Request, module: OpsModule, ...actions: OpsAction[]) {
  const a = req.auth
  if (!a) throw unauthorized()
  for (const act of actions) if (await opsDecision(a, module, act)) return
  throw forbidden(`Your Operations role cannot ${actions.join(' / ').toLowerCase()} in ${module}.`, 'OPS_FORBIDDEN', { module, actions })
}

/** Today's Operations-matrix answer WITHOUT the flag (legacy rule of a requireAppAccess guard): any of `actions`. */
export async function opsLegacyAny(a: NonNullable<Request['auth']>, module: OpsModule, ...actions: OpsAction[]) {
  for (const act of actions) if (await opsAllowed({ role: a.role, employeeId: a.employeeId }, module, act)) return true
  return false
}

export async function hasOps(req: Request, module: OpsModule, action: OpsAction) {
  const a = req.auth
  return !!a && opsDecision(a, module, action)
}
