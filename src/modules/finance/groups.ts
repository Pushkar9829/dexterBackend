// PAN-based Franchise Group (Finance spec Part 2): franchises sharing one PAN form a group with a Group ID.
// - Rebuild proposes groups from franchise PANs; new or changed groups wait in a manual verification queue.
// - Finance (Approve right) verifies a group or edits its members with a reason; everything is audited.
// - PAN-wise SD / CLF / GST summary per group (staff), and the Director view (a franchise user whose franchise is a
//   group's director sees the whole group's summary — /finance/groups/my).
import { Router, type Request, type Response } from 'express'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, forbidden, notFound } from '../../lib/errors.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { audit } from '../audit/service.js'
import { Franchise } from '../franchises/model.js'
import { financeModel } from './engine.js'

export const GROUP_STATUSES = ['Pending verification', 'Verified', 'Rejected'] as const
export type GroupDoc = {
  groupId: string
  pan: string
  name: string
  members: string[]
  directorFrIds: string[]
  status: (typeof GROUP_STATUSES)[number]
  verifiedBy?: string
  verifiedByName?: string
  verifiedAt?: Date
  remarks?: string
  history: { at: Date; by: string; byName: string; action: string; note?: string }[]
  createdAt?: Date
  updatedAt?: Date
}
const schema = new Schema<GroupDoc>(
  {
    groupId: { type: String, required: true, unique: true },
    pan: { type: String, required: true, unique: true },
    name: String,
    members: { type: [String], index: true },
    directorFrIds: [String],
    status: { type: String, enum: GROUP_STATUSES, default: 'Pending verification', index: true },
    verifiedBy: String,
    verifiedByName: String,
    verifiedAt: Date,
    remarks: String,
    history: [{ _id: false, at: Date, by: String, byName: String, action: String, note: String }],
  },
  { versionKey: false, timestamps: true },
)
export const FranchiseGroup = (mongoose.models.FranchiseGroup as mongoose.Model<GroupDoc>) ?? mongoose.model<GroupDoc>('FranchiseGroup', schema, 'franchise_groups')

const PAN_RE = /^[A-Z]{5}\d{4}[A-Z]$/
const normPan = (p?: string) => (p ?? '').trim().toUpperCase()
const hist = (action: string, note?: string) => {
  const a = currentActor()
  return { at: new Date(), by: a.userId, byName: a.name, action, note }
}

/** Group of a franchise (verified or pending), if any. */
export async function groupOf(frId?: string) {
  if (!frId) return null
  return FranchiseGroup.findOne({ members: frId, status: { $ne: 'Rejected' } }, null, sess()).lean()
}

/** Propose groups from franchise PANs. Existing groups gain new members (back to Pending verification). */
export async function rebuildGroups() {
  return withTransaction(async () => {
    const frs = await Franchise.find({ pan: { $exists: true, $ne: '' } }, { frId: 1, name: 1, pan: 1, owner: 1 }, sess()).lean()
    const byPan = new Map<string, { frId: string; name: string; owner?: string }[]>()
    for (const f of frs) {
      const pan = normPan(f.pan)
      if (!PAN_RE.test(pan)) continue
      byPan.set(pan, [...(byPan.get(pan) ?? []), { frId: f.frId, name: f.name, owner: (f as any).owner }])
    }
    let created = 0
    let changed = 0
    for (const [pan, list] of byPan) {
      const ids = list.map((x) => x.frId).sort()
      const g = await FranchiseGroup.findOne({ pan }, null, sess())
      if (!g) {
        await FranchiseGroup.create([{ groupId: await nextId('GRP', 4), pan, name: list[0]!.owner || list[0]!.name, members: ids, directorFrIds: [ids[0]!], status: 'Pending verification', history: [hist('Proposed from PAN', `${ids.length} franchise(s)`)] }], sess())
        created++
      } else {
        const added = ids.filter((i) => !g.members.includes(i))
        if (added.length) {
          g.members = [...g.members, ...added].sort()
          g.status = 'Pending verification'
          g.history.push(hist('New franchises with this PAN', added.join(', ')))
          await g.save(sess())
          changed++
        }
      }
    }
    await audit({ entity: 'Finance:groups', ref: 'rebuild', action: 'Franchise groups rebuilt from PAN', detail: `${created} new, ${changed} changed` })
    return { created, changed, groups: await FranchiseGroup.countDocuments({}, sess()) }
  })
}

