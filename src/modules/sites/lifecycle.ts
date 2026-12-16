/**
 * Franchise lifecycle (UAT 08.12.2026): LOI gate, site-wise lifecycle tasks, overall Site Master status, the
 * CLF → dynamic limit → cash-loading register chain, operations handover / takeover and the lifecycle dashboard rows.
 *
 * Builds on sites/flow.ts (step engine): `recomputeSteps` calls `syncLifecycle` after every source-module change, so
 * tasks close and alerts open from the same events — never from a person ticking a box.
 *
 * Decisions (user, 08.12.2026): the LOI gate is enforced (no installation / TIS before a signed + verified LOI);
 * Project Completed = installation approved + first transaction + Apna App registered (§7.6); Legal / Finance tasks
 * stay open with their own department after that.
 */
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { ApnaApp } from '../apnaapp/model.js'
import { audit } from '../audit/service.js'
import { Franchise } from '../franchises/model.js'
import { LegalDocument } from '../legal/model.js'
import { BizProject, SiteInstallation } from '../projects/model.js'
import { Task, type WfModule } from '../workflow/model.js'
import { emitWorkflow } from '../workflow/service.js'
import { HANDOVER_CHECKS, LEGAL_DOCS, Site, type HandoverCheck, type LegalDocKey, type SiteDoc } from './model.js'

type Lean<T> = T & { _id?: unknown }
type InstallLite = { installId: string; status: string; locked?: boolean; approval?: string; activation?: { techLive?: string; cashLive?: string; crmReview?: string }; photos?: { stage: string; review: string }[]; targetDate?: string; executive?: string; crmExecutive?: string }

// ══════════════════════════════ LOI gate (§2, Part 6) ══════════════════════════════

export const loiVerified = (s?: Pick<SiteDoc, 'legal'> | null) => s?.legal?.LOI?.final === 'Complete'

/** Project / installation / TIS work is locked until the signed LOI is uploaded and verified in Legal. */
export async function assertLoiVerified(siteId: string, what = 'Project work') {
  const s = await Site.findOne({ siteId }, { legal: 1 }, sess()).lean()
  if (!s) throw notFound('Site')
  if (!loiVerified(s)) throw conflict(`${what} for site ${siteId} is locked until the signed LOI is uploaded and verified in Legal (UAT 08.12 LOI gate).`, 'LOI_NOT_VERIFIED', { siteId })
}

/** Legal hook: once the LOI is final Complete, open the installation a start request left pending (Project Initiation). */
export async function afterLegalChange(siteId: string) {
  const s = await Site.findOne({ siteId }, { legal: 1 }, sess()).lean()
  if (!loiVerified(s)) return null
  return (await import('../onboarding/service.js')).openPendingInstallation(siteId)
}

export const LOI_STAGES = ['LOI Pending', 'LOI Generated', 'Sent for Signature', 'Signature Pending', 'Signed LOI Received', 'LOI Uploaded', 'LOI Verified'] as const
export type LoiStage = (typeof LOI_STAGES)[number]

/** The LOI's place in LOI Pending → Generated → Sent for Signature → Signature Pending → Signed Received → Uploaded → Verified. */
export function loiStageOf(site: Pick<SiteDoc, 'legal'>, doc?: { status: string; versions?: unknown[]; uploads?: unknown[]; couriers?: { direction: string; status: string }[]; esign?: { status?: string; signedAt?: Date }; dueDate?: string } | null): LoiStage {
  const t = site.legal?.LOI
  if (t?.final === 'Complete' || doc?.status === 'Approved') return 'LOI Verified'
  if (doc?.status === 'Under Review' || t?.upload === 'Uploaded') return 'LOI Uploaded'
  if (!doc) return 'LOI Pending'
  if (doc.esign?.signedAt || doc.couriers?.some((c) => c.direction === 'From Franchise' && c.status === 'Delivered')) return 'Signed LOI Received'
  if (doc.status === 'Resubmission Required') return 'Signature Pending'
  const sent = !!doc.esign || !!doc.couriers?.some((c) => c.direction === 'To Franchise')
  if (sent) return doc.dueDate && doc.dueDate < new Date().toISOString().slice(0, 10) ? 'Signature Pending' : 'Sent for Signature'
  return 'LOI Generated'
}

// ══════════════════════════════ site-wise lifecycle tasks (§4, §8, Part 4) ══════════════════════════════

