// Site report (09.12, Master Data › Site master › Full report): everything about one site and its ATM in one read-only
// call — site & ATM, project, legal documents, finance records, installation, Apna App,
// cash loading register, handover, tasks, emails, files — plus one merged status-history timeline across every module.
// Franchise details (application, KYC, hierarchy) are not part of a site's report: they live in Franchise master data.
// Reads only. Bank account numbers and PAN are masked to the last 4 characters (full values stay in their modules).
import mongoose from 'mongoose'
import { DONE_STATUSES, NA_STATUSES } from '../projects/model.js'
import { lifecycleRows } from './lifecycle.js'

type Doc = Record<string, any>
export type TimelineItem = { at: string; group: string; module: string; actor?: string; action: string; detail?: string; ref?: string }

/** The fixed module groups the report filters the timeline by. */
export const TIMELINE_GROUPS = ['Site master', 'Project', 'Legal', 'Finance', 'Installation', 'Apna App', 'Handover & Ops', 'Tasks'] as const
const groupOf = (m: string): string =>
  /^Task/.test(m) ? 'Tasks'
  : /^(Onboarding|OnboardingApplication|KYC|KycCase|Franchise)/.test(m) ? 'Franchise'
  : /^(Project|BizProject)/.test(m) ? 'Project'
  : /^Legal/.test(m) ? 'Legal'
  : /^Finance/.test(m) ? 'Finance'
  : /Installation/.test(m) ? 'Installation'
  : /^(Apna|ApnaApp)/.test(m) ? 'Apna App'
  : /^(Handover|Operations)/.test(m) ? 'Handover & Ops'
  : 'Site master'
/** Audit entities whose module keeps its own history (already in the timeline) — their audit rows would repeat it. */
const AUDIT_COVERED = /^(OnboardingApplication|KycCase|LegalDocument|SiteInstallation|ApnaApp|Finance)/
/** Site audit rows that only echo an event the timeline already has from its source (one action = one entry). */
const AUDIT_ECHO = /synced|^Mapped in cash loading register$|^Operations executive assigned for handover$|^Operations takeover confirmed$/i
/** Task history lines written automatically when the source module acts — the source event is already listed. */
const TASK_ECHO = /^(Completed automatically|Completed by |Created on |Assigned to )/

const MASK_KEYS = /^(accountNumber|accNo|accountNo|frAccount|panNo|pan|aadhaar|aadhaarNo)$/i
const maskStr = (v: string) => (v.length > 4 ? `${'•'.repeat(Math.min(8, v.length - 4))}${v.slice(-4)}` : v)
/** Deep copy with bank account / PAN / Aadhaar numbers masked. */
export function mask<T>(v: T, key = ''): T {
  if (Array.isArray(v)) return v.map((x) => mask(x)) as T
  if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.entries(v as Doc).map(([k, x]) => [k, mask(x, k)])) as T
  if (typeof v === 'string' && MASK_KEYS.test(key)) return maskStr(v) as T
  return v
}
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : undefined)
const strip = <T extends Doc>(d: T | null | undefined) => {
  if (!d) return null
  const { _id, __v, passwordHash, ...rest } = d
  return rest
}

function checklistSummary(entries: Record<string, { status?: string }> | undefined) {
  const list = Object.values(entries ?? {})
  const na = list.filter((e) => e?.status && NA_STATUSES.includes(e.status)).length
  const done = list.filter((e) => e?.status && DONE_STATUSES.includes(e.status)).length
  return { done, total: list.length - na, na }
}

