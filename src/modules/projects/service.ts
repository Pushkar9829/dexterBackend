import type { Role } from '../../config/constants.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { DAY } from '../../lib/misc.js'
import { assertMaster } from '../../lib/masters.js'
import { audit } from '../audit/service.js'
import { Employee, type EmployeeDoc } from '../employees/model.js'
import { Franchise } from '../franchises/model.js'
import type { ProjectFunctionalRole } from '../rbac/defaults.js'
import { COMPLETION_STEPS, Site, type SiteDoc, type StepState } from '../sites/model.js'
import { User } from '../users/model.js'
import { Task } from '../workflow/model.js'
import { activeEmployee, assertNotOwnRecord, emitWorkflow, getConfig } from '../workflow/service.js'
import { bizId, isoDay, notifyRecipients, resolveSite } from './common.js'
import {
  BizProject, DEFAULT_CHECKLISTS, DOC_FIELDS, DONE_STATUSES, NA_STATUSES, ENGINEER_FIELDS, InstallChecklistConfig, ProjectEvent, SiteInstallation, STAGES,
  type ActorRole, type ChecklistEntry, type ChecklistItem, type EntryStage, type InstallDoc, type InstallEngineers, type InstallPhoto, type Lifecycle, type PhotoStage, type ProjectDoc, type StageKey,
} from './model.js'
import { checkPhoto, photoFacts, photoSummary } from './photoChecks.js'
import { recomputeSteps } from '../sites/flow.js'
import { loiVerified } from '../sites/lifecycle.js'
import { ApnaApp } from '../apnaapp/model.js'
import { OnboardingApplication } from '../onboarding/model.js'
import { LegalDocument } from '../legal/model.js'
import { inScope, scopeOfActor } from './roles.js'
import { completionStepsFor, getProjectSettings, mandatoryStagesFor, type InstallStageKey, type ProjectSettings } from './settings.js'

export const CRM_ROLES: Role[] = ['Super Admin', 'Admin', 'Project Head', 'Project Team', 'Operations Team']
export const ADMIN_ROLES: Role[] = ['Super Admin', 'Admin']

// ══════════════════════════════ Projects ══════════════════════════════

async function projectEvent(siteId: string, ref: string, action: string, detail?: string) {
  const a = currentActor()
  await ProjectEvent.create([{ eventId: await bizId('PRJEV', 'PEV', 6), siteId, ref, at: new Date(), by: a.name, byUserId: a.userId, action, detail }], sess())
}

export function defaultProject(s: Pick<SiteDoc, 'siteId' | 'projectId' | 'location' | 'updatedAt'>): Omit<ProjectDoc, 'createdAt' | 'updatedAt'> {
  return { projectId: s.projectId, siteId: s.siteId, loiNumber: '', siteName: s.location, siteCategory: '', siteOwner: '', executive: 'Unassigned', createdBy: 'Master Data', targetDate: isoDay(new Date(s.updatedAt ?? Date.now()).getTime() + 180 * DAY), ownership: [], updatedBy: 'Master Data' }
}

async function ensureProject(siteId: string) {
  const existing = await BizProject.findOne({ siteId }, null, sess())
  if (existing) return existing
  const site = await resolveSite(siteId)
  const [p] = await BizProject.create([defaultProject(site)], sess())
  return p!
}

// ── Executives are employees (§4.4 ownership, §5.2 assignment) ──
/**
 * Resolve an executive reference (employee id, or the exact name of an active employee for older clients) to the
 * active employee (following replacement on exit). When `role` is given the employee must hold that functional role.
 */
export async function resolveExecutive(ref: string, role?: ProjectFunctionalRole): Promise<Pick<EmployeeDoc, 'employeeId' | 'name' | 'email' | 'mobile' | 'userId'>> {
  const key = String(ref ?? '').trim()
  if (!key) throw badRequest('Select an employee', undefined, 'EXECUTIVE_REQUIRED')
  let e = await activeEmployee(key)
  if (!e) {
    const rx = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
    const byName = await Employee.find({ name: rx, status: 'Active' }, null, sess()).lean()
    if (byName.length === 1) e = byName[0]
  }
  if (!e) throw badRequest(`${role ?? 'Executive'} "${key}" is not an active employee`, { ref: key }, 'EXECUTIVE_NOT_FOUND')
  if (role) {
    const roles = (await getProjectSettings()).functionalRoles[e.employeeId] ?? []
    if (!roles.includes(role)) throw badRequest(`${e.name} (${e.employeeId}) does not have the ${role} role`, { employeeId: e.employeeId, role }, 'FUNCTIONAL_ROLE_MISSING')
  }
  return { employeeId: e.employeeId, name: e.name, email: e.email, mobile: e.mobile, userId: e.userId }
}

/** Site lookup for a new installation: Site Master basics, LOI, backend franchise contact and the running record (if any). */
export async function siteInfo(ref: string) {
  const site = await resolveSite(ref)
  const [p, running, frc] = await Promise.all([
    BizProject.findOne({ siteId: site.siteId }, { loiNumber: 1, siteName: 1, executive: 1, executiveId: 1 }).lean(),
    SiteInstallation.findOne({ siteId: site.siteId, status: { $ne: 'Approved' } }, { installId: 1, status: 1, executive: 1, crmExecutive: 1 }).lean(),
    franchiseContacts([site.frId]),
  ])
  return {
    siteId: site.siteId, atmId: site.atmId, frId: site.frId, model: site.siteType, location: site.location, city: (site as SiteDoc & { city?: string }).city ?? '', district: site.district, state: site.state, pin: site.pin, address: site.address,
    loiNumber: p?.loiNumber ?? '', siteName: p?.siteName ?? site.location, executive: p?.executive ?? '', executiveId: p?.executiveId ?? '',
    franchise: frc.get(site.frId) ?? null, running: running ?? null,
  }
}

/** Employees holding a functional role (dropdowns). */
export async function executivesFor(role?: ProjectFunctionalRole) {
  const s = await getProjectSettings()
  const ids = Object.entries(s.functionalRoles).filter(([, rs]) => !role || rs.includes(role)).map(([id]) => id)
  const emps = await Employee.find({ employeeId: { $in: ids }, status: 'Active' }, { _id: 0, employeeId: 1, name: 1, designation: 1, department: 1, email: 1, mobile: 1 }).sort('name').lean()
  return emps.map((e) => ({ ...e, roles: s.functionalRoles[e.employeeId] ?? [] }))
}

const NON_AGREEMENT_LEGAL = ['LOI', 'Affidavit', 'KYC', 'PVC'] as const
/** Completion against the configured mandatory dependencies (default: the 11 Site Master steps). */
export const completionOf = (s: Pick<SiteDoc, 'steps'>, keys: string[] = COMPLETION_STEPS.map((c) => c.key)) => {
  const done = keys.filter((k) => s.steps?.[k]?.status === 'Completed').length
  return { done, total: keys.length, pct: keys.length ? Math.round((done / keys.length) * 100) : 100, complete: done === keys.length }
}

export function pendingOf(site: SiteDoc, install?: InstallDoc, cfg?: Pick<typeof DEFAULT_CHECKLISTS, 'readiness' | 'equipment'>) {
  const out: string[] = []
  if (NON_AGREEMENT_LEGAL.some((d) => site.legal?.[d]?.final !== 'Complete')) out.push('Legal – Incomplete')
  if (site.legal?.Agreement?.final !== 'Complete') out.push('Agreement – Incomplete')
  const instPending = install ? install.status !== 'Approved' : site.steps?.siteSetup?.status !== 'Completed' || site.steps?.assetsDelivery?.status !== 'Completed'
  if (instPending) out.push('Site Installation – Incomplete')
  const docC = install && cfg ? stageCounts(withLiveEntries(install, site), 'documentation', cfg) : undefined
  if (site.steps?.tis?.status !== 'Completed' || site.steps?.final?.status !== 'Completed' || (install && install.status !== 'Approved' && docC && docC.done < docC.total)) out.push('Documentation – Incomplete')
  if (site.steps?.accountMapping?.status !== 'Completed' || site.steps?.sdMapping?.status !== 'Completed' || site.account?.approval !== 'Approved') out.push('Account Setup – Incomplete')
  return out
}

/** Past the target date and not finished (shown separately from the lifecycle). */
export const isOverdue = (p: Pick<ProjectDoc, 'targetDate'>, now = Date.now()) => !!p.targetDate && new Date(p.targetDate).getTime() < now
/** Something is blocked: step on hold, legal rejected, installation rejected / returned. */
export const isBlocked = (site: SiteDoc, install?: InstallDoc) =>
  Object.values(site.steps ?? {}).some((s) => s.status === 'On Hold') ||
  Object.values(site.legal ?? {}).some((l) => l.verification === 'Rejected' || l.verification === 'Re-upload Required') ||
  install?.status === 'Rejected by Admin' ||
  install?.status === 'Correction Requested'

/**
 * Lifecycle (§4.5): Pipeline = execution not started; Incomplete = started and one or more mandatory activities or
 * module approvals pending; Active = started, nothing mandatory pending yet not every completion dependency done;
 * Completed = all configured mandatory dependencies done (+ approved installation). Overdue is a separate flag.
 */
export function lifecycleOf(p: Pick<ProjectDoc, 'closure' | 'startDate' | 'targetDate'>, site: SiteDoc, install?: InstallDoc, opts: { steps?: string[]; cfg?: Pick<typeof DEFAULT_CHECKLISTS, 'readiness' | 'equipment'> } = {}): Lifecycle {
  if (p.closure?.status === 'Archived') return 'Archived'
  if (p.closure?.status === 'Closed') return 'Closed'
  // UAT 08.12 §7.6: installation + first transaction + Apna App (step `final`) completes the project; Legal / Finance stay open as tasks
  if (site.steps?.final?.status === 'Completed' || (completionOf(site, opts.steps).complete && (!install || install.status === 'Approved'))) return 'Completed'
  if (!p.startDate && !install) return 'Pipeline'
  return pendingOf(site, install, opts.cfg).length ? 'Incomplete' : 'Active'
}

