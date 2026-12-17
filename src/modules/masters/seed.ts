// Insert-only seed of the masters registry (SetupSeedMark pattern, one marker per key: `master:<key>`).
// First time a key is seen (startup ensureDefaults, the demo seed, or the first read of the key):
//   1. today's values (registry seed) are inserted — values already present (same stored value) are skipped;
//   2. dak keys copy the values users added on the outward form (dak_master_values) — insert-only;
//   3. editable keys with declared usage sources back-fill distinct values already stored in records that are not in
//      the list, as INACTIVE rows (meta.legacy) so history stays visible; admin can activate them;
//   4. the marker is written. Never again after that: deactivated / renamed rows are never touched or re-inserted.
// A `seedRev` bump runs it once more: new seed values are inserted and existing rows only get the seed meta flags they
// do not have yet (never overwritten).
import mongoose from 'mongoose'
import { logger } from '../../lib/logger.js'
import { Category, type CategoryDoc } from '../categories/model.js'
import { DakMasterValue } from '../courier/model.js'
import { SetupSeedMark } from '../setupcfg/model.js'
import { MASTER_DEFS, seedOptions, type MasterDef } from './registry.js'

/** Marker id per key; a def with `seedRev` gets a new marker so values added to its seed later are inserted once more (existing values are still skipped). */
export const seedMarkId = (key: string, rev?: number) => (rev ? `master:${key}@${rev}` : `master:${key}`)
const done = new Set<string>()
const inflight = new Map<string, Promise<number>>()

/** Forget the per-process "already seeded" memo (tests). */
export function resetMasterSeedMemo() {
  done.clear()
  inflight.clear()
}

const slug = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'V'
/** Stable code for a new row: slug of the value, -2, -3 … when taken. */
export function codeFor(value: string, taken: Set<string>) {
  const base = slug(value)
  let code = base
  for (let n = 2; taken.has(code); n++) code = `${base.slice(0, 28)}-${n}`
  taken.add(code)
  return code
}

const DAK_KIND: Record<string, 'courier' | 'documentType'> = { couriers: 'courier', dakDocumentTypes: 'documentType' }
const BACKFILL_LIMIT = 300

/** Seeds one key if its marker is missing. Returns the number of rows inserted. */
export async function ensureMasterSeeded(def: MasterDef): Promise<number> {
  if (done.has(def.key)) return 0
  const running = inflight.get(def.key)
  if (running) return running
  const p = seedKey(def).finally(() => inflight.delete(def.key))
  inflight.set(def.key, p)
  return p
}

async function seedKey(def: MasterDef): Promise<number> {
  const id = seedMarkId(def.key, def.seedRev)
  if (await SetupSeedMark.exists({ _id: id })) {
    done.add(def.key)
    return 0
  }
  const existing = await Category.find({ key: def.key }, { code: 1, name: 1, value: 1, category: 1, meta: 1 }).lean<CategoryDoc[]>()
  const vf = def.legacy?.valueField ?? 'name'
  const valOf = (r: CategoryDoc) => r.value || (vf === 'code' ? r.code : r.name)
  const have = new Set(existing.map((r) => `${valOf(r).toLowerCase()}|${(r.category ?? '').toLowerCase()}`))
  const codes = new Set(existing.map((r) => r.code))
  const docs: Partial<CategoryDoc>[] = []
  const add = (o: { value: string; label?: string; parent?: string; description?: string; locked?: boolean; meta?: Record<string, unknown>; active?: boolean; sort?: number }, createdBy: string) => {
    const k = `${o.value.toLowerCase()}|${(o.parent ?? '').toLowerCase()}`
    if (!o.value.trim() || have.has(k)) return
    have.add(k)
    docs.push({
      key: def.key, code: codeFor(o.value, codes), name: o.label ?? o.value, value: o.value, category: o.parent, description: o.description,
      active: o.active ?? true, locked: o.locked || undefined, sort: o.sort, meta: o.meta, seeded: true, createdBy,
    })
  }

  // seedRev top-up of behaviour flags: a seed value whose row already exists gets the seed meta keys that row lacks
  // (e.g. hideOnForm added to the seed later). Keys the row already has — set by the admin, even to false — stay.
  const metaFills: { code: string; set: Record<string, unknown> }[] = []
  for (const o of seedOptions(def)) {
    if (!o.meta) continue
    const k = `${o.value.toLowerCase()}|${(o.parent ?? '').toLowerCase()}`
    const row = existing.find((r) => `${valOf(r).toLowerCase()}|${(r.category ?? '').toLowerCase()}` === k)
    if (!row) continue
    const cur = (row.meta ?? {}) as Record<string, unknown>
    const missing = Object.entries(o.meta).filter(([mk]) => !(mk in cur))
    if (missing.length) metaFills.push({ code: row.code, set: { ...cur, ...Object.fromEntries(missing) } })
  }
  if (metaFills.length) await Category.bulkWrite(metaFills.map((m) => ({ updateOne: { filter: { key: def.key, code: m.code }, update: { $set: { meta: m.set } } } })))

  seedOptions(def).forEach((o, i) => add({ ...o, sort: (i + 1) * 10 }, 'System'))

  const kind = DAK_KIND[def.key]
  if (kind) {
    const added = await DakMasterValue.find({ kind }, { value: 1, createdBy: 1 }).sort('value').lean()
    for (const a of added) add({ value: a.value }, a.createdBy || 'System')
  }

  if (!def.codesLocked && def.usage?.length && mongoose.connection.db) {
    for (const u of def.usage) {
      try {
        const vals = (await mongoose.connection.db.collection(u.collection).distinct(u.field)).filter((v): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 120)
        for (const v of vals.slice(0, BACKFILL_LIMIT)) add({ value: v.trim(), active: false, meta: { legacy: true, from: `${u.collection}.${u.field}` } }, 'System (back-fill)')
      } catch {
        /* collection missing — nothing to back-fill */
      }
    }
  }

  let inserted = 0
  if (docs.length) {
    try {
      const r = await Category.insertMany(docs, { ordered: false })
      inserted = r.length
    } catch (err: any) {
      // a concurrent seeder inserted the same codes: keep what got in
      if (err?.code !== 11000 && !err?.writeErrors) throw err
      inserted = err?.insertedDocs?.length ?? err?.result?.insertedCount ?? 0
    }
  }
  await SetupSeedMark.updateOne({ _id: id }, { $setOnInsert: { at: new Date() } }, { upsert: true })
  done.add(def.key)
  return inserted
}

/** Seeds every registered key that has no marker yet (startup + demo seed). */
export async function seedMasters(): Promise<{ keys: string[]; rows: number }> {
  resetMasterSeedMemo() // the database may have been reset since the memo was filled
  const marks = new Set((await SetupSeedMark.find({ _id: { $regex: '^master:' } }, { _id: 1 }).lean()).map((m) => String(m._id)))
  const keys: string[] = []
  let rows = 0
  for (const d of MASTER_DEFS) {
    if (marks.has(seedMarkId(d.key, d.seedRev))) {
      done.add(d.key)
      continue
    }
    const n = await seedKey(d)
    keys.push(d.key)
    rows += n
  }
  if (keys.length) logger.info({ keys: keys.length, rows }, 'masters: seeded new keys (insert-only)')
  return { keys, rows }
}
