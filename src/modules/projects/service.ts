import type { Role } from '../../config/constants.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { DAY } from '../../lib/misc.js'
import { audit } from '../audit/service.js'
import { Franchise } from '../franchises/model.js'
import { COMPLETION_STEPS, Site, type SiteDoc, type StepState } from '../sites/model.js'
import { User } from '../users/model.js'
import { assertNotOwnRecord, emitWorkflow } from '../workflow/service.js'
import { bizId, isoDay, notifyRecipients, resolveSite } from './common.js'
import {
  BizProject, DEFAULT_CHECKLISTS, DOC_FIELDS, InstallChecklistConfig, ProjectEvent, SiteInstallation, STAGES,
  type ActorRole, type ChecklistEntry, type ChecklistItem, type EntryStage, type InstallDoc, type InstallPhoto, type Lifecycle, type PhotoStage, type ProjectDoc, type StageKey,
} from './model.js'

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

const NON_AGREEMENT_LEGAL = ['LOI', 'Affidavit', 'KYC', 'PVC'] as const
export const completionOf = (s: Pick<SiteDoc, 'steps'>) => {
  const done = COMPLETION_STEPS.filter((c) => s.steps?.[c.key]?.status === 'Completed').length
  return { done, total: COMPLETION_STEPS.length, pct: Math.round((done / COMPLETION_STEPS.length) * 100), complete: done === COMPLETION_STEPS.length }
}

export function pendingOf(site: SiteDoc, install?: InstallDoc, cfg?: Pick<typeof DEFAULT_CHECKLISTS, 'readiness' | 'equipment'>) {
  const out: string[] = []
  if (NON_AGREEMENT_LEGAL.some((d) => site.legal?.[d]?.final !== 'Complete')) out.push('Legal – Incomplete')
  if (site.legal?.Agreement?.final !== 'Complete') out.push('Agreement – Incomplete')
  const instPending = install ? install.status !== 'Approved' : site.steps?.siteSetup?.status !== 'Completed' || site.steps?.assetsDelivery?.status !== 'Completed'
  if (instPending) out.push('Site Installation – Incomplete')
  const docC = install && cfg ? stageCounts(install, 'documentation', cfg) : undefined
  if (site.steps?.tis?.status !== 'Completed' || site.steps?.final?.status !== 'Completed' || (install && install.status !== 'Approved' && docC && docC.done < docC.total)) out.push('Documentation – Incomplete')
  if (site.steps?.accountMapping?.status !== 'Completed' || site.steps?.sdMapping?.status !== 'Completed' || site.account?.approval !== 'Approved') out.push('Account Setup – Incomplete')
  return out
}

export function lifecycleOf(p: Pick<ProjectDoc, 'closure' | 'startDate' | 'targetDate'>, site: SiteDoc, install?: InstallDoc, now = Date.now()): Lifecycle {
  if (p.closure?.status === 'Archived') return 'Archived'
  if (p.closure?.status === 'Closed') return 'Closed'
  if (completionOf(site).complete && (!install || install.status === 'Approved')) return 'Completed'
  if (!p.startDate && !install) return 'Pipeline'
  const overdue = new Date(p.targetDate).getTime() < now
  const blocked =
    Object.values(site.steps ?? {}).some((s) => s.status === 'On Hold') ||
    Object.values(site.legal ?? {}).some((l) => l.verification === 'Rejected' || l.verification === 'Re-upload Required') ||
    install?.status === 'Rejected by Admin' ||
    install?.status === 'Correction Requested'
  return overdue || blocked ? 'Incomplete' : 'Active'
}

