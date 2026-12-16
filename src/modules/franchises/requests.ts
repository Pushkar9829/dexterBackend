// Franchise change requests (§25 / §8.6): parent mapping changes, entity type changes and Master Data staff / team
// remaps. Raise with a reason → approve / reject with a remark (maker-checker: never by the requester). On approval
// the change is applied through the existing services (remapParent / updateFranchise) inside the same transaction,
// so a request is only marked Approved when the change itself succeeded. Everything is audited.
//
// Rights (as the v2 screens enforce them):
//   mapping      raise: Admin / Super Admin                         decide: Super Admin
//   entity       raise: Franchise › Edit (not Engineer / MIS Team)   decide: Admin / Super Admin
//   staff-remap  raise: Master Data full access (Admin, Project Head, Super Admin)   decide: Admin / Super Admin
//   view         Franchise › View (staff-remap also: any Master Data access)
import { allowed, moduleRight } from '../access/enforce.js'
import type { Request } from 'express'
import { Router } from 'express'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import type { Role } from '../../config/constants.js'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { escapeRegex, paginationQuery } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { assertNotOwnRecord } from '../workflow/service.js'
import { ENTITY_TYPES, Franchise, PARENT_KINDS, TIERS, type EntityType, type ParentRef, type Tier } from './model.js'
import { FranchiseDocument } from './profile.js'
import { remapParent, resolveParent, updateFranchise } from './service.js'

export const REQUEST_TYPES = ['mapping', 'entity', 'staff-remap'] as const
export type RequestType = (typeof REQUEST_TYPES)[number]
export const REQUEST_STATUSES = ['Pending', 'Approved', 'Rejected'] as const
export type RequestStatus = (typeof REQUEST_STATUSES)[number]
const PREFIX: Record<RequestType, string> = { mapping: 'MCR', entity: 'ECR', 'staff-remap': 'SMR' }
const LABEL: Record<RequestType, string> = { mapping: 'Mapping change', entity: 'Entity type change', 'staff-remap': 'Staff / team mapping change' }

type Person = { userId: string; name: string; role: string }
export type ChangeRequestDoc = {
  requestId: string
  type: RequestType
  frId: string
  frName: string
  frCode: string
  tier: Tier
  fromParent?: ParentRef
  toParent?: ParentRef
  fromEntity?: EntityType
  toEntity?: EntityType
  /** Entity change: details as they were when raised (§5 — old details preserved). */
  oldDetails?: { companyName: string; pan?: string; gstin?: string; docs: string[] }
  reason: string
  effectiveDate?: string
  status: RequestStatus
  requestedBy: Person
  requestedAt: Date
  decidedBy?: Person
  decidedAt?: Date
  remark?: string
}
const ParentSchema = new Schema<ParentRef>({ kind: { type: String, enum: PARENT_KINDS }, id: String, name: String }, { _id: false })
const PersonSchema = new Schema<Person>({ userId: String, name: String, role: String }, { _id: false })
const ChangeRequestSchema = new Schema<ChangeRequestDoc>(
  {
    requestId: { type: String, required: true, unique: true },
    type: { type: String, enum: REQUEST_TYPES, required: true, index: true },
    frId: { type: String, required: true, index: true },
    frName: String,
    frCode: String,
    tier: { type: String, enum: TIERS },
    fromParent: ParentSchema,
    toParent: ParentSchema,
    fromEntity: { type: String, enum: ENTITY_TYPES },
    toEntity: { type: String, enum: ENTITY_TYPES },
    oldDetails: { _id: false, companyName: String, pan: String, gstin: String, docs: [String] },
    reason: { type: String, required: true },
    effectiveDate: String,
    status: { type: String, enum: REQUEST_STATUSES, default: 'Pending', index: true },
    requestedBy: PersonSchema,
    requestedAt: { type: Date, default: () => new Date() },
    decidedBy: PersonSchema,
    decidedAt: Date,
    remark: String,
  },
  { versionKey: false },
)
ChangeRequestSchema.index({ type: 1, status: 1, requestedAt: -1 })
export const FranchiseChangeRequest = mongoose.model<ChangeRequestDoc>('FranchiseChangeRequest', ChangeRequestSchema, 'franchise_change_requests')

