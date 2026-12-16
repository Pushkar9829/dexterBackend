// Finance record engine — one factory used by every Finance module (GST, CLF, SD, settlement, accounts, salary, staff
// expenses, TDS compliance). Each module gets its own collection and routes with the same lifecycle:
//
//   Draft ──submit──▶ Submitted ──approve──▶ Approved (locked)
//   two-stage registers (def.twoStage: SD, CLF, GST invoices — Finance spec §3.4 / §4.4):
//   Draft ──submit──▶ Submitted (pending at Finance) ──verify──▶ Verified (pending at Admin) ──approve──▶ Approved
//   The roles per stage come from the approval chain (approvalChain.ts); maker, verifier and approver differ.
//     ▲                  │ reject                │ correct (reason; snapshot → versions[], version + 1)
//     └──── edit ◀── Rejected ◀──────────────────┘ (back to Draft, re-submit, re-approve)
//
// Rights: module rights 'Finance' (requireRight) — View / Create / Edit; approve and reject need Finance 'Approve'
// (Finance Team has no global Reject right). Maker-checker: the creator / submitter / corrector cannot approve or
// reject. Every status change is one transaction with audit + a workflow event (FIN_SUBMIT / FIN_APPROVE / FIN_REJECT).
import { moduleRight } from '../access/enforce.js'
import { Router, type Request, type Response, type NextFunction } from 'express'
import mongoose, { Schema, type Model } from 'mongoose'
import { z, type ZodObject, type ZodRawShape } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../../lib/errors.js'
import { paginate, paginationQuery, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { audit } from '../audit/service.js'
import { emitWorkflow } from '../workflow/service.js'
import { requireSiteRef, trail, type SiteLite, type Trail } from '../payout/common.js'
import { assertStageRole } from './approvalChain.js'
import { assertPeriodOpen } from './periodLock.js'
import { scopeOfReq } from './scope.js'

export const FIN_STATUSES = ['Draft', 'Submitted', 'Verified', 'Approved', 'Rejected'] as const
export type FinStatus = (typeof FIN_STATUSES)[number]

export type FinRecord<D = Record<string, any>> = {
  recordId: string
  module: string
  status: FinStatus
  data: D
  siteId?: string
  atmId?: string
  frId?: string
  version: number
  versions: { version: number; data: D; status: FinStatus; approvedBy?: string; approvedAt?: Date; replacedAt: Date; replacedBy: string; reason: string }[]
  locked: boolean
  correctionReason?: string
  correctedBy?: string
  ext: Record<string, any> // module-specific system fields (e.g. GST IRN)
  /** Server-calculated fields replaced by a person: field → the value used, the calculated value, reason, who / when. */
  overrides: Record<string, OverrideEntry>
  createdBy: string
  createdByName: string
  submittedBy?: string
  verifiedBy?: string
  verifiedByName?: string
  verifiedAt?: Date
  approvedBy?: string
  approvedByName?: string
  approvedAt?: Date
  rejectedBy?: string
  rejectReason?: string
  trail: Trail[]
  createdAt: Date
  updatedAt: Date
}

export type OverrideEntry = { value: number; computed: number | null; reason: string; by: string; byName: string; at: Date }

export type Hooks<D> = {
  /** Normalise + derive server-side amounts; throw badRequest on invalid input. Runs on create / update / correct. */
  prepare?: (data: D, ctx: { site?: SiteLite; existing?: FinRecord<D> }) => Promise<D> | D
  /**
   * Checks on the effective data — after `prepare` and after any overrides replaced calculated values — so a rule like
   * "paid ≤ net payable" holds against the overridden net. Runs on create / update / correct; throw badRequest.
   */
  check?: (data: D, ctx: { site?: SiteLite; existing?: FinRecord<D> }) => Promise<void> | void
  /** Checks before a record goes to approval (e.g. the site's account mapping must exist). Throw badRequest. */
  beforeSubmit?: (rec: FinRecord<D>) => Promise<void> | void
  /** Extra checks right before approval (e.g. uniqueness against approved records). */
  beforeApprove?: (rec: FinRecord<D>) => Promise<void> | void
  /** Side effects on approval inside the same transaction; returned object is merged into `ext`. */
  onApprove?: (rec: FinRecord<D>) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void
  /** Data changes that approval itself makes (e.g. SD → Verified). */
  approvedData?: (data: D) => D
  /** Called when an approved record is opened for correction (e.g. cancel an IRN). */
  onCorrect?: (rec: FinRecord<D>) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void
}

export type FinModuleDef<S extends ZodRawShape> = {
  key: string // route segment
  label: string // human label for messages / workflow
  /** Finance verifies, then Admin approves (roles per stage from the approval chain). */
  twoStage?: boolean
  /** data field holding the record's business date (YYYY-MM-DD): edits inside a closed period are refused. */
  periodField?: string
  prefix: string // id prefix
  pad?: number
  site: 'required' | 'optional' | 'none'
  body: ZodObject<S>
  /** data fields that are server-computed: rejected when sent by the client. */
  computed?: string[]
  /**
   * Calculated amounts (integer paise) a user with Finance Edit may override with a reason: sent as
   * `overrides: { field: value }` + `overrideReason`; the calculated value is replaced for those fields only.
   */
  overridable?: string[]
  searchFields?: string[] // data.* paths for q
  filterFields?: string[] // data.* exact filters allowed in the query string
  unique?: { fields: string[]; message: string }[] // among non-rejected records
  hooks?: Hooks<z.infer<ZodObject<S>>>
  extend?: (r: Router, h: Helpers<z.infer<ZodObject<S>>>) => void
}
export type Helpers<D> = { model: Model<FinRecord<D>>; load: (id: string) => Promise<mongoose.HydratedDocument<FinRecord<D>>>; snapshotAndBump: (doc: mongoose.HydratedDocument<FinRecord<D>>, reason: string) => void; emit: (rec: FinRecord<D>, event: 'Submit' | 'Approve' | 'Reject', status?: string) => Promise<unknown> }

const models = new Map<string, Model<any>>()
function modelFor(key: string) {
  if (models.has(key)) return models.get(key)!
  const s = new Schema<FinRecord>(
    {
      recordId: { type: String, required: true, unique: true },
      module: { type: String, index: true },
      status: { type: String, enum: FIN_STATUSES, default: 'Draft', index: true },
      data: { type: Schema.Types.Mixed, default: {} },
      siteId: { type: String, index: true },
      atmId: { type: String, index: true },
      frId: { type: String, index: true },
      version: { type: Number, default: 1 },
      versions: { type: [Schema.Types.Mixed] as any, default: [] },
      locked: { type: Boolean, default: false },
      correctionReason: String,
      correctedBy: String,
      ext: { type: Schema.Types.Mixed, default: {} },
      overrides: { type: Schema.Types.Mixed, default: {} },
      createdBy: String,
      createdByName: String,
      submittedBy: String,
      verifiedBy: String,
      verifiedByName: String,
      verifiedAt: Date,
      approvedBy: String,
      approvedByName: String,
      approvedAt: Date,
      rejectedBy: String,
      rejectReason: String,
      trail: [{ _id: false, at: Date, by: String, byName: String, action: String, note: String }],
    },
    { versionKey: false, timestamps: true, minimize: false },
  )
  const name = `Finance_${key.replace(/[^A-Za-z0-9]/g, '_')}`
  const m = (mongoose.models[name] as Model<any>) ?? mongoose.model<FinRecord>(name, s, `finance_${key.replace(/-/g, '_')}`)
  models.set(key, m)
  return m
}
export const financeModel = <D>(key: string) => modelFor(key) as Model<FinRecord<D>>

/** Approve or Reject right in module Finance (checker decisions). */
const canDecide = async (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth) throw unauthorized()
  if (!(await moduleRight(req.auth, 'Finance', 'Approve')) && !(await moduleRight(req.auth, 'Finance', 'Reject'))) throw forbidden(`Your role (${req.auth.role}) cannot approve or reject in Finance.`, 'FORBIDDEN', { module: 'Finance', action: 'Approve' })
  next()
}
const canApproveFin = requireRight('Finance', 'Approve')