type TaskDef = { key: string; title: string; module: WfModule; dept: string; dueHours: number; priority: 'High' | 'Medium' | 'Low' }
/** Opened for every site as soon as it exists (onboarding), executed in parallel with the project. */
export const SITE_TASKS: TaskDef[] = [
  { key: 'loi', title: 'LOI signing', module: 'Legal', dept: 'Legal', dueHours: 72, priority: 'High' },
  { key: 'agreement', title: 'Agreement completion', module: 'Legal', dept: 'Legal', dueHours: 168, priority: 'Medium' },
  { key: 'affidavit', title: 'Affidavit completion', module: 'Legal', dept: 'Legal', dueHours: 168, priority: 'Medium' },
  { key: 'settlement', title: 'Settlement account mapping', module: 'Finance', dept: 'Finance', dueHours: 168, priority: 'Medium' },
  { key: 'payout', title: 'Payout account mapping', module: 'Finance', dept: 'Finance', dueHours: 168, priority: 'Medium' },
  { key: 'siteDocs', title: 'Site documentation verification (KYC, PVC)', module: 'Onboarding', dept: 'Onboarding', dueHours: 168, priority: 'Medium' },
  { key: 'clf', title: 'CLF account / fund setup', module: 'Finance', dept: 'Finance', dueHours: 336, priority: 'Medium' },
  { key: 'cashRegister', title: 'Cash loading register mapping', module: 'Operations', dept: 'Operations', dueHours: 336, priority: 'Medium' },
]
/** Opened by an event, not at onboarding. */
export const EVENT_TASKS: TaskDef[] = [
  { key: 'apnaApp', title: 'Apna App registration', module: 'Franchise', dept: 'CRM', dueHours: 48, priority: 'High' },
  { key: 'handover', title: 'Operations handover — take over the site', module: 'Operations', dept: 'Operations', dueHours: 48, priority: 'High' },
]
const ALL_TASKS = [...SITE_TASKS, ...EVENT_TASKS]
export const taskRef = (siteId: string, key: string) => `${siteId}/lifecycle/${key}`

async function openTask(site: Pick<SiteDoc, 'siteId' | 'atmId' | 'frId'>, def: TaskDef, ownerId?: string, extra?: string) {
  const refId = taskRef(site.siteId, def.key)
  // never a duplicate: one task per site + key, whatever its state (a completed one is not reopened here)
  if (await Task.exists({ refId }).session(sess().session ?? null)) return false
  await emitWorkflow({ module: def.module, event: 'Assign', refId, frId: site.frId, vars: { Site_ID: site.siteId, ATM_ID: site.atmId, Current_Status: `${def.title} pending${extra ? ` — ${extra}` : ''}` }, nextAction: { title: `${def.title} · ${site.siteId}`, dueHours: def.dueHours, priority: def.priority, ...(ownerId ? { ownerId } : {}) } })
  return true
}

async function closeTask(siteId: string, key: string, why: string) {
  const refId = taskRef(siteId, key)
  const open = await Task.find({ refId, status: { $in: ['Pending', 'In Progress', 'Overdue'] } }, null, sess())
  const a = currentActor()
  for (const t of open) {
    t.status = 'Completed'
    t.completedAt = new Date()
    t.history.push({ at: new Date(), by: a.name || 'System', text: `Completed automatically: ${why}` })
    await t.save(sess())
  }
  return open.length
}

/** Open the onboarding task set for a site (idempotent; works for any number of sites). */
export async function openSiteTasks(siteId: string) {
  const s = await Site.findOne({ siteId }, { siteId: 1, atmId: 1, frId: 1 }, sess()).lean()
  if (!s) return 0
  let n = 0
  for (const d of SITE_TASKS) if (await openTask(s, d)) n++
  return n
}

// ══════════════════════════════ CLF chain (§12) ══════════════════════════════