const sum = (rows: any[], f: (r: any) => number) => rows.reduce((a, r) => a + (Number(f(r)) || 0), 0)

/** PAN-wise money summary across a group's franchises (approved records only, amounts in paise). */
export async function groupSummary(members: string[]) {
  const sd = await financeModel<any>('security-deposits').find({ frId: { $in: members } }, { status: 1, data: 1, frId: 1, siteId: 1 }).lean()
  const clf = await financeModel<any>('clf').find({ frId: { $in: members } }, { status: 1, data: 1, frId: 1 }).lean()
  const gst = await financeModel<any>('gst-invoices').find({ frId: { $in: members } }, { status: 1, data: 1, frId: 1, ext: 1 }).lean()
  const approved = (rows: any[]) => rows.filter((r) => r.status === 'Approved')
  const sdA = approved(sd)
  const refunded = sum(sdA, (r) => (r.data.sdStatus === 'Refunded' ? r.data.refund?.amount ?? 0 : 0))
  const required = sum(
    Object.values(Object.fromEntries(sd.map((r) => [r.siteId ?? r.recordId, r.data.requiredSd ?? 0]))),
    (v) => v as number,
  )
  const sdPaid = sum(sdA, (r) => r.data.amount)
  const gstA = approved(gst)
  const gstPaid = sum(gstA, (r) => r.data.paidAmount ?? sum(r.data.payments ?? [], (p: any) => p.amount))
  const gstNet = sum(gstA, (r) => r.data.netAmount ?? r.data.invoiceAmount ?? 0)
  const perFranchise = members.map((frId) => ({
    frId,
    sdPaid: sum(sdA.filter((r) => r.frId === frId), (r) => r.data.amount),
    clfPaid: sum(approved(clf).filter((r) => r.frId === frId), (r) => r.data.clfAmount),
    gstNet: sum(gstA.filter((r) => r.frId === frId), (r) => r.data.netAmount ?? r.data.invoiceAmount ?? 0),
  }))
  return {
    sd: { required, paid: sdPaid, refunded, pending: Math.max(0, required - (sdPaid - refunded)), records: sd.length, waiting: sd.filter((r) => ['Submitted', 'Verified'].includes(r.status)).length },
    clf: { paid: sum(approved(clf), (r) => r.data.clfAmount), records: clf.length, waiting: clf.filter((r) => ['Submitted', 'Verified'].includes(r.status)).length },
    gst: { net: gstNet, paid: gstPaid, outstanding: Math.max(0, gstNet - gstPaid), records: gst.length, waiting: gst.filter((r) => ['Submitted', 'Verified'].includes(r.status)).length },
    perFranchise,
  }
}

const view = (g: any) => (g ? { ...g, _id: undefined } : g)

/** Director view (/my/finance/group): the logged-in franchise's group; the money summary only for a director. */
export async function myGroup(req: Request, res: Response) {
  const frId = currentActor().franchiseId
  if (!req.auth || !(req.auth.ownFranchiseOnly ?? req.auth.role === 'Franchisee') || !frId) throw forbidden('Only franchise users have a group view')
  const g = await FranchiseGroup.findOne({ members: frId, status: 'Verified' }).lean()
  if (!g) return res.json({ group: null })
  if (!g.directorFrIds.includes(frId)) return res.json({ group: { groupId: g.groupId, name: g.name, director: false } })
  const names = await Franchise.find({ frId: { $in: g.members } }, { _id: 0, frId: 1, name: 1 }).lean()
  res.json({ group: { groupId: g.groupId, name: g.name, pan: g.pan, director: true, members: names }, summary: await groupSummary(g.members) })
}

