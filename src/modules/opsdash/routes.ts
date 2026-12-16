import { Router, type Request } from 'express'
import { assignedComplaintsOnly } from '../access/enforce.js'
import { z } from 'zod'
import { nextSeq } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { audit } from '../audit/service.js'
import { noteLastAction } from '../complaints/extras.js'
import { Complaint } from '../complaints/model.js'
import { ID_PREFIX, OPS_KINDS, OpsItem, SPARE_NEXT, SPARE_STATUSES, VENDOR_STATUSES, VISIT_STATUSES, type OpsItemDoc, type OpsKind } from './model.js'

/**
 * Complaints › Operations dashboard work items (/ops-dash): follow-up tasks, field visits, vendor and spare-part
 * dependencies of a complaint. Same rights as the dashboard screen: Complaints View to read, Complaints Edit to add
 * or change. Engineers only see / change items of complaints assigned to them (as with /complaints).
 * Every change is audited (entity OpsItem).
 */
export const opsDashRouter = Router()

const HIDE = { _id: 0 } as const
const name = (max: number) => z.string().trim().min(1).max(max)
const opt = (max: number) => z.string().trim().max(max)
/** ISO date-time (with offset or Z); stored as a Date. */
const when = z.string().trim().refine((s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && !Number.isNaN(Date.parse(s)), 'Expected an ISO date-time').transform((s) => new Date(s))
const rupees = z.number().min(0).max(1e9)
const complaintId = z.string().trim().toUpperCase().min(1).max(40)

const createBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('task'), complaintId, title: name(200), owner: name(120), due: when, dependency: opt(120).default('') }).strict(),
  z.object({ kind: z.literal('visit'), complaintId, at: when, purpose: name(200), engineer: name(120), status: z.enum(VISIT_STATUSES).default('Scheduled'), note: opt(500).default('') }).strict(),
  z.object({ kind: z.literal('vendor'), complaintId, vendor: name(120), item: name(200), expectedBy: when.optional() }).strict(),
  z.object({ kind: z.literal('spare'), complaintId, part: name(120), model: name(120), depot: name(120), eta: when.optional(), cost: rupees.optional() }).strict(),
])
type CreateBody = z.infer<typeof createBody>

/** Edits: only the fields of the item's own kind are accepted (checked against the stored kind). */
const KIND_FIELDS: Record<OpsKind, string[]> = {
  task: ['title', 'owner', 'due', 'dependency', 'done'],
  visit: ['at', 'purpose', 'engineer', 'status', 'note'],
  vendor: ['vendor', 'item', 'expectedBy', 'status', 'chase', 'logNote'],
  spare: ['part', 'model', 'depot', 'eta', 'cost', 'status'],
}
const updateBody = z
  .object({
    title: name(200), owner: name(120), due: when, dependency: opt(120), done: z.boolean(),
    at: when, purpose: name(200), engineer: name(120), note: opt(500),
    vendor: name(120), item: name(200), expectedBy: when.nullable(),
    /** Vendor: log a chase now ("Chased by <you>"). */
    chase: z.literal(true), logNote: opt(300),
    part: name(120), model: name(120), depot: name(120), eta: when.nullable(), cost: rupees.nullable(),
    status: z.string().trim().max(40),
  })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change')
type UpdateBody = z.infer<typeof updateBody>

const listQuery = paginationQuery.extend({
  kind: z.enum(OPS_KINDS).optional(),
  complaintId: z.string().trim().toUpperCase().max(40).optional(),
  owner: z.string().trim().max(120).optional(),
  engineer: z.string().trim().max(120).optional(),
  status: z.string().trim().max(40).optional(),
  /** true = only items still needing work (task not done, visit not completed, vendor pending, spare not delivered). */
  open: z.enum(['true', 'false']).optional(),
})
type ListQuery = z.infer<typeof listQuery>