export const CLF_CHAIN = ['CLF Pending', 'CLF Request Submitted', 'CLF Under Process', 'CLF Approved', 'CLF Transferred', 'Dynamic Limit Mapped', 'Cash Loading Register Mapped'] as const
export type ClfStage = (typeof CLF_CHAIN)[number]
/** Dynamic limit is system generated from the approved CLF (finance/clfLimit.ts), so it is mapped once a CLF is transferred. */
export function clfStageOf(site: Pick<SiteDoc, 'cashRegister'>, clfs: { status: string; data: Record<string, unknown> }[]): ClfStage {
  const approved = clfs.filter((r) => r.status === 'Approved')
  const transferred = approved.some((r) => !!(r.data.utr || r.data.paymentDate))
  if (transferred && site.cashRegister?.mappedAt) return 'Cash Loading Register Mapped'
  if (transferred) return 'Dynamic Limit Mapped'
  if (approved.length) return 'CLF Approved'
  if (clfs.some((r) => r.status === 'Verified')) return 'CLF Under Process'
  if (clfs.some((r) => r.status === 'Submitted' || r.status === 'Draft')) return 'CLF Request Submitted'
  return 'CLF Pending'
}

// ══════════════════════════════ first transaction, Apna App, completion (§7.5, §7.6) ══════════════════════════════

/** First transaction slip (receipt or EJ log photo) uploaded and accepted, or the activation verified by the CRM. */
export const firstTxnSlipVerified = (i?: InstallLite | null) => !!i && (i.activation?.crmReview === 'Verified' || !!i.photos?.some((p) => p.stage === 'activation' && p.review === 'Accepted'))
export const firstTxnRecorded = (i?: InstallLite | null) => !!i && i.activation?.cashLive === 'Live' && firstTxnSlipVerified(i)
/** UAT §7.6: Project Completed = installation approved + first transaction + Apna App registered. */
export const projectCompleted = (i: InstallLite | null | undefined, apnaRegistered: boolean) => !!i && i.status === 'Approved' && !!i.locked && firstTxnRecorded(i) && apnaRegistered

// ══════════════════════════════ overall Site Master status (§6.1) ══════════════════════════════

export const SITE_LIFECYCLE = ['Mapping Pending', 'Mapping Done', 'In-Pipeline', 'Incomplete', 'Completed', 'Handed over to Operations', 'Under Closure', 'Closed'] as const
export type SiteLifecycle = (typeof SITE_LIFECYCLE)[number]
export function siteLifecycleOf(s: Pick<SiteDoc, 'steps' | 'handover' | 'legal'> & { closure?: SiteDoc['closure'] }, install: InstallLite | null | undefined, apnaRegistered: boolean, now = Date.now()): SiteLifecycle {
  // Site Closure & FNF: the closure overrides the build lifecycle (Closed only after the closure's Final Approval)
  if (s.closure?.status) return s.closure.status
  if (s.handover?.status === 'Completed') return 'Handed over to Operations'
  if (s.steps?.final?.status === 'Completed' || projectCompleted(install, apnaRegistered)) return 'Completed'
  if (s.steps?.projectMapping?.status !== 'Completed') return 'Mapping Pending'
  if (!install) return 'Mapping Done'
  const blocked = Object.values(s.steps ?? {}).some((x) => x.status === 'On Hold') || ['Rejected by Admin', 'Correction Requested'].includes(install.status)
  const late = !!install.targetDate && new Date(install.targetDate).getTime() < now && install.status !== 'Approved'
  return blocked || late ? 'Incomplete' : 'In-Pipeline'
}

// ══════════════════════════════ sync (called from recomputeSteps) ══════════════════════════════

export type LifecycleFacts = {
  site: Lean<SiteDoc>
  install: InstallLite | null
  apnaRegistered: boolean
  kycDone: boolean
  pvcDone: boolean
  clfs: { status: string; data: Record<string, unknown> }[]
}