/** Site Master register rows (§4.5): site + project overlay + latest installation, lifecycle and pending categories. */
export async function projectRows(filter: { frId?: string; state?: string; siteId?: string } = {}) {
  const siteFilter = Object.fromEntries(Object.entries(filter).filter(([, v]) => v))
  const [sites, projects, installs, cfg] = await Promise.all([
    Site.find(siteFilter).lean<SiteDoc[]>(),
    BizProject.find(filter.siteId ? { siteId: filter.siteId } : {}).lean(),
    SiteInstallation.find(filter.siteId ? { siteId: filter.siteId } : {}).sort('startedAt').lean<InstallDoc[]>(),
    getChecklists(),
  ])
  const pMap = new Map(projects.map((p) => [p.siteId, p]))
  const iMap = new Map<string, InstallDoc>()
  for (const r of installs) {
    const cur = iMap.get(r.siteId)
    if (!cur || (r.status !== 'Approved') || cur.status === 'Approved') iMap.set(r.siteId, r)
  }
  const frs = new Map((await Franchise.find({ frId: { $in: [...new Set(sites.map((s) => s.frId))] } }, { frId: 1, name: 1 }).lean()).map((f) => [f.frId, f.name]))
  const now = Date.now()
  return sites.map((site) => {
    const p = pMap.get(site.siteId) ?? { ...defaultProject(site), createdAt: site.createdAt, updatedAt: site.updatedAt }
    const install = iMap.get(site.siteId)
    const lifecycle = lifecycleOf(p, site, install, now)
    return {
      projectId: p.projectId, siteId: site.siteId, atmId: site.atmId, frId: site.frId, franchise: frs.get(site.frId) ?? site.frId, location: `${site.district}, ${site.state}`, model: site.siteType,
      loiNumber: p.loiNumber, siteName: p.siteName, siteCategory: p.siteCategory, siteOwner: p.siteOwner, executive: p.executive, startDate: p.startDate, targetDate: p.targetDate, closure: p.closure,
      lifecycle, pending: ['Completed', 'Closed', 'Archived'].includes(lifecycle) ? [] : pendingOf(site, install, cfg), completionPct: completionOf(site).pct,
      installation: install ? { installId: install.installId, status: install.status, approval: install.approval } : null,
      createdAt: p.createdAt ?? site.createdAt, createdBy: p.createdBy ?? site.createdBy ?? 'Master Data',
    }
  })
}

