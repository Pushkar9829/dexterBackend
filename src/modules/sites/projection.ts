import type { MasterAccess } from '../../config/constants.js'
import { COMPLETION_STEPS, accountStatusOf, legalStatusOf, projectStatusOf, type SiteDoc } from './model.js'

/** Fields every Master Data user may see (identification of the site). */
const BASE = ['siteId', 'atmId', 'atmMappedAt', 'atmMappedBy', 'projectId', 'frId', 'projectType', 'plan', 'siteType', 'siteTypeDefaulted', 'shopFormat', 'machineType', 'modelNo', 'location', 'address', 'state', 'district', 'city', 'pin', 'loiNumber', 'operational', 'installation', 'handover', 'cashRegister', 'updatedAt'] as const

/** Extra fields per Master Data part (§19.1): finance sees the account part, legal sees the legal part. */
const PART_FIELDS: Record<Exclude<MasterAccess, 'none'>, readonly string[] | 'all'> = {
  full: 'all',
  project: ['investment', 'monthlyTxns', 'tis', 'engineer', 'engineerHistory', 'manager', 'managerHistory', 'franchiseHistory', 'createdAt'],
  finance: ['investment', 'account', 'accountHistory', 'settlementRequest', 'settlementHistory', 'payout', 'payoutRequest', 'payoutHistory'],
  legal: ['legal'],
}

/** Which completion steps each part may see / update. */
export const STEP_DEPTS: Record<Exclude<MasterAccess, 'none'>, string[] | 'all'> = {
  full: 'all',
  project: ['Project', 'Technical', 'Operations'],
  finance: ['Finance'],
  legal: ['Legal'],
}
export const stepAllowed = (access: Exclude<MasterAccess, 'none'>, key: string) => {
  const depts = STEP_DEPTS[access]
  if (depts === 'all') return true
  const step = COMPLETION_STEPS.find((c) => c.key === key)
  return !!step && depts.includes(step.dept)
}

/** Role-limited view of a site (MASTER_ACCESS). Adds derived status fields. */
export function projectSite(site: Partial<SiteDoc> & { _id?: unknown }, access: Exclude<MasterAccess, 'none'>) {
  const derived = {
    projectStatus: site.steps ? projectStatusOf(site as SiteDoc) : undefined,
    legalStatus: site.legal ? legalStatusOf(site as SiteDoc) : undefined,
    accountStatus: accountStatusOf(site as SiteDoc),
  }
  const { _id, ...rest } = site
  void _id
  if (access === 'full') return { ...rest, ...derived }
  const out: Record<string, unknown> = {}
  for (const k of [...BASE, ...(PART_FIELDS[access] as string[])]) if ((rest as any)[k] !== undefined) out[k] = (rest as any)[k]
  if (site.steps) out.steps = Object.fromEntries(Object.entries(site.steps).filter(([k]) => stepAllowed(access, k)))
  if (access === 'project') Object.assign(out, { projectStatus: derived.projectStatus })
  if (access === 'finance') Object.assign(out, { accountStatus: derived.accountStatus })
  if (access === 'legal') Object.assign(out, { legalStatus: derived.legalStatus })
  return out
}

/** Mongo projection for list queries (keeps payloads small and never loads hidden parts). */
export function listProjection(access: Exclude<MasterAccess, 'none'>): Record<string, 0 | 1> | undefined {
  if (access === 'full') return { accountHistory: 0, payoutHistory: 0, engineerHistory: 0, managerHistory: 0, franchiseHistory: 0, settlementHistory: 0 }
  const fields = [...BASE, ...(PART_FIELDS[access] as string[]).filter((f) => !f.endsWith('History')), 'steps']
  return Object.fromEntries(fields.map((f) => [f, 1]))
}
