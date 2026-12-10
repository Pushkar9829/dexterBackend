/**
 * Site flow (08.12.2026): Site Master `steps` is the single scoreboard of the franchise → site installation → Apna App
 * flow. Each step belongs to one module and is completed by that module's own approval — never by a person ticking it
 * in Site Master. Every owning module calls `recomputeSteps(siteId)` after it saves; the function re-derives every
 * step from its source of truth, so it is idempotent and also serves as the backfill / "Re-check steps" action.
 *
 * Step → source
 *   onboarding       the franchise application that created the site is Approved
 *   projectMapping   project ID + project type + plan are set AND the project is initiated (LOI verified — UAT 08.12 gate — or an installation already open)
 *   tis              TIS register verified
 *   siteSetup        site installation approved (readiness complete)        ┐ written by projects.syncToSiteMaster;
 *   assetsDelivery   site installation approved (equipment complete)        │ re-derived here only from an
 *   firstTxn         site installation approved with Cash Live              ┘ approved installation
 *   sdMapping        Finance › Security deposit approved and the plan's Required SD received
 *   accountMapping   WLA account approved (Site account) AND payout account mapped (Finance › Accounts)
 *   legal            LOI, Affidavit, Agreement, KYC, PVC final Complete + Apna App login shared + a CLF payment approved
 *   engineerMapping  an engineer is assigned
 *   final            UAT 08.12 §7.6: installation approved + locked, first transaction recorded (slip verified) and the
 *                    Apna App registered — Legal / Finance may finish later as their own department tasks
 *
 * Legal trackers derived here as well (upgrade only): KYC ← the franchise's KYC case Approved; PVC ← an Active site PVC.
 *
 * Rules: a step is only ever moved forward (Not Started / Pending → In Progress → Completed). A Completed or On Hold
 * step is never lowered here — corrections go through the owning module (e.g. Legal revisions in legal/service).
 */
import { sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { audit } from '../audit/service.js'
import { ApnaApp } from '../apnaapp/model.js'
import { LegalPvc } from '../legal/model.js'
import { KycCase, OnboardingApplication } from '../onboarding/model.js'
import { SiteInstallation } from '../projects/model.js'
import { firstTxnRecorded, loiVerified, projectCompleted, syncLifecycle } from './lifecycle.js'
import { COMPLETION_STEPS, LEGAL_DOCS, Site, type LegalDocKey, type LegalTrack, type StepState, type StepStatus } from './model.js'

type Verdict = { done: boolean; started: boolean; source: string; missing?: string[] }
export type StepReport = { key: string; label: string; status: StepStatus; derived: Verdict }

const finRecords = async (key: string, siteId: string) => {
  const { financeModel } = await import('../finance/engine.js')
  return financeModel<Record<string, unknown>>(key).find({ siteId, status: { $ne: 'Rejected' } }, { status: 1, data: 1 }, sess()).lean<{ status: string; data: Record<string, unknown> }[]>()
}

/** Derive every step of one site from the owning modules. Pure read (no writes). */
async function derive(siteId: string) {
  const s = await Site.findOne({ siteId }, null, sess()).lean()
  if (!s) return null
  const [app, install, kyc, pvc, apna, sds, clfs] = await Promise.all([
    OnboardingApplication.findOne({ 'network.siteIds': siteId }, { appId: 1, status: 1 }, sess()).lean(),
    SiteInstallation.findOne({ siteId }, { installId: 1, status: 1, locked: 1, activation: 1, 'photos.stage': 1, 'photos.review': 1, targetDate: 1, executive: 1, crmExecutive: 1, engineers: 1 }, sess()).sort({ startedAt: -1 }).lean(),
    s.frId ? KycCase.findOne({ franchiseId: s.frId, status: 'Approved' }, { caseId: 1 }, sess()).lean() : null,
    LegalPvc.findOne({ deleted: false, status: 'Active', $or: [{ siteId }, ...(s.atmId ? [{ atmId: s.atmId }] : [])] }, { pvcId: 1 }, sess()).lean(),
    s.atmId ? ApnaApp.findOne({ atmId: s.atmId }, { appId: 1, sharedStatus: 1 }, sess()).lean() : null,
    finRecords('security-deposits', siteId),
    finRecords('clf', siteId),
  ])
  const approvedInstall = install?.status === 'Approved'
  const legal = { ...(s.legal ?? {}) } as Record<LegalDocKey, LegalTrack>
  const legalSync: Partial<Record<LegalDocKey, string>> = {}
  if (kyc && legal.KYC?.final !== 'Complete') legalSync.KYC = `KYC case ${(kyc as { caseId?: string }).caseId ?? ''} approved`.trim()
  if (pvc && legal.PVC?.final !== 'Complete') legalSync.PVC = `PVC ${(pvc as { pvcId?: string }).pvcId ?? ''} active`.trim()
  for (const k of Object.keys(legalSync) as LegalDocKey[]) legal[k] = { ...(legal[k] ?? { upload: 'Pending', verification: 'Pending', final: 'Pending' }), upload: 'Uploaded', verification: 'Verified', final: 'Complete' }

  // SD: approved deposits (less refunds) cover the largest Required SD on the site's records (when one is set)
  const approvedSd = sds.filter((r) => r.status === 'Approved')
  const net = approvedSd.reduce((a, r) => a + (Number(r.data.amount) || 0) - (r.data.sdStatus === 'Refunded' ? Number((r.data.refund as { amount?: number } | undefined)?.amount) || 0 : 0), 0)
  const required = Math.max(0, ...sds.map((r) => Number(r.data.requiredSd) || 0))
  const sdDone = approvedSd.length > 0 && (required === 0 || net >= required)

  const legalMissing = [
    ...LEGAL_DOCS.filter((d) => legal[d]?.final !== 'Complete'),
    ...(apna?.sharedStatus === 'Shared' ? [] : ['Apna App']),
    ...(clfs.some((r) => r.status === 'Approved') ? [] : ['CLF']),
  ]
  const accMissing = [...(s.account?.approval === 'Approved' ? [] : ['WLA account']), ...(s.payout?.status === 'Mapped' ? [] : ['Payout account'])]

  const v: Record<string, Verdict> = {
    onboarding: { done: app?.status === 'Approved', started: !!app, source: app ? `Application ${app.appId} ${app.status}` : 'No application' },
    projectMapping: { done: !!(s.projectId && s.projectType && s.plan) && (loiVerified(s) || !!install), started: !!s.projectId, source: `Project ${s.projectId ?? '—'} · ${s.projectType ?? '—'} · ${s.plan ?? '—'}${loiVerified(s) || install ? '' : ' · locked until the LOI is verified'}` },
    tis: { done: s.tis?.verification === 'Verified', started: !!s.tis, source: s.tis ? (s.tis.closedOn ? `TIS closed on ${s.tis.closedOn}` : s.tis.verification === 'Verified' ? 'TIS verified' : 'TIS open (no close date)') : 'TIS not created' },
    siteSetup: { done: approvedInstall, started: !!install, source: install ? `Installation ${install.installId} ${install.status}` : 'No installation' },
    assetsDelivery: { done: approvedInstall, started: !!install, source: install ? `Installation ${install.installId} ${install.status}` : 'No installation' },
    sdMapping: { done: sdDone, started: sds.length > 0, source: `Finance SD: ${approvedSd.length} approved of ${sds.length}${required ? ` · ₹${(net / 100).toLocaleString('en-IN')} of ₹${(required / 100).toLocaleString('en-IN')}` : ''}`, missing: sdDone ? [] : ['Approved security deposit'] },
    accountMapping: { done: accMissing.length === 0, started: accMissing.length < 2, source: `WLA ${s.account?.approval ?? 'not mapped'} · payout ${s.payout?.status ?? 'not mapped'}`, missing: accMissing },
    legal: { done: legalMissing.length === 0, started: legalMissing.length < LEGAL_DOCS.length + 2, source: legalMissing.length ? `Pending: ${legalMissing.join(', ')}` : 'All legal documents, Apna App and CLF complete', missing: legalMissing },
    // Engineers are entered at installation Stage 7 (ATM / UPS / Network engineer contacts); once that installation is
    // approved they are the site's engineer mapping. A Master Data assignment (s.engineer) still counts on its own.
    engineerMapping: (() => {
      const eng = (install as { engineers?: Record<string, string> } | null)?.engineers ?? {}
      const named = ([['ATM', 'atmEngineerName'], ['UPS', 'upsEngineerName'], ['Network', 'networkEngineerName']] as const).filter(([, k]) => eng[k]?.trim()).map(([t, k]) => `${t} ${eng[k]!.trim()}`)
      const fromInstall = approvedInstall && named.length > 0
      const done = !!(s.engineer?.engineerId || s.engineer?.name) || fromInstall
      const source = s.engineer ? `Engineer ${s.engineer.name}` : named.length ? `Installation ${install!.installId}${approvedInstall ? '' : ' (awaiting approval)'} · ${named.join(', ')}` : 'No engineer assigned'
      return { done, started: named.length > 0, source }
    })(),
    // started only once the ATM is cash live — an open installation alone is not a transaction in progress
    firstTxn: { done: approvedInstall && firstTxnRecorded(install as never), started: install?.activation?.cashLive === 'Live', source: install ? `Cash ${install.activation?.cashLive ?? 'not live'}${firstTxnRecorded(install as never) ? ' · first-transaction slip verified' : ''}` : 'No installation' },
  }
  return { s, v, legal, legalSync, install, apnaRegistered: !!apna, kycDone: !!kyc, pvcDone: !!pvc, clfs }
}

/**
 * Re-derive and save the steps of one site (forward only). Returns what changed. Called by every owning module after
 * its own save, inside the same transaction when there is one.
 */
export async function recomputeSteps(siteId: string): Promise<{ siteId: string; changed: string[] }> {
  const d = await derive(siteId)
  if (!d) return { siteId, changed: [] }
  const { s, v, legal, legalSync, install, apnaRegistered } = d
  const doc = await Site.findOne({ siteId }, null, sess())
  if (!doc) return { siteId, changed: [] }
  const by = currentActor().name || 'System'
  const now = new Date()
  const changed: string[] = []
  const steps = { ...(doc.steps ?? {}) } as Record<string, StepState>
  const move = (key: string, to: StepStatus, why: string) => {
    const prev = steps[key] ?? { status: 'Not Started' as StepStatus, assignedTo: '', since: now }
    if (prev.status === to && prev.remark?.startsWith('Auto · ') && prev.remark !== `Auto · ${why}` && !prev.remark.startsWith(`Auto · ${why} · on `)) {
      steps[key] = { ...prev, updatedAt: now, updatedBy: 'System (auto)', remark: `Auto · ${why}` }
      changed.push(`${key} note`)
      return
    }
    if (prev.status === 'Completed' || prev.status === 'On Hold' || prev.status === to) return
    if (to === 'In Progress' && prev.status === 'Email Submitted') return
    // auto moves are the system's, not the person whose save triggered the re-check (a Legal approval completed
    // Project Mapping "by Kavita Rao"); the trigger stays in the remark
    steps[key] = { ...prev, status: to, since: now, updatedAt: now, updatedBy: 'System (auto)', remark: `Auto · ${why}${by && by !== 'System' ? ` · on ${by}'s update` : ''}` }
    changed.push(`${key} → ${to}`)
  }
  for (const c of COMPLETION_STEPS) {
    if (c.key === 'final') continue
    const r = v[c.key]
    if (!r) continue
    if (r.done) move(c.key, 'Completed', r.source)
    else if (r.started) move(c.key, 'In Progress', r.source)
  }
  // final (UAT §7.6): installation approved + locked, first transaction recorded and the Apna App registered
  if (projectCompleted(install as never, apnaRegistered)) move('final', 'Completed', `Installation ${install!.installId} approved · first transaction recorded · Apna App registered`)

  const legalKeys = Object.keys(legalSync) as LegalDocKey[]
  if (!changed.length && !legalKeys.length) {
    changed.push(...(await syncLifecycle({ site: s, install: install as never, apnaRegistered, kycDone: d.kycDone, pvcDone: d.pvcDone, clfs: d.clfs })))
    return { siteId, changed }
  }
  const before = { steps: s.steps, legal: Object.fromEntries(legalKeys.map((k) => [k, s.legal?.[k]])) }
  if (legalKeys.length) {
    doc.legal = { ...doc.legal, ...Object.fromEntries(legalKeys.map((k) => [k, { ...legal[k], updatedAt: now, updatedBy: by, remark: `Auto · ${legalSync[k]}` }])) } as Record<LegalDocKey, LegalTrack>
    doc.markModified('legal')
    changed.push(...legalKeys.map((k) => `legal.${k} → Complete`))
  }
  doc.steps = steps
  if (steps.siteSetup?.status === 'Completed' && doc.installation !== 'Completed') doc.installation = 'Completed'
  if (steps.firstTxn?.status === 'Completed') doc.operational = true
  doc.markModified('steps')
  await doc.save(sess())
  await audit({ entity: 'Site', ref: siteId, action: 'Site steps synced from source modules', detail: changed.join(' · '), before, after: { steps: doc.toObject().steps, legal: Object.fromEntries(legalKeys.map((k) => [k, doc.legal[k]])) } })
  // lifecycle tasks / alerts follow the same facts (UAT 08.12)
  changed.push(...(await syncLifecycle({ site: doc.toObject(), install: install as never, apnaRegistered, kycDone: d.kycDone, pvcDone: d.pvcDone, clfs: d.clfs })))
  return { siteId, changed }
}

/** Every site of a franchise (KYC decisions, franchise-level changes). */
export async function recomputeForFranchise(frId: string) {
  const ids = (await Site.find({ frId }, { siteId: 1 }, sess()).lean()).map((x) => x.siteId)
  const out: { siteId: string; changed: string[] }[] = []
  for (const id of ids) out.push(await recomputeSteps(id))
  return out
}

/** The site of an ATM / site reference (Apna App, Legal PVC rows carry an ATM ID or a site ID). */
export async function recomputeByRef(ref: { siteId?: string; atmId?: string }) {
  const q = ref.siteId ? { siteId: ref.siteId } : ref.atmId ? { atmId: ref.atmId.toUpperCase() } : null
  if (!q) return null
  const s = await Site.findOne(q, { siteId: 1 }, sess()).lean()
  return s ? recomputeSteps(s.siteId) : null
}

/** Backfill: every site. */
export async function recomputeAll() {
  const ids = (await Site.find({}, { siteId: 1 }).lean()).map((x) => x.siteId)
  const out: { siteId: string; changed: string[] }[] = []
  for (const id of ids) {
    const r = await recomputeSteps(id)
    if (r.changed.length) out.push(r)
  }
  return { sites: ids.length, updated: out }
}

/** Read-only report for the "Re-check steps" panel: each step, its saved status and what the source modules say. */
export async function stepReport(siteId: string): Promise<StepReport[] | null> {
  const d = await derive(siteId)
  if (!d) return null
  return COMPLETION_STEPS.map((c) => ({
    key: c.key,
    label: c.label,
    status: (d.s.steps?.[c.key]?.status ?? 'Not Started') as StepStatus,
    derived: c.key === 'final' ? { done: projectCompleted(d.install as never, d.apnaRegistered), started: !!d.install, source: d.install ? `Installation ${d.install.installId} ${d.install.status}${d.install.locked ? ' · locked' : ''} · first txn ${firstTxnRecorded(d.install as never) ? 'recorded' : 'pending'} · Apna App ${d.apnaRegistered ? 'registered' : 'pending'}` : 'No installation' } : d.v[c.key]!,
  }))
}
