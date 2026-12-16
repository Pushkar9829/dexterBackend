// Complaint permissions follow the Operations §17 matrix (module "Complaint"), with per-user overrides, for staff and
// franchise users alike — no separate ERP "Complaints" right. Action mapping:
//   view     → View (franchise: View Own, own franchise only)
//   raise    → Raise (franchise) · staff desks that verify / assign / process may log a complaint on a caller's behalf
//   work     → Process / Verify / Assign (updates, resolution, edits)
//   assign   → Assign            verify → Verify (CRM verify → Closed or returned)
//   export   → View on Complaint AND Export on MIS & Reports
// Documented exception: Engineer (no Operations role) works only the complaints assigned to them — view, updates,
// resolution — enforced per record in the service / routes (Operations spec §12: complaint assigned to the engineer).
// Phase 4: that queue is the catalogue key ops.complaints-assigned (View / Process); "assigned-only" = holds it without
// Complaints · View (legacy: login role Engineer). Franchise users = own-franchise data scope.
import type { NextFunction, Request, Response } from 'express'
import { forbidden, unauthorized } from '../../lib/errors.js'
import { allowed, assignedComplaintsOnly } from '../access/enforce.js'
import { opsDecision } from '../opsperm/middleware.js'
import type { OpsAction } from '../rbac/defaults.js'

export type ComplaintAccess = 'view' | 'raise' | 'work' | 'assign' | 'verify' | 'export'
const ACTIONS: Record<ComplaintAccess, OpsAction[]> = {
  view: ['View', 'View Own'],
  raise: ['Raise', 'Verify', 'Assign', 'Process'],
  work: ['Process', 'Verify', 'Assign'],
  assign: ['Assign'],
  verify: ['Verify'],
  export: ['View'],
}
/** Engineers (assigned work only) may view and work their own complaints. */
const ENGINEER_OK: ComplaintAccess[] = ['view', 'work']

export async function complaintAllowed(req: Request, what: ComplaintAccess): Promise<boolean> {
  const a = req.auth
  if (!a) return false
  if (await assignedComplaintsOnly(a)) return ENGINEER_OK.includes(what) && allowed(a, 'ops.complaints-assigned', what === 'view' ? 'View' : 'Process')
  // franchise users only ever raise / view their own (Raise / View Own in the matrix)
  const fr = a.ownFranchiseOnly ?? a.role === 'Franchisee'
  const acts = fr ? (what === 'view' ? (['View Own'] as OpsAction[]) : what === 'raise' ? (['Raise'] as OpsAction[]) : []) : ACTIONS[what]
  let ok = false
  for (const act of acts) if (await opsDecision(a, 'Complaint', act)) { ok = true; break }
  if (ok && what === 'export') ok = await opsDecision(a, 'MIS & Reports', 'Export')
  return ok
}

export function complaintGuard(what: ComplaintAccess) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) throw unauthorized()
    if (await complaintAllowed(req, what)) return next()
    if (req.auth.ownFranchiseOnly ?? req.auth.role === 'Franchisee') throw forbidden('Franchise users can raise and follow their own complaints only.', 'FRANCHISEE_SELF_SERVICE_ONLY')
    throw forbidden(`Your Operations role cannot ${what} complaints (Operations permission matrix › Complaint).`, 'OPS_FORBIDDEN', { module: 'Complaint', access: what })
  }
}
