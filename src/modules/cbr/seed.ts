// Deterministic Operations-A demo data (from the seeded Site Master / franchises). Mirrors the frontend seeds.
import { bumpCounter } from '../../db/counter.js'
import { CashLoadingRecord } from '../cashloading/model.js'
import { Site, type SiteDoc } from '../sites/model.js'
import { CbrCounterClear, CbrDaily, CbrRecord, type GroupKey, type Qty } from './model.js'
import { ACK_TEXT, ACK_VERSION, KIND_META, isoAdd, snapshotOf, type CashKind } from './shared.js'
import type { CashRecordDoc, CashStatus } from './schema.js'

export function rng(seed: number) {
  let s = seed % 233280
  return () => {
    s = (s * 9301 + 49297) % 233280
    return s / 233280
  }
}
export const SEED_ACTORS = {
  crm: { userId: 'USR-007', name: 'Arjun Sethi' },
  admin: { userId: 'USR-002', name: 'Meera Iyer' },
  ops: { userId: 'USR-003', name: 'Vikram Mehta' },
  finance: { userId: 'USR-004', name: 'Priya Nair' },
}
/** Franchise maker identity (the demo franchisee persona is a real user; others are franchise app users). */
export const frUser = (frId: string, frName: string) => (frId === 'FR-UP-00305' ? { userId: 'USR-009', name: 'Ranjeet Pal' } : { userId: `FRU-${frId}`, name: `${frName} (Franchise)` })
export const at = (d: string, h: number, m = 15) => new Date(`${d}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000+05:30`)

/** Sites of a type, the demo franchisee's own sites first (so the self-service persona has data). */
export async function sitesOfType(filter: Record<string, unknown>, n: number): Promise<SiteDoc[]> {
  // only sites that already have an ATM ID (sites still in the new-site flow have none until it is generated)
  const hasAtm = { atmId: { $exists: true, $nin: ['', null] } }
  const own = await Site.find({ ...filter, ...hasAtm, frId: 'FR-UP-00305' }).sort('siteId').lean()
  const rest = await Site.find({ ...filter, ...hasAtm, frId: { $ne: 'FR-UP-00305' } }).sort('siteId').limit(n).lean()
  return [...own, ...rest].slice(0, n)
}

const PLAN: CashStatus[] = ['Approved', 'Approved', 'Approved', 'Pending Verification', 'Pending Verification', 'Pending Approval', 'Returned for Correction', 'Approved', 'Rejected', 'Draft', 'Pending Approval', 'Approved']

