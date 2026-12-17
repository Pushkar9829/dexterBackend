// File download authorization (IDOR fix). A file is readable by:
//  - its uploader, and security admins (catalogue key system.all-documents · Download; legacy Super Admin / Admin);
//  - a franchise user (own-franchise data scope): files of their own franchise only;
//  - other staff: only with the right of the module that OWNS the file — resolved from the file's `entity`
//    (set by the uploader, or bound when a record first references the file) and then its `purpose`.
// Files of an unknown owner are readable by the uploader and security admins only.
// Phase 4: every domain rule is a list of catalogue key + action alternatives (the owning module's keys), decided
// through the ACCESS_ENGINE flag (enforce.ts allowed) — legacy mode answers exactly as before.
import { randomBytes } from 'node:crypto'
import type { Request } from 'express'
import type { Action, AppModule, Role } from '../../config/constants.js'
import { sess } from '../../db/transaction.js'
import { LEGACY_MODULE_KEY, LEGACY_OPS_KEY, type AccessAction } from '../access/catalog.js'
import { allowed, ownFranchiseOnly } from '../access/enforce.js'
import type { OpsModule } from '../rbac/defaults.js'
import { StoredFile, type FileDoc as StoredFileDoc } from './model.js'

type Who = { role: Role; userId: string; employeeId?: string; franchiseId?: string; ownFranchiseOnly?: boolean }
type Check = (w: Who) => Promise<boolean>

/**
 * Module document right. Plain `View` is not enough: the default matrix gives every staff role View on most modules
 * (e.g. Legal Team can view the Finance module), so documents need a working right in that module — Download, or
 * Create / Edit / Approve (the people who handle its records). `Approve` alone for HRMS (claimant = uploader).
 */
const DOC_ACTIONS: Action[] = ['Download', 'Create', 'Edit', 'Approve']
const key = (k: string, a: AccessAction): Check => (w) => allowed(w, k, a, `file ${k}/${a}`)
const app = (module: AppModule, only?: Action): Check => async (w) => {
  for (const a of only ? [only] : DOC_ACTIONS) if (await allowed(w, LEGACY_MODULE_KEY[module], a, `file ${module}/${a}`)) return true
  return false
}
const ops = (module: OpsModule): Check => key(LEGACY_OPS_KEY[module], 'View')
/** Master Data: any level (projects.site-master) / a part (system.master-legal, system.master-project). */
const master = (k: 'projects.site-master' | 'system.master-legal' | 'system.master-project'): Check => key(k, 'View')
const any = (...checks: Check[]): Check => async (w) => {
  for (const c of checks) if (await c(w)) return true
  return false
}

export type FileDomain = { name: string; check: Check }
const D = {
  finance: { name: 'Finance', check: any(app('Finance'), key('finance.payouts', 'View')) },
  legal: { name: 'Legal', check: any(app('Legal'), master('system.master-legal')) },
  site: { name: 'Master Data', check: master('projects.site-master') },
  onboarding: { name: 'Onboarding', check: app('Onboarding') },
  franchise: { name: 'Franchise', check: app('Franchise') },
  hrms: { name: 'HRMS', check: app('HRMS', 'Approve') },
  tasks: { name: 'Tasks', check: app('Tasks') },
  complaints: { name: 'Complaints', check: any(app('Complaints'), ops('Complaint')) },
  setup: { name: 'Setup', check: app('Setup') },
  broadcast: { name: 'Broadcast', check: app('Broadcast') },
  projects: { name: 'Projects', check: any(master('system.master-project'), app('Reports')) },
  chargeback: { name: 'Chargeback Dispute', check: ops('Chargeback Dispute') },
  ftd: { name: 'Field Transaction Dispute', check: ops('Field Transaction Dispute') },
  tds: { name: 'TDS Letter', check: ops('TDS Letter') },
  wla: { name: 'WLA Statement', check: ops('WLA Statement') },
  courier: { name: 'Postal / Courier', check: ops('Postal / Courier') },
  eod: { name: 'EOD', check: any(ops('Routine EOD'), ops('Cash Audit EOD'), ops('Monthly EOD')) },
  cbr: { name: 'CBR', check: ops('CBR') },
  cashLoading: { name: 'Cash Loading', check: ops('Cash Loading') },
  alf: { name: 'ALF', check: ops('ALF') },
  wlaIndent: { name: 'Axis Indent', check: ops('WLA Indent') }, // client spec 14.11.2026 WLA Indent documents (shown as Axis Indent since 17.12.2026)
  txn: { name: 'Transaction Data', check: ops('Transaction Data') },
  rpRolls: { name: 'RP Rolls', check: any(ops('MIS & Reports'), key('system.rp-roll-documents', 'Download')) },
  privacy: { name: 'Privacy (DPDP)', check: key('privacy.grievances', 'View') }, // privacy officers
  franchiseUploads: { name: 'Franchise Uploads', check: key('franchise.uploads', 'View') }, // CRM / Operations verify
} satisfies Record<string, FileDomain>

