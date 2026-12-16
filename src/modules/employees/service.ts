import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { Session } from '../auth/model.js'
import { User } from '../users/model.js'
import { Task, WorkflowConfig } from '../workflow/model.js'
import { assertNotProtectedSuperAdmin } from '../access/superAdmin.js'
import { Employee, type EmployeeDoc } from './model.js'

const today = () => new Date().toISOString().slice(0, 10)

/** Reject a reportsTo that would create a cycle in the hierarchy. */
async function assertNoCycle(employeeId: string, reportsTo?: string) {
  let cur = reportsTo
  let guard = 0
  while (cur && guard++ < 50) {
    if (cur === employeeId) throw badRequest('Reporting line would create a cycle', undefined, 'HIERARCHY_CYCLE')
    const e = await Employee.findOne({ employeeId: cur }, { reportsTo: 1 }, sess()).lean()
    cur = e?.reportsTo
  }
}

async function assertActive(id: string, what: string) {
  const e = await Employee.findOne({ employeeId: id }, null, sess()).lean()
  if (!e) throw badRequest(`${what} ${id} not found`, undefined, 'EMPLOYEE_NOT_FOUND')
  if (e.status !== 'Active') throw badRequest(`${what} ${id} has exited`, undefined, 'EMPLOYEE_EXITED')
  return e
}

export async function createEmployee(input: Pick<EmployeeDoc, 'name' | 'email' | 'designation' | 'department'> & { mobile?: string; reportsTo?: string }) {
  return withTransaction(async () => {
    if (input.reportsTo) await assertActive(input.reportsTo, 'Manager')
    const [e] = await Employee.create(
      [{ employeeId: await nextId('EMP', 3), ...input, status: 'Active', emailHistory: [{ email: input.email, from: today() }], reportsToHistory: input.reportsTo ? [{ to: input.reportsTo, at: new Date(), by: currentActor().name, reason: 'Created' }] : [] }],
      sess(),
    )
    await audit({ entity: 'Employee', ref: e!.employeeId, action: 'Employee created', after: e!.toObject() })
    return e!.toObject()
  })
}

export async function updateEmployee(employeeId: string, patch: Partial<Pick<EmployeeDoc, 'name' | 'email' | 'designation' | 'department' | 'mobile' | 'reportsTo'>> & { reason?: string }) {
  return withTransaction(async () => {
    const e = await Employee.findOne({ employeeId }, null, sess())
    if (!e) throw notFound('Employee')
    if (e.status === 'Exited') throw conflict('Exited employees cannot be edited', 'EMPLOYEE_EXITED')
    const before = e.toObject()
    const { reason, ...fields } = patch
    if (fields.reportsTo !== undefined && fields.reportsTo !== e.reportsTo) {
      if (fields.reportsTo) {
        await assertActive(fields.reportsTo, 'Manager')
        await assertNoCycle(employeeId, fields.reportsTo)
      }
      e.reportsToHistory.push({ from: e.reportsTo, to: fields.reportsTo || undefined, at: new Date(), by: currentActor().name, reason })
    }
    if (fields.email && fields.email.toLowerCase() !== e.email) {
      // email history: close the current address, open the new one (§14.2 — old emails keep resolving in history)
      e.emailHistory = [...e.emailHistory.map((x) => (x.to ? x : { ...x, to: today() })), { email: fields.email.toLowerCase(), from: today() }]
    }
    Object.assign(e, fields)
    await e.save(sess())
    await audit({ entity: 'Employee', ref: employeeId, action: 'Employee updated', detail: reason, before, after: e.toObject() })
    return e.toObject()
  })
}

/**
 * Employee exit (§14.2): the replacement takes over reportees, module ownership, approver role and open tasks;
 * history is untouched. The linked login (if any) is disabled and its sessions are ended.
 */
export async function exitEmployee(employeeId: string, replacementId: string, reason: string) {
  if (employeeId === replacementId) throw badRequest('Replacement must be a different employee', undefined, 'INVALID_REPLACEMENT')
  return withTransaction(async () => {
    const e = await Employee.findOne({ employeeId }, null, sess())
    if (!e) throw notFound('Employee')
    if (e.status === 'Exited') throw conflict('Employee already exited', 'EMPLOYEE_EXITED')
    // RBAC phase 1: the exit would disable the linked login — never the Super Admin's
    if (e.userId) assertNotProtectedSuperAdmin(await User.findOne({ userId: e.userId }, { role: 1, superAdminConflict: 1 }, sess()).lean(), 'exited / disabled')
    const rep = await assertActive(replacementId, 'Replacement')
    if (rep.reportsTo === employeeId) {
      // the replacement moves up into the exiting employee's line
      await Employee.updateOne({ employeeId: replacementId }, { reportsTo: e.reportsTo, $push: { reportsToHistory: { from: employeeId, to: e.reportsTo, at: new Date(), by: currentActor().name, reason: `Promoted on exit of ${employeeId}` } } }, sess())
    }
    const before = e.toObject()
    e.status = 'Exited'
    e.replacedBy = replacementId
    e.exitedAt = new Date()
    e.exitReason = reason
    await e.save(sess())
    const reportees = await Employee.find({ reportsTo: employeeId, employeeId: { $ne: replacementId } }, { employeeId: 1 }, sess()).lean()
    for (const r of reportees)
      await Employee.updateOne({ employeeId: r.employeeId }, { reportsTo: replacementId, $push: { reportsToHistory: { from: employeeId, to: replacementId, at: new Date(), by: currentActor().name, reason: `Exit of ${employeeId}` } } }, sess())
    const cfg = await WorkflowConfig.findById('default', null, sess())
    let ownerships = 0
    if (cfg) {
      const owners = { ...cfg.moduleOwners }
      for (const [m, o] of Object.entries(owners)) if (o === employeeId) {
        owners[m] = replacementId
        ownerships++
      }
      cfg.moduleOwners = owners
      if (cfg.approverEmployeeId === employeeId) cfg.approverEmployeeId = replacementId
      cfg.markModified('moduleOwners')
      await cfg.save(sess())
    }
    const tasks = await Task.updateMany(
      { assignedTo: employeeId, status: { $in: ['Pending', 'In Progress', 'Overdue'] } },
      { assignedTo: replacementId, $push: { history: { at: new Date(), by: currentActor().name, text: `Reassigned on employee exit (${reason})` } } },
      sess(),
    )
    if (e.userId) {
      await User.updateOne({ userId: e.userId }, { status: 'Disabled' }, sess())
      await Session.updateMany({ userId: e.userId, status: 'Active' }, { status: 'Revoked', revokedAt: new Date(), revokedReason: 'USER_DISABLED' }, sess())
    }
    await audit({
      entity: 'Employee', ref: employeeId, action: 'Employee exited / replaced',
      detail: `${employeeId} → ${replacementId}: ${reason} · ${reportees.length} reportee(s), ${ownerships} module ownership(s), ${tasks.modifiedCount} open task(s) moved`,
      before, after: e.toObject(),
    })
    return { employee: e.toObject(), replacement: replacementId, reportees: reportees.length, moduleOwnerships: ownerships, tasksReassigned: tasks.modifiedCount }
  })
}
