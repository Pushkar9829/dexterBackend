import { StoredFile } from '../files/model.js'
import type { MasterAccess } from '../../config/constants.js'
import { afterCommit, sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { AuditLog } from '../audit/model.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { Franchise } from '../franchises/model.js'
import { Task } from '../workflow/model.js'
import { raiseAlert } from '../security/service.js'
import { assertNotOwnRecord, emitWorkflow } from '../workflow/service.js'
import {
  COMPLETION_STEPS, LEGAL_DOCS, Site, tisWorksOpen,
  type AccountMapping, type EngineerAssignment, type SettlementStatus, type LegalDocKey, type LegalTrack, type ManagerAssignment, type PayoutMapping, type SiteDoc, type StepStatus, type TisDetails,
} from './model.js'
import { stepAllowed } from './projection.js'
import { recomputeSteps } from './flow.js'
import { afterLegalChange, assertLoiVerified, openSiteTasks } from './lifecycle.js'

type Part = Exclude<MasterAccess, 'none'>

type SiteHydrated = Awaited<ReturnType<typeof load>>
async function load(siteId: string) {
  const s = await Site.findOne({ siteId }, null, sess())
  if (!s) throw notFound('Site')
  return s
}

export type CreateSiteInput = Pick<SiteDoc, 'siteId' | 'atmId' | 'frId' | 'projectType' | 'plan' | 'siteType' | 'siteTypeDefaulted' | 'shopFormat' | 'machineType' | 'modelNo' | 'location' | 'address' | 'state' | 'district' | 'pin'> & { /** maker of the application the site came from */ createdBy?: string; projectId?: string; investment?: number; city?: string }

/** Site ID is entered manually (§2) and ATM ID is the base for everything — both must be unique. */
export async function createSite(input: CreateSiteInput) {
  return withTransaction(async () => {
    // ATM ID may be empty: it is entered at Tech live (client 09.12.2026)
    const atmId = (input.atmId ?? '').trim().toUpperCase()
    if (atmId && (await Site.findOne({ atmId }, { _id: 1 }, sess()))) throw conflict(`ATM ID ${atmId} is already mapped to another site`, 'ATM_ID_TAKEN')
    if (await Site.findOne({ siteId: input.siteId }, { _id: 1 }, sess())) throw conflict(`Site ID ${input.siteId} already exists`, 'SITE_ID_TAKEN')
    const fr = await Franchise.findOne({ frId: input.frId }, { tier: 1, status: 1, name: 1 }, sess()).lean()
    if (!fr) throw badRequest(`Franchise ${input.frId} not found`, undefined, 'FRANCHISE_NOT_FOUND')
    if (fr.tier !== 'Franchise') throw badRequest('Sites can only be mapped to a Franchise (FR) tier', undefined, 'INVALID_FRANCHISE')
    if (fr.status === 'Exited') throw badRequest('Franchise has exited', undefined, 'FRANCHISE_EXITED')
    const actor = currentActor()
    const now = new Date()
    const steps = Object.fromEntries(COMPLETION_STEPS.map((c, i) => [c.key, { status: (i === 0 ? 'Pending' : 'Not Started') as StepStatus, assignedTo: '', since: now }]))
    const legal = Object.fromEntries(LEGAL_DOCS.map((d) => [d, { upload: 'Pending', verification: 'Pending', final: 'Pending' }])) as Record<LegalDocKey, LegalTrack>
    const [site] = await Site.create(
      [{ ...input, ...(atmId ? { atmId, atmMappedAt: now, atmMappedBy: actor.name } : { atmId: undefined }), projectId: input.projectId ?? `PRJ-${now.getFullYear()}-${input.siteId}`, investment: input.investment ?? 0, operational: false, monthlyTxns: 0, steps, legal, installation: 'Not Started', accountHistory: [], payoutHistory: [], engineerHistory: [], managerHistory: [], franchiseHistory: [], createdBy: input.createdBy || actor.userId }],
      sess(),
    )
    await audit({ entity: 'Site', ref: site!.siteId, action: 'Site created', after: site!.toObject() })
    // The franchise's ATM count follows its mapped sites (never lowered here: a manually entered higher count stays).
    const mapped = await Site.countDocuments({ frId: input.frId }).session(sess().session ?? null)
    await Franchise.updateOne({ frId: input.frId }, { $max: { atms: mapped } }, sess())
    await openSiteTasks(site!.siteId) // UAT 08.12: LOI, Agreement, Affidavit, Settlement, Payout, Site docs, CLF, cash register
    await recomputeSteps(site!.siteId)
    await emitWorkflow({ module: 'Master Data', event: 'Submit', refId: site!.siteId, frId: input.frId, vars: { Site_ID: site!.siteId, ATM_ID: atmId, Franchise_Name: fr.name, Current_Status: 'Created' }, nextAction: { title: `Complete project mapping for ${site!.siteId}`, dueHours: 72 } })
    return site!.toObject()
  })
}

const BASE_EDITABLE = ['projectType', 'plan', 'siteType', 'machineType', 'modelNo', 'location', 'address', 'state', 'district', 'city', 'pin', 'investment', 'operational', 'monthlyTxns', 'projectId'] as const
export async function updateSiteBase(siteId: string, patch: Partial<Pick<SiteDoc, (typeof BASE_EDITABLE)[number]>> & { atmId?: string }) {
  return withTransaction(async () => {
    const s = await load(siteId)
    const before = s.toObject()
    // §19.1: the funding model (site type) changes only through an approved change request with an effective date
    // (sites/fundingChange.ts, POST /site-funding-changes) — never by a direct edit.
    if (patch.siteType !== undefined && patch.siteType !== s.siteType) throw conflict('The funding model (site type) changes only through a funding change request with an effective date and approval', 'FUNDING_CHANGE_REQUIRED')
    if (patch.atmId && patch.atmId.toUpperCase() !== s.atmId) {
      const atmId = patch.atmId.toUpperCase()
      if (await Site.findOne({ atmId }, { _id: 1 }, sess())) throw conflict(`ATM ID ${atmId} is already mapped to another site`, 'ATM_ID_TAKEN')
      s.atmId = atmId
      s.atmMappedAt = new Date()
      s.atmMappedBy = currentActor().name
    }
    for (const k of BASE_EDITABLE) if (patch[k] !== undefined) (s as any)[k] = patch[k]
    await s.save(sess())
    await audit({ entity: 'Site', ref: siteId, action: 'Site details updated', before, after: s.toObject() })
    return s.toObject()
  })
}

type AtmMappable = { siteId: string; atmId?: string; atmMappedAt?: Date; atmMappedBy?: string; createdAt?: Date }
/**
 * "ATM mapped on" for sites saved before atmMappedAt existed: the latest audited change of the ATM ID (the
 * "Site created" entry counts), else the site's createdAt. Filled in on the given objects and persisted once
 * (only while still missing, without touching updatedAt).
 */
export async function withAtmMapping<T extends AtmMappable>(sites: T[]): Promise<T[]> {
  const missing = sites.filter((s) => !s.atmMappedAt && s.atmId)
  if (!missing.length) return sites
  const ids = missing.map((s) => s.siteId)
  const changes: { _id: string; at: Date; by?: string }[] = await AuditLog.aggregate([
    { $match: { entity: 'Site', ref: { $in: ids }, outcome: 'success', 'diff.path': 'atmId' } },
    { $sort: { at: -1 } },
    { $group: { _id: '$ref', at: { $first: '$at' }, by: { $first: '$actor.name' } } },
  ])
  const audited = new Map(changes.map((c) => [c._id, c]))
  const noDate = missing.filter((s) => !audited.has(s.siteId) && !s.createdAt).map((s) => s.siteId)
  const created = new Map(noDate.length ? (await Site.find({ siteId: { $in: noDate } }, { siteId: 1, createdAt: 1 }).lean()).map((x) => [x.siteId, x.createdAt]) : [])
  const ops: Parameters<typeof Site.bulkWrite>[0] = []
  for (const s of missing) {
    const c = audited.get(s.siteId)
    const at = c?.at ?? s.createdAt ?? created.get(s.siteId)
    if (!at) continue
    const by = c?.by ?? 'System (site created)'
    s.atmMappedAt = at
    s.atmMappedBy = by
    ops.push({ updateOne: { filter: { siteId: s.siteId, atmMappedAt: { $exists: false } }, update: { $set: { atmMappedAt: at, atmMappedBy: by } }, timestamps: false } })
  }
  if (ops.length) await Site.bulkWrite(ops, { ordered: false })
  return sites
}

/** Which completion step a site task belongs to (lifecycle task key, project-mapping task, installation tasks). */
function stepOfTask(t: { refId?: string; title?: string; module?: string }, siteId: string): string | undefined {
  const key = t.refId?.startsWith(`${siteId}/lifecycle/`) ? t.refId.slice(siteId.length + 11) : ''
  if (key) return ({ loi: 'legal', agreement: 'legal', affidavit: 'legal', siteDocs: 'legal', clf: 'legal', apnaApp: 'legal', settlement: 'accountMapping', payout: 'accountMapping', cashRegister: 'firstTxn' } as Record<string, string>)[key]
  if (t.title?.startsWith('Complete project mapping for')) return 'projectMapping'
  if (t.module === 'Site Installation') return 'siteSetup'
  return undefined
}

/**
 * "Assigned to" on a completion step: the step's own assignee when one was set by hand, else the people who own the
 * step's open tasks (lifecycle tasks are assigned by the workflow rules, so the step showed "Unassigned" while its task
 * sat with a named employee). Read-time only — nothing is saved.
 */
export async function withStepOwners<T extends { siteId: string; steps?: Record<string, { assignedTo?: string } | undefined> }>(sites: T[]): Promise<T[]> {
  if (!sites.length) return sites
  const tasks = await Task.find({ siteId: { $in: sites.map((s) => s.siteId) }, status: { $in: ['Pending', 'In Progress', 'Overdue'] } }, { siteId: 1, refId: 1, title: 1, module: 1, assignedTo: 1 }).lean()
  if (!tasks.length) return sites
  const emps = new Map((await Employee.find({ employeeId: { $in: [...new Set(tasks.map((t) => t.assignedTo).filter(Boolean))] } }, { employeeId: 1, name: 1 }).lean()).map((e) => [e.employeeId, e.name]))
  for (const s of sites) {
    if (!s.steps) continue
    const owners: Record<string, string[]> = {}
    for (const t of tasks) {
      if (t.siteId !== s.siteId || !t.assignedTo) continue
      const step = stepOfTask(t, s.siteId)
      if (!step) continue
      const name = emps.get(t.assignedTo) ?? t.assignedTo
      owners[step] = [...new Set([...(owners[step] ?? []), name])]
    }
    for (const [k, names] of Object.entries(owners)) {
      const st = s.steps[k]
      if (st && !st.assignedTo) s.steps[k] = { ...st, assignedTo: names.join(', ') }
    }
  }
  return sites
}

/** Account mapping (§9.1): the previous mapping is moved to accountHistory, never overwritten. */
export async function setAccount(siteId: string, acc: Omit<AccountMapping, 'mappedOn' | 'approval' | 'settlement'>) {
  return withTransaction(async () => {
    const s = await load(siteId)
    const before = s.toObject()
    const actor = currentActor()
    if (s.account) s.accountHistory.push({ ...(s.toObject().account as AccountMapping), replacedOn: new Date(), replacedBy: actor.name })
    // Client 09.12.2026: no separate Master Data approval. The mapping is checked once (Finance settlement mapping /
    // A/C change request maker-checker) and is in force as soon as it lands on the site.
    s.account = { ...acc, mappedOn: new Date().toISOString().slice(0, 10), approval: 'Approved', settlement: 'Active', mappedBy: actor.userId, decidedBy: actor.userId }
    await s.save(sess())
    // Account Mapping completes when the WLA account is approved AND the payout account is mapped (sites/flow)
    await recomputeSteps(siteId)
    await audit({ entity: 'Site', ref: siteId, action: 'Account mapping changed', before: { account: before.account }, after: { account: s.toObject().account } })
    await emitWorkflow({ module: 'Finance', event: 'Approve', refId: `${siteId}/account`, frId: s.frId, vars: { Site_ID: siteId, ATM_ID: s.atmId, Current_Status: 'Approved' } })
    return s.toObject()
  })
}

/**
 * Settlement status change (Master Data finance part, maker-checker): a Finance maker requests Active / Pending /
 * Stopped with a reason; another Finance user approves (applied, history kept) or rejects. Active needs an approved
 * account mapping. One open request per site.
 */
export async function requestSettlementChange(siteId: string, to: SettlementStatus, reason: string) {
  return withTransaction(async () => {
    const s = await load(siteId)
    if (!s.account) throw badRequest('No account mapping on this site', undefined, 'NO_ACCOUNT')
    if (s.settlementRequest) throw conflict(`A settlement change to ${s.settlementRequest.to} is already awaiting approval`, 'PENDING_EXISTS')
    if (s.account.settlement === to) throw conflict(`Settlement is already ${to}`, 'NO_CHANGE')
    if (to === 'Active' && s.account.approval !== 'Approved') throw conflict('Settlement can be activated only on an approved account mapping', 'ACCOUNT_NOT_APPROVED')
    const a = currentActor()
    s.settlementRequest = { to, reason, requestedBy: a.userId, requestedByName: a.name, requestedAt: new Date() }
    await s.save(sess())
    await audit({ entity: 'Site', ref: siteId, action: `Settlement change requested (${s.account.settlement} → ${to})`, detail: reason, after: { settlementRequest: s.toObject().settlementRequest } })
    await emitWorkflow({ module: 'Finance', event: 'Submit', refId: `${siteId}/settlement`, frId: s.frId, vars: { Site_ID: siteId, ATM_ID: s.atmId, Current_Status: `Settlement ${to} requested` }, nextAction: { title: `Approve settlement ${to} for ${siteId}`, dueHours: 24 } })
    return s.toObject()
  })
}

export async function decideSettlementChange(siteId: string, decision: 'Approved' | 'Rejected', remark?: string) {
  return withTransaction(async () => {
    const s = await load(siteId)
    const req = s.settlementRequest
    if (!req || !s.account) throw conflict('No settlement change is awaiting approval', 'INVALID_STATE')
    const a = currentActor()
    if (req.requestedBy === a.userId) throw forbidden('Maker-checker: you cannot approve a settlement change you requested.', 'MAKER_CHECKER')
    if (decision === 'Rejected' && !remark?.trim()) throw badRequest('A rejection remark is required', undefined, 'REASON_REQUIRED')
    const from = s.account.settlement
    if (decision === 'Approved') {
      if (req.to === 'Active' && s.account.approval !== 'Approved') throw conflict('The account mapping is no longer approved', 'ACCOUNT_NOT_APPROVED')
      s.account.settlement = req.to
    }
    const r = s.toObject().settlementRequest!
    s.settlementHistory.push({ from, to: r.to, reason: r.reason, requestedBy: r.requestedBy, requestedByName: r.requestedByName, requestedAt: r.requestedAt, decision, decidedBy: a.userId, decidedByName: a.name, decidedAt: new Date(), remark })
    s.settlementRequest = undefined
    await s.save(sess())
    await audit({ entity: 'Site', ref: siteId, action: `Settlement change ${decision.toLowerCase()}`, detail: remark ?? r.reason, before: { settlement: from }, after: { settlement: s.account.settlement } })
    await emitWorkflow({ module: 'Finance', event: decision === 'Approved' ? 'Approve' : 'Reject', refId: `${siteId}/settlement`, frId: s.frId, vars: { Site_ID: siteId, ATM_ID: s.atmId, Current_Status: `Settlement ${decision === 'Approved' ? r.to : from}` } })
    return s.toObject()
  })
}

/**
 * Payout mapping change (Master Data finance part, maker-checker): the new bank details are stored as a Pending
 * `payoutRequest`; the current (approved) mapping stays in force until a different Finance user approves it
 * (`decidePayout`). Only then does the mapping become `Mapped` and the previous one move to `payoutHistory`.
 * `approvedVia` is used by Finance registers whose record was itself approved by a checker (A/C change request,
 * payout account mapping) — the change is applied directly with that trail.
 */
export async function setPayout(siteId: string, p: Omit<PayoutMapping, 'status'>, opts: { approvedVia?: string; maker?: string } = {}) {
  return withTransaction(async () => {
    const s = await load(siteId)
    const a = currentActor()
    if (opts.approvedVia) {
      applyPayout(s, { ...p, requestedBy: opts.maker, approvedBy: a.userId, approvedVia: opts.approvedVia })
      await s.save(sess())
      await recomputeSteps(siteId)
      await audit({ entity: 'Site', ref: siteId, action: 'Payout mapping changed', detail: `Approved via ${opts.approvedVia}`, after: { payout: s.toObject().payout } })
      return s.toObject()
    }
    if (s.payoutRequest) throw conflict('A payout mapping change is already awaiting approval', 'PENDING_EXISTS')
    s.payoutRequest = { ...p, status: 'Pending', requestedBy: a.userId, requestedByName: a.name, requestedAt: new Date() }
    await s.save(sess())
    await audit({ entity: 'Site', ref: siteId, action: 'Payout mapping change requested', before: { payout: s.toObject().payout }, after: { payoutRequest: s.toObject().payoutRequest } })
    await emitWorkflow({ module: 'Finance', event: 'Submit', refId: `${siteId}/payout`, frId: s.frId, vars: { Site_ID: siteId, ATM_ID: s.atmId, Current_Status: 'Payout mapping change requested' }, nextAction: { title: `Approve payout mapping for ${siteId}`, dueHours: 24 } })
    await afterCommit(() => raiseAlert({ kind: 'Payout account change', userId: a.userId, name: a.name, detail: `Payout mapping change requested for ${siteId} (${s.atmId}) → ${p.bank} ••••${p.accountNo.slice(-4)}`, severity: 'Medium' }))
    return s.toObject()
  })
}

function applyPayout(s: SiteHydrated, p: Omit<PayoutMapping, 'status'>) {
  const before = s.toObject().payout as PayoutMapping | undefined
  if (before?.accountNo) s.payoutHistory.push({ ...before, replacedOn: new Date(), replacedBy: currentActor().name })
  s.payout = { ...p, status: 'Mapped', approvedAt: new Date() }
}

export async function decidePayout(siteId: string, decision: 'Approved' | 'Rejected', remark?: string) {
  return withTransaction(async () => {
    const s = await load(siteId)
    const req = s.toObject().payoutRequest
    if (!req) throw conflict('No payout mapping change is awaiting approval', 'INVALID_STATE')
    const a = currentActor()
    assertNotOwnRecord({ requestedBy: req.requestedBy }, 'a payout mapping change')
    if (decision === 'Rejected' && !remark?.trim()) throw badRequest('A rejection remark is required', undefined, 'REASON_REQUIRED')
    const before = s.toObject().payout
    if (decision === 'Approved') applyPayout(s, { bank: req.bank, accountNo: req.accountNo, ifsc: req.ifsc, requestedBy: req.requestedBy, approvedBy: a.userId })
    s.payoutRequest = undefined
    await s.save(sess())
    if (decision === 'Approved') await recomputeSteps(siteId)
    await audit({ entity: 'Site', ref: siteId, action: `Payout mapping change ${decision.toLowerCase()}`, detail: remark, before: { payout: before, payoutRequest: req }, after: { payout: s.toObject().payout } })
    await emitWorkflow({ module: 'Finance', event: decision === 'Approved' ? 'Approve' : 'Reject', refId: `${siteId}/payout`, frId: s.frId, vars: { Site_ID: siteId, ATM_ID: s.atmId, Current_Status: `Payout mapping ${decision.toLowerCase()}` } })
    return s.toObject()
  })
}

export async function setEngineer(siteId: string, e: Omit<EngineerAssignment, 'assignedOn' | 'assignedBy'>) {
  return withTransaction(async () => {
    const s = await load(siteId)
    const before = s.toObject()
    const actor = currentActor()
    if (s.engineer) s.engineerHistory.push({ ...(before.engineer as EngineerAssignment), removedOn: new Date(), removedBy: actor.name })
    s.engineer = { ...e, assignedOn: new Date().toISOString().slice(0, 10), assignedBy: actor.name }
    await s.save(sess())
    await recomputeSteps(siteId)
    await audit({ entity: 'Site', ref: siteId, action: 'Engineer assigned', before: { engineer: before.engineer }, after: { engineer: s.toObject().engineer } })
    return s.toObject()
  })
}

export async function setManager(siteId: string, m: Omit<ManagerAssignment, 'mappedOn'>) {
  return withTransaction(async () => {
    const s = await load(siteId)
    const before = s.toObject()
    if (s.manager) s.managerHistory.push({ ...(before.manager as ManagerAssignment), removedOn: new Date(), removedBy: currentActor().name })
    s.manager = { ...m, mappedOn: new Date().toISOString().slice(0, 10) }
    await s.save(sess())
    await audit({ entity: 'Site', ref: siteId, action: 'Manager / RM mapped', before: { manager: before.manager }, after: { manager: s.toObject().manager } })
    return s.toObject()
  })
}

export async function setTis(siteId: string, tis: TisDetails) {
  await assertLoiVerified(siteId, 'TIS work')
  return withTransaction(async () => {
    const s = await load(siteId)
    const before = s.toObject()
    // client 09.12.2026: no verify / verified by / remarks / SFR / vendor on TIS — the TIS is closed by its close date,
    // allowed only once the site model is chosen and every applicable work is Completed or N/A. Closed = the TIS step done
    // (verification is kept as the derived flag the readers already use: Verified ⇔ closed).
    if (tis.closedOn) {
      if (!tis.model) throw badRequest('Choose the site model (Back Room / Cabinet) before closing the TIS', undefined, 'TIS_MODEL_MISSING')
      const open = tisWorksOpen(tis, true)
      if (open.length) throw badRequest(`TIS works still open: ${open.join(', ')}`, { open }, 'TIS_WORKS_OPEN')
      if (tis.closedOn < tis.createdOn) throw badRequest('The close date cannot be before the TIS creation date', undefined, 'TIS_CLOSE_DATE')
      if (tis.closedOn > new Date().toISOString().slice(0, 10)) throw badRequest('The close date cannot be in the future', undefined, 'TIS_CLOSE_DATE')
    }
    const works = tis.works ? Object.fromEntries(Object.entries(tis.works).filter(([k]) => k !== 'fabrication').map(([k, w]) => [k, { status: w!.status, photoFileId: w!.photoFileId, photoName: w!.photoName }])) : undefined
    tis = { createdBy: tis.createdBy, otherName: tis.otherName, responsible: tis.responsible, createdOn: tis.createdOn, photos: tis.photos, model: tis.model, works, closedOn: tis.closedOn, verification: tis.closedOn ? 'Verified' : 'Pending' }
    // client 08.12.2026: photos are one per work row; the old counter is kept as the number of rows with a photo
    if (tis.works && Object.keys(tis.works).length) tis = { ...tis, photos: Object.values(tis.works).filter((w) => !!w?.photoFileId).length }
    s.tis = tis
    s.markModified('tis')
    await s.save(sess())
    await recomputeSteps(siteId)
    await audit({ entity: 'Site', ref: siteId, action: 'TIS details updated', before: { tis: before.tis }, after: { tis: s.toObject().tis } })
    return s.toObject()
  })
}

/** Update a completion step; each Master Data part may only touch its own department's steps. */
export async function updateStep(siteId: string, key: string, access: Part, patch: { status?: StepStatus; assignedTo?: string; remark?: string }) {
  if (!COMPLETION_STEPS.some((c) => c.key === key)) throw notFound('Step')
  if (!stepAllowed(access, key)) throw forbidden('This completion step belongs to another department', 'STEP_NOT_ALLOWED')
  return withTransaction(async () => {
    const s = await load(siteId)
    const actor = currentActor()
    const prev = s.steps[key] ?? { status: 'Not Started' as StepStatus, assignedTo: '', since: new Date() }
    const next = { ...prev, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), updatedAt: new Date(), updatedBy: actor.name }
    if (patch.status && patch.status !== prev.status) next.since = new Date()
    s.steps = { ...s.steps, [key]: next }
    if (key === 'siteSetup' && patch.status) s.installation = patch.status
    if (key === 'firstTxn' && patch.status === 'Completed') s.operational = true
    s.markModified('steps')
    await s.save(sess())
    await audit({ entity: 'Site', ref: siteId, action: `Step "${key}" updated`, before: { [key]: prev }, after: { [key]: next } })
    if (patch.status === 'Completed') {
      const step = COMPLETION_STEPS.find((c) => c.key === key)!
      await emitWorkflow({ module: 'Master Data', event: 'Close', refId: `${siteId}/${key}`, frId: s.frId, vars: { Site_ID: siteId, ATM_ID: s.atmId, Current_Status: `${step.label.split(' (')[0]} completed` } })
    }
    return s.toObject()
  })
}

