/**
 * Franchise full report (09.12.2026): one read-only view of a franchise, the application and KYC case that created it,
 * every site / ATM of the franchise with the status of each step (legal, finance, installation, go-live, handover)
 * and one merged status history (application + KYC history and the audit trail of every linked record).
 * Nothing here writes; account numbers are masked to the last 4 digits.
 */
import { notFound } from '../../lib/errors.js'
import { escapeRegex } from '../../lib/pagination.js'
import { ApnaApp } from '../apnaapp/model.js'
import { AuditLog } from '../audit/model.js'
import { Franchise } from '../franchises/model.js'
import { LegalDocument } from '../legal/model.js'
import { maskAccountNo } from '../me/routes.js'
import { SiteInstallation } from '../projects/model.js'
import { lifecycleRows } from '../sites/lifecycle.js'
import { Site } from '../sites/model.js'
import { KycCase, OnboardingApplication } from './model.js'
import { maskAccount } from './service.js'

const FIN_KINDS = [
  { key: 'security-deposits', label: 'Security deposit' },
  { key: 'settlement-mappings', label: 'WLA / settlement account' },
  { key: 'payout-accounts', label: 'Payout account' },
  { key: 'clf', label: 'Cash loading fund (CLF)' },
  { key: 'gst-mappings', label: 'GST mapping' },
] as const

/** Which department an audit entry belongs to (the timeline's filter chips). */
function deptOf(entity: string, action = '', ref = ''): string {
  // site lifecycle tasks (SITE/lifecycle/<key>) and step refs (SITE/<step>) go to the department that owns the step
  const key = /\/(?:lifecycle\/)?([A-Za-z-]+)$/.exec(ref)?.[1] ?? ''
  const BY_KEY: Record<string, string> = { loi: 'Legal', agreement: 'Legal', affidavit: 'Legal', siteDocs: 'Legal', settlement: 'Finance', payout: 'Finance', clf: 'Finance', cashRegister: 'Handover', 'cash-register': 'Handover', apnaApp: 'Go-live', handover: 'Handover', 'project-initiation': 'Installation', 'project-closure': 'Installation' }
  if (BY_KEY[key]) return BY_KEY[key]
  if (/handover|takeover|cash loading register/i.test(action) || /\/(handover|cash-register)/.test(ref)) return 'Handover'
  if (/^(OnboardingApplication|Onboarding)$/.test(entity)) return 'Application'
  if (/^Kyc/.test(entity)) return 'KYC'
  if (/^(Franchise|Hierarchy|Transfer|Exit)$/.test(entity)) return 'Franchise'
  if (/^Legal/.test(entity)) return 'Legal'
  if (/^Finance/.test(entity)) return 'Finance'
  if (/Installation/.test(entity)) return 'Installation'
  if (/^Apna/.test(entity)) return 'Go-live'
  if (/^Operations$/.test(entity)) return 'Handover'
  if (/^(Site|Master Data|Projects|Project)$/.test(entity)) return 'Site'
  return 'Other'
}

export type TimelineEntry = { at: string; dept: string; ref: string; action: string; detail?: string; by?: string; role?: string; from?: string; to?: string; source: 'history' | 'audit' }

/** Same report for a franchise record (Franchise › Master data): its latest application if there is one, else the franchise alone. */
export async function franchiseReport(frId: string) {
  if (!(await Franchise.exists({ frId }))) throw notFound('Franchise')
  const a = await OnboardingApplication.findOne({ 'network.frId': frId }).sort({ createdAt: -1 }).lean()
  return buildReport(a, frId)
}

type AppLean = NonNullable<Awaited<ReturnType<typeof loadApp>>>
const loadApp = (appId: string) => OnboardingApplication.findOne({ appId }).lean()