// ── rights ──────────────────────────────────────────────────────────────
// phase 4: catalogue keys franchise.mapping-requests / franchise.entity-requests / franchise.staff-remap-requests
// (legacy rules verbatim: mapping raised by Super Admin / Admin, decided by Super Admin; entity type raised with
// Franchise Edit by staff other than Engineer / MIS Team, decided by Super Admin / Admin; staff remap viewed with
// Franchise View or any Master Data access, raised with full Master Data access, decided by Super Admin / Admin).
type Who = NonNullable<Request['auth']>
export async function rightsFor(type: RequestType, who: Who) {
  const frView = await moduleRight(who, 'Franchise', 'View')
  if (type === 'mapping') return { view: frView, raise: await allowed(who, 'franchise.mapping-requests', 'Raise'), decide: await allowed(who, 'franchise.transfer-final-approval', 'Approve') }
  if (type === 'entity') return { view: frView, raise: (await moduleRight(who, 'Franchise', 'Edit')) && (await allowed(who, 'franchise.entity-requests', 'Raise')), decide: await allowed(who, 'franchise.entity-requests', 'Approve') }
  return { view: frView || (await allowed(who, 'projects.site-master', 'View')), raise: await allowed(who, 'system.master-overview', 'View'), decide: await allowed(who, 'franchise.staff-remap-requests', 'Approve') }
}
async function viewableTypes(who: Who): Promise<RequestType[]> {
  const out: RequestType[] = []
  for (const t of REQUEST_TYPES) if ((await rightsFor(t, who)).view) out.push(t)
  return out
}

// ── service ─────────────────────────────────────────────────────────────
const plain = (d: { toObject(): any }) => {
  const { _id, ...rest } = d.toObject()
  void _id
  return rest as ChangeRequestDoc
}
const me = (): Person => {
  const a = currentActor()
  return { userId: a.userId, name: a.name, role: a.role }
}
const PARENT_TYPES: RequestType[] = ['mapping', 'staff-remap']

export type RaiseInput = { type: RequestType; reason: string; parent?: { kind: ParentRef['kind']; id?: string }; entity?: EntityType; effectiveDate?: string }

export async function raiseRequest(frId: string, input: RaiseInput) {
  return withTransaction(async () => {
    const f = await Franchise.findOne({ frId }, null, sess()).lean()
    if (!f) throw notFound('Franchise')
    if (f.status === 'Exited') throw conflict('An exited franchise cannot be changed', 'FRANCHISE_EXITED')
    const doc: Partial<ChangeRequestDoc> = { type: input.type, frId, frName: f.name, frCode: f.code, tier: f.tier, reason: input.reason, status: 'Pending', requestedBy: me(), requestedAt: new Date() }
    if (PARENT_TYPES.includes(input.type)) {
      if (!input.parent) throw badRequest('The new parent is required', undefined, 'PARENT_REQUIRED')
      // one pending parent change per franchise (mapping and staff remap both move the parent)
      const open = await FranchiseChangeRequest.findOne({ frId, type: { $in: PARENT_TYPES }, status: 'Pending' }, { requestId: 1 }, sess()).lean()
      if (open) throw conflict(`Request ${open.requestId} for this franchise is already pending approval`, 'REQUEST_PENDING', { requestId: open.requestId })
      const to = await resolveParent(f.tier, input.parent)
      if (to.id === f.frId) throw badRequest('A franchise cannot be its own parent', undefined, 'INVALID_PARENT')
      if (to.kind === f.parent.kind && to.id === f.parent.id) throw conflict('Franchise is already mapped to this parent', 'NO_CHANGE')
      Object.assign(doc, { fromParent: f.parent, toParent: to, effectiveDate: input.effectiveDate })
    } else {
      if (!input.entity) throw badRequest('The new entity type is required', undefined, 'ENTITY_REQUIRED')
      if (input.entity === f.entity) throw conflict(`The entity type is already ${f.entity}`, 'NO_CHANGE')
      const open = await FranchiseChangeRequest.findOne({ frId, type: 'entity', status: 'Pending' }, { requestId: 1 }, sess()).lean()
      if (open) throw conflict(`Request ${open.requestId} for this franchise is already pending approval`, 'REQUEST_PENDING', { requestId: open.requestId })
      const docs = await FranchiseDocument.distinct('type', { frId }).session(sess().session ?? null)
      Object.assign(doc, { fromEntity: f.entity, toEntity: input.entity, oldDetails: { companyName: f.name, pan: f.pan, gstin: f.gstin, docs } })
    }
    doc.requestId = await nextId(PREFIX[input.type], 4)
    const [r] = await FranchiseChangeRequest.create([doc], sess())
    const out = plain(r!)
    await audit({ entity: input.type === 'entity' ? 'Franchise' : 'Hierarchy', ref: frId, action: `${LABEL[input.type]} requested (${out.requestId})`, detail: input.reason, after: out })
    return out
  })
}