/** Close the tasks whose work is done, open the event tasks whose trigger fired, raise the handover alert. */
export async function syncLifecycle(f: LifecycleFacts) {
  const s = f.site
  const done: Record<string, [boolean, string]> = {
    loi: [loiVerified(s), 'LOI verified in Legal'],
    agreement: [s.legal?.Agreement?.final === 'Complete', 'Agreement complete in Legal'],
    affidavit: [s.legal?.Affidavit?.final === 'Complete', 'Affidavit complete in Legal'],
    settlement: [s.account?.approval === 'Approved', 'settlement (WLA) account approved'],
    payout: [s.payout?.status === 'Mapped', 'payout account mapped'],
    siteDocs: [(s.legal?.KYC?.final === 'Complete' || f.kycDone) && (s.legal?.PVC?.final === 'Complete' || f.pvcDone), 'KYC and PVC verified'],
    clf: [f.clfs.some((r) => r.status === 'Approved'), 'CLF approved'],
    cashRegister: [!!s.cashRegister?.mappedAt, 'site mapped in the cash loading register'],
    apnaApp: [f.apnaRegistered, 'Apna App registered'],
    handover: [s.handover?.status === 'Completed', 'takeover confirmed by Operations'],
  }
  const events: string[] = []
  for (const d of ALL_TASKS) if (done[d.key]![0] && (await closeTask(s.siteId, d.key, done[d.key]![1]))) events.push(`task ${d.key} closed`)
  // Master Data account approval was removed (client 09.12.2026): any old "Approve account mapping" task closes.
  if (s.account?.approval === 'Approved') {
    const stale = await Task.find({ title: `Approve account mapping for ${s.siteId}`, status: { $in: ['Pending', 'In Progress', 'Overdue'] } }, null, sess())
    for (const t of stale) {
      t.status = 'Completed'
      t.completedAt = new Date()
      t.history.push({ at: new Date(), by: currentActor().name || 'System', text: 'Closed automatically: the separate account-mapping approval was removed' })
      await t.save(sess())
      events.push('account approval task closed')
    }
  }
  // The Master Data "Complete project mapping for <site>" next-action task (sites/service createSite) closes with the step.
  if (s.steps?.projectMapping?.status === 'Completed') {
    const open = await Task.find({ refId: s.siteId, title: `Complete project mapping for ${s.siteId}`, status: { $in: ['Pending', 'In Progress', 'Overdue'] } }, null, sess())
    for (const t of open) {
      t.status = 'Completed'
      t.completedAt = new Date()
      t.history.push({ at: new Date(), by: currentActor().name || 'System', text: 'Completed automatically: project mapping completed' })
      await t.save(sess())
      events.push('task projectMapping closed')
    }
  }

  // §7.5 / Part 4: first-transaction slip verified → Apna App registration task for the CRM Executive
  if (firstTxnSlipVerified(f.install) && !f.apnaRegistered) {
    const crm = f.install?.crmExecutive
    if (await openTask(s, EVENT_TASKS[0]!, undefined, crm ? `CRM ${crm}` : undefined)) events.push('Apna App registration task opened')
  }
  // §15: first transaction recorded → operations handover alert + task
  if (firstTxnRecorded(f.install) && !s.handover) {
    await Site.updateOne({ siteId: s.siteId }, { $set: { handover: { status: 'Pending', alertAt: new Date() } } }, sess())
    await openTask(s, EVENT_TASKS[1]!, undefined, 'A new ATM site has started its first transaction and is ready for operations handover')
    await audit({ entity: 'Site', ref: s.siteId, action: 'Operations handover alert', detail: 'First transaction recorded — handover pending, Operations Executive action required' })
    events.push('operations handover alert')
  }
  return events
}

// ══════════════════════════════ cash register mapping, handover, takeover ══════════════════════════════

const recompute = async (siteId: string) => (await import('./flow.js')).recomputeSteps(siteId)

/** §12: Operations maps the site in the cash loading register (after the CLF is transferred). */
export async function mapCashRegister(siteId: string, remark?: string) {
  return withTransaction(async () => {
    const s = await Site.findOne({ siteId }, null, sess())
    if (!s) throw notFound('Site')
    const clfs = await clfRecords(siteId)
    const stage = clfStageOf(s, clfs)
    if (!['Dynamic Limit Mapped', 'Cash Loading Register Mapped'].includes(stage)) throw conflict(`The first CLF of ${siteId} is not transferred yet (${stage}); the cash loading register is mapped after CLF and dynamic limit`, 'CLF_NOT_TRANSFERRED')
    if (s.cashRegister?.mappedAt) throw conflict('Already mapped in the cash loading register', 'ALREADY_MAPPED')
    const a = currentActor()
    s.cashRegister = { mappedAt: new Date(), mappedBy: a.name, remark }
    await s.save(sess())
    await audit({ entity: 'Site', ref: siteId, action: 'Mapped in cash loading register', detail: remark })
    await emitWorkflow({ module: 'Operations', event: 'Close', refId: `${siteId}/cash-register`, frId: s.frId, vars: { Site_ID: siteId, ATM_ID: s.atmId, Current_Status: 'Cash loading register mapped — site ready for daily cash loading' } })
    await recompute(siteId)
    return Site.findOne({ siteId }, null, sess()).lean()
  })
}