async function buildReport(a: AppLean | null, frId: string | undefined) {
  const kyc = a?.kycCaseId ? await KycCase.findOne({ caseId: a.kycCaseId }, { _id: 0, caseId: 1, status: 1, applicant: 1, franchiseId: 1, 'docs.type': 1, 'docs.review': 1, 'docs.versions': 1, history: 1 }).lean() : null
  const fr = frId
    ? await Franchise.findOne({ frId }, { _id: 0, frId: 1, name: 1, code: 1, tier: 1, status: 1, kyc: 1, parent: 1, state: 1, city: 1, contactMobile: 1, contactEmail: 1, agreementNo: 1, agreementValidTill: 1, reportingManager: 1, owner: 1, atms: 1, createdAt: 1, updatedAt: 1 }).lean()
    : null

  // Every site of the franchise (a franchise may hold several ATMs); before approval only the one started from this application.
  const siteFilter = frId ? { frId } : a?.network?.installation?.siteId ? { siteId: a.network.installation.siteId } : null
  const sites = siteFilter ? await Site.find(siteFilter).sort({ siteId: 1 }).lean() : []
  const siteIds = sites.map((s) => s.siteId)
  const atmIds = sites.map((s) => s.atmId).filter(Boolean) as string[]

  const { financeModel } = await import('../finance/engine.js')
  const [lc, installs, legalDocs, apnas, ...finLists] = await Promise.all([
    siteIds.length ? lifecycleRows(frId ? { frId } : { siteId: siteIds[0] }) : Promise.resolve([]),
    SiteInstallation.find({ siteId: { $in: siteIds } }, { _id: 0, installId: 1, siteId: 1, atmId: 1, status: 1, approval: 1, locked: 1, activation: 1, targetDate: 1, executive: 1, crmExecutive: 1, engineers: 1, startedAt: 1, approvedAt: 1, stages: 1, completion: 1 }).sort({ startedAt: -1 }).lean(),
    LegalDocument.find({ siteId: { $in: siteIds } }, { _id: 0, docId: 1, siteId: 1, kind: 1, status: 1, dueDate: 1, createdAt: 1, updatedAt: 1, 'esign.status': 1, 'esign.signedAt': 1, couriers: 1 }).sort({ kind: 1, createdAt: 1 }).lean(),
    ApnaApp.find({ atmId: { $in: atmIds } }, { _id: 0, appId: 1, atmId: 1, sharedStatus: 1, createdAt: 1 }).lean(),
    ...FIN_KINDS.map((k) =>
      siteIds.length
        ? financeModel<Record<string, unknown>>(k.key)
            .find({ $or: [{ siteId: { $in: siteIds } }, ...(atmIds.length ? [{ atmId: { $in: atmIds } }] : [])] }, { _id: 0, recordId: 1, status: 1, siteId: 1, atmId: 1, createdByName: 1, createdAt: 1, verifiedByName: 1, verifiedAt: 1, approvedByName: 1, approvedAt: 1, rejectReason: 1, updatedAt: 1 })
            .sort({ createdAt: 1 })
            .lean()
        : Promise.resolve([]),
    ),
  ])
  type FinRow = { kind: string; label: string; recordId: string; status: string; siteId?: string; atmId?: string } & Record<string, unknown>
  const fin: FinRow[] = FIN_KINDS.flatMap((k, i) => (finLists[i] as Record<string, unknown>[]).map((r) => ({ ...r, kind: k.key, label: k.label }) as FinRow))

  const siteReports = sites.map((s) => {
    const site = s as typeof s & { lifecycleStatus?: string }
    return {
      siteId: s.siteId,
      atmId: s.atmId,
      location: s.location,
      district: s.district,
      state: s.state,
      address: s.address,
      siteType: s.siteType,
      machineType: s.machineType,
      projectType: s.projectType,
      plan: s.plan,
      installation: s.installation,
      operational: s.operational,
      steps: Object.fromEntries(Object.entries(s.steps ?? {}).map(([k, v]) => [k, { status: (v as { status?: string })?.status ?? 'Not Started', updatedAt: (v as { updatedAt?: Date })?.updatedAt, updatedBy: (v as { updatedBy?: string })?.updatedBy }])),
      legal: Object.fromEntries(Object.entries(s.legal ?? {}).map(([k, t]) => [k, { upload: t?.upload, verification: t?.verification, final: t?.final, fileName: t?.fileName, verifiedBy: t?.verifiedBy, updatedAt: t?.updatedAt, updatedBy: t?.updatedBy, remark: t?.remark }])),
      account: s.account ? { type: s.account.type, bank: s.account.bank, holder: s.account.holder, accountNo: maskAccountNo(s.account.accountNo), ifsc: s.account.ifsc, approval: s.account.approval, mappedOn: s.account.mappedOn } : null,
      payout: s.payout ? { bank: s.payout.bank, accountNo: maskAccountNo(s.payout.accountNo), ifsc: s.payout.ifsc, status: s.payout.status } : null,
      handover: s.handover ?? null,
      engineer: s.engineer?.name,
      manager: s.manager?.name,
      createdAt: (s as { createdAt?: Date }).createdAt,
      updatedAt: (site as { updatedAt?: Date }).updatedAt,
      lifecycle: lc.find((l) => l.siteId === s.siteId) ?? null,
      installs: installs.filter((i) => i.siteId === s.siteId),
      legalDocs: legalDocs.filter((d) => d.siteId === s.siteId),
      finance: fin.filter((r) => r.siteId === s.siteId || (s.atmId && r.atmId === s.atmId)),
      apna: apnas.filter((x) => x.atmId === s.atmId),
    }
  })

  // ── merged status history ──
  const refs = [a?.appId, a?.kycCaseId, frId, ...siteIds, ...installs.map((i) => i.installId), ...legalDocs.map((d) => d.docId), ...fin.map((r) => r.recordId), ...apnas.map((x) => x.appId)].filter(Boolean) as string[]
  const sitePrefix = siteIds.length ? new RegExp(`^(${siteIds.map(escapeRegex).join('|')})/`) : null
  const audit = await AuditLog.find(
    { category: { $in: ['data', 'workflow'] }, outcome: 'success', $or: [{ ref: { $in: refs } }, ...(sitePrefix ? [{ ref: sitePrefix }] : [])] },
    { _id: 0, at: 1, entity: 1, ref: 1, action: 1, detail: 1, actor: 1 },
  )
    .sort({ at: -1 })
    .limit(2000)
    .lean()
  const timeline: TimelineEntry[] = [
    ...(a?.history ?? []).map((h) => ({ at: new Date(h.at).toISOString(), dept: 'Application', ref: a!.appId, action: h.from ? `Status ${h.from} → ${h.to}` : `Status ${h.to}`, detail: h.note, by: h.by, from: h.from, to: h.to, source: 'history' as const })),
    ...(kyc?.history ?? []).map((h) => ({ at: new Date(h.at).toISOString(), dept: 'KYC', ref: kyc!.caseId, action: h.action, detail: h.detail, by: h.by, source: 'history' as const })),
    ...audit.map((e) => ({ at: new Date(e.at).toISOString(), dept: deptOf(e.entity, e.action, e.ref), ref: e.ref, action: e.action, detail: e.detail, by: e.actor?.name, role: e.actor?.role, source: 'audit' as const })),
  ].sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0))

  return {
    generatedAt: new Date().toISOString(),
    application: !a ? null : { appId: a.appId, applicantName: a.applicantName, applicantEmail: a.applicantEmail, type: a.type, status: a.status, state: a.state, city: a.city, source: a.source, createdBy: a.history?.[0]?.by ?? a.createdBy, submittedAt: a.submittedAt, createdAt: (a as { createdAt?: Date }).createdAt, updatedAt: (a as { updatedAt?: Date }).updatedAt, decision: a.decision, adminApproval: (a as { adminApproval?: unknown }).adminApproval, network: a.network, form: { ...a.form, accountNumber: maskAccount(a.form?.accountNumber) } },
    kyc: kyc ? { caseId: kyc.caseId, status: kyc.status, docs: (kyc.docs ?? []).map((d) => ({ type: d.type, review: d.review, versions: d.versions?.length ?? 0, lastAt: d.versions?.[d.versions.length - 1]?.at })) } : null,
    franchise: fr,
    sites: siteReports,
    timeline,
  }
}
