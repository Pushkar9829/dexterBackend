import { Router, type Request } from 'express'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { addHrmsExpense } from '../hrms/api.js'
import { assertNotOwnRecord, emitWorkflow } from '../workflow/service.js'
import { attachFile, opsGuard, resolveSite, sendCsv } from '../opsintel/shared.js'
import { syncClosureFromDak } from '../closure/sync.js'
import {
  addressSnapshot, BY_HAND_COURIERS, DAK_MASTER_KINDS, CHEQUE_LINK_TYPES, CHEQUE_VERIFICATION, DakCheque, DAK_MODES, DakAddress, DELIVERY_STATUSES, DOCUMENT_TYPES, INWARD_STATUSES, InwardDak, OutwardDak, PAID_BY_KINDS, RACKS,
  type CustodyEvent, type DakFile, type DakMasterKind, type InwardStatus,
} from './model.js'

import { chainGuard, chainSignoff, pendingBody } from '../access/chains.js'
import { assertMaster, invalidateMasters, masterOptions, masterValues } from '../../lib/masters.js'
import { Category } from '../categories/model.js'
import { codeFor } from '../masters/seed.js'

export const courierRouter = Router()
const VIEW = opsGuard('Postal / Courier', ['View'])
// Dak desk work: §17 matrix Create / Process on Postal / Courier (default: CRM + Operations desks) or Control (Admin).
// Approval of outward dak: Control only.
const WRITE = opsGuard('Postal / Courier', ['Create', 'Process'])
const APPROVE = opsGuard('Postal / Courier', [])
const HIDE = { _id: 0 } as const
const ev = (action: string, extra: Partial<CustodyEvent> = {}): CustodyEvent => ({ at: new Date(), by: currentActor().name, action, ...extra })

// ── Dak masters (UAT 16.12) → masters registry keys `couriers` / `dakDocumentTypes` (System Configuration › Masters).
// This is a façade: GET /courier/masters/:kind and POST /courier/masters keep working for the ComboAdd "+ Add";
// the old dak_master_values rows were copied into the master by the insert-only seed (masters/seed.ts).
const MASTER_KEY: Record<DakMasterKind, string> = { courier: 'couriers', documentType: 'dakDocumentTypes' }
async function masterList(kind: DakMasterKind): Promise<string[]> {
  return masterValues(MASTER_KEY[kind])
}
/** Remember a value typed on the form (no-op when it already exists, whatever the case). Returns the stored spelling. */
async function addMasterValue(kind: DakMasterKind, raw: string): Promise<string> {
  const value = raw.trim().replace(/\s+/g, ' ')
  if (!value) return value
  const key = MASTER_KEY[kind]
  const opts = await masterOptions(key)
  const hit = opts.find((o) => o.value.toLowerCase() === value.toLowerCase())
  if (hit) return hit.value
  const a = currentActor()
  const rows = await Category.find({ key }, { code: 1, sort: 1 }, sess()).lean()
  const codes = new Set(rows.map((r) => r.code))
  await Category.create([{ key, code: codeFor(value, codes), name: value, value, active: true, sort: Math.max(0, ...rows.map((r) => r.sort ?? 0)) + 10, createdBy: a.userId }], sess())
  invalidateMasters(key)
  await audit({ entity: 'Category', ref: `${key}/${value}`, action: `Dak ${kind === 'courier' ? 'courier provider' : 'document type'} added`, detail: value })
  return value
}

courierRouter.get('/meta', VIEW, async (_req, res) => {
  // admin-editable lists come from the masters (System Configuration › Masters); fixed codes stay constants
  const [courierCompanies, attachmentDocumentTypes, envelopeTypes, documentCategories, departments, tags, racks, branches] = await Promise.all([
    masterList('courier'), masterList('documentType'), masterValues('dakEnvelopeTypes'), masterValues('dakDocumentCategories'), masterValues('dakDepartments'), masterValues('dakTags'), masterValues('dakRacks'), masterValues('dakBranches'),
  ])
  res.json({ modes: DAK_MODES, courierCompanies, envelopeTypes, documentTypes: DOCUMENT_TYPES, documentCategories, attachmentDocumentTypes, departments, tags, racks, inwardStatuses: INWARD_STATUSES, deliveryStatuses: DELIVERY_STATUSES, paidByKinds: PAID_BY_KINDS, branches, chequeLinkTypes: CHEQUE_LINK_TYPES, chequeVerification: CHEQUE_VERIFICATION })
})

/** Add a Courier Provider / Document type to the dropdown (searchable select with "+ Add"). */
courierRouter.get('/masters/:kind', VIEW, validate({ params: z.object({ kind: z.enum(DAK_MASTER_KINDS) }) }), async (req, res) => {
  const kind = req.valid.params.kind as DakMasterKind
  const added = (await Category.find({ key: MASTER_KEY[kind], seeded: { $ne: true }, active: true }, { _id: 0, value: 1, name: 1 }).sort('value').lean()).map((a) => a.value ?? a.name)
  res.json({ kind, values: await masterList(kind), added })
})
courierRouter.post('/masters', WRITE, validate({ body: z.object({ kind: z.enum(DAK_MASTER_KINDS), value: z.string().trim().min(2).max(80) }) }), async (req, res) => {
  const { kind, value } = req.valid.body
  const stored = await withTransaction(() => addMasterValue(kind, value))
  res.status(201).json({ kind, value: stored, values: await masterList(kind) })
})