/** Owning entity (lower-case, as tagged on the file) → module right. */
const BY_ENTITY: Record<string, FileDomain> = {
  financerecord: D.finance, payoutrecord: D.finance, payoutbeneficiary: D.finance, bmexpense: D.finance, payoutbatch: D.finance, payoutline: D.finance, staffexpense: D.finance,
  legaldocument: D.legal, legalcheque: D.legal, legalpvc: D.legal, legalotherdoc: D.legal,
  site: D.site, siteinstallation: D.site,
  kyccase: D.onboarding, individual: D.onboarding, partnership: D.onboarding, onboardingapplication: D.onboarding, onboardingemployee: D.onboarding,
  franchise: D.franchise, hierarchy: D.franchise, transfer: D.franchise, exit: D.franchise,
  hrmsexpense: D.hrms, hrmsclaim: D.hrms, leave: D.hrms,
  worktask: D.tasks, task: D.tasks,
  complaint: D.complaints,
  category: D.setup,
  broadcast: D.broadcast,
  project: D.projects,
  chargeback: D.chargeback,
  failedtxndispute: D.ftd,
  tdsdoc: D.tds,
  wlastatement: D.wla,
  dak: D.courier,
  eodrecord: D.eod, monthlyeod: D.eod,
  cbrrecord: D.cbr,
  cashloadingrecord: D.cashLoading,
  alfrecord: D.alf,
  wlaindent: D.wlaIndent,
  rproll: D.rpRolls,
  privacygrievance: D.privacy, grievance: D.privacy,
  franchiseupload: D.franchiseUploads,
}
/** Upload purpose (lower-case) → module right, used when no entity is tagged. */
const BY_PURPOSE: Record<string, FileDomain> = {
  'ac-change-request': D.finance, 'bm-expense-bill': D.finance, 'payout-file': D.finance, 'uploaded bank statements': D.finance,
  legal: D.legal, noc: D.legal,
  'installation-photo': D.site, 'atm site information': D.site,
  kyc: D.onboarding, 'application processing': D.onboarding,
  'task-evidence': D.tasks,
  complaint: D.complaints, 'complaint-evidence': D.complaints, 'complaint-video': D.complaints, evidence: D.complaints, 'complaint records': D.complaints,
  'chargeback-evidence': D.chargeback,
  tds: D.tds, 'tds letter': D.tds, 'tds letters': D.tds,
  wla: D.wla, 'wla-statement': D.wla, 'wla statement': D.wla,
  'eod counter slip': D.eod, 'monthly-eod': D.eod, 'vault opening for eod': D.eod, 'eod vault opening': D.eod,
  'cbr-slip': D.cbr,
  'rp-rolls': D.rpRolls, 'rp-roll': D.rpRolls,
  'privacy-grievance': D.privacy,
  'franchise-upload': D.franchiseUploads, 'franchise-kyc': D.franchiseUploads,
  'txn-data': D.txn, 'transaction-data': D.txn, 'atm transaction records': D.txn,
}

export function domainOf(doc: Pick<StoredFileDoc, 'entity' | 'purpose'>): FileDomain | undefined {
  const e = doc.entity?.trim().toLowerCase()
  if (e) {
    if (BY_ENTITY[e]) return BY_ENTITY[e]
    if (/^sd-/.test(e)) return D.finance // security-deposit record ids used as entity by the frontend
  }
  const p = doc.purpose?.trim().toLowerCase()
  return p ? BY_PURPOSE[p] : undefined
}

export type FileAccess = { ok: true; via: string } | { ok: false; hide: boolean; reason: string }
/** Decide whether `w` may read `doc` (metadata, download, link). `hide` → answer 404 (do not confirm the id exists). */
export async function fileAccess(doc: Pick<StoredFileDoc, 'entity' | 'purpose' | 'uploadedBy' | 'frId'>, w: Who): Promise<FileAccess> {
  if (doc.uploadedBy === w.userId) return { ok: true, via: 'uploader' }
  const own = w.ownFranchiseOnly ?? (await ownFranchiseOnly(w))
  if (own) return doc.frId && doc.frId === w.franchiseId ? { ok: true, via: 'own franchise' } : { ok: false, hide: true, reason: 'not your franchise' }
  if (await allowed(w, 'system.all-documents', 'Download', 'file all-documents')) return { ok: true, via: 'security admin' }
  const d = domainOf(doc)
  if (!d) return { ok: false, hide: true, reason: 'unknown owner — only the uploader and security admins' }
  return (await d.check(w)) ? { ok: true, via: d.name } : { ok: false, hide: false, reason: `needs ${d.name} access` }
}
export const whoOf = (req: Request): Who => ({ role: req.auth!.role, userId: req.auth!.userId, employeeId: req.auth!.employeeId, franchiseId: req.auth!.franchiseId, ownFranchiseOnly: req.auth!.ownFranchiseOnly })

/**
 * Bind still-untagged files to the record that references them, so the owning module's users can open them.
 * Never re-tags a file that already has an owner.
 */
export async function bindFiles(fileIds: (string | undefined)[], entity: string, ref?: string) {
  const ids = [...new Set(fileIds.filter(Boolean) as string[])]
  if (!ids.length) return
  await StoredFile.updateMany({ fileId: { $in: ids }, $or: [{ entity: { $exists: false } }, { entity: null }, { entity: '' }] }, { $set: { entity, ...(ref ? { ref } : {}) } }, sess())
}

const B32 = 'ABCDEFGHJKMNPQRSTVWXYZ0123456789' // Crockford-like, no I/L/O/U
/** Non-guessable file id: FIL- + 12 base32 characters (60 bits). Existing sequential ids stay valid. */
export function newFileId() {
  const bytes = randomBytes(12)
  let s = ''
  for (const b of bytes) s += B32[b % 32]
  return `FIL-${s}`
}