async function seedCash(kind: CashKind) {
  const m = KIND_META[kind]
  const sites = await sitesOfType({ siteType: m.siteType }, 10)
  if (!sites.length) return 0
  const r = rng(kind === 'CBR' ? 515 : 919)
  const docs: Partial<CashRecordDoc>[] = []
  for (let i = 0; i < PLAN.length; i++) {
    const status = PLAN[i]!
    const site = sites[i % sites.length]!
    const snap = await snapshotOf(site)
    const date = isoAdd('2026-11-24', -i)
    const fu = frUser(snap.frId, snap.franchiseName)
    const amountPaise = Math.round((3 + r() * 6) * 50) * 1000 * 100
    const indent = amountPaise + Math.round(r() * 20) * 1000 * 100
    const fileId = `FIL-SEED-${kind === 'CBR' ? 'C' : 'L'}${i}`
    const trail: CashRecordDoc['trail'] = { createdBy: fu.userId, createdByName: fu.name, createdAt: at(date, 9) }
    const statusLog: CashRecordDoc['statusLog'] = [{ at: at(date, 9), by: fu.name, status: 'Draft' }]
    if (status !== 'Draft') {
      Object.assign(trail, { submittedBy: fu.userId, submittedByName: fu.name, submittedAt: at(date, 10), acknowledgement: { text: `${ACK_TEXT.English}\n${ACK_TEXT.Hindi}`, version: ACK_VERSION, lang: i % 3 === 0 ? 'Hindi' : 'English', at: at(date, 10), by: fu.userId, byName: fu.name } })
      statusLog.push({ at: at(date, 10), by: fu.name, status: 'Submitted' }, { at: at(date, 10), by: 'System', status: 'Pending Verification' })
    }
    if (status === 'Approved' || status === 'Pending Approval' || status === 'Rejected') {
      Object.assign(trail, { verifiedBy: SEED_ACTORS.crm.userId, verifiedByName: SEED_ACTORS.crm.name, verifiedAt: at(date, 13) })
      statusLog.push({ at: at(date, 13), by: SEED_ACTORS.crm.name, status: 'Verified' }, { at: at(date, 13), by: 'System', status: 'Pending Approval' })
    }
    if (status === 'Approved') {
      Object.assign(trail, { approvedBy: SEED_ACTORS.admin.userId, approvedByName: SEED_ACTORS.admin.name, approvedAt: at(date, 17) })
      statusLog.push({ at: at(date, 17), by: SEED_ACTORS.admin.name, status: 'Approved' }, { at: at(date, 17), by: 'System', status: 'Locked', note: `Saved & locked in ${m.master}` })
    }
    if (status === 'Returned for Correction') {
      Object.assign(trail, { returnedBy: SEED_ACTORS.crm.userId, returnedByName: SEED_ACTORS.crm.name, returnReason: 'Counter slip not legible — re-upload and confirm daily indent.' })
      statusLog.push({ at: at(date, 14), by: SEED_ACTORS.crm.name, status, note: trail.returnReason })
    }
    const rejectReason = status === 'Rejected' ? 'Duplicate entry for the same replenishment cycle.' : undefined
    if (rejectReason) {
      Object.assign(trail, { returnedBy: SEED_ACTORS.admin.userId, returnedByName: SEED_ACTORS.admin.name, returnReason: rejectReason })
      statusLog.push({ at: at(date, 17), by: SEED_ACTORS.admin.name, status, note: rejectReason })
    }
    const documents = status === 'Draft' ? [] : [{ fileId, name: `${m.prefix}_${snap.atmId}_${date.replace(/-/g, '')}.pdf`, size: 180_000 + i * 9000, at: at(date, 10), by: fu.userId, byName: fu.name }]
    const base: Partial<CashRecordDoc> = {
      ...snap, recordId: `${m.prefix}-2026-${1001 + i}`, kind, formName: m.formNames[i % m.formNames.length], date, lastDate: isoAdd(date, -1 - (i % 3)),
      amountPaise, denominations: [], dailyIndentPaise: indent, cashWithdrawalPaise: Math.round((indent * (0.4 + r() * 0.5)) / 100_000) * 100_000,
      openingBalancePaise: kind === 'Cash Loading' ? Math.round(r() * 200) * 1000 * 100 : 0, remarks: status === 'Draft' ? 'Draft — counter slip pending' : '',
      documents, docHistory: documents.map((d) => ({ at: d.at, by: d.byName, name: d.name, fileId: d.fileId, action: 'Uploaded' as const })),
      status, locked: status === 'Approved', version: 1, channel: i % 4 === 3 ? 'Web – on behalf of Franchise' : 'Franchise App', trail, statusLog, modifications: [], taskRefs: [], rejectReason,
    }
    base.versions = status === 'Approved' ? [{ version: 1, at: at(date, 17), by: SEED_ACTORS.admin.userId, byName: SEED_ACTORS.admin.name, reason: 'Approved & locked', snapshot: { amountPaise, date } }] : []
    docs.push(base)
  }
  const M = kind === 'CBR' ? CbrRecord : CashLoadingRecord
  await M.insertMany(docs)
  await bumpCounter(`${m.prefix}-2026`, 1000 + PLAN.length)
  return docs.length
}