async function files(ids: string[] | undefined, kind: string, ref: string, frId?: string): Promise<DakFile[]> {
  const out: DakFile[] = []
  for (const id of ids ?? []) {
    const f = await attachFile(id, { entity: 'Dak', ref, frId })
    out.push({ fileId: f.fileId, name: f.name, kind, at: new Date(), by: currentActor().name })
  }
  return out
}
/** Optional Site Master mapping — when given it must exist. */
async function mapSite(m: { siteId?: string; atmId?: string } | undefined) {
  const ref = m?.atmId || m?.siteId
  if (!ref) return { siteId: '', atmId: '', frId: '' }
  const s = await resolveSite(ref)
  return { siteId: s.siteId, atmId: s.atmId, frId: s.frId }
}

// ── Address Master ──────────────────────────────────────────────────────
const addressBody = z.object({ name: z.string().trim().min(2), organization: z.string().trim().min(2), line1: z.string().trim().min(2), city: z.string().trim().min(2), state: z.string().trim().min(2), pin: z.string().regex(/^\d{6}$/), phone: z.string().trim().min(6).max(20), tags: z.array(z.string()).default([]) })
courierRouter.get('/addresses', VIEW, validate({ query: paginationQuery.extend({ active: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(DakAddress, { ...textFilter(q.q, ['name', 'organization', 'city']), ...(q.active ? { active: q.active === 'true' } : {}) }, q, { defaultSort: 'addressId', projection: HIDE }))
})
courierRouter.post('/addresses', WRITE, validate({ body: addressBody }), async (req, res) => {
  const out = await withTransaction(async () => {
    const addressId = await nextId('ADR', 3)
    const [a] = await DakAddress.create([{ ...req.valid.body, addressId, active: true, history: [{ at: new Date(), by: currentActor().name, snapshot: addressSnapshot(req.valid.body), reason: 'Created' }] }], sess())
    await audit({ entity: 'DakAddress', ref: addressId, action: 'Address created', after: a!.toObject() })
    return a!.toObject()
  })
  res.status(201).json(out)
})
/** Address changes keep history; dispatched outward dak keeps its own frozen snapshot. */
courierRouter.patch('/addresses/:addressId', WRITE, validate({ body: addressBody.partial().extend({ active: z.boolean().optional(), reason: z.string().trim().min(3) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const a = await DakAddress.findOne({ addressId: String(req.params.addressId) }, null, sess())
    if (!a) throw notFound('Address')
    const before = a.toObject()
    const { reason, ...patch } = req.valid.body
    Object.assign(a, patch)
    a.history.push({ at: new Date(), by: currentActor().name, snapshot: addressSnapshot(a), reason })
    await a.save(sess())
    await audit({ entity: 'DakAddress', ref: a.addressId, action: 'Address updated', before, after: a.toObject(), detail: reason })
    return a.toObject()
  })
  res.json(out)
})

// ── Inward ──────────────────────────────────────────────────────────────
function inwardMissing(i: { register?: string; department?: string; owner?: string; rack?: string }, status: InwardStatus): string | null {
  const idx = INWARD_STATUSES.indexOf(status)
  if (idx >= 1 && !i.register?.trim()) return 'Register reference is required to mark the dak Inwarded.'
  if (idx >= 2 && (!i.department || !i.owner?.trim())) return 'Department and owner are required to mark the dak Assigned.'
  if (idx >= 3 && !i.rack) return 'Rack / storage location is required to mark the dak Stored.'
  return null
}
/** Master-valued inward fields (admin-editable lists). `stored` = the record being edited: its unchanged values stay valid. */
async function inwardMasters(b: { branch?: string; department?: string; rack?: string; documentType?: string; envelope?: { type?: string } }, stored?: { branch?: string | null; department?: string | null; rack?: string | null; documentType?: string | null; envelope?: { type?: string | null } | null }) {
  const s = (v: string | null | undefined) => v ?? undefined
  if (b.branch !== undefined) b.branch = (await assertMaster('dakBranches', b.branch, { allowStored: s(stored?.branch), field: 'branch' })) ?? ''
  if (b.department !== undefined) b.department = (await assertMaster('dakDepartments', b.department, { allowStored: s(stored?.department), field: 'department' })) ?? ''
  if (b.rack !== undefined) b.rack = (await assertMaster('dakRacks', b.rack, { allowStored: s(stored?.rack), field: 'rack' })) ?? ''
  if (b.documentType !== undefined) b.documentType = (await assertMaster('dakDocumentCategories', b.documentType, { allowStored: s(stored?.documentType), field: 'documentType' })) ?? ''
  if (b.envelope?.type !== undefined) b.envelope.type = (await assertMaster('dakEnvelopeTypes', b.envelope.type, { allowStored: s(stored?.envelope?.type), field: 'envelope.type' })) ?? ''
}
const inwardBody = z.object({
  receivedAt: z.coerce.date(), branch: z.string().trim().max(80).default(''), mode: z.enum(DAK_MODES), courierCompany: z.string().default(''), docketNo: z.string().default(''),
  sender: z.object({ name: z.string().trim().min(2), organization: z.string().default(''), address: z.string().default(''), phone: z.string().default(''), email: z.union([z.literal(''), z.string().trim().email()]).default('') }),
  envelope: z.object({ number: z.string().default(''), type: z.string().default(''), identification: z.string().default('') }).default({}),
  documentType: z.string().min(2), description: z.string().default(''), scanFileIds: z.array(z.string()).max(20).optional(), receivedBy: z.string().trim().min(2),
  department: z.string().default(''), owner: z.string().default(''), rack: z.string().default(''), register: z.string().default(''),
  mapping: z.object({ legalRef: z.string().default(''), siteId: z.string().optional(), atmId: z.string().optional() }).default({}), tags: z.array(z.string()).default([]),
  chequeIncluded: z.boolean().default(false), remarks: z.string().trim().max(1000).default(''),
})
courierRouter.get('/inward', VIEW, validate({ query: paginationQuery.extend({ status: z.enum(INWARD_STATUSES).optional(), department: z.string().optional(), branch: z.string().optional(), courierCompany: z.string().optional(), atmId: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  const f = { ...pickFilters(q, ['status', 'department', 'branch', 'courierCompany']), ...(q.atmId ? { 'mapping.atmId': q.atmId.toUpperCase() } : {}), ...textFilter(q.q, ['dakId', 'docketNo', 'sender.name', 'sender.organization', 'description']) }
  res.json(await paginate(InwardDak, f, q, { defaultSort: '-receivedAt', projection: HIDE }))
})
courierRouter.post('/inward', WRITE, validate({ body: inwardBody }), async (req, res) => {
  const b = req.valid.body
  const out = await withTransaction(async () => {
    if (b.mode === 'Courier' && !b.docketNo.trim()) throw badRequest('Docket / AWB number is required for courier receipts', undefined, 'DOCKET_REQUIRED')
    const mapping = { legalRef: b.mapping.legalRef, ...(await mapSite(b.mapping)) }
    await inwardMasters(b)
    const status: InwardStatus = b.rack ? 'Stored' : b.owner && b.department ? 'Assigned' : b.register ? 'Inwarded' : 'Received'
    const miss = inwardMissing(b, status)
    if (miss) throw badRequest(miss, undefined, 'INWARD_INCOMPLETE')
    const dakId = await nextId(`DAK-IN-${new Date().getFullYear()}`, 4)
    const scans = await files(b.scanFileIds, 'Scan', dakId, mapping.frId || undefined)
    const history: CustodyEvent[] = [ev('Received at dak desk', { to: b.receivedBy, note: `${b.mode}${b.docketNo ? ` · ${b.docketNo}` : ''}` })]
    if (b.owner) history.push(ev('Assigned', { from: b.receivedBy, to: b.owner }))
    if (b.rack) history.push(ev('Stored', { location: b.rack }))
    const { scanFileIds: _s, ...rest } = b
    void _s
    const [d] = await InwardDak.create([{ ...rest, dakId, mapping, scans, status, custodian: b.owner || b.receivedBy, createdBy: currentActor().userId, history }], sess())
    await audit({ entity: 'InwardDak', ref: dakId, action: 'Inward dak created', after: d!.toObject() })
    if (b.owner) await emitWorkflow({ module: 'Postal & Courier', event: 'Assign', refId: dakId, frId: mapping.frId || undefined, vars: { Site_ID: mapping.siteId, ATM_ID: mapping.atmId, Current_Status: status }, nextAction: { title: `Collect inward dak ${dakId} (${b.documentType})`, dueHours: 24 } })
    return d!.toObject()
  })
  res.status(201).json(out)
})
courierRouter.get('/inward/:dakId', VIEW, async (req, res) => {
  const d = await InwardDak.findOne({ dakId: String(req.params.dakId) }, HIDE).lean()
  if (!d) throw notFound('Inward dak')
  res.json(d)
})
/** Edit an inward dak (not once dispatched): receipt details, sender / envelope, routing and the Site Master mapping. */
courierRouter.patch('/inward/:dakId', WRITE, validate({ body: inwardBody.pick({ receivedAt: true, branch: true, chequeIncluded: true, remarks: true, mode: true, courierCompany: true, docketNo: true, sender: true, envelope: true, receivedBy: true, department: true, owner: true, rack: true, register: true, description: true, tags: true, documentType: true }).partial().extend({ mapping: z.object({ legalRef: z.string().default(''), siteId: z.string().optional(), atmId: z.string().optional() }).optional(), reason: z.string().trim().min(3) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const d = await InwardDak.findOne({ dakId: String(req.params.dakId) }, null, sess())
    if (!d) throw notFound('Inward dak')
    if (d.status === 'Dispatched') throw conflict('Dispatched dak is locked', 'LOCKED')
    const before = d.toObject()
    const { reason, mapping, ...patch } = req.valid.body
    await inwardMasters(patch, before)
    Object.assign(d, patch)
    if (mapping) d.mapping = { legalRef: mapping.legalRef, ...(await mapSite(mapping)) } as any
    if (d.mode === 'Courier' && !d.docketNo?.trim()) throw badRequest('Docket / AWB number is required for courier receipts', undefined, 'DOCKET_REQUIRED')
    const miss = inwardMissing(d, d.status)
    if (miss) throw badRequest(miss, undefined, 'INWARD_INCOMPLETE')
    d.history.push(ev('Details edited', { note: reason }))
    await d.save(sess())
    await audit({ entity: 'InwardDak', ref: d.dakId, action: 'Inward dak edited', before, after: d.toObject(), detail: reason })
    return d.toObject()
  })
  res.json(out)
})
courierRouter.post('/inward/:dakId/status', WRITE, validate({ body: z.object({ status: z.enum(['Received', 'Inwarded', 'Assigned', 'Stored']), note: z.string().max(300).optional() }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const d = await InwardDak.findOne({ dakId: String(req.params.dakId) }, null, sess())
    if (!d) throw notFound('Inward dak')
    if (d.status === 'Dispatched') throw conflict('Dispatched dak is locked', 'LOCKED')
    const miss = inwardMissing(d, req.valid.body.status)
    if (miss) throw badRequest(miss, undefined, 'INWARD_INCOMPLETE')
    d.status = req.valid.body.status
    d.history.push(ev(req.valid.body.status, { location: req.valid.body.status === 'Stored' ? d.rack : undefined, note: req.valid.body.note }))
    await d.save(sess())
    await audit({ entity: 'InwardDak', ref: d.dakId, action: `Inward status → ${d.status}`, detail: req.valid.body.note })
    return d.toObject()
  })
  res.json(out)
})
courierRouter.post('/inward/:dakId/custody', WRITE, validate({ body: z.object({ to: z.string().trim().min(2), location: z.string().default(''), note: z.string().trim().min(3) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const d = await InwardDak.findOne({ dakId: String(req.params.dakId) }, null, sess())
    if (!d) throw notFound('Inward dak')
    if (d.status === 'Dispatched') throw conflict('Dispatched dak is locked', 'LOCKED')
    const b = req.valid.body
    b.location = (await assertMaster('dakRacks', b.location, { allowStored: d.rack ?? undefined, field: 'location' })) ?? ''
    d.history.push(ev('Custody transferred', { from: d.custodian, to: b.to, location: b.location || undefined, note: b.note }))
    d.custodian = b.to
    if (b.location) d.rack = b.location
    await d.save(sess())
    await audit({ entity: 'InwardDak', ref: d.dakId, action: 'Custody transferred', detail: `${b.to}: ${b.note}` })
    return d.toObject()
  })
  res.json(out)
})
courierRouter.post('/inward/:dakId/scans', WRITE, validate({ body: z.object({ fileIds: z.array(z.string()).min(1).max(20), kind: z.string().default('Scan') }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const d = await InwardDak.findOne({ dakId: String(req.params.dakId) }, null, sess())
    if (!d) throw notFound('Inward dak')
    const added = await files(req.valid.body.fileIds, req.valid.body.kind, d.dakId, d.mapping?.frId || undefined)
    d.scans.push(...added)
    d.history.push(ev('Scans added', { note: added.map((f) => f.name).join(', ') }))
    await d.save(sess())
    await audit({ entity: 'InwardDak', ref: d.dakId, action: 'Scans added', detail: added.map((f) => f.fileId).join(', ') })
    return d.toObject()
  })
  res.json(out)
})

// ── Outward ─────────────────────────────────────────────────────────────
const outwardChequeBody = z.object({
  chequeNo: z.string().trim().regex(/^\d{6}$/, 'Cheque No. must be 6 digits'), chequeDate: zIsoDate, bankName: z.string().trim().min(2).max(80),
  amountPaise: z.number().int().positive(), payee: z.string().trim().min(2).max(120), purpose: z.string().trim().max(300).default(''),
})
const outwardBody = z.object({
  dispatchDate: zIsoDate, branch: z.string().trim().max(80).default(''), recipientName: z.string().trim().min(2), addressId: z.string().min(1),
  recipientPhone: z.string().trim().max(20).default(''), recipientEmail: z.union([z.literal(''), z.string().trim().email()]).default(''),
  document: z.object({ name: z.string().trim().min(2), type: z.string().default('Other'), reference: z.string().default(''), particulars: z.string().trim().max(500).default('') }), copyFileId: z.string().optional(),
  // UAT 16.12: Courier Provider is searchable + addable — any name; new names join the courier master on save
  courierCompany: z.string().trim().min(2).max(80), awb: z.string().trim().default(''), chargesPaise: z.number().int().min(0).default(0),
  paidBy: z.object({ kind: z.enum(PAID_BY_KINDS), name: z.string().trim().min(2) }), paymentProofFileId: z.string().optional(), department: z.string().trim().min(1).max(80), costCentre: z.string().default(''),
  mapping: z.object({ siteId: z.string().optional(), atmId: z.string().optional() }).optional(), inwardRef: z.string().optional(),
  handledBy: z.string().trim().max(80).default(''), remarks: z.string().trim().max(500).default(''),
  /** Employee code of the Handled By staff; resolved from the Employee master when omitted. */
  handledByCode: z.string().trim().max(40).default(''),
  /** UAT 16.12 "Cheque details": Cheque enclosed? + cheque rows in sequence. */
  chequeEnclosed: z.boolean().default(false),
  cheques: z.array(outwardChequeBody).max(50).default([]),
}).superRefine((b, ctx) => {
  if (b.chequeEnclosed && !b.cheques.length) ctx.addIssue({ code: 'custom', path: ['cheques'], message: 'Add at least one cheque row when "Cheque enclosed?" is Yes' })
  if (!b.chequeEnclosed && b.cheques.length) ctx.addIssue({ code: 'custom', path: ['chequeEnclosed'], message: 'Set "Cheque enclosed?" to Yes to save cheque rows' })
})
courierRouter.get('/outward', VIEW, validate({ query: paginationQuery.extend({ deliveryStatus: z.enum(DELIVERY_STATUSES).optional(), approval: z.enum(['Pending', 'Approved']).optional(), courierCompany: z.string().optional(), department: z.string().optional(), branch: z.string().optional(), from: zIsoDate.optional(), to: zIsoDate.optional() }) }), async (req, res) => {
  const q = req.valid.query
  const f: Record<string, unknown> = { ...pickFilters(q, ['deliveryStatus', 'approval', 'courierCompany', 'department', 'branch']), ...textFilter(q.q, ['dakId', 'awb', 'recipientName', 'addressSnapshot', 'document.name']) }
  if (q.from || q.to) f.dispatchDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
  res.json(await paginate(OutwardDak, f, q, { defaultSort: '-dispatchDate', projection: HIDE }))
})

/** Courier charges become an HRMS expense claim (contract owned by the Business build — may return null until it lands). */
async function raiseExpense(o: { dakId: string; chargesPaise: number; courierCompany: string; awb: string; document: { name: string }; recipientName: string; department: string; paidBy: { kind: string; name: string } }) {
  if (!o.chargesPaise) return { status: 'Not applicable' as const, amountPaise: 0, at: new Date() }
  const ref = await addHrmsExpense({ source: 'Courier', refId: o.dakId, amountPaise: o.chargesPaise, description: `${o.courierCompany} ${o.awb} — ${o.document.name} to ${o.recipientName}`.trim(), department: o.department, claimant: o.paidBy.kind === 'Employee' ? o.paidBy.name : undefined })
  return { ref: ref ?? undefined, status: ref ? ('Created' as const) : ('Pending HRMS' as const), amountPaise: o.chargesPaise, at: new Date() }
}

export type OutwardInput = z.infer<typeof outwardBody>
/**
 * Create one outward dak — shared by POST /outward and Site Closure › FR cheque return (one linked transaction, no
 * second entry system). Joins the caller's transaction when there is one.
 */
export async function createOutwardDak(b: OutwardInput) {
  return withTransaction(async () => {
    const addr = await DakAddress.findOne({ addressId: b.addressId, active: true }, null, sess()).lean()
    if (!addr) throw badRequest('Pick an active dispatch address from the Address Master', undefined, 'ADDRESS_NOT_FOUND')
    // admin-editable masters: dispatching branch / department (outward dak is never edited, so active values only)
    b.branch = (await assertMaster('dakBranches', b.branch, { field: 'branch' })) ?? ''
    b.department = (await assertMaster('dakDepartments', b.department, { field: 'department' }))!
    if (!BY_HAND_COURIERS.includes(b.courierCompany) && !b.awb) throw badRequest('AWB / tracking number is required for courier and postal dispatch', undefined, 'AWB_REQUIRED')
    if (b.chargesPaise > 0 && b.paidBy.kind === 'Employee' && !b.paymentProofFileId) throw badRequest('Attach the payment proof for charges paid by an employee', undefined, 'PROOF_REQUIRED')
    const inward = b.inwardRef ? await InwardDak.findOne({ dakId: b.inwardRef }, null, sess()) : null
    if (b.inwardRef && !inward) throw notFound('Inward dak')
    if (inward?.status === 'Dispatched') throw conflict(`Inward dak ${inward.dakId} was already dispatched (${inward.outwardRef})`, 'ALREADY_DISPATCHED')
    const mapping = b.mapping ? await mapSite(b.mapping) : undefined
    const actor = currentActor()
    const dakId = await nextId(`DAK-OUT-${new Date().getFullYear()}`, 4)
    const [copy] = await files(b.copyFileId ? [b.copyFileId] : [], 'Document copy', dakId)
    const [proof] = await files(b.paymentProofFileId ? [b.paymentProofFileId] : [], 'Payment proof', dakId)
    const { copyFileId: _c, paymentProofFileId: _p, ...rest } = b
    void _c
    void _p
    // New Courier Provider / Document type values typed on the form join the dak masters (case-insensitive match keeps the stored spelling)
    rest.courierCompany = await addMasterValue('courier', b.courierCompany)
    if (rest.document.type && rest.document.type !== 'Other') rest.document = { ...rest.document, type: await addMasterValue('documentType', rest.document.type) }
    // Handled By staff → employee code from the Employee master (by code when given, else by active name)
    if (b.handledBy || b.handledByCode) {
      const emp = b.handledByCode
        ? await Employee.findOne({ employeeId: b.handledByCode.toUpperCase() }, { _id: 0, employeeId: 1, name: 1 }, sess()).lean()
        : await Employee.findOne({ name: b.handledBy, status: 'Active' }, { _id: 0, employeeId: 1, name: 1 }, sess()).lean()
      if (b.handledByCode && !emp) throw badRequest(`Employee ${b.handledByCode} is not in the Employee master`, undefined, 'EMPLOYEE_NOT_FOUND')
      rest.handledByCode = emp?.employeeId ?? ''
      if (emp && !rest.handledBy) rest.handledBy = emp.name
    }
    const cheques = b.chequeEnclosed ? (b.cheques as z.infer<typeof outwardChequeBody>[]).map((c, i) => ({ seq: i + 1, ...c })) : []
    const expense = await raiseExpense({ ...b, courierCompany: rest.courierCompany, dakId })
    const [o] = await OutwardDak.create(
      [{
        ...rest, cheques, dakId, mapping, copy, paymentProof: proof, addressSnapshot: addressSnapshot(addr), deliveryStatus: 'Dispatched', dispatchedBy: actor.userId, dispatchedByName: actor.name, approval: 'Pending', expense,
        history: [ev('Created', { note: `${b.courierCompany}${b.awb ? ` · ${b.awb}` : ''}` }), ev('Dispatched', { note: `To ${addr.organization}${cheques.length ? ` · ${cheques.length} cheque(s) enclosed` : ''}` })],
      }],
      sess(),
    )
    if (inward) {
      inward.status = 'Dispatched'
      inward.outwardRef = dakId
      inward.history.push(ev('Dispatched', { note: `Sent out under ${dakId}` }))
      await inward.save(sess())
    }
    await audit({ entity: 'OutwardDak', ref: dakId, action: 'Outward dak created', after: o!.toObject() })
    await emitWorkflow({ module: 'Postal & Courier', event: 'Submit', refId: dakId, vars: { Site_ID: mapping?.siteId, ATM_ID: mapping?.atmId, Current_Status: 'Dispatched' }, nextAction: { title: `Approve outward dak ${dakId}`, ownerId: 'EMP-002', dueHours: 48 } })
    return o!.toObject()
  })
}
courierRouter.post('/outward', WRITE, validate({ body: outwardBody }), async (req, res) => {
  res.status(201).json(await createOutwardDak(req.valid.body))
})
courierRouter.get('/outward/:dakId', VIEW, async (req, res) => {
  const d = await OutwardDak.findOne({ dakId: String(req.params.dakId) }, HIDE).lean()
  if (!d) throw notFound('Outward dak')
  res.json(d)
})
courierRouter.post('/outward/:dakId/approve', chainGuard('ops.postal.outward', 'Approve', APPROVE), async (req, res) => {
  // RBAC phase 5: extra sign-offs of the outward dak chain (new engine only) before the approval runs
  const pre = await OutwardDak.findOne({ dakId: String(req.params.dakId) }).lean()
  if (pre && pre.approval !== 'Approved') {
    const so = await chainSignoff(req.auth, 'ops.postal.outward', 'Approve', { id: pre.dakId, actors: [pre.dispatchedBy], round: String(pre.approval ?? '') })
    if (!so.proceed) return void res.status(202).json(pendingBody(so))
  }
  const out = await withTransaction(async () => {
    const o = await OutwardDak.findOne({ dakId: String(req.params.dakId) }, null, sess())
    if (!o) throw notFound('Outward dak')
    if (o.approval === 'Approved') throw conflict('Already approved', 'INVALID_STATE')
    assertNotOwnRecord({ createdBy: o.dispatchedBy }, 'an outward dak')
    const a = currentActor()
    o.approval = 'Approved'
    o.approvedBy = a.userId
    o.approvedByName = a.name
    o.approvedAt = new Date()
    o.history.push(ev('Approved'))
    await o.save(sess())
    await audit({ entity: 'OutwardDak', ref: o.dakId, action: 'Outward dak approved' })
    await emitWorkflow({ module: 'Postal & Courier', event: 'Approve', refId: o.dakId, vars: { Current_Status: 'Approved' } })
    return o.toObject()
  })
  res.json(out)
})
courierRouter.post('/outward/:dakId/delivery', WRITE, validate({ body: z.object({ status: z.enum(['In Transit', 'Delivered', 'Returned']), podFileId: z.string().optional(), reason: z.string().trim().optional(), /** Site Closure: date the FR received the dak (default today) */ deliveredOn: zIsoDate.optional() }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const o = await OutwardDak.findOne({ dakId: String(req.params.dakId) }, null, sess())
    if (!o) throw notFound('Outward dak')
    const b = req.valid.body
    if (o.deliveryStatus === 'Delivered' || o.deliveryStatus === 'Returned') throw conflict(`Delivery is already ${o.deliveryStatus}`, 'INVALID_STATE')
    if (b.status === 'Delivered' && !b.podFileId && !o.pod) throw badRequest('Upload the proof of delivery (POD / acknowledgement) to mark Delivered', undefined, 'POD_REQUIRED')
    if (b.status === 'Returned' && !b.reason) throw badRequest('Return reason is required', undefined, 'REASON_REQUIRED')
    if (b.podFileId) [o.pod] = await files([b.podFileId], 'POD', o.dakId)
    o.deliveryStatus = b.status
    if (b.status === 'Delivered') {
      if (b.deliveredOn && b.deliveredOn.slice(0, 10) < o.dispatchDate) throw badRequest('Delivery date cannot be before the dispatch date', undefined, 'DELIVERY_DATE')
      if (b.deliveredOn && b.deliveredOn.slice(0, 10) > new Date().toISOString().slice(0, 10)) throw badRequest('Delivery date cannot be in the future', undefined, 'DELIVERY_DATE')
      o.deliveredAt = b.deliveredOn ? new Date(`${b.deliveredOn.slice(0, 10)}T12:00:00+05:30`) : new Date()
    }
    if (b.status === 'Returned') o.returnReason = b.reason
    o.history.push(ev(b.status, { note: b.status === 'Returned' ? b.reason : o.pod && b.podFileId ? `POD ${o.pod.name}` : undefined }))
    await o.save(sess())
    await audit({ entity: 'OutwardDak', ref: o.dakId, action: `Delivery status → ${b.status}`, detail: b.reason })
    // Site Closure: a cheque-return dak updates the linked cheque record + closure automatically (one linked transaction)
    await syncClosureFromDak(o.toObject())
    return o.toObject()
  })
  res.json(out)
})
/** Attach the document copy and / or payment proof after dispatch (replacing an earlier one keeps it in the history). */
courierRouter.post('/outward/:dakId/attachments', WRITE, validate({ body: z.object({ copyFileId: z.string().max(40).optional(), paymentProofFileId: z.string().max(40).optional(), note: z.string().trim().max(300).optional() }).refine((b) => b.copyFileId || b.paymentProofFileId, 'Attach a copy or a payment proof') }), async (req, res) => {
  const out = await withTransaction(async () => {
    const o = await OutwardDak.findOne({ dakId: String(req.params.dakId) }, null, sess())
    if (!o) throw notFound('Outward dak')
    const b = req.valid.body
    const before = { copy: o.copy?.fileId ?? null, paymentProof: o.paymentProof?.fileId ?? null }
    if (b.copyFileId) [o.copy] = await files([b.copyFileId], 'Document copy', o.dakId, o.mapping?.frId || undefined)
    if (b.paymentProofFileId) [o.paymentProof] = await files([b.paymentProofFileId], 'Payment proof', o.dakId, o.mapping?.frId || undefined)
    o.history.push(ev('Attachment added', { note: [b.copyFileId ? `copy ${o.copy?.name}` : '', b.paymentProofFileId ? `payment proof ${o.paymentProof?.name}` : '', b.note ?? ''].filter(Boolean).join(' · ') }))
    await o.save(sess())
    await audit({ entity: 'OutwardDak', ref: o.dakId, action: 'Outward dak attachment added', before, after: { copy: o.copy?.fileId ?? null, paymentProof: o.paymentProof?.fileId ?? null }, detail: b.note })
    return o.toObject()
  })
  res.json(out)
})
/** Retry the HRMS expense link when HRMS was not available at dispatch time. */
courierRouter.post('/outward/:dakId/expense', WRITE, async (req, res) => {
  const out = await withTransaction(async () => {
    const o = await OutwardDak.findOne({ dakId: String(req.params.dakId) }, null, sess())
    if (!o) throw notFound('Outward dak')
    if (o.expense?.status === 'Created') throw conflict(`Expense ${o.expense.ref} already created`, 'ALREADY_CREATED')
    o.expense = await raiseExpense(o)
    o.history.push(ev(`HRMS expense: ${o.expense.status}${o.expense.ref ? ` (${o.expense.ref})` : ''}`))
    await o.save(sess())
    await audit({ entity: 'OutwardDak', ref: o.dakId, action: 'Courier expense sync', detail: o.expense.status })
    return o.toObject()
  })
  res.json(out)
})

// ── Cheques in custody (Sumit 8d8afe2 Cheque Linking Studio) ────────────
courierRouter.get('/cheques', VIEW, validate({ query: paginationQuery.extend({ verificationStatus: z.enum(CHEQUE_VERIFICATION).optional(), originatingDakId: z.string().optional() }) }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(DakCheque, { ...pickFilters(q, ['verificationStatus', 'originatingDakId']), ...textFilter(q.q, ['chequeId', 'chequeNumber', 'partyName', 'franchiseeId', 'atmId', 'originatingDakId']) }, q, { defaultSort: '-createdAt', projection: HIDE }))
})
const chequeBody = z.object({
  chequeNumber: z.string().trim().regex(/^\d{6}$/, 'Cheque Number must be 6 digits'), bankName: z.string().trim().min(2).max(80), branchName: z.string().trim().max(80).default(''),
  amountPaise: z.number().int().positive(), partyName: z.string().trim().min(2).max(120), franchiseeId: z.string().trim().max(40).default(''), atmId: z.string().trim().max(40).default(''),
  chequeDate: z.union([z.literal(''), zIsoDate]).default(''), linkType: z.enum(CHEQUE_LINK_TYPES), custodian: z.string().trim().max(120).default(''), vaultLocation: z.string().trim().max(120).default(''), notes: z.string().trim().max(500).default(''),
})
/** Link a physical cheque found in an inward dak; the dak is marked Cheque Included. */
courierRouter.post('/inward/:dakId/cheques', WRITE, validate({ body: chequeBody }), async (req, res) => {
  const out = await withTransaction(async () => {
    const d = await InwardDak.findOne({ dakId: String(req.params.dakId) }, null, sess())
    if (!d) throw notFound('Inward dak')
    const b = req.valid.body
    const actor = currentActor()
    const chequeId = await nextId(`CHQ-${new Date().getFullYear()}`, 4)
    const [c] = await DakCheque.create(
      [{ ...b, chequeId, verificationStatus: 'Verified', originatingDakId: d.dakId, originatingDocket: d.docketNo ?? '', courier: d.courierCompany || d.mode, receivedDate: d.receivedAt.toISOString().slice(0, 10), createdBy: actor.userId, createdByName: actor.name }],
      sess(),
    )
    d.chequeIncluded = true
    d.history.push(ev('Cheque linked', { note: `${chequeId} · #${b.chequeNumber} ${b.bankName} (${b.linkType})` }))
    await d.save(sess())
    await audit({ entity: 'DakCheque', ref: chequeId, action: 'Cheque linked to inward dak', after: c!.toObject(), detail: d.dakId })
    return c!.toObject()
  })
  res.status(201).json(out)
})

/** "1. #123456 dt 2026-12-16 HDFC Bank ₹5000.00 to X (purpose); 2. …" for exports. */
export const chequeText = (list: { seq: number; chequeNo: string; chequeDate: string; bankName: string; amountPaise: number; payee: string; purpose?: string }[] | undefined) =>
  (list ?? []).map((c) => `${c.seq}. #${c.chequeNo} dt ${c.chequeDate} ${c.bankName} INR ${(c.amountPaise / 100).toFixed(2)} to ${c.payee}${c.purpose ? ` (${c.purpose})` : ''}`).join('; ')
export const courierReportRows = {
  inward: async (filter: Record<string, unknown> = {}) => InwardDak.find(filter, HIDE).sort('-receivedAt').limit(20_000).lean(),
  outward: async (filter: Record<string, unknown> = {}) => OutwardDak.find(filter, HIDE).sort('-dispatchDate').limit(20_000).lean(),
}
courierRouter.get('/export/:kind.csv', VIEW, async (req: Request, res) => {
  const kind = String(req.params.kind)
  if (kind === 'inward')
    return void sendCsv(res, 'postal-inward', [{ key: 'dakId', label: 'Dak ID' }, { key: 'receivedAt', label: 'Received' }, { key: 'mode', label: 'Mode' }, { key: 'docketNo', label: 'Docket' }, { key: 'sender', label: 'Sender' }, { key: 'documentType', label: 'Document' }, { key: 'department', label: 'Department' }, { key: 'custodian', label: 'Custodian' }, { key: 'status', label: 'Status' }], (await courierReportRows.inward()).map((d) => ({ ...d, sender: `${d.sender.name} ${d.sender.organization}`.trim() })))
  if (kind === 'outward')
    return void sendCsv(res, 'postal-outward', [{ key: 'dakId', label: 'Dak ID' }, { key: 'dispatchDate', label: 'Dispatched' }, { key: 'recipientName', label: 'Recipient' }, { key: 'addressSnapshot', label: 'Address' }, { key: 'courierCompany', label: 'Courier' }, { key: 'awb', label: 'AWB' }, { key: 'charges', label: 'Charges (INR)' }, { key: 'handledBy', label: 'Handled By Staff' }, { key: 'handledByCode', label: 'Employee Code' }, { key: 'chequeEnclosed', label: 'Cheque enclosed?' }, { key: 'chequeDetails', label: 'Cheque details' }, { key: 'deliveryStatus', label: 'Delivery' }, { key: 'approval', label: 'Approval' }],
      (await courierReportRows.outward()).map((d) => ({ ...d, charges: (d.chargesPaise / 100).toFixed(2), handledBy: d.handledBy ?? '', handledByCode: d.handledByCode ?? '', chequeEnclosed: d.chequeEnclosed ? 'Yes' : 'No', chequeDetails: chequeText(d.cheques) })))
  throw notFound('Report')
})
