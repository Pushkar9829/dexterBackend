// MASTER_DEFS — the registry of every admin-editable dropdown list (dynamic masters). Replaces the hard-coded
// CATEGORY_KEYS enum: a key exists when it is registered here. Values live in the `categories` collection
// (Category rows: key, code, name = label, value = stored value, locked, sort, meta, active).
// Seed values are today's code constants (inventory docs/dropdown-inventory.md §14) and are inserted ONCE per key
// (seed.ts); admin edits and deactivations are never overwritten. Design + wiring guide: docs/masters-design.md.
import { BANK_SEED, STATE_SEED } from './defs/locations.js'
import { ATTACHMENT_DOCUMENT_TYPES, COURIER_COMPANIES } from '../courier/model.js'
import { COMMUNICATION_DEFS } from './defs/communication.js'
import { FINANCE_DEFS } from './defs/finance.js'
import { FRANCHISE_DEFS } from './defs/franchise.js'
import { HR_DEFS } from './defs/hr.js'
import { LEGAL_DEFS } from './defs/legal.js'
import { OPERATIONS_DEFS } from './defs/operations.js'
import { PROJECTS_DEFS } from './defs/projects.js'
import type { MasterDef, SeedValue } from './types.js'

export type { MasterDef, SeedValue, MasterSection, UsageSource } from './types.js'
export { MASTER_SECTIONS, SECTION_TITLES } from './types.js'

/**
 * The 15 Category keys that existed before the registry (Master Data › Categories). Their rows are seeded by the demo
 * seed / onboarding uploads and are NOT re-seeded here (seed: []); records store `legacy.valueField` of the row.
 */
const LEGACY: MasterDef[] = [
  { key: 'projectTypes', title: 'Project types', section: 'projects', module: 'Site master', seed: [], legacy: { valueField: 'name' }, usage: [{ collection: 'sites', field: 'projectType' }] },
  { key: 'plans', title: 'Plans (with SD amount)', section: 'projects', module: 'Site master', seed: [], legacy: { valueField: 'name', autoPrefix: 'PL' }, description: 'Plan of a site; `amount` = the plan Security Deposit (paise).' },
  {
    key: 'siteTypes', title: 'Site types (funding model)', section: 'projects', module: 'Site master', codesLocked: true, seed: [], legacy: { valueField: 'code' },
    description: 'Funding model FFM / SF / CRA / BM. Codes are fixed (the system branches on them); labels can be renamed.',
    usage: [{ collection: 'sites', field: 'siteType' }],
  },
  {
    key: 'settlementTypes', title: 'Settlement types', section: 'projects', module: 'Site master', codesLocked: true, seed: [], legacy: { valueField: 'code' },
    description: 'WLA / AXIS / ICICI settlement route. Codes are fixed (the system branches on them); labels can be renamed.',
  },
  { key: 'machineTypes', title: 'Machine types (ATM makes)', section: 'projects', module: 'Site master', seed: [], legacy: { valueField: 'name' }, lockedCodes: ['CRM'] },
  { key: 'engineerTypes', title: 'Engineer types', section: 'operations', module: 'Complaints', seed: ['ATM', 'Network', 'UPS'], seedRev: 2, legacy: { valueField: 'name' } },
  { key: 'tisCreatedBy', title: 'TIS created by', section: 'projects', module: 'TIS', seed: [], legacy: { valueField: 'code' }, lockedCodes: ['OTHER'] },
  { key: 'banks', title: 'Banks', section: 'finance', module: 'Banks & accounts', seed: BANK_SEED, seedRev: 2, legacy: { valueField: 'name', autoPrefix: 'BNK' } },
  { key: 'bankBranches', title: 'Bank branches', section: 'finance', module: 'Banks & accounts', parentKey: 'banks', seed: [], legacy: { valueField: 'name', autoPrefix: 'BR' } },
  {
    key: 'craAgencies', title: 'CRA agencies', section: 'operations', module: 'Cash', legacy: { valueField: 'name', autoPrefix: 'CRA' },
    description: 'Cash replenishment agencies. Seeded rows store the short code the cash forecast keeps (CMS / SIS / Writer / Brinks / Other) with the full name as the label; rows added by the admin store their name. CMS is the forecast default.',
    lockedCodes: ['CMS'],
    // seedRev 2: forecast/model.ts CRA_OPTIONS (stored codes) with the names of cash/extras.ts CRA_OPTIONS as labels
    seed: [{ value: 'CMS', label: 'CMS Info Systems' }, { value: 'SIS', label: 'SIS Prosegur' }, { value: 'Writer', label: 'Writer Safeguard' }, { value: 'Brinks', label: 'Brinks India' }, 'Other'],
    seedRev: 2,
    usage: [{ collection: 'cash_forecasts', field: 'craFeasibility', label: 'Cash forecasts' }],
    fields: ['operations/business/BmCashForecast.tsx CRA feasibility', 'mobile/screens/SfForecast.tsx CRA feasibility', 'franchise/wizard/unitSteps.tsx:209 Unit › CRA agency'],
  },
  { key: 'vendors', title: 'Registered vendors', section: 'franchise', module: 'Sourcing', seed: [], legacy: { valueField: 'name', autoPrefix: 'VEN' } },
  { key: 'states', title: 'States / UTs', section: 'system', module: 'Locations', seed: STATE_SEED, seedRev: 2, legacy: { valueField: 'name', autoPrefix: 'ST' } },
  { key: 'districts', title: 'Districts', section: 'system', module: 'Locations', parentKey: 'states', seed: [], legacy: { valueField: 'name', autoPrefix: 'DT' } },
  { key: 'cities', title: 'Cities', section: 'system', module: 'Locations', parentKey: 'districts', seed: [], legacy: { valueField: 'name', autoPrefix: 'CT' }, description: 'Parent = "State|District".' },
  { key: 'payeeAccounts', title: 'Payee accounts (SD)', section: 'finance', module: 'Security deposit', seed: [], legacy: { valueField: 'name', autoPrefix: 'PA' }, description: 'name = account number, parent = vendor category, description = bank / holder.' },
]