/** Legal tracking per document (upload → verification → final). Final "Complete" requires verification. */
export async function updateLegal(siteId: string, doc: LegalDocKey, patch: Partial<Pick<LegalTrack, 'upload' | 'verification' | 'final' | 'fileId' | 'remark'>>) {
  return withTransaction(async () => {
    const s = await load(siteId)
    const actor = currentActor()
    const prev = s.legal[doc] ?? { upload: 'Pending', verification: 'Pending', final: 'Pending' }
    const next: LegalTrack = { ...prev, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), updatedAt: new Date(), updatedBy: actor.name }
    if (patch.fileId) {
      // the file must exist in /files; its original name is kept on the track (Legal tab "File" column)
      const file = await StoredFile.findOne({ fileId: patch.fileId }, { _id: 0, originalName: 1 }).lean()
      if (!file) throw badRequest('The uploaded file was not found. Upload it again.', undefined, 'FILE_NOT_FOUND')
      next.fileName = file.originalName
    }
    if (next.final === 'Complete' && (next.upload !== 'Uploaded' || next.verification !== 'Verified')) throw badRequest('A document can be marked complete only after it is uploaded and verified', undefined, 'LEGAL_SEQUENCE')
    if (patch.upload === 'Uploaded' && prev.upload !== 'Uploaded') next.uploadedBy = actor.userId
    if (patch.verification && patch.verification !== 'Pending') {
      if (next.uploadedBy && next.uploadedBy === actor.userId) throw forbidden('Maker-checker: the uploader cannot verify the same document', 'MAKER_CHECKER')
      next.verifiedBy = actor.userId
    }
    s.legal = { ...s.legal, [doc]: next }
    s.markModified('legal')
    const allDone = LEGAL_DOCS.every((d) => (d === doc ? next : s.legal[d])?.final === 'Complete')
    // The Legal step completes only from recomputeSteps() (five documents + Apna App + CLF, sites/flow.ts).
    if (!allDone && s.steps.legal?.status === 'Completed') {
      s.steps = { ...s.steps, legal: { ...s.steps.legal, status: 'In Progress', since: new Date(), updatedAt: new Date(), updatedBy: actor.name } }
      s.markModified('steps')
    }
    await s.save(sess())
    await recomputeSteps(siteId)
    if (doc === 'LOI') await afterLegalChange(siteId)
    await audit({ entity: 'Site', ref: siteId, action: `Legal ${doc} updated`, before: { [doc]: prev }, after: { [doc]: next } })
    if (patch.verification === 'Verified' || patch.verification === 'Rejected' || patch.verification === 'Re-upload Required')
      await emitWorkflow({ module: 'Legal', event: patch.verification === 'Verified' ? 'Approve' : 'Reject', refId: `${siteId}/${doc}`, frId: s.frId, vars: { Site_ID: siteId, ATM_ID: s.atmId, Current_Status: patch.verification } })
    else if (patch.upload === 'Uploaded')
      await emitWorkflow({ module: 'Legal', event: 'Submit', refId: `${siteId}/${doc}`, frId: s.frId, vars: { Site_ID: siteId, ATM_ID: s.atmId, Current_Status: 'Uploaded' }, nextAction: { title: `Verify ${doc} for ${siteId}`, dueHours: 48 } })
    return s.toObject()
  })
}