export async function decideRequest(requestId: string, approve: boolean, remark: string | undefined, who: Who) {
  return withTransaction(async () => {
    const r = await FranchiseChangeRequest.findOne({ requestId }, null, sess())
    if (!r) throw notFound('Change request')
    if (!(await rightsFor(r.type, who)).decide) throw forbidden(r.type === 'mapping' ? 'Mapping changes are approved by Super Admin only.' : 'Only Admin / Super Admin can decide this request.', 'FORBIDDEN', { type: r.type })
    if (r.status !== 'Pending') throw conflict(`This request is already ${r.status}`, 'ALREADY_DECIDED', { status: r.status })
    assertNotOwnRecord({ requestedBy: r.requestedBy?.userId }, 'a change request')
    const by = me()
    if (approve) {
      const f = await Franchise.findOne({ frId: r.frId }, { parent: 1, entity: 1, status: 1 }, sess()).lean()
      if (!f) throw notFound('Franchise')
      if (r.type === 'entity') {
        if (f.entity !== r.fromEntity) throw conflict('The entity type has changed since this request was raised. Reject it and raise a new request.', 'STALE_REQUEST')
        await updateFranchise(r.frId, { entity: r.toEntity })
      } else {
        if (f.parent.kind !== r.fromParent?.kind || f.parent.id !== r.fromParent?.id) throw conflict('The mapping has changed since this request was raised. Reject it and raise a new request.', 'STALE_REQUEST')
        await remapParent(r.frId, r.toParent!, `${r.reason} (${r.requestId})`, { approvedBy: by.name })
      }
    }
    const before = plain(r)
    r.status = approve ? 'Approved' : 'Rejected'
    r.decidedBy = by
    r.decidedAt = new Date()
    r.remark = remark || undefined
    await r.save(sess())
    const out = plain(r)
    await audit({ entity: r.type === 'entity' ? 'Franchise' : 'Hierarchy', ref: r.frId, action: `${LABEL[r.type]} ${approve ? 'approved' : 'rejected'} (${r.requestId})`, detail: remark, before: { status: before.status }, after: { status: out.status, decidedBy: by.name, remark: out.remark } })
    return out
  })
}

// ── routes ──────────────────────────────────────────────────────────────
const role = (req: Request) => req.auth!.role as Role

export const raiseBody = z
  .object({
    type: z.enum(REQUEST_TYPES),
    reason: z.string().trim().min(5, 'Enter a reason (at least 5 characters)').max(300),
    parent: z.object({ kind: z.enum(PARENT_KINDS), id: z.string().trim().max(40).optional() }).optional(),
    entity: z.enum(ENTITY_TYPES).optional(),
    effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })
  .strict()

/** POST /franchises/:frId/requests — raise (rights checked per type). */
export async function raiseHandler(req: Request, res: import('express').Response) {
  const b = req.valid.body as z.infer<typeof raiseBody>
  if (!(await rightsFor(b.type, req.auth!)).raise) throw forbidden(`Your role (${role(req)}) cannot raise a ${LABEL[b.type].toLowerCase()} request.`, 'FORBIDDEN', { type: b.type })
  res.status(201).json(await raiseRequest(String(req.params.frId), b))
}
/** GET /franchises/:frId/requests — this franchise's requests (types the role may view). */
export async function listForFranchiseHandler(req: Request, res: import('express').Response) {
  const types = await viewableTypes(req.auth!)
  const q = req.query as Record<string, string | undefined>
  const want = q.type && (REQUEST_TYPES as readonly string[]).includes(q.type) ? types.filter((t) => t === q.type) : types
  const items = await FranchiseChangeRequest.find({ frId: String(req.params.frId), type: { $in: want } }, { _id: 0 }).sort({ requestedAt: -1 }).limit(500).lean()
  res.json({ items })
}