const OPEN_FILTER = { $or: [{ kind: 'task', done: { $ne: true } }, { kind: 'visit', status: { $ne: 'Completed' } }, { kind: 'vendor', status: 'Pending' }, { kind: 'spare', status: { $ne: 'Delivered' } }] }

/** Engineers work their own complaints only: the complaint ids they may see (null = no restriction). */
async function engineerScope(req: Request): Promise<string[] | null> {
  if (!(await assignedComplaintsOnly(req.auth))) return null
  const own = await Complaint.find({ owner: req.auth!.employeeId ?? '__none__' }, { complaintId: 1 }).lean()
  return own.map((c) => c.complaintId)
}

/** Plain item for the client: dates as ISO strings, cost in rupees (the dashboard's shape). */
function view(d: Partial<OpsItemDoc>) {
  const { costPaise, ...rest } = d as OpsItemDoc & { _id?: unknown }
  delete (rest as { _id?: unknown })._id
  return { ...rest, ...(costPaise !== undefined && costPaise !== null ? { cost: costPaise / 100 } : {}) }
}

opsDashRouter.get('/items', requireRight('Complaints', 'View'), validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query as ListQuery
  const and: Record<string, unknown>[] = [{ ...pickFilters(q, ['kind', 'complaintId', 'owner', 'engineer', 'status']), ...textFilter(q.q, ['itemId', 'complaintId', 'title', 'vendor', 'item', 'part', 'engineer', 'owner']) }]
  if (q.open === 'true') and.push(OPEN_FILTER)
  const scope = await engineerScope(req)
  if (scope) and.push({ complaintId: { $in: scope } })
  const page = await paginate(OpsItem, { $and: and }, q, { defaultSort: 'createdAt', projection: HIDE })
  res.json({ ...page, items: page.items.map((d) => view(d as OpsItemDoc)) })
})

opsDashRouter.get('/items/:itemId', requireRight('Complaints', 'View'), async (req, res) => {
  const d = await OpsItem.findOne({ itemId: String(req.params.itemId) }, HIDE).lean()
  const scope = await engineerScope(req)
  if (!d || (scope && !scope.includes(d.complaintId))) throw notFound('Work item')
  res.json(view(d))
})

opsDashRouter.post('/items', requireRight('Complaints', 'Edit'), validate({ body: createBody }), async (req, res) => {
  const b = req.valid.body as CreateBody
  const actor = currentActor()
  const out = await withTransaction(async () => {
    const c = await Complaint.findOne({ complaintId: b.complaintId }, { complaintId: 1, status: 1, owner: 1 }, sess()).lean()
    if (!c) throw notFound('Complaint')
    const scope = await engineerScope(req)
    if (scope && !scope.includes(c.complaintId)) throw notFound('Complaint')
    if (c.status === 'Closed') throw conflict(`${c.complaintId} is closed; reopen it before adding work items`, 'COMPLAINT_CLOSED')
    const seq = await nextSeq(`opsdash-${b.kind}`)
    const itemId = `${ID_PREFIX[b.kind]}-${String(seq).padStart(4, '0')}`
    const base = { itemId, kind: b.kind, complaintId: c.complaintId, createdBy: actor.userId, createdByName: actor.name }
    const doc: Partial<OpsItemDoc> =
      b.kind === 'task'
        ? { ...base, title: b.title, owner: b.owner, due: b.due, dependency: b.dependency, done: false }
        : b.kind === 'visit'
          ? { ...base, at: b.at, purpose: b.purpose, engineer: b.engineer, status: b.status, note: b.note }
          : b.kind === 'vendor'
            ? { ...base, vendor: b.vendor, item: b.item, status: 'Pending', expectedBy: b.expectedBy, log: [] }
            : { ...base, part: b.part, model: b.model, depot: b.depot, status: 'Awaiting approval', eta: b.eta, ...(b.cost !== undefined ? { costPaise: Math.round(b.cost * 100) } : {}) }
    const [d] = await OpsItem.create([doc], sess())
    const plain = view(d!.toObject())
    await audit({ entity: 'OpsItem', ref: itemId, action: `Complaint ${b.kind} added`, detail: c.complaintId, after: plain })
    await noteLastAction(c.complaintId, b.kind === 'task' ? `Follow-up ${itemId} created · ${b.title}` : b.kind === 'visit' ? `Field visit ${itemId} scheduled` : b.kind === 'vendor' ? `Vendor dependency ${itemId} added · ${b.vendor}` : `Spare ${itemId} requested · ${b.part}`)
    return plain
  })
  res.status(201).json(out)
})