/** Franchise hierarchy + contact from the backend franchise record (not seeded browser data). */
export async function franchiseContacts(frIds: string[]) {
  const frs = await Franchise.find({ frId: { $in: frIds } }, { frId: 1, name: 1, contactMobile: 1, contactEmail: 1, parent: 1, tier: 1 }).lean()
  const parentIds = [...new Set(frs.map((f) => f.parent?.id).filter(Boolean))] as string[]
  const parents = new Map((await Franchise.find({ frId: { $in: parentIds } }, { frId: 1, name: 1, parent: 1, tier: 1 }).lean()).map((f) => [f.frId, f]))
  const gp = new Map((await Franchise.find({ frId: { $in: [...parents.values()].map((p) => p.parent?.id).filter(Boolean) as string[] } }, { frId: 1, name: 1, tier: 1 }).lean()).map((f) => [f.frId, f]))
  const users = await User.find({ franchiseId: { $in: frIds }, role: 'Franchisee', status: 'Active' }, { franchiseId: 1, email: 1, mobile: 1 }).lean()
  return new Map(
    frs.map((f) => {
      const par = f.parent?.id ? parents.get(f.parent.id) : undefined
      const grand = par?.parent?.id ? gp.get(par.parent.id) : undefined
      const u = users.find((x) => x.franchiseId === f.frId)
      const mf = par?.tier === 'Master' ? par : undefined
      const smf = par?.tier === 'Super Master' ? par : grand?.tier === 'Super Master' ? grand : undefined
      return [f.frId, { frId: f.frId, name: f.name, contactMobile: f.contactMobile || u?.mobile || '', contactEmail: f.contactEmail || u?.email || '', mf: mf ? { frId: mf.frId, name: mf.name } : null, smf: smf ? { frId: smf.frId, name: smf.name } : null, parent: f.parent ?? null }]
    }),
  )
}

/** Site Master register rows (§4.5): site + project overlay + latest installation, lifecycle and pending categories. */
export async function projectRows(filter: { frId?: string; state?: string; siteId?: string } = {}, opts: { scoped?: boolean } = {}) {
  const siteFilter = Object.fromEntries(Object.entries(filter).filter(([, v]) => v))
  const [sites, projects, installs, cfg, settings] = await Promise.all([
    Site.find(siteFilter).lean<SiteDoc[]>(),
    BizProject.find(filter.siteId ? { siteId: filter.siteId } : {}).lean(),
    SiteInstallation.find(filter.siteId ? { siteId: filter.siteId } : {}).sort('startedAt').lean<InstallDoc[]>(),
    getChecklists(),
    getProjectSettings(),
  ])
  const pMap = new Map(projects.map((p) => [p.siteId, p]))
  const iMap = new Map<string, InstallDoc>()
  for (const r of installs) {
    const cur = iMap.get(r.siteId)
    if (!cur || (r.status !== 'Approved') || cur.status === 'Approved') iMap.set(r.siteId, r)
  }
  const frs = new Map((await Franchise.find({ frId: { $in: [...new Set(sites.map((s) => s.frId))] } }, { frId: 1, name: 1 }).lean()).map((f) => [f.frId, f.name]))
  const now = Date.now()
  const scope = opts.scoped ? await scopeOfActor() : null
  const rows = sites.map((site) => {
    const p = pMap.get(site.siteId) ?? { ...defaultProject(site), createdAt: site.createdAt, updatedAt: site.updatedAt }
    const install = iMap.get(site.siteId)
    const steps = completionStepsFor(settings, site.siteType)
    const lifecycle = lifecycleOf(p, site, install, { steps, cfg })
    const finished = ['Completed', 'Closed', 'Archived'].includes(lifecycle)
    return {
      projectId: p.projectId, siteId: site.siteId, atmId: site.atmId, frId: site.frId, franchise: frs.get(site.frId) ?? site.frId, location: `${(site as SiteDoc & { city?: string }).city ? `${(site as SiteDoc & { city?: string }).city}, ` : ''}${site.district}, ${site.state}`, city: (site as SiteDoc & { city?: string }).city ?? '', model: site.siteType,
      loiNumber: p.loiNumber, siteName: p.siteName, siteCategory: p.siteCategory, siteOwner: p.siteOwner, executive: p.executive, executiveId: p.executiveId, startDate: p.startDate, targetDate: p.targetDate, closure: p.closure,
      lifecycle, pending: finished ? [] : pendingOf(site, install, cfg), completionPct: completionOf(site, steps).pct,
      overdue: !finished && lifecycle !== 'Pipeline' && isOverdue(p, now), blocked: !finished && isBlocked(site, install),
      installation: install ? { installId: install.installId, status: install.status, approval: install.approval, executive: install.executive, executiveId: install.executiveId, crmExecutive: install.crmExecutive, crmExecutiveId: install.crmExecutiveId } : null,
      createdAt: p.createdAt ?? site.createdAt, createdBy: p.createdBy ?? site.createdBy ?? 'Master Data', updatedBy: p.updatedBy, updatedAt: p.updatedAt,
    }
  })
  return scope ? rows.filter((r) => inScope({ executiveId: r.executiveId, executive: r.executive }, scope) || (r.installation && inScope(r.installation, scope))) : rows
}