/** Pending activities across sites (§11.3): one row per non-complete, started step. */
export async function pendingActivities(filter: { dept?: string; frId?: string }, access: Part) {
  const sites = await Site.find(filter.frId ? { frId: filter.frId } : {}, { siteId: 1, atmId: 1, frId: 1, steps: 1 }).lean()
  const now = Date.now()
  const rows: { siteId: string; atmId: string; frId: string; dept: string; step: string; work: string; assignedTo: string; since: Date; status: string; days: number }[] = []
  for (const s of sites)
    for (const c of COMPLETION_STEPS) {
      const st = s.steps?.[c.key]
      if (!st || st.status === 'Completed' || st.status === 'Not Started') continue
      if (filter.dept && c.dept !== filter.dept) continue
      if (!stepAllowed(access, c.key)) continue
      rows.push({ siteId: s.siteId, atmId: s.atmId, frId: s.frId, dept: c.dept, step: c.key, work: c.label.split(' (')[0]!, assignedTo: st.assignedTo, since: st.since, status: st.status, days: Math.max(0, Math.round((now - new Date(st.since).getTime()) / 86400_000)) })
    }
  return rows.sort((a, b) => b.days - a.days)
}

export async function overview() {
  const [total, operational, byType, byState] = await Promise.all([
    Site.countDocuments(),
    Site.countDocuments({ operational: true }),
    Site.aggregate([{ $group: { _id: '$siteType', count: { $sum: 1 } } }]),
    Site.aggregate([{ $group: { _id: '$state', count: { $sum: 1 } } }, { $sort: { count: -1 } }]),
  ])
  const stepCounts = await Promise.all(COMPLETION_STEPS.map(async (c) => ({ key: c.key, label: c.label, dept: c.dept, completed: await Site.countDocuments({ [`steps.${c.key}.status`]: 'Completed' }) })))
  const legalComplete = await Site.countDocuments(Object.fromEntries(LEGAL_DOCS.map((d) => [`legal.${d}.final`, 'Complete'])))
  const accountMapped = await Site.countDocuments({ 'account.approval': 'Approved' })
  return { total, operational, legalComplete, accountMapped, byType: byType.map((r) => ({ siteType: r._id, count: r.count })), byState: byState.map((r) => ({ state: r._id, count: r.count })), steps: stepCounts }
}