const fmt = (d: Date) => d.toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })

opsDashRouter.patch('/items/:itemId', requireRight('Complaints', 'Edit'), validate({ body: updateBody }), async (req, res) => {
  const b = req.valid.body as UpdateBody
  const actor = currentActor()
  const out = await withTransaction(async () => {
    const d = await OpsItem.findOne({ itemId: String(req.params.itemId) }, null, sess())
    const scope = await engineerScope(req)
    if (!d || (scope && !scope.includes(d.complaintId))) throw notFound('Work item')
    const bad = Object.keys(b).filter((k) => !KIND_FIELDS[d.kind].includes(k))
    if (bad.length) throw badRequest(`Not a ${d.kind} field: ${bad.join(', ')}`, { fields: bad }, 'FIELD_NOT_ALLOWED')
    if (b.status !== undefined) {
      const allowed: readonly string[] = d.kind === 'visit' ? VISIT_STATUSES : d.kind === 'vendor' ? VENDOR_STATUSES : SPARE_STATUSES
      if (!allowed.includes(b.status)) throw badRequest(`Status must be one of: ${allowed.join(', ')}`, undefined, 'INVALID_STATUS')
      if (d.kind === 'spare' && b.status !== d.status && SPARE_NEXT[d.status ?? ''] !== b.status) throw conflict(`A spare moves one step at a time: ${d.status} → ${SPARE_NEXT[d.status ?? ''] ?? '(done)'}`, 'INVALID_TRANSITION')
    }
    const before = view(d.toObject())
    const now = new Date()
    const { chase, logNote, cost, expectedBy, eta, done, ...plain } = b
    Object.assign(d, plain)
    if (expectedBy !== undefined) d.expectedBy = expectedBy ?? undefined
    if (eta !== undefined) d.eta = eta ?? undefined
    if (cost !== undefined) d.costPaise = cost === null ? undefined : Math.round(cost * 100)
    if (done !== undefined) Object.assign(d, done ? { done: true, doneAt: now, doneBy: actor.name } : { done: false, doneAt: undefined, doneBy: undefined })
    const log = [...(d.log ?? [])]
    if (chase) {
      d.lastChased = now
      log.push(`${fmt(now)} · Chased by ${actor.name}${logNote ? ` · ${logNote}` : ''}`)
    } else if (logNote) log.push(`${fmt(now)} · ${logNote}`)
    if (d.kind === 'vendor' && b.status === 'Received' && before.status !== 'Received') log.push(`${fmt(now)} · Received`)
    if (d.kind === 'vendor') d.log = log
    d.updatedBy = actor.userId
    d.updatedByName = actor.name
    await d.save(sess())
    const after = view(d.toObject())
    const what = chase ? 'chased' : done ? 'completed' : b.status ? `→ ${b.status}` : 'updated'
    await audit({ entity: 'OpsItem', ref: d.itemId, action: `Complaint ${d.kind} ${what}`, detail: d.complaintId, before, after })
    const label = d.kind === 'task' ? d.title : d.kind === 'visit' ? `Field visit ${d.itemId}` : d.kind === 'vendor' ? `${d.vendor} · ${d.item}` : `${d.part}`
    await noteLastAction(d.complaintId, `${label} · ${chase ? 'chased' : done ? 'completed' : b.status ? b.status.toLowerCase() : 'updated'}`)
    return after
  })
  res.json(out)
})