/** Dak masters (were dak_master_values + built-in lists): users with Postal / Courier rights may add inline. */
const DAK: MasterDef[] = [
  {
    key: 'couriers', title: 'Courier providers', section: 'communication', module: 'Postal & Courier', allowInlineAdd: true,
    description: 'Courier / postal provider on inward and outward dak. Hand Delivery / By Hand skip the AWB check.',
    lockedCodes: ['Hand Delivery', 'By Hand'],
    seed: [...COURIER_COMPANIES],
    usage: [{ collection: 'dak_outward', field: 'courierCompany' }, { collection: 'dak_inward', field: 'courierCompany' }],
    fields: ['operations/daak/OutwardTab.tsx:224 Outward › Courier provider', 'operations/daak/InwardTab.tsx:70 Inward › Courier service provider'],
  },
  {
    key: 'dakDocumentTypes', title: 'Dak document types', section: 'communication', module: 'Postal & Courier', allowInlineAdd: true,
    description: 'Document dispatched on an outward dak (attachment document type).',
    lockedCodes: ['Other Commercial Document'],
    seed: [...ATTACHMENT_DOCUMENT_TYPES],
    usage: [{ collection: 'dak_outward', field: 'document.type' }],
    fields: ['operations/daak/OutwardTab.tsx:255 Outward › Document'],
  },
]

export const MASTER_DEFS: MasterDef[] = [...LEGACY, ...DAK, ...COMMUNICATION_DEFS, ...FRANCHISE_DEFS, ...PROJECTS_DEFS, ...OPERATIONS_DEFS, ...FINANCE_DEFS, ...LEGAL_DEFS, ...HR_DEFS]

const BY_KEY = new Map<string, MasterDef>()
for (const d of MASTER_DEFS) {
  if (BY_KEY.has(d.key)) throw new Error(`masters: duplicate key ${d.key}`)
  if (!/^[a-z][A-Za-z0-9]{1,47}$/.test(d.key)) throw new Error(`masters: bad key ${d.key}`)
  BY_KEY.set(d.key, d)
}
export const MASTER_KEYS = MASTER_DEFS.map((d) => d.key)
export const masterDef = (key: string) => BY_KEY.get(key)
export const isMasterKey = (key: string) => BY_KEY.has(key)

export type SeedOption = { value: string; label: string; locked: boolean; parent?: string; description?: string; meta?: Record<string, unknown> }
/** Normalised seed of a key (string → { value, label }). Values case-insensitively de-duplicated, first spelling wins. */
export function seedOptions(def: MasterDef): SeedOption[] {
  const seen = new Set<string>()
  const out: SeedOption[] = []
  for (const s of def.seed as SeedValue[]) {
    const o = typeof s === 'string' ? { value: s } : s
    const k = `${o.value.toLowerCase()}|${(o.parent ?? '').toLowerCase()}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ value: o.value, label: o.label ?? o.value, locked: !!def.codesLocked || !!o.locked || !!def.lockedCodes?.includes(o.value), parent: o.parent, description: o.description, meta: o.meta })
  }
  return out
}

/** Is this stored value reserved for the key (code branches on it)? */
export const isLockedValue = (def: MasterDef, value: string, rowLocked?: boolean) => !!rowLocked || !!def.codesLocked || !!def.lockedCodes?.includes(value)