type EditableFields = Partial<Pick<ProjectDoc, 'loiNumber' | 'siteName' | 'siteCategory' | 'startDate' | 'targetDate'>>
export async function saveProject(siteId: string, next: EditableFields) {
  return withTransaction(async () => {
    const p = await ensureProject(siteId)
    if (next.loiNumber !== undefined) {
      const loi = next.loiNumber.trim()
      if (!loi) throw badRequest('LOI Number is required', undefined, 'LOI_REQUIRED')
      const rx = new RegExp(`^${loi.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
      if (await BizProject.exists({ siteId: { $ne: siteId }, loiNumber: rx }).session(sess().session ?? null)) throw conflict(`LOI Number ${loi} is already used by another site`, 'LOI_TAKEN')
      next.loiNumber = loi
    }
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
    if (from === to) throw badRequest('No change', undefined, 'NO_CHANGE')
    const a = currentActor()
    p.ownership.unshift({ at: new Date(), by: a.name, field, from, to, reason })
    if (field === 'Project Executive') p.executive = to
    else p.siteOwner = to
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
  const [row] = await projectRows({ siteId })
  if (!row) throw notFound('Project')
  const p = await BizProject.findOne({ siteId }).lean()
  return { ...row, ownership: p?.ownership ?? [], events: await ProjectEvent.find({ siteId }).sort('-at').limit(200).lean(), installations: await SiteInstallation.find({ siteId }, { installId: 1, status: 1, approval: 1, startedAt: 1, approvedAt: 1, versions: 1 }).lean() }
}

// ══════════════════════════════ Site Installation ══════════════════════════════

export async function getChecklists() {
  const c = await InstallChecklistConfig.findById('default', null, sess()).lean()
  return c ?? { _id: 'default', ...DEFAULT_CHECKLISTS, version: 1 }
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
export const isNA = (s?: string) => s === 'N/A'
export const isDone = (s?: string) => !!s && s !== 'Pending' && s !== 'N/A' && s !== 'Submitted'
type Cfg = Pick<typeof DEFAULT_CHECKLISTS, 'readiness' | 'equipment'>
const items = (cfg: Cfg, stage: 'readiness' | 'equipment') => cfg[stage].filter((i) => i.active)
export const activePhotos = (r: Pick<InstallDoc, 'photos'>, stage?: PhotoStage, itemKey?: string) => r.photos.filter((p) => !p.deleted && !p.replacedById && (!stage || p.stage === stage) && (!itemKey || p.itemKey === itemKey))

export function stageCounts(r: InstallDoc, stage: EntryStage, cfg: Cfg) {
  const keys = stage === 'documentation' ? DOC_FIELDS.map((d) => d.key) : items(cfg, stage).filter((i) => i.mandatory).map((i) => i.key)
  const entries = keys.map((k) => r[stage]?.[k] ?? blank())
  const applicable = entries.filter((e) => !isNA(e.status))
  const done = applicable.filter((e) => isDone(e.status)).length
  return { done, total: applicable.length, pct: applicable.length ? Math.round((done / applicable.length) * 100) : 100 }
}
export const activationDone = (r: InstallDoc) => r.activation.techLive === 'Live' && !!r.activation.techLiveDate && r.activation.cashLive === 'Live' && !!r.activation.cashLiveDate && activePhotos(r, 'activation').length > 0
function hasCorrection(r: InstallDoc, stage: PhotoStage) {
  const entries: { crmReview: ItemReview }[] = stage === 'activation' ? [r.activation] : Object.values(r[stage] ?? {})
  return entries.some((e) => e.crmReview === 'Correction Requested') || activePhotos(r, stage).some((p) => p.review === 'Rejected')
}
type ItemReview = ChecklistEntry['crmReview']
export function stageState(r: InstallDoc, stage: StageKey, cfg: Cfg): 'Complete' | 'In Progress' | 'Correction' | 'Not Started' {
  if (stage === 'info') return 'Complete'
  if (stage === 'final') return r.approval === 'Approved' ? 'Complete' : r.approval === 'Pending' ? 'In Progress' : r.approval === 'Rejected' ? 'Correction' : 'Not Started'
  if (hasCorrection(r, stage)) return 'Correction'
  if (stage === 'activation') return activationDone(r) ? 'Complete' : r.activation.techLive === 'Live' || r.activation.cashLive === 'Live' || activePhotos(r, 'activation').length ? 'In Progress' : 'Not Started'
  const c = stageCounts(r, stage, cfg)
  return c.done === c.total ? 'Complete' : c.done > 0 ? 'In Progress' : 'Not Started'
}
export function installCompletion(r: InstallDoc, cfg: Cfg) {
  const [a, b, c] = (['readiness', 'equipment', 'documentation'] as const).map((s) => stageCounts(r, s, cfg))
  const act = (r.activation.techLive === 'Live' ? 1 : 0) + (r.activation.cashLive === 'Live' ? 1 : 0)
  const done = a!.done + b!.done + c!.done + act
  const total = a!.total + b!.total + c!.total + 2
  return { done, total, pct: total ? Math.round((done / total) * 100) : 0 }
}
export function validateForSubmission(r: InstallDoc, cfg: Cfg): string[] {
  const out: string[] = []
  for (const s of ['readiness', 'equipment', 'documentation'] as const) {
    const c = stageCounts(r, s, cfg)
    if (c.done < c.total) out.push(`${STAGES.find((x) => x.key === s)!.label}: ${c.total - c.done} mandatory item(s) pending`)
  }
  if (!activationDone(r)) out.push('Operational Activation: Tech Live and Cash Live (with dates) and an activation proof are required')
  for (const s of ['readiness', 'equipment', 'documentation', 'activation'] as const) if (hasCorrection(r, s)) out.push(`${STAGES.find((x) => x.key === s)!.label}: open correction or rejected photo`)
  const unreviewed = activePhotos(r).filter((p) => p.review === 'Pending Review').length
  if (unreviewed) out.push(`${unreviewed} photo(s) not yet reviewed by CRM`)
  for (const stage of ['readiness', 'equipment'] as const)
    for (const i of items(cfg, stage).filter((x) => x.mandatory && x.photos === 'Multiple')) {
      const e = r[stage]?.[i.key]
      if (e && isDone(e.status) && !activePhotos(r, stage, i.key).some((p) => p.review === 'Accepted')) out.push(`${i.label}: at least one accepted photo is required`)
    }
  return out
}

/** Computed view of an installation record (stage states, completion, current stage, validation). */
export async function decorate(r: InstallDoc, forFranchise = false) {
  const cfg = await getChecklists()
  const stages = STAGES.map((s) => ({ ...s, state: stageState(r, s.key, cfg) }))
  const out = {
    ...r,
    stages,
    currentStage: stages.find((s) => s.state !== 'Complete') ?? stages[5],
    completion: installCompletion(r, cfg),
    overall: (['readiness', 'equipment', 'documentation'] as const).every((s) => { const c = stageCounts(r, s, cfg); return c.done === c.total }) && activationDone(r) ? 'Complete' : 'Incomplete',
    validation: validateForSubmission(r, cfg),
    checklists: { readiness: items(cfg, 'readiness'), equipment: items(cfg, 'equipment'), documentation: DOC_FIELDS },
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

/** §5.2 — never creates a duplicate: returns the running record if the site already has one. */
export async function startInstallation(siteRef: string, input: { executive: string; crmExecutive: string; targetDate: string }) {
  return withTransaction(async () => {
    const site = await resolveSite(siteRef)
    const existing = await SiteInstallation.findOne({ siteId: site.siteId, status: { $ne: 'Approved' } }, null, sess()).lean()
    if (existing) return { record: existing, existed: true }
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
        installId, siteId: site.siteId, atmId: site.atmId, frId: site.frId, executive: input.executive, crmExecutive: input.crmExecutive, startedAt: new Date(), startedBy: currentActor().name, targetDate: input.targetDate,
        readiness: Object.fromEntries(items(cfg, 'readiness').map((i) => [i.key, blank()])),
        equipment: Object.fromEntries(items(cfg, 'equipment').map((i) => [i.key, blank(i.mandatory ? 'Pending' : 'N/A')])),
        documentation: Object.fromEntries(DOC_FIELDS.map((d) => [d.key, { ...blank(pre(d.key)), value: d.key === 'payout' && pre(d.key) === 'Complete' ? site.payout?.accountNo.replace(/\d(?=\d{4})/g, 'X') : undefined }])),
        activation: { techLive: 'Pending', techLiveDate: '', cashLive: 'Pending', cashLiveDate: '', projectionDate: input.targetDate, remarks: '', crmReview: 'Not Reviewed' },
        photos: [], finalRemarks: '', status: 'In Progress', approval: 'Not Submitted', locked: false, versions: [],
        history: [hist('CRM', 'Installation started', `Linked to Site Master ${site.siteId} · Executive ${input.executive} · CRM ${input.crmExecutive}`)],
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
    if (!p.startDate) {
      p.startDate = isoDay()
      await p.save(sess())
      await projectEvent(site.siteId, p.projectId, 'Project execution started', `Installation ${installId} initiated`)
    }
    await audit({ entity: 'SiteInstallation', ref: installId, action: 'Installation started', after: rec!.toObject() })
    const fr = await frInfo(site.frId)
    await emitWorkflow({ module: 'Site Installation', event: 'Assign', refId: installId, frId: site.frId, vars: varsFor(rec!, fr.name), nextAction: { title: `Initial readiness checklist pending – ${site.siteId}`, ownerId: 'EMP-005', dueHours: 72 } })
    await notifyRecipients({ module: 'Site Installation', refId: installId, text: `New site available: ${site.siteId} — please update the Initial Readiness checklist`, recipients: fr.recipients, push: true })
    return { record: rec!.toObject(), existed: false }
  })
}

export async function updateEntry(installId: string, stage: EntryStage, key: string, next: Partial<Pick<ChecklistEntry, 'status' | 'value' | 'franchiseRemark'>>, role: ActorRole, frId?: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId, frId)
    assertEditable(r)
    const cfg = await getChecklists()
    const ck = stage === 'documentation' ? undefined : items(cfg, stage).find((i) => i.key === key)
    const item: { label: string } | undefined = stage === 'documentation' ? DOC_FIELDS.find((d) => d.key === key) : ck
    if (!item) throw notFound('Checklist item')
    if (next.status && ck && !ck.statuses.includes(next.status) && !(ck.statuses.includes('Company name') && next.status !== 'N/A')) throw badRequest(`Status must be one of: ${ck.statuses.join(', ')}`, undefined, 'INVALID_STATUS')
    if (next.status && stage === 'documentation' && !['Pending', 'Submitted', 'Complete', 'N/A'].includes(next.status)) throw badRequest('Invalid documentation status', undefined, 'INVALID_STATUS')
    const prev: ChecklistEntry = r[stage]?.[key] ?? blank()
    const statusChanged = next.status !== undefined && next.status !== prev.status
    const review: ItemReview = role === 'Franchise' && (prev.crmReview === 'Correction Requested' || (prev.crmReview === 'Verified' && statusChanged)) ? 'Not Reviewed' : prev.crmReview
    r[stage] = { ...r[stage], [key]: { ...prev, ...Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)), crmReview: review, updatedBy: currentActor().name, updatedAt: new Date() } }
    r.markModified(stage)
    if (r.status === 'Submitted by Franchise' && role === 'Franchise') r.status = 'In Progress'
    const changes = [statusChanged ? `${prev.status} → ${next.status}` : '', next.value !== undefined && next.value !== prev.value ? `value "${next.value}"` : ''].filter(Boolean).join(', ')
    if (changes || next.franchiseRemark) r.history.unshift(hist(role, `${item.label} updated`, changes || `Remark: ${next.franchiseRemark}`))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: `${stage}.${key} updated`, before: { [key]: prev }, after: { [key]: r[stage][key] } })
    return r.toObject()
  })
}

export async function updateActivation(installId: string, next: Partial<Omit<InstallDoc['activation'], 'crmReview' | 'crmRemark'>>, role: ActorRole, frId?: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId, frId)
    assertEditable(r)
    const prev = { ...r.activation }
    r.activation = { ...r.activation, ...Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)), crmReview: role === 'Franchise' && r.activation.crmReview === 'Correction Requested' ? 'Not Reviewed' : r.activation.crmReview }
    r.markModified('activation')
    r.history.unshift(hist(role, 'Operational activation updated', Object.entries(next).map(([k, v]) => `${k}: ${(prev as any)[k] || '—'} → ${String(v) || '—'}`).join(', ')))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: 'Activation updated', before: prev, after: r.activation })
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

export async function addPhoto(installId: string, input: { stage: PhotoStage; itemKey: string; name: string; fileId?: string; source: InstallPhoto['source']; gps?: string; replacesId?: string }, role: ActorRole, frId?: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId, frId)
    assertEditable(r)
    const fr = role === 'Franchise'
    const a = currentActor()
    if (input.replacesId && !r.photos.some((p) => p.photoId === input.replacesId)) throw notFound('Photo to replace')
    const photo: InstallPhoto = {
      photoId: `${installId}-PH${r.photos.length + 1}`, stage: input.stage, itemKey: input.itemKey, name: input.name, fileId: input.fileId, source: input.source, gps: input.gps,
      uploadedBy: a.name, uploadedByUserId: a.userId, uploadedByRole: role, uploadedAt: new Date(), review: fr ? 'Pending Review' : 'Accepted', reviewedBy: fr ? undefined : a.name, reviewedAt: fr ? undefined : new Date(), replacesId: input.replacesId,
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
    await emitWorkflow({ module: 'Site Installation', event: 'Return', refId: installId, frId: r.frId, vars: { ...varsFor(r, fr.name), Pending_Action: remark }, nextAction: { title: `Franchise correction pending – ${r.siteId}`, ownerId: 'EMP-005', dueHours: 48 } })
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
    await emitWorkflow({ module: 'Site Installation', event: 'Pending', refId: installId, frId: r.frId, vars: varsFor(r, fr.name), nextAction: { title: `CRM verification – franchise submission ${r.siteId}`, ownerId: 'EMP-005', dueHours: 24 } })
    return r.toObject()
  })
}

/** CRM submits the verified record to Admin (final checklist validation). */
export async function submitForApproval(installId: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId)
    assertEditable(r)
    const issues = validateForSubmission(r, await getChecklists())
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
    await emitWorkflow({ module: 'Site Installation', event: 'Submit', refId: installId, frId: r.frId, vars: varsFor(r, fr.name), nextAction: { title: `Admin approval – Site Installation ${r.siteId}`, ownerId: 'EMP-002', dueHours: 48, priority: 'High' } })
    return r.toObject()
  })
}

/** Only approved data becomes authoritative Site Master data (§6.1 critical control). */
async function syncToSiteMaster(r: InstallDoc, cfg: Cfg) {
  const s = await Site.findOne({ siteId: r.siteId }, null, sess())
  if (!s) return
  const before = { installation: s.installation, operational: s.operational, steps: { siteSetup: s.steps?.siteSetup, assetsDelivery: s.steps?.assetsDelivery, firstTxn: s.steps?.firstTxn } }
  const by = currentActor().name
  const step = (st: StepState | undefined, done: boolean): StepState | undefined => (st && done ? { ...st, status: 'Completed', since: st.status === 'Completed' ? st.since : new Date(), updatedAt: new Date(), updatedBy: by, remark: `Synced from approved installation ${r.installId} v${r.versions.length}` } : st)
  const rc = stageCounts(r, 'readiness', cfg)
  const ec = stageCounts(r, 'equipment', cfg)
  s.installation = 'Completed'
  if (r.activation.cashLive === 'Live') s.operational = true
  s.steps = { ...s.steps, siteSetup: step(s.steps.siteSetup, rc.done === rc.total)!, assetsDelivery: step(s.steps.assetsDelivery, ec.done === ec.total)!, firstTxn: step(s.steps.firstTxn, r.activation.cashLive === 'Live')! }
  s.markModified('steps')
  await s.save(sess())
  await audit({ entity: 'Site', ref: r.siteId, action: 'Approved installation synced', before, after: { installation: s.installation, operational: s.operational, steps: { siteSetup: s.steps.siteSetup, assetsDelivery: s.steps.assetsDelivery, firstTxn: s.steps.firstTxn } } })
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
      await emitWorkflow({ module: 'Site Installation', event: 'Reject', refId: installId, frId: r.frId, vars: { ...varsFor(r, fr.name), Pending_Action: remarks }, nextAction: { title: `CRM correction task – Admin rejected ${r.siteId}`, ownerId: 'EMP-005', dueHours: 48 } })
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
    await audit({ entity: 'SiteInstallation', ref: installId, action: `Installation approved and locked (v${r.versions.length})`, detail: remarks || undefined })
    await emitWorkflow({ module: 'Site Installation', event: 'Approve', refId: installId, frId: r.frId, vars: { ...varsFor(r, fr.name), Current_Status: 'Approved' } })
    await notifyRecipients({ module: 'Site Installation', refId: installId, text: `Final approval: ${r.siteId} installation approved`, recipients: fr.recipients, push: true })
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
    await emitWorkflow({ module: 'Site Installation', event: 'Return', refId: installId, frId: r.frId, vars: { ...varsFor(r, fr.name), Pending_Action: reason }, nextAction: { title: `Amendment after reopen – ${r.siteId}`, ownerId: 'EMP-005', dueHours: 72 } })
    return r.toObject()
  })
}

export async function reassignInstall(installId: string, field: 'executive' | 'crmExecutive', to: string, reason: string) {
  return withTransaction(async () => {
    const r = await loadInstall(installId)
    if (r.locked) throw conflict('Record is locked', 'LOCKED')
    const from = r[field]
    r[field] = to
    r.history.unshift(hist('CRM', field === 'executive' ? 'Project Executive changed' : 'CRM Executive changed', `${from} → ${to}: ${reason}`))
    await r.save(sess())
    await audit({ entity: 'SiteInstallation', ref: installId, action: `${field} reassigned`, detail: reason, before: { [field]: from }, after: { [field]: to } })
    return r.toObject()
  })
}

/** Role helpers used by the routes. */
export function crmGuard(role: Role) {
  if (!CRM_ROLES.includes(role)) throw forbidden('Only CRM / Project Executive or Admin can do this.', 'ROLE_REQUIRED', { roles: CRM_ROLES })
}