const queueQuery = paginationQuery.extend({
  type: z.enum(REQUEST_TYPES).optional(),
  status: z.enum(REQUEST_STATUSES).optional(),
  tier: z.enum(TIERS).optional(),
  frId: z.string().trim().max(40).optional(),
})

/** Queue view: /franchises/change-requests (inside the franchises router, staff only). */
export const franchiseRequestsRouter = Router()
franchiseRequestsRouter.get('/', validate({ query: queueQuery }), async (req, res) => {
  const q = req.valid.query as z.infer<typeof queueQuery>
  const types = await viewableTypes(req.auth!)
  if (q.type && !types.includes(q.type)) throw forbidden(`Your role (${role(req)}) cannot view ${LABEL[q.type].toLowerCase()} requests.`, 'FORBIDDEN', { type: q.type })
  if (!types.length) throw forbidden(`Your role (${role(req)}) cannot view franchise change requests.`)
  const rx = q.q ? new RegExp(escapeRegex(q.q), 'i') : null
  const base: Record<string, unknown> = {
    ...(q.tier ? { tier: q.tier } : {}),
    ...(q.frId ? { frId: q.frId } : {}),
    ...(rx ? { $or: ['requestId', 'frId', 'frName', 'frCode', 'reason', 'fromParent.name', 'toParent.name', 'fromEntity', 'toEntity', 'requestedBy.name'].map((k) => ({ [k]: rx })) } : {}),
  }
  const filter = { ...base, type: q.type ? q.type : { $in: types }, ...(q.status ? { status: q.status } : {}) }
  const sort = q.sort ?? '-requestedAt'
  const [items, total, agg] = await Promise.all([
    FranchiseChangeRequest.find(filter, { _id: 0 }).sort(sort).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    FranchiseChangeRequest.countDocuments(filter),
    // tab counts: every viewable type × status under the same search / tier / franchise filters
    FranchiseChangeRequest.aggregate<{ _id: { type: RequestType; status: RequestStatus }; n: number }>([{ $match: { ...base, type: { $in: types } } }, { $group: { _id: { type: '$type', status: '$status' }, n: { $sum: 1 } } }]),
  ])
  const counts = Object.fromEntries(types.map((t) => [t, { Pending: 0, Approved: 0, Rejected: 0, total: 0 }])) as Record<RequestType, Record<RequestStatus | 'total', number>>
  for (const a of agg) {
    const c = counts[a._id.type]
    if (!c) continue
    c[a._id.status] = a.n
    c.total += a.n
  }
  const rights = Object.fromEntries(await Promise.all(types.map(async (t) => [t, await rightsFor(t, req.auth!)]))) as Record<RequestType, { view: boolean; raise: boolean; decide: boolean }>
  res.json({ items, total, page: q.page, limit: q.limit, pages: Math.max(1, Math.ceil(total / q.limit)), counts, rights })
})
franchiseRequestsRouter.get('/:id', async (req, res) => {
  const r = await FranchiseChangeRequest.findOne({ requestId: String(req.params.id) }, { _id: 0 }).lean()
  if (!r || !(await rightsFor(r.type, req.auth!)).view) throw notFound('Change request')
  res.json(r)
})
franchiseRequestsRouter.post('/:id/approve', validate({ body: z.object({ remark: z.string().trim().max(300).optional() }).strict() }), async (req, res) => {
  res.json(await decideRequest(String(req.params.id), true, req.valid.body.remark, req.auth!))
})
franchiseRequestsRouter.post('/:id/reject', validate({ body: z.object({ remark: z.string().trim().min(5, 'Enter a reason (at least 5 characters)').max(300) }).strict() }), async (req, res) => {
  res.json(await decideRequest(String(req.params.id), false, req.valid.body.remark, req.auth!))
})