export function groupsRouter() {
  const r = Router()
  r.get('/', requireRight('Finance', 'View'), validate({ query: z.object({ status: z.enum(GROUP_STATUSES).optional(), q: z.string().optional() }).passthrough() }), async (req, res) => {
    const q = req.valid.query as { status?: string; q?: string }
    const filter: Record<string, unknown> = {}
    if (q.status) filter.status = q.status
    if (q.q) filter.$or = [{ groupId: new RegExp(q.q, 'i') }, { pan: new RegExp(q.q, 'i') }, { name: new RegExp(q.q, 'i') }, { members: q.q.toUpperCase() }]
    const items = await FranchiseGroup.find(filter).sort({ groupId: 1 }).lean()
    const counts = Object.fromEntries(await Promise.all(GROUP_STATUSES.map(async (s) => [s, await FranchiseGroup.countDocuments({ status: s })] as const)))
    res.json({ items: items.map(view), counts })
  })
  r.get('/:groupId', requireRight('Finance', 'View'), async (req, res) => {
    const g = await FranchiseGroup.findOne({ groupId: String(req.params.groupId) }).lean()
    if (!g) throw notFound('Franchise group')
    const names = await Franchise.find({ frId: { $in: g.members } }, { _id: 0, frId: 1, name: 1, status: 1 }).lean()
    res.json({ ...view(g), memberDetails: names, summary: await groupSummary(g.members) })
  })
  r.post('/rebuild', requireRight('Finance', 'Edit'), async (_req, res) => {
    res.json(await rebuildGroups())
  })
  const decide = z.object({ decision: z.enum(['Verified', 'Rejected']), remarks: z.string().trim().max(500).optional() })
  r.post('/:groupId/verify', requireRight('Finance', 'Approve'), validate({ body: decide }), async (req, res) => {
    const out = await withTransaction(async () => {
      const g = await FranchiseGroup.findOne({ groupId: String(req.params.groupId) }, null, sess())
      if (!g) throw notFound('Franchise group')
      const b = req.valid.body
      if (b.decision === 'Rejected' && !b.remarks) throw badRequest('Give the reason for rejecting the grouping', undefined, 'REASON_REQUIRED')
      const a = currentActor()
      Object.assign(g, { status: b.decision, verifiedBy: a.userId, verifiedByName: a.name, verifiedAt: new Date(), remarks: b.remarks })
      g.history.push(hist(b.decision === 'Verified' ? 'Grouping verified' : 'Grouping rejected', b.remarks))
      await g.save(sess())
      await audit({ entity: 'Finance:groups', ref: g.groupId, action: `Franchise group ${b.decision.toLowerCase()}`, detail: b.remarks })
      return g.toObject()
    })
    res.json(view(out))
  })
  const members = z.object({ members: z.array(z.string().trim().min(2)).min(1), directorFrIds: z.array(z.string()).optional(), reason: z.string().trim().min(5).max(300) })
  r.patch('/:groupId/members', requireRight('Finance', 'Edit'), validate({ body: members }), async (req, res) => {
    const out = await withTransaction(async () => {
      const g = await FranchiseGroup.findOne({ groupId: String(req.params.groupId) }, null, sess())
      if (!g) throw notFound('Franchise group')
      const b = req.valid.body as { members: string[]; directorFrIds?: string[]; reason: string }
      const found = await Franchise.countDocuments({ frId: { $in: b.members } }, sess())
      if (found !== new Set(b.members).size) throw badRequest('Some franchise IDs do not exist', undefined, 'UNKNOWN_FRANCHISE')
      const dirs = b.directorFrIds ?? g.directorFrIds.filter((d) => b.members.includes(d))
      if (dirs.some((d) => !b.members.includes(d))) throw badRequest('A director must be a member of the group', undefined, 'BAD_DIRECTOR')
      const before = { members: g.members, directorFrIds: g.directorFrIds }
      g.members = [...new Set(b.members)].sort()
      g.directorFrIds = dirs
      g.status = 'Pending verification'
      g.history.push(hist('Members changed', b.reason))
      await g.save(sess())
      await audit({ entity: 'Finance:groups', ref: g.groupId, action: 'Franchise group members changed', detail: b.reason, before, after: { members: g.members, directorFrIds: g.directorFrIds } })
      return g.toObject()
    })
    res.json(view(out))
  })
  return r
}