/** Daily denomination CBR for a handful of FFM sites (port of the frontend genSite). */
export async function seedDaily(end = '2026-11-24', days = 20, opts: { sites?: Awaited<ReturnType<typeof sitesOfType>>; counters?: boolean } = {}) {
  const sites = opts.sites ?? (await sitesOfType({ siteType: 'FFM' }, 5))
  const docs = []
  const clears = []
  for (const [idx, site] of sites.entries()) {
    const r = rng(7919 * (idx + 3))
    const scale = 0.65 + (idx % 5) * 0.12
    let opening: Qty = [400, 1500, 2400, null, null]
    const snap = await snapshotOf(site)
    const cra = site.frId === 'FR-UP-00305' ? { cra: 'CMS Info Systems', mf: 'CMS' } : { cra: 'FR', mf: 'FR' }
    for (let day = 0; day < days; day++) {
      const date = isoAdd(end, day - days + 1)
      const disp: Qty = [Math.min(opening[0]!, Math.round((30 + r() * 80) * scale)), Math.min(opening[1]!, Math.round((150 + r() * 230) * scale)), Math.min(opening[2]!, Math.round((280 + r() * 480) * scale)), null, null]
      const purgeRaw = [r() < 0.3 ? 1 + Math.floor(r() * 3) : 0, r() < 0.3 ? 1 + Math.floor(r() * 2) : 0, r() < 0.2 ? 1 : 0]
      const purge: Qty = [...purgeRaw.map((p, i) => Math.max(0, Math.min(p, opening[i]! - disp[i]! - 1))), null, null]
      const over: Qty = [0, 0, 0, null, null]
      const short: Qty = [0, 0, 0, null, null]
      if (day === (idx * 3 + 13) % days) over[0] = 1
      if (day === (idx * 5 + 7) % days) short[2] = 1
      const physical: Qty = opening.map((o, i) => (o == null ? null : o - (disp[i] ?? 0) - (purge[i] ?? 0) + (over[i] ?? 0) - (short[i] ?? 0)))
      const physicalRupees = physical.reduce<number>((s, n, i) => s + (n ?? 0) * [100, 200, 500, 1000, 2000][i]!, 0)
      const load: Qty = physicalRupees < 900000 ? [200, 800, 1600, null, null] : [null, null, null, null, null]
      const loaded = load.some((n) => n != null)
      const closing: Qty = physical.map((p, i) => (p == null ? null : p + (load[i] ?? 0)))
      const sw: Qty = opening.map((o, i) => (o == null ? null : o - (disp[i] ?? 0) - (purge[i] ?? 0) + (load[i] ?? 0)))
      const ymd = date.replace(/-/g, '')
      const groups: Record<GroupKey, Qty> = { opening, dispensed: disp, purge, overage: over, shortage: short, physical, replenishment: load, closing, switch: sw }
      docs.push({
        dailyId: `${site.siteId}-${ymd}`, siteId: site.siteId, atmId: site.atmId, frId: site.frId, date, cra: cra.cra, mfName: cra.mf, bank: snap.bank, atmLocation: snap.atmLocation,
        indentNo: loaded ? `IND/${site.atmId.slice(-5)}/${ymd.slice(2)}` : '', eodTime: `21:${String(15 + Math.floor(r() * 44)).padStart(2, '0')}`,
        remarks: day === (idx * 5 + 7) % days ? 'Shortage of 1 × ₹500 at EOD count; FR to deposit.' : day === (idx * 3 + 13) % days ? 'Overage of 1 × ₹100 moved to suspense.' : loaded ? `Cash loaded by ${cra.cra} against indent.` : '',
        groups, uploadedBy: frUser(site.frId, snap.franchiseName).userId, uploadedByName: frUser(site.frId, snap.franchiseName).name, updatedBy: 'System (demo seed)',
      })
      opening = closing
    }
    clears.push({ atmId: site.atmId, siteId: site.siteId, frId: site.frId, make: site.machineType, clearedAt: at(isoAdd(end, -1 - (idx % 6)), 8 + (idx % 4)), eodAt: at(end, 21), by: SEED_ACTORS.ops.userId, byName: SEED_ACTORS.ops.name })
  }
  if (docs.length) await CbrDaily.insertMany(docs)
  if (clears.length && opts.counters !== false) await CbrCounterClear.insertMany(clears)
  return { daily: docs.length, counters: opts.counters === false ? 0 : clears.length, docs }
}

export async function seedCashMasters() {
  if (await CbrRecord.exists({})) return { cbrRecords: 0, cashLoadingRecords: 0, cbrDaily: 0, cbrCounterClears: 0 }
  const cbrRecords = await seedCash('CBR')
  const cashLoadingRecords = await seedCash('Cash Loading')
  const d = await seedDaily()
  return { cbrRecords, cashLoadingRecords, cbrDaily: d.daily, cbrCounterClears: d.counters }
}