/** §15: the Operations head assigns the Operations Executive who takes the site over. */
export async function assignHandover(siteId: string, executive: { employeeId?: string; name: string }) {
  return withTransaction(async () => {
    const s = await Site.findOne({ siteId }, null, sess())
    if (!s) throw notFound('Site')
    if (!s.handover || s.handover.status !== 'Pending') throw conflict('No operations handover is pending for this site (it opens when the first transaction is recorded)', 'NO_HANDOVER')
    const a = currentActor()
    s.handover = { ...s.toObject().handover!, operationsExecutive: executive.name, operationsExecutiveId: executive.employeeId, assignedAt: new Date(), assignedBy: a.name }
    s.markModified('handover')
    await s.save(sess())
    // the open handover task moves to the executive
    if (executive.employeeId) await Task.updateMany({ refId: taskRef(siteId, 'handover'), status: { $in: ['Pending', 'In Progress', 'Overdue'] } }, { $set: { assignedTo: executive.employeeId }, $push: { history: { at: new Date(), by: a.name, text: `Assigned to ${executive.name}` } } }, sess())
    await audit({ entity: 'Site', ref: siteId, action: 'Operations executive assigned for handover', detail: executive.name })
    return s.toObject()
  })
}

/** §16: takeover — every check confirmed → handover completed, project Closed, project tasks closed. */
export async function confirmTakeover(siteId: string, checklist: Partial<Record<HandoverCheck, boolean>>, remark?: string) {
  return withTransaction(async () => {
    const s = await Site.findOne({ siteId }, null, sess())
    if (!s) throw notFound('Site')
    if (!s.handover || s.handover.status !== 'Pending') throw conflict('No operations handover is pending for this site', 'NO_HANDOVER')
    const missing = HANDOVER_CHECKS.filter((k) => !checklist[k])
    if (missing.length) throw badRequest(`Confirm every takeover check: ${missing.join(', ')}`, { missing }, 'TAKEOVER_CHECKS')
    const a = currentActor()
    s.handover = { ...s.toObject().handover!, status: 'Completed', checklist, remark, takenOverAt: new Date(), takenOverBy: a.name, operationsExecutive: s.handover.operationsExecutive ?? a.name }
    s.markModified('handover')
    await s.save(sess())
    // Project Closed: the project team's work ends here; Operations owns the site from now on
    const p = await BizProject.findOne({ siteId }, null, sess())
    if (p && p.closure?.status !== 'Closed') {
      p.closure = { status: 'Closed', reason: 'Operations takeover confirmed', at: new Date(), by: a.name } as typeof p.closure
      p.markModified('closure')
      await p.save(sess())
    }
    const projectTasks = await Task.find({ siteId, module: { $in: ['Projects', 'Site Installation'] }, status: { $in: ['Pending', 'In Progress', 'Overdue'] } }, null, sess())
    for (const t of projectTasks) {
      t.status = 'Completed'
      t.completedAt = new Date()
      t.history.push({ at: new Date(), by: a.name, text: 'Closed: site handed over to Operations' })
      await t.save(sess())
    }
    await audit({ entity: 'Site', ref: siteId, action: 'Operations takeover confirmed', detail: remark, after: { handover: s.toObject().handover } })
    await emitWorkflow({ module: 'Projects', event: 'Close', refId: `${siteId}/project-closure`, frId: s.frId, vars: { Site_ID: siteId, ATM_ID: s.atmId, Current_Status: 'Project closed — site handed over to Operations' } })
    await recompute(siteId)
    return Site.findOne({ siteId }, null, sess()).lean()
  })
}

// ══════════════════════════════ lifecycle dashboard (Part 5) ══════════════════════════════

async function clfRecords(siteId: string | string[]) {
  const { financeModel } = await import('../finance/engine.js')
  return financeModel<Record<string, unknown>>('clf').find({ siteId: Array.isArray(siteId) ? { $in: siteId } : siteId, status: { $ne: 'Rejected' } }, { siteId: 1, status: 1, data: 1 }, sess()).lean<{ siteId: string; status: string; data: Record<string, unknown> }[]>()
}