export async function siteReport(siteId: string) {
  const db = mongoose.connection.db!
  const col = (n: string) => db.collection(n)
  const site = await col('sites').findOne({ siteId })
  if (!site) return null
  const atmId: string | undefined = site.atmId || undefined

  const [project, legalDocs, legalEvents, projectEvents, installs, apna, tasks, emails, files, financeCols] = await Promise.all([
    col('projects').findOne({ siteId }, { projection: { _id: 0 } }),
    col('legal_documents').find({ siteId }, { projection: { _id: 0, docId: 1, kind: 1, status: 1, version: 1, dueDate: 1, locked: 1, approvedAt: 1, approvedBy: 1, createdAt: 1, createdBy: 1, uploads: 1, couriers: 1, versions: 1 } }).sort({ kind: 1 }).toArray(),
    col('legal_events').find({ siteId }, { projection: { _id: 0, ip: 0, userAgent: 0 } }).sort({ at: -1 }).limit(500).toArray(),
    col('project_events').find({ siteId }, { projection: { _id: 0 } }).sort({ at: -1 }).limit(500).toArray(),
    col('site_installations').find({ siteId }, { projection: { _id: 0, 'photos.dataUrl': 0, versions: 0 } }).sort({ startedAt: -1 }).toArray(),
    atmId ? col('apna_app_registrations').findOne({ atmId }, { projection: { _id: 0, passwordHash: 0 } }) : null,
    col('tasks').find({ siteId }, { projection: { _id: 0 } }).sort({ createdAt: -1 }).limit(300).toArray(),
    col('email_log').find({ $or: [{ refId: siteId }, { refId: new RegExp(`^${siteId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`) }, ...(atmId ? [{ refId: atmId }] : [])] }, { projection: { _id: 0, body: 0, bcc: 0 } }).sort({ at: -1 }).limit(200).toArray(),
    col('files').find({ $or: [{ ref: siteId }, ...(atmId ? [{ ref: atmId }] : [])] }, { projection: { _id: 0, fileId: 1, originalName: 1, mimeType: 1, size: 1, purpose: 1, entity: 1, uploadedByName: 1, createdAt: 1 } }).sort({ createdAt: -1 }).limit(200).toArray(),
    db.listCollections({ name: /^finance_/ }).toArray(),
  ])

  // Finance: every finance_* register that holds records of this site (settlement, payout, SD, CLF, GST, …).
  const finance: Doc[] = []
  for (const c of financeCols) {
    const rows = await col(c.name).find({ siteId }, { projection: { _id: 0, versions: 0, overrides: 0 } }).sort({ createdAt: 1 }).limit(50).toArray().catch(() => [])
    for (const r of rows) finance.push({ register: c.name.replace(/^finance_/, ''), ...mask(r) })
  }

  const install = installs[0] ?? null
  const installation = install
    ? {
        installId: install.installId, status: install.status, approval: install.approval, locked: !!install.locked,
        executive: install.executive, crmExecutive: install.crmExecutive, startedAt: iso(install.startedAt), startedBy: install.startedBy,
        targetDate: install.targetDate, submittedAt: iso(install.submittedAt), submittedBy: install.submittedBy, atmId: install.atmId,
        readiness: checklistSummary(install.readiness), equipment: checklistSummary(install.equipment), // The Apna App is registered after the installation is approved and locked, so its documentation item can
        // stay Pending on the locked record; the registration itself is the proof.
        documentation: checklistSummary(apna && install.documentation?.apnaApp ? { ...install.documentation, apnaApp: { status: 'Complete' } } : install.documentation),
        activation: install.activation, statusDate: install.statusDate, engineers: install.engineers, finalRemarks: install.finalRemarks,
        photos: {
          total: (install.photos ?? []).filter((p: Doc) => !p.deleted).length,
          accepted: (install.photos ?? []).filter((p: Doc) => !p.deleted && p.review === 'Accepted').length,
          rejected: (install.photos ?? []).filter((p: Doc) => !p.deleted && p.review === 'Rejected').length,
        },
        previous: installs.slice(1).map((i) => ({ installId: i.installId, status: i.status, startedAt: iso(i.startedAt) })),
      }
    : null

  // Every record id that belongs to this site, for the audit log.
  const refs = [siteId, atmId, site.projectId, apna?.appId, ...installs.map((i) => i.installId), ...legalDocs.map((d) => d.docId), ...finance.map((f) => f.recordId)].filter(Boolean) as string[]
  const audit = await col('auditlogs').find({ ref: { $in: refs } }, { projection: { _id: 0, at: 1, actor: 1, entity: 1, ref: 1, action: 1, outcome: 1 } }).sort({ at: -1 }).limit(1000).toArray()

  // ── One timeline across every module (newest first) ──
  const t: TimelineItem[] = []
  const push = (at: unknown, module: string, action: string, actor?: string, detail?: string, ref?: string) => {
    const a = iso(at)
    if (a && action) t.push({ at: a, group: groupOf(module), module, action, actor: actor || undefined, detail: detail || undefined, ref })
  }
  for (const e of projectEvents) push(e.at, 'Project', e.action, e.by, e.detail, e.ref)
  for (const e of legalEvents) push(e.at, 'Legal', `${e.event}${e.outcome ? ` · ${e.outcome}` : ''}`, e.actor, e.context ?? e.note, e.ref)
  for (const f of finance) for (const tr of f.trail ?? []) push(tr.at, `Finance · ${f.register.replace(/_/g, ' ')}`, tr.action, tr.byName ?? tr.by, tr.note ?? tr.reason, f.recordId)
  for (const i of installs) for (const h of i.history ?? []) push(h.at, 'Installation', h.action, h.by, h.detail, i.installId)
  if (apna) push(apna.createdAt, 'Apna App', `Registered · ${apna.sharedStatus ?? ''}`.trim(), apna.createdBy, apna.remark, apna.appId)
  if (site.cashRegister) push(site.cashRegister.mappedAt ?? site.cashRegister.at, 'Operations', 'Cash loading register mapped', site.cashRegister.mappedBy ?? site.cashRegister.by, site.cashRegister.remark)
  if (site.handover?.assignedAt) push(site.handover.assignedAt, 'Handover', `Operations executive assigned: ${site.handover.operationsExecutive ?? ''}`.trim(), site.handover.assignedBy)
  if (site.handover?.takenOverAt) push(site.handover.takenOverAt, 'Handover', 'Taken over by Operations', site.handover.takenOverBy, site.handover.remark)
  for (const k of tasks) for (const h of k.history ?? []) if (!TASK_ECHO.test(h.text ?? '')) push(h.at, `Task · ${k.module}`, h.text, h.by, k.title, k.taskId)
  for (const a of audit) if (!AUDIT_COVERED.test(a.entity ?? '') && !(a.entity === 'Site' && AUDIT_ECHO.test(a.action ?? ''))) push(a.at, a.entity ?? 'Audit', a.action, a.actor?.name, a.outcome && a.outcome !== 'success' ? a.outcome : undefined, a.ref)
  t.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
  const timeline = t.filter((x) => x.group !== 'Franchise')

  // Show people by name: some records keep only a user id (USR-…).
  const ids = new Set<string>()
  const isId = (v: unknown): v is string => typeof v === 'string' && /^USR-\d+$/.test(v)
  for (const v of [site.createdBy, site.updatedBy, ...legalDocs.flatMap((d) => [d.createdBy, d.approvedBy]), ...timeline.map((x) => x.actor)]) if (isId(v)) ids.add(v)
  const users = ids.size ? await col('users').find({ userId: { $in: [...ids] } }, { projection: { _id: 0, userId: 1, name: 1 } }).toArray() : []
  const nameOf = new Map(users.map((u) => [u.userId as string, u.name as string]))
  const who = (v: unknown) => (isId(v) ? nameOf.get(v) ?? v : v)
  site.createdBy = who(site.createdBy); site.updatedBy = who(site.updatedBy)
  for (const d of legalDocs) { d.createdBy = who(d.createdBy); d.approvedBy = who(d.approvedBy) }
  for (const x of timeline) x.actor = who(x.actor) as string | undefined

  const [lifecycle] = await lifecycleRows({ siteId })
  const { accountHistory, payoutHistory, engineerHistory, managerHistory, franchiseHistory, settlementHistory, ...siteCore } = strip(site)!

  return {
    generatedAt: new Date().toISOString(),
    site: mask(siteCore),
    lifecycle: lifecycle ?? null,
    project: strip(project),
    legal: legalDocs,
    finance,
    installation,
    apnaApp: strip(apna),
    cashRegister: site.cashRegister ?? null,
    handover: site.handover ?? null,
    mappingHistory: mask({ account: accountHistory ?? [], payout: payoutHistory ?? [], engineer: engineerHistory ?? [], manager: managerHistory ?? [], settlement: settlementHistory ?? [] }),
    tasks: tasks.map((k) => ({ taskId: k.taskId, module: k.module, title: k.title, assignedTo: k.assignedTo, status: k.status, priority: k.priority, createdAt: iso(k.createdAt), dueAt: iso(k.dueAt), completedAt: iso(k.completedAt) })),
    emails: emails.map((e) => ({ emailId: e.emailId, at: iso(e.at), templateCode: e.templateCode, module: e.module, event: e.event, to: e.to, subject: e.subject, status: e.status })),
    files,
    timelineGroups: TIMELINE_GROUPS,
    timeline,
  }
}