/** Controlled uniqueness of the Site/LOI Number (§10 duplicate prevention), case-insensitive. Returns the trimmed value. */
export async function assertLoiFree(loiNumber: string, exceptSiteId?: string) {
  const loi = loiNumber.trim()
  if (!loi) throw badRequest('LOI Number is required', undefined, 'LOI_REQUIRED')
  const rx = new RegExp(`^${loi.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
  if (await BizProject.exists({ ...(exceptSiteId ? { siteId: { $ne: exceptSiteId } } : {}), loiNumber: rx }).session(sess().session ?? null)) throw conflict(`LOI Number ${loi} is already used by another site`, 'LOI_TAKEN')
  return loi
}

type EditableFields = Partial<Pick<ProjectDoc, 'loiNumber' | 'siteName' | 'siteCategory' | 'startDate' | 'targetDate'>>
export async function saveProject(siteId: string, next: EditableFields) {
  return withTransaction(async () => {
    const p = await ensureProject(siteId)
    if (next.loiNumber !== undefined) next.loiNumber = await assertLoiFree(next.loiNumber, siteId)
    // Site category = the admin-editable 'rbiCategories' master; the project's unchanged stored value stays valid
    if (next.siteCategory) next.siteCategory = (await assertMaster('rbiCategories', next.siteCategory, { allowStored: p.siteCategory, field: 'siteCategory' }))!
    const before = p.toObject()
    const changed = (Object.keys(next) as (keyof EditableFields)[]).filter((k) => (p[k] ?? '') !== (next[k] ?? ''))
    if (!changed.length) return before
    Object.assign(p, next, { updatedBy: currentActor().name })
    await p.save(sess())
    for (const k of changed) await projectEvent(siteId, p.projectId, 'Field updated', `${k}: ${(before as any)[k] || '—'} → ${next[k] || '—'}`)
    await audit({ entity: 'Project', ref: siteId, action: 'Project updated', before, after: p.toObject() })
    return p.toObject()
  })
}

export async function changeOwnership(siteId: string, field: 'Project Executive' | 'Site Owner', to: string, reason: string) {
  return withTransaction(async () => {
    const p = await ensureProject(siteId)
    const from = field === 'Project Executive' ? p.executive : p.siteOwner
    // the Project Executive is an employee (id stored, name kept as the snapshot); the Site Owner stays free text
    const emp = field === 'Project Executive' ? await resolveExecutive(to, 'Project Executive') : undefined
    if (emp) to = emp.name
    if (from === to && (!emp || emp.employeeId === p.executiveId)) throw badRequest('No change', undefined, 'NO_CHANGE')
    const a = currentActor()
    p.ownership.unshift({ at: new Date(), by: a.name, field, from, to: emp ? `${emp.name} (${emp.employeeId})` : to, reason })
    if (emp) {
      p.executive = emp.name
      p.executiveId = emp.employeeId
    } else p.siteOwner = to
    p.updatedBy = a.name
    await p.save(sess())
    await projectEvent(siteId, p.projectId, `${field} changed`, `${from || '—'} → ${to}: ${reason}`)
    await audit({ entity: 'Project', ref: siteId, action: `${field} changed`, detail: reason, before: { [field]: from }, after: { [field]: to } })
    return p.toObject()
  })
}

export async function closeProject(siteId: string, status: 'Closed' | 'Archived', reason: string) {
  return withTransaction(async () => {
    const p = await ensureProject(siteId)
    if (p.closure) throw conflict(`Project is already ${p.closure.status.toLowerCase()}`, 'INVALID_STATE')
    p.closure = { status, at: new Date(), by: currentActor().name, reason }
    await p.save(sess())
    await projectEvent(siteId, p.projectId, `Project ${status.toLowerCase()}`, reason)
    await audit({ entity: 'Project', ref: siteId, action: `Project ${status.toLowerCase()}`, detail: reason, after: { closure: p.closure } })
    return p.toObject()
  })
}

export async function restoreProject(siteId: string, reason: string) {
  return withTransaction(async () => {
    const p = await ensureProject(siteId)
    if (!p.closure) throw conflict('Project is not closed / archived', 'INVALID_STATE')
    const before = p.closure
    p.closure = undefined
    await p.save(sess())
    await projectEvent(siteId, p.projectId, `Restored from ${before.status}`, reason)
    await audit({ entity: 'Project', ref: siteId, action: 'Project restored', detail: reason, before: { closure: before }, after: { closure: null } })
    return p.toObject()
  })
}

export async function projectDetail(siteId: string) {
  const [row] = await projectRows({ siteId }, { scoped: true })
  if (!row) throw notFound('Project')
  const p = await BizProject.findOne({ siteId }).lean()
  const fr = (await franchiseContacts([row.frId])).get(row.frId) ?? null
  const site = await Site.findOne({ siteId }, { tis: 1, 'steps.tis': 1 }).lean()
  return { ...row, franchiseContact: fr, tis: site?.tis ?? null, tisStep: site?.steps?.tis ?? null, ownership: p?.ownership ?? [], events: await ProjectEvent.find({ siteId }).sort('-at').limit(200).lean(), installations: await SiteInstallation.find({ siteId }, { installId: 1, status: 1, approval: 1, startedAt: 1, approvedAt: 1, versions: 1 }).lean() }
}

// ══════════════════════════════ Site Installation ══════════════════════════════

const STRAY_STATUS = 'Delivered / Pending / Installation Pending'
export async function getChecklists() {
  const c = await InstallChecklistConfig.findById('default', null, sess()).lean()
  if (!c) return { _id: 'default', ...DEFAULT_CHECKLISTS, version: 1 }
  // client 09.12.2026: "Delivered / Pending / Installation Pending" was the form's hint copied in as a status — never a choice
  const clean = (list: ChecklistItem[]) => list.map((i) => ({ ...i, statuses: i.statuses.filter((st) => st !== STRAY_STATUS) }))
  return { ...c, readiness: clean(c.readiness), equipment: clean(c.equipment) }
}
export async function setChecklists(input: { readiness: ChecklistItem[]; equipment: ChecklistItem[] }) {
  return withTransaction(async () => {
    const before = await getChecklists()
    for (const stage of ['readiness', 'equipment'] as const) {
      const keys = input[stage].map((i) => i.key)
      if (new Set(keys).size !== keys.length) throw badRequest(`Duplicate checklist key in ${stage}`, undefined, 'DUPLICATE_KEY')
    }
    const after = await InstallChecklistConfig.findOneAndUpdate({ _id: 'default' }, { readiness: input.readiness, equipment: input.equipment, updatedBy: currentActor().name, version: (before.version ?? 1) + 1 }, { upsert: true, new: true, ...sess() }).lean()
    await audit({ entity: 'InstallChecklistConfig', ref: 'default', action: 'Installation checklists changed', before, after })
    return after
  })
}

const blank = (status = 'Pending'): ChecklistEntry => ({ status, crmReview: 'Not Reviewed' })
/** N/A and Sumit's "Not Required" are excluded from completion. */
export const isNA = (s?: string) => !!s && NA_STATUSES.includes(s)
/** Only finished values count (Done / Complete / Received / Delivered / Installation Done / …); In Progress, Under Review etc. stay open. */
export const isDone = (s?: string) => !!s && DONE_STATUSES.includes(s)
type Cfg = Pick<typeof DEFAULT_CHECKLISTS, 'readiness' | 'equipment'>
const items = (cfg: Cfg, stage: 'readiness' | 'equipment') => cfg[stage].filter((i) => i.active)
export const activePhotos = (r: Pick<InstallDoc, 'photos'>, stage?: PhotoStage, itemKey?: string) => r.photos.filter((p) => !p.deleted && !p.replacedById && (!stage || p.stage === stage) && (!itemKey || p.itemKey === itemKey))

/** Documentation rows that come after the first transaction (UAT §7.6) — not counted until they are done. */
export const AFTER_FIRST_TXN_DOCS = ['apnaApp']
export function stageCounts(r: InstallDoc, stage: EntryStage, cfg: Cfg) {
  // UAT §7.6: Apna App registration follows the first transaction, so it never blocks the installation submission;
  // Project Completed still waits for it (lifecycle.projectCompleted).
  const keys = stage === 'documentation' ? DOC_FIELDS.map((d) => d.key).filter((k) => !AFTER_FIRST_TXN_DOCS.includes(k) || isDone(r.documentation?.[k]?.status)) : items(cfg, stage).filter((i) => i.mandatory).map((i) => i.key)
  const entries = keys.map((k) => r[stage]?.[k] ?? blank())
  const applicable = entries.filter((e) => !isNA(e.status))
  const done = applicable.filter((e) => isDone(e.status)).length
  return { done, total: applicable.length, pct: applicable.length ? Math.round((done / applicable.length) * 100) : 100 }
}
/** Readiness key of the "TIS Status" item (linked to the TIS register on the Site Master). */
export const TIS_ITEM = 'tis_status'
/**
 * Live statuses from the source modules (§5.5D, §5.3): documentation from Legal (LOI / Affidavit / Agreement) and
 * Finance (WLA account / payout mapping), and readiness "TIS Status" from the TIS register. Re-read on every view
 * until the record is locked; a live "Complete" overrides a pending manual entry.
 */
export function liveSources(site?: Pick<SiteDoc, 'legal' | 'payout' | 'account' | 'tis' | 'steps'> | null) {
  if (!site) return { documentation: {}, readiness: {} } as { documentation: Record<string, string>; readiness: Record<string, string> }
  const documentation: Record<string, string> = {}
  for (const [k, legal] of [['loi', 'LOI'], ['affidavit', 'Affidavit'], ['agreement', 'Agreement']] as const) if (site.legal?.[legal]?.final === 'Complete') documentation[k] = 'Legal'
  if (site.payout?.status === 'Mapped') documentation.payout = 'Finance'
  if (site.account?.approval === 'Approved') documentation.wla = 'Finance'
  if ((site as { apnaShared?: boolean }).apnaShared) documentation.apnaApp = 'Apna App register'
  if ((site as { gstVerified?: boolean }).gstVerified) documentation.gst = 'Onboarding › GST'
  const readiness: Record<string, string> = {}
  if (site.tis?.verification === 'Verified' || site.steps?.tis?.status === 'Completed') readiness[TIS_ITEM] = 'TIS register'
  return { documentation, readiness }
}
export function withLiveEntries<T extends InstallDoc>(r: T, site?: Pick<SiteDoc, 'legal' | 'payout' | 'account' | 'tis' | 'steps'> | null): T {
  if (!site || r.locked) return r
  const live = liveSources(site)
  const merge = (stage: 'documentation' | 'readiness') => {
    const cur = { ...(r[stage] ?? {}) }
    for (const [k, src] of Object.entries(live[stage])) {
      const e = cur[k]
      if (e && (e.status === 'Complete' || e.status === 'N/A')) cur[k] = { ...e, linked: src }
      else cur[k] = { ...(e ?? blank()), status: 'Complete', linked: src }
    }
    return cur
  }
  return { ...r, documentation: merge('documentation'), readiness: merge('readiness') }
}

export const activationDone = (r: InstallDoc) => r.activation.techLive === 'Live' && !!r.activation.techLiveDate && r.activation.cashLive === 'Live' && !!r.activation.cashLiveDate && activePhotos(r, 'activation').length > 0
function hasCorrection(r: InstallDoc, stage: PhotoStage) {
  const entries: { crmReview: ItemReview }[] = stage === 'activation' ? [r.activation] : Object.values(r[stage] ?? {})
  return entries.some((e) => e.crmReview === 'Correction Requested') || activePhotos(r, stage).some((p) => p.review === 'Rejected')
}
type ItemReview = ChecklistEntry['crmReview']
export function stageState(r: InstallDoc, stage: StageKey, cfg: Cfg): 'Complete' | 'In Progress' | 'Correction' | 'Not Started' {
  if (stage === 'info') return 'Complete'
  if (stage === 'tis') return 'Not Started' // from the site record: see tisStageState (decorate)
  if (stage === 'final') return r.approval === 'Approved' ? 'Complete' : r.approval === 'Pending' ? 'In Progress' : r.approval === 'Rejected' ? 'Correction' : 'Not Started'
  if (hasCorrection(r, stage)) return 'Correction'
  if (stage === 'activation') return activationDone(r) ? 'Complete' : r.activation.techLive === 'Live' || r.activation.cashLive === 'Live' || activePhotos(r, 'activation').length ? 'In Progress' : 'Not Started'
  const c = stageCounts(r, stage, cfg)
  return c.done === c.total ? 'Complete' : c.done > 0 ? 'In Progress' : 'Not Started'
}
/** TIS stage from the site's TIS record: verified → Complete, rejected → Correction, entered → In Progress. */
export function tisStageState(site?: { tis?: { verification?: string } | null; steps?: Record<string, { status?: string }> } | null) {
  if (site?.tis?.verification === 'Verified' || site?.steps?.tis?.status === 'Completed') return 'Complete' as const
  if (site?.tis?.verification === 'Rejected') return 'Correction' as const
  return site?.tis ? ('In Progress' as const) : ('Not Started' as const)
}
export function installCompletion(r: InstallDoc, cfg: Cfg) {
  const [a, b, c] = (['readiness', 'equipment', 'documentation'] as const).map((s) => stageCounts(r, s, cfg))
  const act = (r.activation.techLive === 'Live' ? 1 : 0) + (r.activation.cashLive === 'Live' ? 1 : 0)
  const done = a!.done + b!.done + c!.done + act
  const total = a!.total + b!.total + c!.total + 2
  return { done, total, pct: total ? Math.round((done / total) * 100) : 0 }
}
export function validateForSubmission(r: InstallDoc, cfg: Cfg, mandatory: readonly InstallStageKey[] = ['readiness', 'equipment', 'activation', 'documentation']): string[] {
  const out: string[] = []
  for (const s of (['readiness', 'equipment', 'documentation'] as const).filter((x) => mandatory.includes(x))) {
    const c = stageCounts(r, s, cfg)
    if (c.done < c.total) out.push(`${STAGES.find((x) => x.key === s)!.label}: ${c.total - c.done} mandatory item(s) pending`)
  }
  if (mandatory.includes('activation') && !activationDone(r)) out.push('Operational Activation: Tech Live and Cash Live (with dates) and an activation proof are required')
  for (const s of ['readiness', 'equipment', 'documentation', 'activation'] as const) if (hasCorrection(r, s)) out.push(`${STAGES.find((x) => x.key === s)!.label}: open correction or rejected photo`)
  const unreviewed = activePhotos(r).filter((p) => p.review === 'Pending Review').length
  if (unreviewed) out.push(`${unreviewed} photo(s) not yet reviewed by CRM`)
  for (const stage of (['readiness', 'equipment'] as const).filter((x) => mandatory.includes(x)))
    for (const i of items(cfg, stage).filter((x) => x.mandatory && x.photos === 'Multiple')) {
      const e = r[stage]?.[i.key]
      // an item read live from its source register (TIS) carries its proof there
      if (e && isDone(e.status) && !e.linked && !activePhotos(r, stage, i.key).some((p) => p.review === 'Accepted')) out.push(`${i.label}: at least one accepted photo is required`)
    }
  return out
}

type ContactOf = { employeeId: string; name: string; email: string; mobile: string; designation?: string } | null
async function contactOf(id?: string, name?: string): Promise<ContactOf> {
  let e = id ? await activeEmployee(id) : undefined
  if (!e && name) e = (await Employee.findOne({ name, status: 'Active' }).lean()) ?? undefined
  return e ? { employeeId: e.employeeId, name: e.name, email: e.email, mobile: e.mobile ?? '', designation: e.designation } : null
}
const SITE_LIVE_FIELDS = { siteId: 1, atmId: 1, frId: 1, siteType: 1, legal: 1, payout: 1, account: 1, tis: 1, 'steps.tis': 1 } as const
/** Site with the live link flags the installation reads (Apna App login shared for the site's ATM). */
async function liveSite(siteId: string) {
  const site = await Site.findOne({ siteId }, SITE_LIVE_FIELDS, sess()).lean<SiteDoc>()
  if (!site) return site
  const apna = site.atmId ? await ApnaApp.findOne({ atmId: site.atmId }, { sharedStatus: 1 }, sess()).lean() : null
  // GST row of the documentation stage: the franchise application's GST certificate check (Onboarding)
  const app = await OnboardingApplication.findOne({ 'network.frId': site.frId }, { gst: 1 }, sess()).lean()
  return { ...site, apnaShared: apna?.sharedStatus === 'Shared', gstVerified: app?.gst?.status === 'Verified' } as SiteDoc & { apnaShared: boolean; gstVerified: boolean }
}
/** Documentation items whose status comes from another module: they can't be marked Complete by hand. */
export const LINKED_DOC_ITEMS: Record<string, string> = { loi: 'Legal › LOI', affidavit: 'Legal › Affidavit', agreement: 'Legal › Agreement', wla: 'Finance › Settlement (WLA) account mapping', payout: 'Finance › Payout account mapping', apnaApp: 'Franchise › Apna App registration' }

/** Computed view of an installation record (stage states, completion, current stage, validation, live links, contacts). */
export async function decorate(raw: InstallDoc, forFranchise = false, ctx: { settings?: ProjectSettings } = {}) {
  const [cfg, settings, site] = await Promise.all([getChecklists(), ctx.settings ?? getProjectSettings(), liveSite(raw.siteId)])
  const r = withLiveEntries(raw, site)
  const mandatory = mandatoryStagesFor(settings, site?.siteType)
  const stages = STAGES.map((s) => ({ ...s, state: s.key === 'tis' ? tisStageState(site as never) : stageState(r, s.key, cfg), mandatory: s.key === 'info' || s.key === 'final' || mandatory.includes(s.key as InstallStageKey) }))
  const [crmContact, executiveContact, frc] = await Promise.all([contactOf(r.crmExecutiveId, r.crmExecutive), contactOf(r.executiveId, r.executive), franchiseContacts([r.frId])])
  const out = {
    ...r,
    stages,
    mandatoryStages: mandatory,
    currentStage: stages.find((s) => s.key !== 'tis' && s.state !== 'Complete') ?? stages[stages.length - 1],
    completion: installCompletion(r, cfg),
    overall: (['readiness', 'equipment', 'documentation'] as const).filter((s) => mandatory.includes(s)).every((s) => { const c = stageCounts(r, s, cfg); return c.done === c.total }) && (!mandatory.includes('activation') || activationDone(r)) ? 'Complete' : 'Incomplete',
    validation: validateForSubmission(r, cfg, mandatory),
    checklists: { readiness: items(cfg, 'readiness'), equipment: items(cfg, 'equipment'), documentation: DOC_FIELDS },
    photoChecks: photoSummary(r, settings.photo),
    photoRules: settings.photo,
    tisRegister: site?.tis ?? null,
    crmContact,
    executiveContact,
    franchiseContact: frc.get(r.frId) ?? null,
  }
  if (forFranchise) {
    // team-only fields are never shown on the franchise app
    const { finalRemarks: _f, adminRemarks: _a, versions: _v, ...rest } = out
    return { ...rest, photos: r.photos.filter((p) => !p.deleted) }
  }
  return out
}

const isEditable = (r: Pick<InstallDoc, 'locked' | 'status'>) => !r.locked && r.status !== 'Pending Admin Approval'
const hist = (role: ActorRole, action: string, detail?: string) => ({ at: new Date(), by: role === 'Franchise' ? `Franchise (${currentActor().name})` : currentActor().name, role, action, detail })
async function loadInstall(installId: string, frId?: string) {
  const r = await SiteInstallation.findOne({ installId, ...(frId ? { frId } : {}) }, null, sess())
  if (!r) throw notFound('Installation record')
  return r
}
function assertEditable(r: Pick<InstallDoc, 'locked' | 'status'>) {
  if (!isEditable(r)) throw conflict(r.locked ? 'Approved data is locked. An authorized Admin must reopen it.' : 'Record is with Admin for approval — editing is blocked.', 'LOCKED')
}
async function frInfo(frId: string) {
  const fr = await Franchise.findOne({ frId }, { name: 1 }, sess()).lean()
  const users = await User.find({ franchiseId: frId, role: 'Franchisee', status: 'Active' }, { userId: 1, email: 1 }, sess()).lean()
  return { name: fr?.name ?? frId, recipients: users.map((u) => ({ userId: u.userId, email: u.email })) }
}
const varsFor = (r: Pick<InstallDoc, 'installId' | 'siteId' | 'atmId' | 'status'>, frName: string) => ({ Record_ID: r.installId, Site_ID: r.siteId, ATM_ID: r.atmId, Site_LOI_Number: r.siteId, Franchise_Name: frName, Current_Status: r.status })
async function notifyFranchise(r: Pick<InstallDoc, 'installId' | 'frId'>, text: string) {
  const fr = await frInfo(r.frId)
  await notifyRecipients({ module: 'Site Installation', refId: r.installId, text, recipients: fr.recipients, push: true })
}

/** In-app notification to employees (their linked login and e-mail). */
async function notifyStaff(emps: (Pick<EmployeeDoc, 'employeeId' | 'email' | 'userId'> | null | undefined)[], refId: string, text: string) {
  const seen = new Set<string>()
  const rcpt = emps.filter((e): e is Pick<EmployeeDoc, 'employeeId' | 'email' | 'userId'> => !!e && !seen.has(e.employeeId) && !!seen.add(e.employeeId)).map((e) => ({ email: e.email, userId: e.userId }))
  if (rcpt.length) await notifyRecipients({ module: 'Site Installation', refId, text, recipients: rcpt })
}
/** Employee id that owns CRM-side work on a record (CRM Executive, else Project Executive; undefined → module owner). */
const crmOwner = (r: Pick<InstallDoc, 'crmExecutiveId' | 'executiveId'>) => r.crmExecutiveId ?? r.executiveId
async function staffOf(r: Pick<InstallDoc, 'crmExecutiveId' | 'executiveId' | 'crmExecutive' | 'executive'>) {
  const [crm, pe] = await Promise.all([r.crmExecutiveId ? activeEmployee(r.crmExecutiveId) : Employee.findOne({ name: r.crmExecutive, status: 'Active' }, null, sess()).lean(), r.executiveId ? activeEmployee(r.executiveId) : Employee.findOne({ name: r.executive, status: 'Active' }, null, sess()).lean()])
  return { crm: crm ?? null, pe: pe ?? null }
}

/**
 * Site Master step 2 "Project Mapping (Project ID, Site ID, Type, Plan)": complete once the project record exists for a
 * site that carries its project type and plan, i.e. when the installation starts.
 */
async function completeProjectMapping(siteId: string, projectId: string, installId: string) {
  const s = await Site.findOne({ siteId }, null, sess())
  const prev = s?.steps?.projectMapping
  if (!s || prev?.status === 'Completed' || !projectId || !s.projectType || !s.plan) return
  const next = { ...(prev ?? { assignedTo: '' }), status: 'Completed' as const, since: new Date(), updatedAt: new Date(), updatedBy: currentActor().name, remark: `Project ${projectId} · ${s.projectType} · ${s.plan} (installation ${installId})` }
  s.steps = { ...s.steps, projectMapping: next }
  s.markModified('steps')
  await s.save(sess())
  await audit({ entity: 'Site', ref: siteId, action: 'Step "projectMapping" updated', before: { projectMapping: prev }, after: { projectMapping: next } })
}

/** §5.2 — never creates a duplicate: returns the running record if the site already has one. */
export async function startInstallation(siteRef: string, input: { executive: string; crmExecutive: string; targetDate: string }) {
  return withTransaction(async () => {
    const site = await resolveSite(siteRef)
    const existing = await SiteInstallation.findOne({ siteId: site.siteId, status: { $ne: 'Approved' } }, null, sess()).lean()
    if (existing) return { record: existing, existed: true }
    // UAT 08.12 mandatory gate: no project / installation work before the signed LOI is uploaded and verified
    if (!loiVerified(site)) throw conflict(`Site installation for ${site.siteId} is locked until the signed LOI is uploaded and verified in Legal (UAT 08.12 LOI gate).`, 'LOI_NOT_VERIFIED', { siteId: site.siteId })
    const pe = await resolveExecutive(input.executive, 'Project Executive')
    const crmE = await resolveExecutive(input.crmExecutive, 'CRM Executive')
    const cfg = await getChecklists()
    const installId = await bizId('INSTALL', 'INS', 4)
    const pre = (k: string) => {
      const legalKey = k === 'loi' ? 'LOI' : k === 'affidavit' ? 'Affidavit' : k === 'agreement' ? 'Agreement' : undefined
      if (legalKey && site.legal?.[legalKey]?.final === 'Complete') return 'Complete'
      if (k === 'payout' && site.payout?.status === 'Mapped') return 'Complete'
      if (k === 'wla' && site.account?.approval === 'Approved') return 'Complete'
      return 'Pending'
    }
    const [rec] = await SiteInstallation.create(
      [{
        installId, siteId: site.siteId, atmId: site.atmId, frId: site.frId, executive: pe.name, crmExecutive: crmE.name, executiveId: pe.employeeId, crmExecutiveId: crmE.employeeId, startedAt: new Date(), startedBy: currentActor().name, targetDate: input.targetDate,
        readiness: Object.fromEntries(items(cfg, 'readiness').map((i) => [i.key, blank()])),
        equipment: Object.fromEntries(items(cfg, 'equipment').map((i) => [i.key, blank(i.mandatory ? 'Pending' : 'N/A')])),
        documentation: Object.fromEntries(DOC_FIELDS.map((d) => [d.key, { ...blank(pre(d.key)), value: d.key === 'payout' && pre(d.key) === 'Complete' ? site.payout?.accountNo.replace(/\d(?=\d{4})/g, 'X') : undefined }])),
        activation: { techLive: 'Pending', techLiveDate: '', cashLive: 'Pending', cashLiveDate: '', projectionDate: input.targetDate, remarks: '', crmReview: 'Not Reviewed' },
        photos: [], finalRemarks: '', status: 'In Progress', approval: 'Not Submitted', locked: false, versions: [],
        history: [hist('CRM', 'Installation started', `Linked to Site Master ${site.siteId} · Executive ${pe.name} (${pe.employeeId}) · CRM ${crmE.name} (${crmE.employeeId})`)],
      }],
      sess(),
    )
    // Site Master: installation in progress; project execution starts
    const s = await Site.findOne({ siteId: site.siteId }, null, sess())
    if (s) {
      s.installation = 'In Progress'
      if (s.steps?.siteSetup && s.steps.siteSetup.status !== 'Completed') s.steps = { ...s.steps, siteSetup: { ...s.steps.siteSetup, status: 'In Progress', since: new Date(), updatedAt: new Date(), updatedBy: currentActor().name } }
      s.markModified('steps')
      await s.save(sess())
    }
    const p = await ensureProject(site.siteId)
    await completeProjectMapping(site.siteId, p.projectId, installId)
    await recomputeSteps(site.siteId)
    if (!p.executiveId) {
      // the Site Master's assigned Project Executive follows the installation's executive when none is set yet
      p.ownership.unshift({ at: new Date(), by: currentActor().name, field: 'Project Executive', from: p.executive, to: `${pe.name} (${pe.employeeId})`, reason: `Assigned on installation start ${installId}` })
      p.executive = pe.name
      p.executiveId = pe.employeeId
      await p.save(sess())
    }
    if (!p.startDate) {
      p.startDate = isoDay()
      await p.save(sess())
      await projectEvent(site.siteId, p.projectId, 'Project execution started', `Installation ${installId} initiated`)
    }
    // one target date per site: the date picked when the installation starts replaces the project's auto default
    // (Site Master / Project tab showed +180 days while the installation said the picked date)
    if (input.targetDate && p.targetDate !== input.targetDate) {
      const was = p.targetDate
      p.targetDate = input.targetDate
      p.updatedBy = currentActor().name
      await p.save(sess())
      await projectEvent(site.siteId, p.projectId, 'Field updated', `targetDate: ${was || '—'} → ${input.targetDate} (installation ${installId})`)
    }
    await audit({ entity: 'SiteInstallation', ref: installId, action: 'Installation started', after: rec!.toObject() })
    const fr = await frInfo(site.frId)
    // §12 site assigned: franchise "new site available", Project Executive informed, CRM owns the pending-checklist task
    await emitWorkflow({ module: 'Site Installation', event: 'Assign', refId: installId, frId: site.frId, vars: varsFor(rec!, fr.name), nextAction: { title: `Initial readiness checklist pending – ${site.siteId}`, ownerId: crmE.employeeId, dueHours: 72 } })
    await notifyRecipients({ module: 'Site Installation', refId: installId, text: `New site available: ${site.siteId} — please update the Initial Readiness checklist`, recipients: fr.recipients, push: true })
    await notifyStaff([pe, crmE], installId, `Site ${site.siteId} assigned — installation ${installId} started (Project Executive ${pe.name}, CRM ${crmE.name})`)
    return { record: rec!.toObject(), existed: false }
  })
}

export async function updateEntry(installId: string, stage: EntryStage, key: string, next: Partial<Pick<ChecklistEntry, 'status' | 'value' | 'vendor' | 'deliveryDate' | 'installDate' | 'franchiseRemark'>>, role: ActorRole, frId?: string) {
  return withTransaction(async () => {
    // client 09.12.2026: the Documentation stage is view-only — every row is handled by its own department (Legal, Finance,
    // Onboarding GST, Apna App) and is read here live; nothing is set, uploaded or reviewed on the installation
    if ((stage as string) === 'documentation') throw badRequest('Documentation is view-only on the installation: it updates from Legal, Finance, Onboarding and Apna App', undefined, 'DOCS_READ_ONLY')
    const r = await loadInstall(installId, frId)
    assertEditable(r)
    const cfg = await getChecklists()
    const ck = stage === 'documentation' ? undefined : items(cfg, stage).find((i) => i.key === key)
    const item: { label: string } | undefined = stage === 'documentation' ? DOC_FIELDS.find((d) => d.key === key) : ck
    if (!item) throw notFound('Checklist item')
    if (next.status && ck && !ck.statuses.includes(next.status) && !(ck.statuses.includes('Company name') && next.status !== 'N/A')) throw badRequest(`Status must be one of: ${ck.statuses.join(', ')}`, undefined, 'INVALID_STATUS')
    if (next.status && stage === 'documentation' && !['Pending', 'Submitted', 'Complete', 'N/A'].includes(next.status)) throw badRequest('Invalid documentation status', undefined, 'INVALID_STATUS')
    // Site flow (08.12): LOI / Affidavit / Agreement / WLA / payout / Apna App are completed by their own module and are
    // read here live — a hand-set "Complete" could say done while Legal or Finance still says pending.
    if (stage === 'documentation' && next.status === 'Complete' && LINKED_DOC_ITEMS[key]) throw badRequest(`${item.label} is completed from ${LINKED_DOC_ITEMS[key]}; it updates here automatically once approved there`, { source: LINKED_DOC_ITEMS[key] }, 'LINKED_ITEM')
    const prev: ChecklistEntry = r[stage]?.[key] ?? blank()
    const statusChanged = next.status !== undefined && next.status !== prev.status
    const review: ItemReview = role === 'Franchise' && (prev.crmReview === 'Correction Requested' || (prev.crmReview === 'Verified' && statusChanged)) ? 'Not Reviewed' : prev.crmReview
    r[stage] = { ...r[stage], [key]: { ...prev, ...Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)), crmReview: review, updatedBy: currentActor().name, updatedAt: new Date() } }
    r.markModified(stage)
    if (r.status === 'Submitted by Franchise' && role === 'Franchise') r.status = 'In Progress'
    const changes = [statusChanged ? `${prev.status} → ${next.status}` : '', next.value !== undefined && next.value !== prev.value ? `value "${next.value}"` : '', next.vendor !== undefined && next.vendor !== prev.vendor ? `vendor "${next.vendor}"` : '', next.deliveryDate !== undefined && next.deliveryDate !== prev.deliveryDate ? `delivery ${next.deliveryDate || '—'}` : '', next.installDate !== undefined && next.installDate !== prev.installDate ? `installed ${next.installDate || '—'}` : ''].filter(Boolean).join(', ')
    if (changes || next.franchiseRemark) r.history.unshift(hist(role, `${item.label} updated`, changes || `Remark: ${next.franchiseRemark}`))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: `${stage}.${key} updated`, before: { [key]: prev }, after: { [key]: r[stage][key] } })
    if (stage === 'readiness') await closeReadinessTask(r.toObject() as InstallDoc, cfg)
    return r.toObject()
  })
}

export async function updateActivation(installId: string, input: Partial<Omit<InstallDoc['activation'], 'crmReview' | 'crmRemark'>> & { atmId?: string }, role: ActorRole, frId?: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId, frId)
    assertEditable(r)
    const { atmId: atmInput, ...next } = input
    // client 09.12.2026: the ATM ID is entered at Tech live — saved on the site and on this record; required for Tech Live
    const newAtm = (atmInput ?? '').trim().toUpperCase()
    if (newAtm && newAtm !== (r.atmId ?? '')) {
      if (!/^[A-Z0-9]{4,20}$/.test(newAtm)) throw badRequest('ATM ID: 4–20 letters or digits', undefined, 'INVALID_ATM_ID')
      const other = await Site.findOne({ atmId: newAtm, siteId: { $ne: r.siteId } }, { siteId: 1 }, sess()).lean()
      if (other) throw conflict(`ATM ID ${newAtm} is already mapped to site ${other.siteId}`, 'ATM_ID_TAKEN')
      const site = await Site.findOne({ siteId: r.siteId }, null, sess())
      if (site) {
        const beforeAtm = site.atmId
        site.atmId = newAtm
        site.atmMappedAt = new Date()
        site.atmMappedBy = currentActor().name
        await site.save(sess())
        await audit({ entity: 'Site', ref: r.siteId, action: 'ATM ID entered at Tech live', before: { atmId: beforeAtm }, after: { atmId: newAtm }, detail: installId })
        // legal documents shared before Tech live carry no ATM ID (the Legal list read "ATM pending" after go-live)
        await LegalDocument.updateMany({ siteId: r.siteId, $or: [{ atmId: { $exists: false } }, { atmId: '' }, { atmId: beforeAtm || '' }] }, { $set: { atmId: newAtm } }, sess())
      }
      r.history.unshift(hist(role, 'ATM ID entered', `${r.atmId || '—'} → ${newAtm}`))
      r.atmId = newAtm
    }
    if (next.techLive === 'Live' && !r.atmId) throw badRequest('Enter the ATM ID to mark Tech Live', undefined, 'ATM_ID_REQUIRED')
    if (next.cashLive === 'Live' && !r.atmId) throw badRequest('Enter the ATM ID to mark Cash Live', undefined, 'ATM_ID_REQUIRED')
    const prev = { ...r.activation }
    r.activation = { ...r.activation, ...Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)), crmReview: role === 'Franchise' && r.activation.crmReview === 'Correction Requested' ? 'Not Reviewed' : r.activation.crmReview }
    r.markModified('activation')
    r.history.unshift(hist(role, 'Operational activation updated', Object.entries(next).map(([k, v]) => `${k}: ${(prev as any)[k] || '—'} → ${String(v) || '—'}`).join(', ')))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: 'Activation updated', before: prev, after: r.activation })
    // tech / cash live drive the site's 1st Transaction step and the lifecycle — re-check them now, not on the next save
    await recomputeSteps(r.siteId)
    return r.toObject()
  })
}

export async function setFinalRemarks(installId: string, text: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId)
    assertEditable(r)
    r.finalRemarks = text
    r.history.unshift(hist('CRM', 'Final remarks updated (team-only)'))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: 'Final remarks updated' })
    return r.toObject()
  })
}

/** Sumit 8d8afe2 "Status Date" + "6. Engineers Contact Details" (team-side, editable until locked). */
export async function setFinalDetails(installId: string, next: { statusDate?: string; engineers?: Partial<InstallEngineers> }) {
  return withTransaction(async () => {
    const r = await loadInstall(installId)
    assertEditable(r)
    const cur = r.toObject()
    const prev = { statusDate: cur.statusDate ?? '', engineers: { ...(cur.engineers ?? {}) } }
    const changes: string[] = []
    if (next.statusDate !== undefined && next.statusDate !== prev.statusDate) {
      r.statusDate = next.statusDate
      changes.push(`Status Date: ${prev.statusDate || '—'} → ${next.statusDate || '—'}`)
    }
    if (next.engineers) {
      const eng: Partial<InstallEngineers> = { ...prev.engineers }
      for (const k of ENGINEER_FIELDS) {
        const v = next.engineers[k]
        if (v !== undefined && v !== (eng[k] ?? '')) {
          changes.push(`${k}: ${eng[k] || '—'} → ${v || '—'}`)
          eng[k] = v
        }
      }
      r.engineers = eng
      r.markModified('engineers')
    }
    if (!changes.length) return r.toObject()
    r.history.unshift(hist('CRM', 'Final status / engineers contact details updated', changes.join(', ')))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: 'Final details updated', before: prev, after: { statusDate: r.statusDate, engineers: r.engineers } })
    return r.toObject()
  })
}

export type PhotoInput = { stage: PhotoStage; itemKey: string; name: string; fileId?: string; source: InstallPhoto['source']; gps?: string; replacesId?: string; angle?: string; mime?: string; sizeKb?: number; hash?: string }
export async function addPhoto(installId: string, input: PhotoInput, role: ActorRole, frId?: string) {
  return withTransaction(async () => {
    // client 09.12.2026: the Documentation stage is view-only — every row is handled by its own department (Legal, Finance,
    // Onboarding GST, Apna App) and is read here live; nothing is set, uploaded or reviewed on the installation
    if (input.stage === 'documentation') throw badRequest('Documentation is view-only on the installation: it updates from Legal, Finance, Onboarding and Apna App', undefined, 'DOCS_READ_ONLY')
    const r = await loadInstall(installId, frId)
    assertEditable(r)
    const fr = role === 'Franchise'
    const a = currentActor()
    if (input.replacesId && !r.photos.some((p) => p.photoId === input.replacesId)) throw notFound('Photo to replace')
    // rule-based checks (type / size / count / angles / duplicate hash): errors block, warnings help the CRM reviewer
    const facts = await photoFacts(input)
    const checks = await checkPhoto(r, input, facts, (await getProjectSettings()).photo)
    const errors = checks.filter((c) => c.level === 'error')
    if (errors.length) throw badRequest(`Photo not accepted: ${errors.map((e) => e.message).join('; ')}`, { checks }, 'PHOTO_RULES')
    const photo: InstallPhoto = {
      photoId: `${installId}-PH${r.photos.length + 1}`, stage: input.stage, itemKey: input.itemKey, name: input.name, fileId: input.fileId, source: input.source, gps: input.gps,
      uploadedBy: a.name, uploadedByUserId: a.userId, uploadedByRole: role, uploadedAt: new Date(), review: fr ? 'Pending Review' : 'Accepted', reviewedBy: fr ? undefined : a.name, reviewedAt: fr ? undefined : new Date(), replacesId: input.replacesId,
      mime: facts.mime, sizeKb: facts.sizeKb, hash: facts.hash, angle: input.angle, checks,
    }
    if (input.replacesId) for (const p of r.photos) if (p.photoId === input.replacesId) p.replacedById = photo.photoId
    r.photos.push(photo)
    if (fr && input.stage !== 'activation' && r[input.stage]?.[input.itemKey]?.crmReview === 'Correction Requested') {
      r[input.stage] = { ...r[input.stage], [input.itemKey]: { ...r[input.stage][input.itemKey]!, crmReview: 'Not Reviewed' } }
      r.markModified(input.stage)
    }
    if (fr && input.stage === 'activation' && r.activation.crmReview === 'Correction Requested') {
      r.activation = { ...r.activation, crmReview: 'Not Reviewed' }
      r.markModified('activation')
    }
    r.history.unshift(hist(role, input.replacesId ? 'Photo replaced' : 'Photo uploaded', `${input.stage}/${input.itemKey} · ${input.name}${input.replacesId ? ` (replaces ${input.replacesId}; original kept)` : ''} · ${input.source}${input.gps ? ` · GPS ${input.gps}` : ''}`))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: input.replacesId ? 'Photo replaced' : 'Photo uploaded', after: photo })
    if (fr) {
      // §12 photo uploaded: submission confirmation to the franchise + CRM review alert
      const warn = checks.length ? ` · ${checks.length} automatic check note(s)` : ''
      await notifyFranchise(r, `Photo received for ${r.siteId} (${input.stage}/${input.itemKey}) — pending CRM review`)
      const { crm, pe } = await staffOf(r)
      await notifyStaff([crm ?? pe], installId, `New franchise photo on ${r.siteId}: ${input.stage}/${input.itemKey} — review pending${warn}`)
    }
    // an activation photo is the first-transaction slip (receipt / EJ log): the 1st Transaction step depends on it
    if (input.stage === 'activation') await recomputeSteps(r.siteId)
    return r.toObject()
  })
}

export async function reviewPhoto(installId: string, photoId: string, decision: 'Accepted' | 'Rejected', reason = '') {
  return withTransaction(async () => {
    const r = await loadInstall(installId)
    assertEditable(r)
    const p = r.photos.find((x) => x.photoId === photoId)
    if (!p) throw notFound('Photo')
    if (decision === 'Rejected' && !reason.trim()) throw badRequest('A rejection reason is required', undefined, 'REASON_REQUIRED')
    p.review = decision
    p.reviewedBy = currentActor().name
    p.reviewedAt = new Date()
    p.rejectReason = decision === 'Rejected' ? reason : undefined
    r.markModified('photos')
    if (decision === 'Rejected') {
      if (p.stage === 'activation') r.activation = { ...r.activation, crmReview: 'Correction Requested', crmRemark: reason }
      else r[p.stage] = { ...r[p.stage], [p.itemKey]: { ...(r[p.stage]?.[p.itemKey] ?? blank()), crmReview: 'Correction Requested', crmRemark: reason } }
      r.markModified(p.stage)
      r.status = 'Correction Requested'
    }
    r.history.unshift(hist('CRM', decision === 'Rejected' ? 'Photo rejected · correction requested' : 'Photo accepted', `${p.name}${reason ? `: ${reason}` : ''}`))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: `Photo ${decision.toLowerCase()}`, detail: reason || undefined, after: { photoId, review: decision } })
    if (decision === 'Rejected') await notifyFranchise(r, `Photo rejected for ${r.siteId}: ${reason} — please re-upload`)
    return r.toObject()
  })
}

/** Soft delete — the original upload, uploader and timestamp stay on the record. */
export async function deletePhoto(installId: string, photoId: string, reason: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId)
    assertEditable(r)
    const p = r.photos.find((x) => x.photoId === photoId)
    if (!p) throw notFound('Photo')
    p.deleted = { by: currentActor().name, at: new Date(), reason }
    r.markModified('photos')
    r.history.unshift(hist('CRM', 'Photo deleted (soft delete)', `${p.name} · uploaded by ${p.uploadedBy} · reason: ${reason}`))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: 'Photo deleted (soft)', detail: reason, before: p })
    return r.toObject()
  })
}

export async function reviewEntry(installId: string, stage: EntryStage | 'activation', key: string, decision: 'Verified' | 'Correction Requested', remark = '') {
  return withTransaction(async () => {
    // client 09.12.2026: the Documentation stage is view-only — every row is handled by its own department (Legal, Finance,
    // Onboarding GST, Apna App) and is read here live; nothing is set, uploaded or reviewed on the installation
    if ((stage as string) === 'documentation') throw badRequest('Documentation is view-only on the installation: it updates from Legal, Finance, Onboarding and Apna App', undefined, 'DOCS_READ_ONLY')
    const r = await loadInstall(installId)
    assertEditable(r)
    if (decision === 'Correction Requested' && !remark.trim()) throw badRequest('Enter the correction remark for the franchise', undefined, 'REASON_REQUIRED')
    if (stage === 'activation') r.activation = { ...r.activation, crmReview: decision, crmRemark: remark || undefined }
    else {
      if (!r[stage]?.[key]) throw notFound('Checklist item')
      r[stage] = { ...r[stage], [key]: { ...r[stage][key]!, crmReview: decision, crmRemark: remark || undefined } }
    }
    r.markModified(stage)
    if (decision === 'Correction Requested') r.status = 'Correction Requested'
    r.history.unshift(hist('CRM', decision === 'Verified' ? `Verified: ${stage}/${key}` : `Correction requested: ${stage}/${key}`, remark || undefined))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: `${stage}.${key} ${decision.toLowerCase()}`, detail: remark || undefined })
    if (decision === 'Correction Requested') await notifyFranchise(r, `Correction requested on ${r.siteId} (${stage}/${key}): ${remark}`)
    return r.toObject()
  })
}

export async function requestCorrection(installId: string, remark: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId)
    assertEditable(r)
    r.status = 'Correction Requested'
    r.history.unshift(hist('CRM', 'Correction requested from franchise', remark))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: 'Correction requested', detail: remark })
    const fr = await frInfo(r.frId)
    await emitWorkflow({ module: 'Site Installation', event: 'Return', refId: installId, frId: r.frId, vars: { ...varsFor(r, fr.name), Pending_Action: remark }, nextAction: { title: `Franchise correction pending – ${r.siteId}`, ownerId: crmOwner(r), dueHours: 48 } })
    await notifyRecipients({ module: 'Site Installation', refId: installId, text: `Correction requested on ${r.siteId}: ${remark}`, recipients: fr.recipients, push: true })
    return r.toObject()
  })
}

/** Franchise (mobile) submits / resubmits for CRM verification. */
export async function franchiseSubmit(installId: string, frId: string, remark = '') {
  return withTransaction(async () => {
    const r = await loadInstall(installId, frId)
    assertEditable(r)
    const openRejected = activePhotos(r).filter((p) => p.review === 'Rejected').length
    if (openRejected) throw conflict(`${openRejected} rejected photo(s) must be replaced before resubmitting`, 'REJECTED_PHOTOS')
    const resub = r.status === 'Correction Requested' || r.status === 'Rejected by Admin'
    r.status = 'Submitted by Franchise'
    r.franchiseSubmittedAt = new Date()
    r.history.unshift(hist('Franchise', resub ? 'Correction resubmitted for CRM verification' : 'Stage submitted for CRM verification', remark || undefined))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: 'Submitted by franchise', detail: remark || undefined })
    const fr = await frInfo(r.frId)
    await emitWorkflow({ module: 'Site Installation', event: 'Pending', refId: installId, frId: r.frId, vars: varsFor(r, fr.name), nextAction: { title: `CRM verification – franchise submission ${r.siteId}`, ownerId: crmOwner(r), dueHours: 24 } })
    // §12 stage submitted: confirmation to the franchise
    await notifyRecipients({ module: 'Site Installation', refId: installId, text: `Submission received for ${r.siteId} — sent to CRM for verification`, recipients: fr.recipients, push: true })
    return r.toObject()
  })
}

/** CRM submits the verified record to Admin (final checklist validation). */
export async function submitForApproval(installId: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId)
    assertEditable(r)
    const site = await liveSite(r.siteId)
    // documentation / TIS are re-read from Legal, Finance and the TIS register and saved with the submission
    const live = withLiveEntries(r.toObject() as InstallDoc, site)
    r.documentation = live.documentation
    r.readiness = live.readiness
    r.markModified('documentation')
    r.markModified('readiness')
    const issues = validateForSubmission(r.toObject() as InstallDoc, await getChecklists(), mandatoryStagesFor(await getProjectSettings(), site?.siteType))
    if (issues.length) throw badRequest(`Final checklist validation failed: ${issues[0]}${issues.length > 1 ? ` (+${issues.length - 1} more)` : ''}`, { issues }, 'VALIDATION_FAILED')
    const a = currentActor()
    r.status = 'Pending Admin Approval'
    r.approval = 'Pending'
    r.submittedBy = a.name
    r.submittedByUserId = a.userId
    r.submittedAt = new Date()
    r.history.unshift(hist('CRM', 'Verified record submitted for Admin approval'))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: 'Submitted for Admin approval' })
    const fr = await frInfo(r.frId)
    await emitWorkflow({ module: 'Site Installation', event: 'Submit', refId: installId, frId: r.frId, vars: varsFor(r, fr.name), nextAction: { title: `Admin approval – Site Installation ${r.siteId}`, ownerId: (await getConfig()).approverEmployeeId, dueHours: 48, priority: 'High' } })
    return r.toObject()
  })
}

/** Only approved data becomes authoritative Site Master data (§6.1 critical control). */
async function syncToSiteMaster(r: InstallDoc, cfg: Cfg) {
  const s = await Site.findOne({ siteId: r.siteId }, null, sess())
  if (!s) return
  const before = { installation: s.installation, operational: s.operational, modelNo: s.modelNo, steps: { siteSetup: s.steps?.siteSetup, assetsDelivery: s.steps?.assetsDelivery, firstTxn: s.steps?.firstTxn } }
  const by = currentActor().name
  const step = (st: StepState | undefined, done: boolean): StepState | undefined => (st && done ? { ...st, status: 'Completed', since: st.status === 'Completed' ? st.since : new Date(), updatedAt: new Date(), updatedBy: by, remark: `Synced from approved installation ${r.installId} v${r.versions.length}` } : st)
  const rc = stageCounts(r, 'readiness', cfg)
  const ec = stageCounts(r, 'equipment', cfg)
  s.installation = 'Completed'
  if (r.activation.cashLive === 'Live') s.operational = true
  // the ATM make picked in Equipment (ATM Machine Type) fills the Site Master model when it is still blank
  const make = r.equipment?.atm_type?.value?.trim()
  if (make && !s.modelNo) s.modelNo = make
  s.steps = { ...s.steps, siteSetup: step(s.steps.siteSetup, rc.done === rc.total)!, assetsDelivery: step(s.steps.assetsDelivery, ec.done === ec.total)!, firstTxn: step(s.steps.firstTxn, r.activation.cashLive === 'Live')! }
  s.markModified('steps')
  await s.save(sess())
  await audit({ entity: 'Site', ref: r.siteId, action: 'Approved installation synced', before, after: { installation: s.installation, operational: s.operational, modelNo: s.modelNo, steps: { siteSetup: s.steps.siteSetup, assetsDelivery: s.steps.assetsDelivery, firstTxn: s.steps.firstTxn } } })
}

/** Admin approves (lock + version + Site Master sync) or rejects (returned for correction). Maker-checker vs the submitter. */
export async function adminDecision(installId: string, decision: 'Approved' | 'Rejected', remarks: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId)
    if (r.status !== 'Pending Admin Approval') throw conflict('Record is not pending Admin approval', 'INVALID_STATE')
    assertNotOwnRecord({ submittedBy: r.submittedByUserId }, 'an installation')
    if (decision === 'Rejected' && !remarks.trim()) throw badRequest('Rejection remarks are required', undefined, 'REASON_REQUIRED')
    const a = currentActor()
    const fr = await frInfo(r.frId)
    if (decision === 'Rejected') {
      r.status = 'Rejected by Admin'
      r.approval = 'Rejected'
      r.adminRemarks = remarks
      r.history.unshift(hist('Admin', 'Admin rejected', remarks))
      await r.save(sess())
      await audit({ entity: 'SiteInstallation', ref: installId, action: 'Installation rejected by Admin', detail: remarks })
      // §17 the rejected record goes back to the user who submitted it (else the record's CRM / Project Executive)
      const submitter = r.submittedByUserId ? await User.findOne({ userId: r.submittedByUserId }, { employeeId: 1 }, sess()).lean() : null
      const back = (submitter?.employeeId && (await activeEmployee(submitter.employeeId))?.employeeId) || crmOwner(r)
      await emitWorkflow({ module: 'Site Installation', event: 'Reject', refId: installId, frId: r.frId, vars: { ...varsFor(r, fr.name), Pending_Action: remarks }, nextAction: { title: `CRM correction task – Admin rejected ${r.siteId}`, ownerId: back, dueHours: 48 } })
      await notifyRecipients({ module: 'Site Installation', refId: installId, text: `Admin returned ${r.siteId} for correction: ${remarks}`, recipients: fr.recipients, push: true })
      return r.toObject()
    }
    const now = new Date()
    const { versions: _v, history: _h, ...snap } = r.toObject()
    r.versions.push({ version: r.versions.length + 1, approvedAt: now, approvedBy: a.name, remarks, snapshot: JSON.parse(JSON.stringify(snap)) })
    r.status = 'Approved'
    r.approval = 'Approved'
    r.approvedBy = a.name
    r.approvedAt = now
    r.adminRemarks = remarks
    r.locked = true
    r.history.unshift(hist('Admin', `Admin approved · data locked (v${r.versions.length})`, remarks || undefined))
    await r.save(sess())
    await syncToSiteMaster(r.toObject(), await getChecklists())
    await recomputeSteps(r.siteId)
    await audit({ entity: 'SiteInstallation', ref: installId, action: `Installation approved and locked (v${r.versions.length})`, detail: remarks || undefined })
    await emitWorkflow({ module: 'Site Installation', event: 'Approve', refId: installId, frId: r.frId, vars: { ...varsFor(r, fr.name), Current_Status: 'Approved' } })
    await notifyRecipients({ module: 'Site Installation', refId: installId, text: `Final approval: ${r.siteId} installation approved`, recipients: fr.recipients, push: true })
    // §12 admin approved: CRM and the relevant hierarchy informed
    const { crm, pe } = await staffOf(r)
    await notifyStaff([crm, pe, ...(crm?.reportsTo ? [await activeEmployee(crm.reportsTo)] : [])], installId, `Site ${r.siteId} installation approved by ${a.name} and locked (v${r.versions.length})`)
    return r.toObject()
  })
}

/** Controlled reopen — Admin, reason mandatory; the approved version stays in the version history. */
export async function reopenRecord(installId: string, reason: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId)
    if (!r.locked) throw conflict('Record is not locked', 'INVALID_STATE')
    const last = r.versions[r.versions.length - 1]
    if (last) {
      last.reopenedAt = new Date()
      last.reopenedBy = currentActor().name
      last.reopenReason = reason
      r.markModified('versions')
    }
    r.status = 'Reopened'
    r.approval = 'Not Submitted'
    r.locked = false
    r.history.unshift(hist('Admin', 'Reopened for amendment', reason))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: 'Installation reopened', detail: reason })
    const fr = await frInfo(r.frId)
    await emitWorkflow({ module: 'Site Installation', event: 'Return', refId: installId, frId: r.frId, vars: { ...varsFor(r, fr.name), Pending_Action: reason }, nextAction: { title: `Amendment after reopen – ${r.siteId}`, ownerId: crmOwner(r), dueHours: 72 } })
    return r.toObject()
  })
}

/** The "Initial readiness checklist pending" task (opened at installation start) closes once the readiness stage is
 * complete — TIS Status read live from the register — so it no longer counts as open work. */
async function closeReadinessTask(r: InstallDoc, cfg: Cfg) {
  const c = stageCounts(withLiveEntries(r, await liveSite(r.siteId)), 'readiness', cfg)
  if (c.done < c.total) return 0
  const open = await Task.find({ module: 'Site Installation', refId: r.installId, title: /^Initial readiness checklist pending/, status: { $in: ['Pending', 'In Progress', 'Overdue'] } }, null, sess())
  for (const t of open) {
    t.status = 'Completed'
    t.completedAt = new Date()
    t.history.push({ at: new Date(), by: currentActor().name || 'System', text: 'Completed automatically: initial readiness checklist complete' })
    await t.save(sess())
  }
  return open.length
}

/** Move open Site Installation tasks of a record from one employee to another (audited on the task). */
async function moveOpenTasks(refIds: string[], from: string | undefined, to: string, why: string) {
  if (!from || from === to || !refIds.length) return 0
  const res = await Task.updateMany(
    { module: 'Site Installation', refId: { $in: refIds }, assignedTo: from, status: { $in: ['Pending', 'In Progress', 'Overdue'] } },
    { assignedTo: to, $push: { history: { at: new Date(), by: currentActor().name, text: `Reassigned ${from} → ${to}: ${why}` } } },
    sess(),
  )
  return res.modifiedCount
}

export async function reassignInstall(installId: string, field: 'executive' | 'crmExecutive', to: string, reason: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId)
    if (r.locked) throw conflict('Record is locked', 'LOCKED')
    const idField = field === 'executive' ? 'executiveId' : 'crmExecutiveId'
    const emp = await resolveExecutive(to, field === 'executive' ? 'Project Executive' : 'CRM Executive')
    if (r[idField] === emp.employeeId) throw badRequest('No change', undefined, 'NO_CHANGE')
    const from = r[field]
    const fromId = r[idField]
    r[field] = emp.name
    r[idField] = emp.employeeId
    r.history.unshift(hist('CRM', field === 'executive' ? 'Project Executive changed' : 'CRM Executive changed', `${from}${fromId ? ` (${fromId})` : ''} → ${emp.name} (${emp.employeeId}): ${reason}`))
    await r.save(sess())
    const moved = await moveOpenTasks([installId], fromId, emp.employeeId, reason)
    await audit({ entity: 'SiteInstallation', ref: installId, action: `${field} reassigned`, detail: `${reason}${moved ? ` · ${moved} open task(s) moved` : ''}`, before: { [field]: from, [idField]: fromId }, after: { [field]: emp.name, [idField]: emp.employeeId } })
    await notifyStaff([emp], installId, `You are now the ${field === 'executive' ? 'Project Executive' : 'CRM Executive'} for ${r.siteId} (${installId})`)
    return r.toObject()
  })
}

/**
 * Employee replacement (§8.3): every open installation and project assigned to `fromId` moves to `toId`, and their
 * open Site Installation tasks are reassigned. History stays on each record.
 */
export async function replaceExecutive(fromId: string, toRef: string, reason: string) {
  return withTransaction(async () => {
    const from = await Employee.findOne({ employeeId: fromId }, { employeeId: 1, name: 1 }, sess()).lean()
    if (!from) throw badRequest(`Employee ${fromId} not found`, undefined, 'EMPLOYEE_NOT_FOUND')
    const to = await resolveExecutive(toRef)
    if (to.employeeId === fromId) throw badRequest('Replacement must be a different employee', undefined, 'INVALID_REPLACEMENT')
    const roles = (await getProjectSettings()).functionalRoles[to.employeeId] ?? []
    const open = await SiteInstallation.find({ locked: false, status: { $ne: 'Approved' }, $or: [{ executiveId: fromId }, { crmExecutiveId: fromId }] }, null, sess())
    let installs = 0
    for (const r of open) {
      for (const [field, idField, role] of [['executive', 'executiveId', 'Project Executive'], ['crmExecutive', 'crmExecutiveId', 'CRM Executive']] as const) {
        if (r[idField] !== fromId) continue
        if (!roles.includes(role)) throw badRequest(`${to.name} (${to.employeeId}) does not have the ${role} role`, { employeeId: to.employeeId, role }, 'FUNCTIONAL_ROLE_MISSING')
        r[field] = to.name
        r[idField] = to.employeeId
        r.history.unshift(hist('CRM', `${role} replaced`, `${from.name} (${fromId}) → ${to.name} (${to.employeeId}): ${reason}`))
      }
      await r.save(sess())
      installs++
    }
    const projects = await BizProject.find({ executiveId: fromId, closure: { $exists: false } }, null, sess())
    for (const p of projects) {
      p.ownership.unshift({ at: new Date(), by: currentActor().name, field: 'Project Executive', from: p.executive, to: `${to.name} (${to.employeeId})`, reason })
      p.executive = to.name
      p.executiveId = to.employeeId
      await p.save(sess())
    }
    const tasks = await moveOpenTasks(open.map((r) => r.installId), fromId, to.employeeId, reason)
    await audit({ entity: 'Employee', ref: fromId, action: 'Project / installation work reassigned', detail: `${fromId} → ${to.employeeId}: ${reason} · ${installs} installation(s), ${projects.length} project(s), ${tasks} open task(s)` })
    return { from: fromId, to: to.employeeId, installations: installs, projects: projects.length, tasks }
  })
}

/** CRM desk role list: the legacy rule of catalogue key projects.crm-desk (routes use requireAccess). */

/**
 * Migration (idempotent): older projects / installations carry only executive NAMES. Link each name to the active
 * employee with exactly that name (ids are what tasks, e-mails and record scope follow). Unmatched names stay as text.
 */
export async function backfillExecutiveIds() {
  const emps = await Employee.find({ status: 'Active' }, { employeeId: 1, name: 1 }).lean()
  const byName = new Map<string, string | null>()
  for (const e of emps) byName.set(e.name.toLowerCase(), byName.has(e.name.toLowerCase()) ? null : e.employeeId) // ambiguous names are skipped
  const idOf = (n?: string) => (n ? byName.get(n.toLowerCase()) ?? undefined : undefined)
  let projects = 0
  let installs = 0
  for (const p of await BizProject.find({ executiveId: { $exists: false }, executive: { $nin: ['', 'Unassigned'] } }, { siteId: 1, executive: 1 }).lean()) {
    const id = idOf(p.executive)
    if (id) projects += (await BizProject.updateOne({ siteId: p.siteId, executiveId: { $exists: false } }, { $set: { executiveId: id } }, { timestamps: false })).modifiedCount
  }
  for (const r of await SiteInstallation.find({ $or: [{ executiveId: { $exists: false } }, { crmExecutiveId: { $exists: false } }] }, { installId: 1, executive: 1, crmExecutive: 1, executiveId: 1, crmExecutiveId: 1 }).lean()) {
    const set: Record<string, string> = {}
    if (!r.executiveId && idOf(r.executive)) set.executiveId = idOf(r.executive)!
    if (!r.crmExecutiveId && idOf(r.crmExecutive)) set.crmExecutiveId = idOf(r.crmExecutive)!
    if (Object.keys(set).length) installs += (await SiteInstallation.updateOne({ installId: r.installId }, { $set: set }, { timestamps: false })).modifiedCount
  }
  return { projects, installs }
}