type Cell = 'Done' | 'In Progress' | 'Pending' | 'Locked'
const docCell = (t?: { upload?: string; verification?: string; final?: string }): Cell => (t?.final === 'Complete' ? 'Done' : t?.upload === 'Uploaded' || (t?.verification && t.verification !== 'Pending') ? 'In Progress' : 'Pending')
export type LifecycleRow = {
  siteId: string; atmId: string; frId: string; franchiseName: string; state?: string; executive?: string
  status: SiteLifecycle; loiStage: LoiStage; clfStage: ClfStage
  loi: Cell; project: Cell; legal: Cell; settlement: Cell; payout: Cell; clf: Cell; firstTxn: Cell; handover: Cell
  operationsExecutive?: string; handoverAt?: string
  tasks: { open: number; overdue: number; byDept: Record<string, number> }
  /** Master Data view-only grid (09.12): one status per legal document, SD, Apna App and the installation record. */
  docs: Record<LegalDocKey, Cell>
  sd: Cell; apna: Cell; techLive: Cell; cashLive: Cell
  installStatus?: string; installId?: string
  /** Status of each completion step on the site record (onboarding, projectMapping, tis, …). */
  steps: Record<string, string>
}

export async function lifecycleRows(filter: { frId?: string; siteId?: string; q?: string; dept?: string; executive?: string; view?: string } = {}) {
  const q: Record<string, unknown> = {}
  if (filter.frId) q.frId = filter.frId
  if (filter.siteId) q.siteId = filter.siteId
  if (filter.q) q.$or = [{ siteId: new RegExp(filter.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }, { atmId: new RegExp(filter.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }]
  const sites = await Site.find(q).lean()
  const ids = sites.map((s) => s.siteId)
  const [installs, apnas, docs, clfs, frs, tasks] = await Promise.all([
    SiteInstallation.find({ siteId: { $in: ids } }, { siteId: 1, installId: 1, status: 1, approval: 1, locked: 1, activation: 1, 'photos.stage': 1, 'photos.review': 1, targetDate: 1, executive: 1, crmExecutive: 1, startedAt: 1 }).sort({ startedAt: -1 }).lean(),
    ApnaApp.find({ atmId: { $in: sites.map((s) => s.atmId) } }, { atmId: 1, sharedStatus: 1 }).lean(),
    LegalDocument.find({ siteId: { $in: ids }, kind: 'LOI' }, { siteId: 1, status: 1, versions: 1, uploads: 1, couriers: 1, esign: 1, dueDate: 1 }).lean(),
    clfRecords(ids),
    Franchise.find({ frId: { $in: [...new Set(sites.map((s) => s.frId))] } }, { frId: 1, name: 1 }).lean(),
    Task.find({ siteId: { $in: ids }, status: { $in: ['Pending', 'In Progress', 'Overdue'] } }, { siteId: 1, module: 1, status: 1, dueAt: 1 }).lean(),
  ])
  const inst = new Map<string, InstallLite>()
  for (const i of installs) if (!inst.has(i.siteId)) inst.set(i.siteId, i as unknown as InstallLite)
  const now = Date.now()
  const rows: LifecycleRow[] = sites.map((s) => {
    const i = inst.get(s.siteId) ?? null
    const apna = apnas.find((x) => x.atmId === s.atmId)
    const apnaRegistered = !!apna
    const myClf = clfs.filter((c) => c.siteId === s.siteId)
    const clfStage = clfStageOf(s, myClf)
    const myTasks = tasks.filter((t) => t.siteId === s.siteId)
    const byDept: Record<string, number> = {}
    for (const t of myTasks) byDept[t.module] = (byDept[t.module] ?? 0) + 1
    const loi = loiVerified(s)
    const legalAll = ['LOI', 'Affidavit', 'Agreement'].every((d) => s.legal?.[d as 'LOI']?.final === 'Complete')
    return {
      siteId: s.siteId, atmId: s.atmId, frId: s.frId, franchiseName: frs.find((f) => f.frId === s.frId)?.name ?? s.frId, state: s.state, executive: i?.executive,
      status: siteLifecycleOf(s, i, apnaRegistered, now),
      loiStage: loiStageOf(s, docs.find((d) => d.siteId === s.siteId)),
      clfStage,
      loi: loi ? 'Done' : s.legal?.LOI?.upload === 'Uploaded' ? 'In Progress' : 'Pending',
      project: !loi && !i ? 'Locked' : projectCompleted(i, apnaRegistered) || s.steps?.final?.status === 'Completed' ? 'Done' : i ? 'In Progress' : 'Pending',
      legal: legalAll ? 'Done' : ['LOI', 'Affidavit', 'Agreement'].some((d) => s.legal?.[d as 'LOI']?.upload === 'Uploaded') ? 'In Progress' : 'Pending',
      settlement: s.account?.approval === 'Approved' ? 'Done' : s.account ? 'In Progress' : 'Pending',
      payout: s.payout?.status === 'Mapped' ? 'Done' : s.payoutRequest ? 'In Progress' : 'Pending',
      clf: clfStage === 'Cash Loading Register Mapped' ? 'Done' : clfStage === 'CLF Pending' ? 'Pending' : 'In Progress',
      firstTxn: firstTxnRecorded(i) ? 'Done' : i?.activation?.cashLive === 'Live' ? 'In Progress' : 'Pending',
      handover: s.handover?.status === 'Completed' ? 'Done' : s.handover ? 'In Progress' : 'Pending',
      operationsExecutive: s.handover?.operationsExecutive, handoverAt: s.handover?.takenOverAt ? new Date(s.handover.takenOverAt).toISOString() : undefined,
      tasks: { open: myTasks.length, overdue: myTasks.filter((t) => t.status === 'Overdue' || (t.dueAt && new Date(t.dueAt).getTime() < now)).length, byDept },
      docs: Object.fromEntries(LEGAL_DOCS.map((d) => [d, docCell(s.legal?.[d])])) as Record<LegalDocKey, Cell>,
      sd: s.steps?.sdMapping?.status === 'Completed' ? 'Done' : s.steps?.sdMapping?.status === 'In Progress' ? 'In Progress' : 'Pending',
      apna: apnaRegistered ? 'Done' : 'Pending',
      // an open installation is not "in progress" for go-live: Tech / Cash live stay Pending until marked Live (same as the site page)
      techLive: i?.activation?.techLive === 'Live' ? 'Done' : 'Pending',
      cashLive: i?.activation?.cashLive === 'Live' ? 'Done' : 'Pending',
      installStatus: i ? (i.locked || i.approval === 'Approved' ? 'Approved' : i.status) : undefined,
      installId: i?.installId,
      steps: Object.fromEntries(Object.entries(s.steps ?? {}).map(([k, v]) => [k, (v as { status?: string })?.status ?? 'Not Started'])),
    }
  })
  const deptModules: Record<string, string[]> = { Legal: ['Legal'], Finance: ['Finance'], Onboarding: ['Onboarding'], Operations: ['Operations'], Project: ['Projects', 'Site Installation', 'Franchise'] }
  return rows.filter((r) => {
    if (filter.executive && r.executive !== filter.executive && r.operationsExecutive !== filter.executive) return false
    if (filter.dept && !(deptModules[filter.dept] ?? [filter.dept]).some((m) => (r.tasks.byDept[m] ?? 0) > 0)) return false
    switch (filter.view) {
      case 'pending': return r.tasks.open > 0
      case 'overdue': return r.tasks.overdue > 0
      case 'completed': return r.status === 'Completed' || r.status === 'Handed over to Operations'
      case 'inProgress': return r.status === 'In-Pipeline' || r.status === 'Incomplete' || r.status === 'Mapping Done'
      case 'handoverPending': return r.handover === 'In Progress'
      default: return true
    }
  })
}

/** §6.1 Site Master list: overall status only, for a page of sites (batched). */
export async function lifecycleStatusOf(sites: Pick<SiteDoc, 'siteId' | 'atmId' | 'steps' | 'handover' | 'legal'>[]) {
  const ids = sites.map((s) => s.siteId)
  const [installs, apnas] = await Promise.all([
    SiteInstallation.find({ siteId: { $in: ids } }, { siteId: 1, installId: 1, status: 1, locked: 1, activation: 1, 'photos.stage': 1, 'photos.review': 1, targetDate: 1, startedAt: 1 }).sort({ startedAt: -1 }).lean(),
    ApnaApp.find({ atmId: { $in: sites.map((s) => s.atmId).filter(Boolean) } }, { atmId: 1, sharedStatus: 1 }).lean(),
  ])
  const inst = new Map<string, InstallLite>()
  for (const i of installs) if (!inst.has(i.siteId)) inst.set(i.siteId, i as unknown as InstallLite)
  const apna = new Set(apnas.map((a) => a.atmId))
  return new Map(sites.map((s) => [s.siteId, siteLifecycleOf(s, inst.get(s.siteId), !!s.atmId && apna.has(s.atmId))]))
}
