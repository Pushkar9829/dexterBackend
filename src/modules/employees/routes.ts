import { Router } from 'express'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { chainFor } from '../workflow/service.js'
import { Employee } from './model.js'
import * as svc from './service.js'

export const employeesRouter = Router()

const body = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().email(),
  mobile: z.string().trim().regex(/^[6-9]\d{9}$/).optional(),
  designation: z.string().trim().min(2).max(80),
  department: z.string().trim().min(2).max(80),
  reportsTo: z.string().trim().max(40).optional(),
})

employeesRouter.get('/', requireRight('Users', 'View'), validate({ query: paginationQuery.extend({ department: z.string().optional(), status: z.enum(['Active', 'Exited']).optional(), reportsTo: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(Employee, { ...pickFilters(q, ['department', 'status', 'reportsTo']), ...textFilter(q.q, ['name', 'email', 'employeeId', 'designation']) }, q, { defaultSort: 'employeeId' }))
})
/** Whole org tree (active + exited) for the hierarchy screen. */
/** Lightweight people picker for any staff user (task assignment etc.): Active employees, minimal fields only. */
employeesRouter.get('/picker', validate({ query: z.object({ q: z.string().trim().max(60).optional(), department: z.string().max(80).optional(), limit: z.coerce.number().int().min(1).max(500).default(200) }) }), async (req, res) => {
  const { q, department, limit } = req.valid.query
  const filter: Record<string, unknown> = { status: 'Active', ...(department ? { department } : {}), ...textFilter(q, ['name', 'employeeId', 'designation']) }
  const items = await Employee.find(filter, { _id: 0, employeeId: 1, name: 1, designation: 1, department: 1, status: 1 }).sort('name').limit(limit).lean()
  res.json({ items })
})
employeesRouter.get('/tree', requireRight('Users', 'View'), async (_req, res) => {
  const all = await Employee.find({}, { employeeId: 1, name: 1, designation: 1, department: 1, reportsTo: 1, status: 1, replacedBy: 1, email: 1 }).lean()
  type Node = (typeof all)[number] & { reports: Node[] }
  const map = new Map<string, Node>(all.map((e) => [e.employeeId, { ...e, reports: [] }]))
  const roots: Node[] = []
  for (const n of map.values()) {
    const parent = n.reportsTo ? map.get(n.reportsTo) : undefined
    if (parent) parent.reports.push(n)
    else roots.push(n)
  }
  res.json({ roots })
})
employeesRouter.get('/:employeeId', requireRight('Users', 'View'), async (req, res) => {
  const e = await Employee.findOne({ employeeId: String(req.params.employeeId) }).lean()
  if (!e) throw notFound('Employee')
  res.json(e)
})
/** Escalation / recipient chain L1..L5 (follows replacements of exited employees). */
employeesRouter.get('/:employeeId/chain', requireRight('Users', 'View'), async (req, res) => {
  const chain = await chainFor(String(req.params.employeeId))
  res.json({ chain: chain.map((e, i) => ({ level: i + 1, employeeId: e.employeeId, name: e.name, designation: e.designation, email: e.email })) })
})
employeesRouter.post('/', requireRight('Users', 'Create'), validate({ body }), async (req, res) => {
  res.status(201).json(await svc.createEmployee(req.valid.body))
})
employeesRouter.patch('/:employeeId', requireRight('Users', 'Edit'), validate({ body: body.partial().extend({ reportsTo: z.string().trim().max(40).nullable().optional(), reason: z.string().max(300).optional() }).strict() }), async (req, res) => {
  const b = req.valid.body
  res.json(await svc.updateEmployee(String(req.params.employeeId), { ...b, reportsTo: b.reportsTo === null ? '' : b.reportsTo }))
})
employeesRouter.post('/:employeeId/exit', requireRight('Users', 'Edit'), validate({ body: z.object({ replacementId: z.string().min(1), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(await svc.exitEmployee(String(req.params.employeeId), req.valid.body.replacementId, req.valid.body.reason))
})