const view = (d: any) => (d ? { ...d, _id: undefined } : d)

export function financeModule<S extends ZodRawShape>(def: FinModuleDef<S>) {
  type D = z.infer<ZodObject<S>>
  const model = modelFor(def.key) as Model<FinRecord<D>>
  const hooks = def.hooks ?? {}
  const siteShape = z.object({ atmId: z.string().trim().min(3).max(20).optional(), siteId: z.string().trim().min(3).max(40).optional() })
  const overrideShape = z.object({
    overrides: z.record(z.string(), z.number().int('Amounts are whole paise').min(0, 'An overridden amount cannot be negative')).optional(),
    overrideReason: z.string().trim().min(5, 'Give the override reason (at least 5 characters)').max(500).optional(),
  })
  const createBody = def.body.merge(siteShape).merge(overrideShape).extend({ submit: z.boolean().optional() })
  const patchBody = def.body.partial().merge(siteShape).merge(overrideShape)
  type OvInput = { overrides?: Record<string, number>; overrideReason?: string }

  /**
   * Replace calculated values with the overrides (after `prepare` recalculated them). `requested` undefined keeps the
   * record's existing overrides (re-applied over the fresh calculation); a map replaces the whole set ({} clears it).
   * A new or changed value needs a reason; the calculated value is kept next to it.
   */
  function applyOverrides(data: D, existing: Record<string, OverrideEntry> | undefined, input: OvInput, fallbackReason?: string) {
    const allowed = def.overridable ?? []
    const prev = existing ?? {}
    const requested = input.overrides
    const bad = Object.keys(requested ?? {}).filter((k) => !allowed.includes(k))
    if (bad.length) throw badRequest(`These fields cannot be overridden: ${bad.join(', ')}`, { fields: bad }, 'OVERRIDE_NOT_ALLOWED')
    const a = currentActor()
    const out: Record<string, OverrideEntry> = {}
    const d = { ...(data as Record<string, any>) }
    const reason = input.overrideReason ?? fallbackReason
    for (const [k, v] of Object.entries(requested ?? Object.fromEntries(Object.entries(prev).map(([kk, e]) => [kk, e.value])))) {
      const calc = typeof d[k] === 'number' ? d[k] : null
      const old = prev[k]
      const same = !!old && old.value === v
      if (!same && !reason) throw badRequest('Give the reason for overriding the calculated values', { fields: ['overrideReason'] }, 'OVERRIDE_REASON_REQUIRED')
      out[k] = old && same ? { ...old, computed: calc } : { value: v, computed: calc, reason: reason!, by: a.userId, byName: a.name, at: new Date() }
      d[k] = v
    }
    const sig = (m: Record<string, OverrideEntry>) => JSON.stringify(Object.entries(m).map(([k, e]) => [k, e.value]).sort())
    return { data: d as D, overrides: out, changed: sig(prev) !== sig(out) }
  }
  const overrideTrail = (after: Record<string, OverrideEntry>, reason?: string) =>
    Object.keys(after).length ? trail(`Calculated values overridden: ${Object.keys(after).join(', ')}`, reason) : trail('Overrides removed')
  async function auditOverrides(id: string, before: Record<string, OverrideEntry> | undefined, after: Record<string, OverrideEntry>, reason?: string) {
    const n = Object.keys(after).length
    await audit({ entity: `Finance:${def.key}`, ref: id, action: n ? `${def.label} calculated values overridden` : `${def.label} overrides removed`, detail: n ? reason : undefined, before: { overrides: before ?? {} }, after: { overrides: after } })
  }

  const load = async (id: string) => {
    const d = await model.findOne({ recordId: id }, null, sess())
    if (!d) throw notFound(def.label)
    return d
  }
  const emit = (rec: FinRecord<D>, event: 'Submit' | 'Approve' | 'Reject', status?: string) =>
    emitWorkflow({
      module: 'Finance', event, refId: rec.recordId, frId: rec.frId,
      vars: { Site_ID: rec.siteId, ATM_ID: rec.atmId, Current_Status: status ?? (event === 'Submit' ? 'Submitted' : event === 'Approve' ? 'Approved' : 'Rejected') },
      nextAction: event === 'Submit' ? { title: `Review ${def.label} ${rec.recordId}`, dueHours: 24 } : event === 'Reject' ? { title: `Correct ${def.label} ${rec.recordId}`, dueHours: 48 } : undefined,
    })
  const snapshotAndBump = (doc: mongoose.HydratedDocument<FinRecord<D>>, reason: string) => {
    const o = doc.toObject()
    doc.versions.push({ version: o.version, data: o.data, status: o.status, approvedBy: o.approvedBy, approvedAt: o.approvedAt, replacedAt: new Date(), replacedBy: currentActor().userId, reason })
    doc.version = o.version + 1
  }

  async function resolveSite(input: { atmId?: string; siteId?: string }, existing?: FinRecord<D>) {
    if (def.site === 'none') return undefined
    const ref = input.atmId || input.siteId ? input : existing?.atmId ? { atmId: existing.atmId } : {}
    if (!ref.atmId && !ref.siteId) {
      if (def.site === 'required') throw badRequest(`A ${def.label} needs a site (atmId or siteId)`, undefined, 'SITE_REQUIRED')
      return undefined
    }
    return requireSiteRef(ref)
  }
  async function checkUnique(data: D, recordId?: string) {
    for (const u of def.unique ?? []) {
      const vals = u.fields.map((f) => (data as any)[f])
      if (vals.some((v) => v === undefined || v === null || v === '')) continue
      const q: Record<string, unknown> = { status: { $ne: 'Rejected' }, ...(recordId ? { recordId: { $ne: recordId } } : {}) }
      u.fields.forEach((f, i) => (q[`data.${f}`] = vals[i]))
      if (await model.exists(q).session(sess().session ?? null)) throw conflict(u.message, 'DUPLICATE', { fields: u.fields })
    }
  }
  async function periodCheck(data: D) {
    if (!def.periodField) return
    const v = (data as any)?.[def.periodField]
    if (typeof v === 'string' && v) await assertPeriodOpen(v, def.label)
  }
  function rejectComputed(input: Record<string, unknown>) {
    const sent = (def.computed ?? []).filter((k) => input[k] !== undefined)
    if (sent.length) throw badRequest(`Server-calculated fields cannot be sent: ${sent.join(', ')}`, { fields: sent }, 'COMPUTED_FIELD')
  }

  async function create(input: z.infer<typeof createBody>) {
    return withTransaction(async () => {
      const { atmId, siteId, submit, overrides: ovr, overrideReason, ...raw } = input as any
      rejectComputed(raw)
      const site = await resolveSite({ atmId, siteId })
      const prepared = hooks.prepare ? await hooks.prepare(raw as D, { site }) : (raw as D)
      const ov = applyOverrides(prepared, undefined, { overrides: ovr, overrideReason })
      const data = ov.data
      if (hooks.check) await hooks.check(data, { site })
      await periodCheck(data)
      await checkUnique(data)
      const a = currentActor()
      const [doc] = await model.create(
        [{ recordId: await nextId(def.prefix, def.pad ?? 4), module: def.key, status: 'Draft', data, siteId: site?.siteId, atmId: site?.atmId, frId: (data as any).franchiseId ?? site?.frId, version: 1, versions: [], locked: false, ext: {}, overrides: ov.overrides, createdBy: a.userId, createdByName: a.name, trail: [trail('Created'), ...(ov.changed ? [overrideTrail(ov.overrides, overrideReason)] : [])] }],
        sess(),
      )
      await audit({ entity: `Finance:${def.key}`, ref: doc!.recordId, action: `${def.label} created`, after: doc!.toObject() })
      if (ov.changed) await auditOverrides(doc!.recordId, {}, ov.overrides, overrideReason)
      if (submit) return submitRec(doc!.recordId)
      return doc!.toObject()
    })
  }
  async function update(id: string, patch: z.infer<typeof patchBody>) {
    return withTransaction(async () => {
      const doc = await load(id)
      if (doc.locked || doc.status === 'Approved') throw conflict(`${def.label} ${id} is approved and locked — request a correction`, 'LOCKED')
      // UAT 07.12.2026 §4: entries stay editable until the final (Admin) approval. An edit after submit keeps the record
      // in the queue but sends it back to the first check (Finance verification is cleared and done again).
      const pending = doc.status === 'Submitted' || doc.status === 'Verified'
      const { atmId, siteId, overrides: ovr, overrideReason, ...raw } = patch as any
      rejectComputed(raw)
      const before = doc.toObject()
      const site = await resolveSite({ atmId, siteId }, before)
      const merged = { ...before.data, ...raw } as D
      const prepared = hooks.prepare ? await hooks.prepare(merged, { site, existing: before }) : merged
      const ov = applyOverrides(prepared, before.overrides, { overrides: ovr, overrideReason })
      const data = ov.data
      if (hooks.check) await hooks.check(data, { site, existing: before })
      await periodCheck(before.data)
      await periodCheck(data)
      await checkUnique(data, id)
      doc.data = data
      doc.markModified('data')
      doc.overrides = ov.overrides
      doc.markModified('overrides')
      if (site) Object.assign(doc, { siteId: site.siteId, atmId: site.atmId, frId: (data as any).franchiseId ?? site.frId })
      if (doc.status === 'Rejected') doc.status = 'Draft'
      if (pending) {
        if (doc.status === 'Verified') Object.assign(doc, { status: 'Submitted', verifiedBy: undefined, verifiedByName: undefined, verifiedAt: undefined })
        doc.trail.push(trail('Edited before approval', 'Back to the first check'))
      } else doc.trail.push(trail('Edited'))
      if (ov.changed) doc.trail.push(overrideTrail(ov.overrides, overrideReason))
      await doc.save(sess())
      await audit({ entity: `Finance:${def.key}`, ref: id, action: `${def.label} edited`, before, after: doc.toObject() })
      if (ov.changed) await auditOverrides(id, before.overrides, ov.overrides, overrideReason)
      return doc.toObject()
    })
  }
  async function submitRec(id: string) {
    return withTransaction(async () => {
      const doc = await load(id)
      if (!['Draft', 'Rejected'].includes(doc.status)) throw conflict(`${def.label} ${id} is ${doc.status}`, 'INVALID_STATE')
      if (hooks.beforeSubmit) await hooks.beforeSubmit(doc.toObject() as FinRecord<D>)
      doc.status = 'Submitted'
      doc.submittedBy = currentActor().userId
      doc.trail.push(trail(def.twoStage ? 'Submitted for Finance verification' : 'Submitted for approval'))
      await doc.save(sess())
      await audit({ entity: `Finance:${def.key}`, ref: id, action: `${def.label} submitted`, after: { status: 'Submitted' } })
      await emit(doc.toObject(), 'Submit')
      return doc.toObject()
    })
  }
  function assertChecker(doc: FinRecord<D>) {
    const me = currentActor().userId
    if ([doc.createdBy, doc.submittedBy, doc.correctedBy].includes(me)) throw forbidden(`Maker-checker: you cannot approve or reject a ${def.label} you created, corrected or submitted.`, 'MAKER_CHECKER')
  }
  /** Finance verification (two-stage registers): Submitted → Verified, then an Admin gives the final approval. */
  async function verify(id: string, note?: string) {
    return withTransaction(async () => {
      if (!def.twoStage) throw conflict(`${def.label} has a single approval step`, 'INVALID_STATE')
      const doc = await load(id)
      if (doc.status !== 'Submitted') throw conflict(`${def.label} ${id} is ${doc.status}, not waiting for Finance verification`, 'INVALID_STATE')
      assertChecker(doc.toObject())
      await assertStageRole(def.key, 'verify', def.label)
      await checkUnique(doc.toObject().data, id)
      const a = currentActor()
      doc.status = 'Verified'
      doc.verifiedBy = a.userId
      doc.verifiedByName = a.name
      doc.verifiedAt = new Date()
      doc.trail.push(trail('Verified by Finance', note))
      await doc.save(sess())
      await audit({ entity: `Finance:${def.key}`, ref: id, action: `${def.label} verified by Finance`, detail: note, after: { status: 'Verified' } })
      await emitWorkflow({
        module: 'Finance', event: 'Submit', refId: doc.recordId, frId: doc.frId,
        vars: { Site_ID: doc.siteId, ATM_ID: doc.atmId, Current_Status: 'Verified — pending at Admin' },
        nextAction: { title: `Approve ${def.label} ${doc.recordId}`, dueHours: 24 },
      })
      return doc.toObject()
    })
  }
  async function approve(id: string, note?: string) {
    return withTransaction(async () => {
      const doc = await load(id)
      if (def.twoStage) {
        if (doc.status === 'Submitted') throw conflict(`${def.label} ${id} must be verified by Finance before the final approval`, 'NOT_VERIFIED')
        if (doc.status !== 'Verified') throw conflict(`${def.label} ${id} is ${doc.status}, not waiting for approval`, 'INVALID_STATE')
        assertChecker(doc.toObject())
        if (doc.verifiedBy === currentActor().userId) throw forbidden(`Maker-checker: the person who verified a ${def.label} cannot also approve it.`, 'MAKER_CHECKER')
        await assertStageRole(def.key, 'approve', def.label)
      } else {
        if (doc.status !== 'Submitted') throw conflict(`${def.label} ${id} is ${doc.status}, not Submitted`, 'INVALID_STATE')
        assertChecker(doc.toObject())
      }
      await checkUnique(doc.toObject().data, id)
      if (hooks.beforeApprove) await hooks.beforeApprove(doc.toObject())
      const a = currentActor()
      doc.status = 'Approved'
      doc.locked = true
      doc.approvedBy = a.userId
      doc.approvedByName = a.name
      doc.approvedAt = new Date()
      doc.rejectReason = undefined
      if (hooks.approvedData) {
        doc.data = hooks.approvedData(doc.toObject().data)
        doc.markModified('data')
      }
      if (hooks.onApprove) {
        const ext = await hooks.onApprove(doc.toObject())
        if (ext) {
          doc.ext = { ...(doc.ext ?? {}), ...ext }
          doc.markModified('ext')
        }
      }
      doc.trail.push(trail('Approved', note))
      await doc.save(sess())
      // Site flow: an approved SD / CLF / account record can complete the site's Finance and Legal steps
      if (doc.siteId) await (await import('../sites/flow.js')).recomputeSteps(doc.siteId)
      await audit({ entity: `Finance:${def.key}`, ref: id, action: `${def.label} approved`, detail: note, after: { status: 'Approved', version: doc.version, ext: doc.ext } })
      await emit(doc.toObject(), 'Approve')
      return doc.toObject()
    })
  }
  async function reject(id: string, reason: string) {
    return withTransaction(async () => {
      const doc = await load(id)
      const stage = doc.status === 'Verified' && def.twoStage ? 'approve' : 'verify'
      if (doc.status !== 'Submitted' && !(def.twoStage && doc.status === 'Verified')) throw conflict(`${def.label} ${id} is ${doc.status}, not waiting for a decision`, 'INVALID_STATE')
      assertChecker(doc.toObject())
      if (def.twoStage) {
        if (stage === 'approve' && doc.verifiedBy === currentActor().userId) throw forbidden(`Maker-checker: the person who verified a ${def.label} cannot also reject it at the approval stage.`, 'MAKER_CHECKER')
        await assertStageRole(def.key, stage, def.label)
      }
      doc.status = 'Rejected'
      doc.verifiedBy = undefined
      doc.verifiedByName = undefined
      doc.verifiedAt = undefined
      doc.rejectedBy = currentActor().userId
      doc.rejectReason = reason
      doc.trail.push(trail('Rejected', reason))
      await doc.save(sess())
      await audit({ entity: `Finance:${def.key}`, ref: id, action: `${def.label} rejected`, detail: reason, after: { status: 'Rejected' } })
      await emit(doc.toObject(), 'Reject')
      return doc.toObject()
    })
  }
  /** Controlled correction of an approved record: snapshot to versions, unlock as a new Draft version with the reason. */
  async function correct(id: string, reason: string, patch: Record<string, unknown>) {
    return withTransaction(async () => {
      const doc = await load(id)
      if (doc.status !== 'Approved') throw conflict('Only approved records are corrected — edit drafts directly', 'INVALID_STATE')
      const { atmId, siteId, overrides: ovr, overrideReason, ...raw } = patch as any
      rejectComputed(raw)
      const before = doc.toObject()
      if (hooks.onCorrect) {
        const ext = await hooks.onCorrect(before)
        if (ext) {
          doc.ext = { ...(doc.ext ?? {}), ...ext }
          doc.markModified('ext')
        }
      }
      snapshotAndBump(doc, reason)
      const site = await resolveSite({ atmId, siteId }, before)
      const merged = { ...before.data, ...raw } as D
      const prepared = hooks.prepare ? await hooks.prepare(merged, { site, existing: before }) : merged
      // the correction reason stands in for the override reason when none is given
      const ov = applyOverrides(prepared, before.overrides, { overrides: ovr, overrideReason }, reason)
      if (hooks.check) await hooks.check(ov.data, { site, existing: before })
      await periodCheck(before.data)
      await periodCheck(ov.data)
      doc.data = ov.data
      doc.markModified('data')
      doc.overrides = ov.overrides
      doc.markModified('overrides')
      if (site) Object.assign(doc, { siteId: site.siteId, atmId: site.atmId, frId: (doc.data as any).franchiseId ?? site.frId })
      const a = currentActor()
      Object.assign(doc, { status: 'Draft', locked: false, correctionReason: reason, approvedBy: undefined, approvedByName: undefined, approvedAt: undefined, submittedBy: undefined, verifiedBy: undefined, verifiedByName: undefined, verifiedAt: undefined, correctedBy: a.userId })
      doc.trail.push(trail(`Correction opened (v${doc.version})`, reason))
      if (ov.changed) doc.trail.push(overrideTrail(ov.overrides, overrideReason ?? reason))
      await doc.save(sess())
      await audit({ entity: `Finance:${def.key}`, ref: id, action: `${def.label} correction opened`, detail: reason, before, after: doc.toObject() })
      if (ov.changed) await auditOverrides(id, before.overrides, ov.overrides, overrideReason ?? reason)
      return doc.toObject()
    })
  }
  async function remove(id: string) {
    return withTransaction(async () => {
      const doc = await load(id)
      if (doc.status !== 'Draft' || doc.version > 1 || doc.submittedBy) throw conflict('Only never-submitted drafts can be deleted', 'INVALID_STATE')
      await model.deleteOne({ _id: doc._id }, sess())
      await audit({ entity: `Finance:${def.key}`, ref: id, action: `${def.label} draft deleted`, before: doc.toObject() })
    })
  }

  const r = Router()
  const anyModel = model as Model<any>
  const listQuery = paginationQuery.extend({ status: z.enum(FIN_STATUSES).optional(), atmId: z.string().optional(), siteId: z.string().optional(), frId: z.string().optional() }).passthrough()
  r.get('/', requireRight('Finance', 'View'), validate({ query: listQuery }), async (req, res) => {
    const q = req.valid.query as Record<string, any>
    const scope = await scopeOfReq(req)
    const text = textFilter(q.q, ['recordId', 'atmId', 'siteId', ...(def.searchFields ?? []).map((f) => `data.${f}`)])
    const filter: Record<string, unknown> = Object.keys(scope).length ? { $and: [scope, text] } : { ...text }
    for (const k of ['status', 'siteId', 'frId'] as const) if (q[k]) filter[k] = q[k]
    if (q.atmId) filter.atmId = String(q.atmId).toUpperCase()
    for (const f of def.filterFields ?? []) if (typeof q[f] === 'string' && q[f]) filter[`data.${f}`] = q[f]
    const page = await paginate(anyModel, filter, q as any, { projection: { trail: 0, versions: 0 } })
    const counts = Object.fromEntries(await Promise.all(FIN_STATUSES.map(async (s) => [s, await model.countDocuments({ ...filter, status: s })] as const)))
    res.json({ ...page, items: page.items.map(view), counts })
  })
  r.get('/:id', requireRight('Finance', 'View'), async (req, res) => {
    const scope = await scopeOfReq(req)
    const d = await anyModel.findOne({ recordId: String(req.params.id), ...scope }).lean()
    if (!d) throw notFound(def.label)
    res.json(view(d))
  })
  r.post('/', requireRight('Finance', 'Create'), validate({ body: createBody }), async (req, res) => {
    // overriding a calculated value is an edit of server figures: Finance Edit right as well
    if (req.valid.body.overrides && Object.keys(req.valid.body.overrides).length && !(await moduleRight(req.auth!, 'Finance', 'Edit')))
      throw forbidden(`Your role (${req.auth!.role}) cannot override calculated values.`, 'FORBIDDEN', { module: 'Finance', action: 'Edit' })
    res.status(201).json(view(await create(req.valid.body)))
  })
  r.patch('/:id', requireRight('Finance', 'Edit'), validate({ body: patchBody }), async (req, res) => {
    res.json(view(await update(String(req.params.id), req.valid.body)))
  })
  r.delete('/:id', requireRight('Finance', 'Edit'), async (req, res) => {
    await remove(String(req.params.id))
    res.status(204).end()
  })
  r.post('/:id/submit', requireRight('Finance', 'Create'), async (req, res) => {
    res.json(view(await submitRec(String(req.params.id))))
  })
  r.post('/:id/verify', canDecide, validate({ body: z.object({ note: z.string().max(500).optional() }) }), async (req, res) => {
    res.json(view(await verify(String(req.params.id), req.valid.body.note)))
  })
  r.post('/:id/approve', canApproveFin, validate({ body: z.object({ note: z.string().max(500).optional() }) }), async (req, res) => {
    res.json(view(await approve(String(req.params.id), req.valid.body.note)))
  })
  r.post('/:id/reject', canDecide, validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
    res.json(view(await reject(String(req.params.id), req.valid.body.reason)))
  })
  r.post('/:id/correct', requireRight('Finance', 'Edit'), validate({ body: z.object({ reason: z.string().trim().min(5).max(500), changes: patchBody.default({} as any) }) }), async (req, res) => {
    res.json(view(await correct(String(req.params.id), req.valid.body.reason, req.valid.body.changes)))
  })
  r.get('/:id/versions', requireRight('Finance', 'View'), async (req, res) => {
    const d: any = await anyModel.findOne({ recordId: String(req.params.id) }, { recordId: 1, version: 1, data: 1, status: 1, versions: 1, trail: 1 }).lean()
    if (!d) throw notFound(def.label)
    res.json({ recordId: d.recordId, current: { version: d.version, status: d.status, data: d.data }, versions: d.versions, trail: d.trail })
  })
  def.extend?.(r, { model, load, snapshotAndBump, emit })
  return { key: def.key, label: def.label, twoStage: !!def.twoStage, router: r, model, create, update, submit: submitRec, verify, approve, reject, correct }
}
