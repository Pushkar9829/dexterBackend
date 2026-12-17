// Dynamic masters — server-side read + validation helpers (docs/masters-design.md).
//
//   masterOptions(key, {filter}) cached options of a key (all rows incl. inactive), sorted; filter = per-list meta tag
//   masterValues(key, {filter})  active stored values (for /meta endpoints)
//   zMaster(key)                zod string for a body field that takes a master value (replaces z.enum(CONST))
//   assertMaster(key, v, opts)  service-side check: an ACTIVE value on create; on edit the unchanged stored value
//                               (opts.allowStored) is accepted even when it was deactivated; locked values always pass
//
// The cache is per process, 60 s, and cleared by every write through the masters / categories API (invalidateMasters).
import mongoose from 'mongoose'
import { z } from 'zod'
import { Category, type CategoryDoc } from '../modules/categories/model.js'
import { isLockedValue, masterDef, seedOptions, type MasterDef } from '../modules/masters/registry.js'
import { ensureMasterSeeded } from '../modules/masters/seed.js'
import { badRequest } from './errors.js'

export type MasterOption = {
  value: string
  label: string
  code: string
  active: boolean
  locked: boolean
  sort?: number
  parent?: string
  description?: string
  meta?: Record<string, unknown>
}

const TTL = 60_000
const cache = new Map<string, { at: number; rows: MasterOption[] }>()

/** Clear the cache of one key (or all). Called after every write. */
export function invalidateMasters(key?: string) {
  if (key) cache.delete(key)
  else cache.clear()
}

export function defOrThrow(key: string): MasterDef {
  const d = masterDef(key)
  if (!d) throw new Error(`masters: unknown key ${key}`)
  return d
}

/** The string records store for a row (rows created before the registry have no `value`). */
export function rowValue(def: MasterDef, row: Pick<CategoryDoc, 'value' | 'code' | 'name'>): string {
  if (row.value) return row.value
  return def.legacy?.valueField === 'code' ? row.code : row.name
}

export function toOption(def: MasterDef, r: CategoryDoc): MasterOption {
  const value = rowValue(def, r)
  return {
    value, label: r.name, code: r.code, active: r.active !== false, locked: isLockedValue(def, value, r.locked),
    sort: r.sort ?? undefined, parent: r.category || undefined, description: r.description || undefined, meta: r.meta ?? undefined,
  }
}

/** Display order: sort ascending, rows without a sort after them by label. */
export const byOrder = (a: { sort?: number; label: string }, b: { sort?: number; label: string }) =>
  (a.sort ?? Number.MAX_SAFE_INTEGER) - (b.sort ?? Number.MAX_SAFE_INTEGER) || a.label.localeCompare(b.label)

/**
 * Per-list filter of a shared master (MasterDef.tags): keeps the options whose `meta[field]` is / contains `value`.
 * An option without the tag applies to every list (so a value the admin adds shows until it is tagged).
 */
export type MasterFilter = { field: string; value: string }
export function matchesFilter(o: { meta?: Record<string, unknown> }, f?: MasterFilter | null): boolean {
  if (!f) return true
  const t = o.meta?.[f.field]
  if (t === undefined || t === null) return true
  return Array.isArray(t) ? t.includes(f.value) : t === f.value
}

/** All options of a key (active + inactive), cached. Seeds the key first if it never was (insert-only). */
export async function masterOptions(key: string, opts: { filter?: MasterFilter } = {}): Promise<MasterOption[]> {
  const def = defOrThrow(key)
  const hit = cache.get(key)
  let out: MasterOption[]
  if (hit && Date.now() - hit.at < TTL) out = hit.rows
  else {
    await ensureMasterSeeded(def)
    const rows = await Category.find({ key }).lean<CategoryDoc[]>()
    out = rows.map((r) => toOption(def, r)).sort(byOrder)
    cache.set(key, { at: Date.now(), rows: out })
  }
  return opts.filter ? out.filter((o) => matchesFilter(o, opts.filter)) : out
}

/** Active stored values of a key, in display order (what a /meta endpoint returns instead of a const). */
export async function masterValues(key: string, opts: { filter?: MasterFilter } = {}): Promise<string[]> {
  return (await masterOptions(key, opts)).filter((o) => o.active).map((o) => o.value)
}

/**
 * Zod schema for a master-valued body field: a trimmed string. Membership is checked by assertMaster in the service
 * (it needs the stored record for the "unchanged inactive value" rule). Throws at import time for an unknown key.
 */
export function zMaster(key: string, max = 120) {
  defOrThrow(key)
  return z.string().trim().min(1).max(max)
}

export type AssertMasterOpts = {
  /** the record's current stored value (edit): accepted unchanged even when inactive */
  allowStored?: string | readonly string[] | null
  /** field name for the 400 error details */
  field?: string
  /** shared master: the value must apply to this list (meta tag, see MasterFilter); the unchanged stored value still passes */
  filter?: MasterFilter
}

/**
 * Validates a master value. Empty / undefined passes (requiredness is the zod schema's job). Accepts: an active value,
 * a locked value (code branches on it), or the record's unchanged stored value (opts.allowStored). Matching is exact;
 * a case-only difference is accepted and the stored spelling returned. Returns the canonical value.
 */
export async function assertMaster(key: string, value: string | undefined | null, opts: AssertMasterOpts = {}): Promise<string | undefined> {
  if (value === undefined || value === null || value === '') return value ?? undefined
  const def = defOrThrow(key)
  const stored = opts.allowStored == null ? [] : typeof opts.allowStored === 'string' ? [opts.allowStored] : [...opts.allowStored]
  if (stored.includes(value)) return value
  const rows = await masterOptions(key)
  const row = rows.find((o) => o.value === value) ?? rows.find((o) => o.value.toLowerCase() === value.toLowerCase())
  if (row && opts.filter && !matchesFilter(row, opts.filter))
    throw badRequest(`"${value}" is not an option of ${def.title} for this form`, { fields: [opts.field ?? key], master: key, value, list: opts.filter.value }, 'MASTER_VALUE')
  if (row && (row.active || row.locked)) return row.value
  if (!row && isLockedValue(def, value) && seedOptions(def).some((s) => s.value === value)) return value
  throw badRequest(
    row ? `"${value}" is no longer an active option of ${def.title}` : `"${value}" is not an option of ${def.title}`,
    { fields: [opts.field ?? key], master: key, value },
    'MASTER_VALUE',
  )
}

/** assertMaster for an array field; stored values of the record stay valid. */
export async function assertMasterList(key: string, values: readonly string[] | undefined, opts: AssertMasterOpts = {}) {
  if (!values) return values
  const out: string[] = []
  for (const v of values) out.push((await assertMaster(key, v, opts))!)
  return out
}

/** "Used by N records": counts each declared usage source of the key. */
export async function masterUsage(key: string, value: string): Promise<{ total: number; sources: { collection: string; field: string; label?: string; count: number }[] }> {
  const def = defOrThrow(key)
  const db = mongoose.connection.db
  const sources = []
  for (const u of def.usage ?? []) {
    const count = db ? await db.collection(u.collection).countDocuments({ [u.field]: value }).catch(() => 0) : 0
    sources.push({ ...u, count })
  }
  return { total: sources.reduce((a, s) => a + s.count, 0), sources }
}
