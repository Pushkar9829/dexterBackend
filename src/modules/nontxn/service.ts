// Non-Transaction Sites & Penalty — engine. Daily TXN (txndata/service) calls syncNonTxn() inside its own transaction after
// every create / edit / import, so a submitted Transaction Count of 0 lands in the Non-TXN sheet at once and the ATM's
// monthly penalty record is rebuilt. Everything here is idempotent: rebuild() re-runs the same sync over a date range.
import { nextId } from '../../db/counter.js'
import { sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { Complaint } from '../complaints/model.js'
import { audit } from '../audit/service.js'
import { franchiseName, hist, isValidIsoDate, normDate, rupeesToPaise, todayIso } from '../opsintel/shared.js'
import { Site } from '../sites/model.js'
import { TxnRecord } from '../txndata/model.js'
import { NonTxnRow, NonTxnSettings, Penalty, type LinkedDocket, type NonTxnRowDoc, type PenaltyDoc } from './model.js'

export type DayKey = { atmId: string; date: string }
const keyOf = (k: DayKey) => `${k.atmId}|${k.date}`
const CHUNK = 500
const chunks = <T>(xs: T[], n = CHUNK) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n))

/** dd.mm.yyyy */
export const dmyOf = (iso: string) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}` : iso)
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const monthLabel = (m: string) => (/^\d{4}-\d{2}$/.test(m) ? `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}` : m)
const addDays = (iso: string, d: number) => {
  const x = new Date(`${iso}T00:00:00Z`)
  x.setUTCDate(x.getUTCDate() + d)
  return x.toISOString().slice(0, 10)
}
/** IST day bounds of an ISO date. */
const istStart = (iso: string) => new Date(`${iso}T00:00:00+05:30`)
const istDay = (d?: Date | null) => (d ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : '')

// ── Settings (per-day rate) ─────────────────────────────────────────────
export async function getSettings() {
  const s = await NonTxnSettings.findById('default', null, sess()).lean()
  return { ratePaisePerDay: s?.ratePaisePerDay ?? 0, updatedByName: s?.updatedByName ?? null, updatedAt: s?.updatedAt ?? null, history: (s?.history ?? []).slice(-20) }
}
export async function setRate(ratePaisePerDay: number) {
  const before = (await getSettings()).ratePaisePerDay
  const a = currentActor()
  await NonTxnSettings.updateOne(
    { _id: 'default' },
    { $set: { ratePaisePerDay, updatedBy: a.userId, updatedByName: a.name, updatedAt: new Date() }, $push: { history: hist(`Per-day penalty rate ₹${(before / 100).toFixed(2)} → ₹${(ratePaisePerDay / 100).toFixed(2)}`, [{ field: 'ratePaisePerDay', from: before, to: ratePaisePerDay }]) } },
    { upsert: true, ...sess() },
  )
  await audit({ entity: 'NonTxnSettings', ref: 'default', action: 'Non-TXN penalty rate changed', before: { ratePaisePerDay: before }, after: { ratePaisePerDay } })
  return getSettings()
}

// ── Complaint linking ───────────────────────────────────────────────────
type ComplaintLite = { complaintId: string; docket?: string; status: string; receivedAt: Date; closedAt?: Date; resolution?: { note?: string; at?: Date }; category: string; subcategory?: string; title: string; details?: string; updates?: { text: string }[] }
/** When a complaint stopped being open: closed, else resolved, else still open. */
const endOf = (c: ComplaintLite) => c.closedAt ?? c.resolution?.at ?? null
const docketOf = (c: ComplaintLite): LinkedDocket => ({
  docket: c.docket || c.complaintId,
  complaintId: c.complaintId,
  status: c.status,
  openedOn: istDay(c.receivedAt),
  closedOn: istDay(endOf(c)),
  reason: [c.category, c.subcategory].filter(Boolean).join(' / ') + (c.title ? ` — ${c.title}` : ''),
  closure: c.resolution?.note?.trim() ?? '',
  remarks: (c.updates ?? []).map((u) => u.text?.trim()).filter(Boolean).slice(-3).join(' | ').slice(0, 500),
})
/** Complaints (submitted, not drafts) of `atmId` open at any time in [from, to] (IST days). */
async function complaintsFor(atmId: string, from: string, to: string) {
  const end = istStart(addDays(to, 1))
  const start = istStart(from)
  const list = await Complaint.find(
    { atmId, draft: { $ne: true }, receivedAt: { $lt: end } },
    { complaintId: 1, docket: 1, status: 1, receivedAt: 1, closedAt: 1, resolution: 1, category: 1, subcategory: 1, title: 1, details: 1, updates: 1 },
    sess(),
  ).sort('receivedAt').lean<ComplaintLite[]>()
  return list.filter((c) => {
    const e = endOf(c)
    return !e || e >= start
  })
}
/** Complaints open on `date` (registered by the end of that day, not closed before it started). */
const openOn = (list: ComplaintLite[], date: string) => {
  const s = istStart(date)
  const e = istStart(addDays(date, 1))
  return list.filter((c) => c.receivedAt < e && (!endOf(c) || endOf(c)! >= s))
}

// ── Remark consolidation (rule-based "AI" summary; deterministic, nothing leaves the server) ──
export const REMARK_RULE_VERSION = 'nontxn-remark v1 (2026-12-16)'
/** 01.12–03.12.2026, 07.12.2026 */
export function compressDates(dates: string[]) {
  const ds = [...new Set(dates)].sort()
  const runs: [string, string][] = []
  for (const d of ds) {
    const last = runs.at(-1)
    if (last && addDays(last[1], 1) === d) last[1] = d
    else runs.push([d, d])
  }
  return runs.map(([a, b]) => (a === b ? dmyOf(a) : `${dmyOf(a).slice(0, 5)}–${dmyOf(b)}`)).join(', ')
}
/**
 * Penalty description for an ATM: the zero-transaction days, then every complaint docket registered on the site for those
 * days with its reason, status and remarks / closure note, then the days that had no complaint.
 */
export function consolidateRemark(rows: Pick<NonTxnRowDoc, 'date' | 'dockets' | 'importedDockets' | 'importRemark' | 'note'>[]) {
  if (!rows.length) return ''
  const dates = rows.map((r) => r.date)
  const parts = [`Zero transactions on ${dates.length} day(s): ${compressDates(dates)}.`]
  const seen = new Map<string, { d: LinkedDocket; days: string[] }>()
  for (const r of rows) for (const d of r.dockets ?? []) {
    const hit = seen.get(d.docket)
    if (hit) hit.days.push(r.date)
    else seen.set(d.docket, { d, days: [r.date] })
  }
  for (const { d, days } of seen.values()) {
    const state = d.status === 'Open' ? 'still open' : `${d.status.toLowerCase()}${d.closedOn ? ` ${dmyOf(d.closedOn)}` : ''}`
    const detail = d.closure || d.remarks
    parts.push(`Docket ${d.docket} (${d.reason}; opened ${dmyOf(d.openedOn)}, ${state}) covers ${compressDates(days)}${detail ? ` — ${detail}` : ''}.`)
  }
  const imported = [...new Set(rows.flatMap((r) => r.importedDockets ?? []))].filter((x) => !seen.has(x))
  if (imported.length) parts.push(`Docket(s) from the historical sheet: ${imported.join(', ')}.`)
  const noDocket = rows.filter((r) => !(r.dockets ?? []).length && !(r.importedDockets ?? []).length).map((r) => r.date)
  if (noDocket.length) parts.push(seen.size || imported.length ? `No complaint registered for ${compressDates(noDocket)}.` : 'No complaint was registered for these days (site down without a complaint docket).')
  const notes = [...new Set(rows.flatMap((r) => [r.importRemark, r.note]).map((x) => x?.trim()).filter(Boolean))]
  if (notes.length) parts.push(`Remarks: ${notes.join('; ')}.`)
  return parts.join(' ').slice(0, 1500)
}

// ── Sync from Daily TXN ─────────────────────────────────────────────────
type SiteLite = { siteId: string; atmId: string; frId: string; state?: string; district?: string; city?: string }
async function sitesByAtm(atms: string[]) {
  const list = atms.length ? await Site.find({ atmId: { $in: atms } }, { siteId: 1, atmId: 1, frId: 1, state: 1, district: 1, city: 1 }, sess()).lean<SiteLite[]>() : []
  return new Map(list.map((s) => [s.atmId, s]))
}

/**
 * Bring the Non-TXN sheet in line with the Daily TXN data for these ATM-days: a submitted count of 0 adds the day
 * (once — unique ATM + date); a count above 0 removes it; a day whose TXN record moved away (date edit) is removed unless
 * it came from a historical import without daily data. Then the ATM's day counters, complaint dockets and monthly penalty
 * records are recalculated. Runs inside the caller's transaction.
 */
export async function syncNonTxn(keys: DayKey[], opts: { batch?: string } = {}) {
  const uniq = [...new Map(keys.filter((k) => k.atmId && isValidIsoDate(k.date)).map((k) => [keyOf(k), k])).values()]
  if (!uniq.length) return { added: 0, removed: 0 }
  const adds: { atmId: string; date: string; txnId: string; siteId: string; frId: string; franchiseName?: string }[] = []
  const removes: NonTxnRowDoc[] = []
  const touched = new Map<string, Set<string>>()
  const touch = (atmId: string, date: string) => touched.set(atmId, (touched.get(atmId) ?? new Set()).add(date.slice(0, 7)))
  for (const part of chunks(uniq)) {
    const ors = part.map((k) => ({ atmId: k.atmId, txnDate: k.date }))
    const [txns, rows] = await Promise.all([
      TxnRecord.find({ $or: ors }, { atmId: 1, txnDate: 1, txnCount: 1, txnId: 1, siteId: 1, frId: 1, franchiseName: 1 }, sess()).lean(),
      NonTxnRow.find({ $or: part.map((k) => ({ atmId: k.atmId, date: k.date })) }, null, sess()).lean<NonTxnRowDoc[]>(),
    ])
    const tx = new Map(txns.map((t) => [`${t.atmId}|${t.txnDate}`, t]))
    const have = new Map(rows.map((r) => [`${r.atmId}|${r.date}`, r]))
    for (const k of part) {
      const t = tx.get(keyOf(k))
      const r = have.get(keyOf(k))
      if (t && t.txnCount === 0) {
        if (!r) adds.push({ atmId: t.atmId, date: t.txnDate, txnId: t.txnId, siteId: t.siteId, frId: t.frId, franchiseName: t.franchiseName })
        else if (r.txnId !== t.txnId) {
          await NonTxnRow.updateOne({ rowId: r.rowId }, { $set: { txnId: t.txnId, txnCount: 0 }, $push: { history: hist(`Linked to Daily TXN record ${t.txnId}`) } }, sess())
          touch(k.atmId, k.date)
        }
      } else if (r && (t || r.source !== 'Import')) removes.push(r)
    }
  }
  if (adds.length) {
    const sites = await sitesByAtm([...new Set(adds.map((a) => a.atmId))])
    const docs = []
    for (const a of adds) {
      const s = sites.get(a.atmId)
      docs.push({
        rowId: await nextId('NTX', 6), date: a.date, month: a.date.slice(0, 7), atmId: a.atmId, siteId: s?.siteId ?? a.siteId, frId: s?.frId ?? a.frId,
        franchiseeName: a.franchiseName || (await franchiseName(s?.frId ?? a.frId)), city: s?.city || s?.district || '', state: s?.state ?? '', txnCount: 0, txnId: a.txnId, source: 'Auto' as const,
        consecutiveDays: 1, monthDays: 1, dockets: [], importedDockets: [], ...(opts.batch ? { importBatch: opts.batch } : {}),
        history: [hist(`Added automatically: Daily TXN ${a.txnId} has Transaction Count 0`)],
      })
      touch(a.atmId, a.date)
    }
    await NonTxnRow.insertMany(docs, sess())
  }
  if (removes.length) {
    await NonTxnRow.deleteMany({ rowId: { $in: removes.map((r) => r.rowId) } }, sess())
    for (const r of removes) touch(r.atmId, r.date)
    await audit({ entity: 'NonTxnRow', ref: removes.length === 1 ? `${removes[0]!.atmId} ${removes[0]!.date}` : `${removes.length} rows`, action: 'Non-TXN day removed (Daily TXN count no longer 0)', detail: removes.map((r) => `${r.atmId} ${r.date}`).join(', ').slice(0, 900) })
  }
  if (adds.length) await audit({ entity: 'NonTxnRow', ref: adds.length === 1 ? `${adds[0]!.atmId} ${adds[0]!.date}` : `${adds.length} rows`, action: 'Non-TXN day added from Daily TXN', detail: adds.map((a) => `${a.atmId} ${a.date}`).join(', ').slice(0, 900) })
  await recalcAtms(touched)
  return { added: adds.length, removed: removes.length }
}

/** Day counters, complaint dockets and the monthly penalty for the touched ATM-months. */
export async function recalcAtms(touched: Map<string, Set<string>>) {
  let penalties = 0
  for (const [atmId, months] of touched) {
    // counters: every row of the ATM (a run can cross months, so later months may change too)
    const all = await NonTxnRow.find({ atmId }, { rowId: 1, date: 1, month: 1, consecutiveDays: 1, monthDays: 1 }, sess()).sort('date').lean()
    const ops = []
    let run = 0
    let prev = ''
    const perMonth = new Map<string, number>()
    for (const r of all) {
      run = prev && addDays(prev, 1) === r.date ? run + 1 : 1
      prev = r.date
      const md = (perMonth.get(r.month) ?? 0) + 1
      perMonth.set(r.month, md)
      if (r.consecutiveDays !== run || r.monthDays !== md) {
        ops.push({ updateOne: { filter: { rowId: r.rowId }, update: { $set: { consecutiveDays: run, monthDays: md } } } })
        months.add(r.month) // penalty remarks of that month mention the counters only indirectly, but keep it fresh
      }
    }
    if (ops.length) await NonTxnRow.bulkWrite(ops, sess())
    await relinkDockets(atmId, [...months])
    for (const m of months) if (await rebuildPenalty(atmId, m)) penalties++
  }
  return penalties
}

/** Re-fetch the complaint dockets open on each Non-TXN day of these months (complaints registered later are picked up). */
export async function relinkDockets(atmId: string, months: string[]) {
  if (!months.length) return 0
  const rows = await NonTxnRow.find({ atmId, month: { $in: months } }, { rowId: 1, date: 1, dockets: 1 }, sess()).sort('date').lean()
  if (!rows.length) return 0
  const list = await complaintsFor(atmId, rows[0]!.date, rows.at(-1)!.date)
  const ops = []
  for (const r of rows) {
    const dockets = openOn(list, r.date).map(docketOf)
    if (JSON.stringify(dockets) !== JSON.stringify(r.dockets ?? [])) ops.push({ updateOne: { filter: { rowId: r.rowId }, update: { $set: { dockets } } } })
  }
  if (ops.length) await NonTxnRow.bulkWrite(ops, sess())
  return ops.length
}

/** One penalty record per ATM per month: days, dates, dockets and the consolidated remark follow the Non-TXN sheet. */
export async function rebuildPenalty(atmId: string, month: string): Promise<boolean> {
  const rows = await NonTxnRow.find({ atmId, month }, null, sess()).sort('date').lean<NonTxnRowDoc[]>()
  const pen = await Penalty.findOne({ atmId, month }, null, sess())
  if (!rows.length && !pen) return false
  const dates = rows.map((r) => r.date)
  const days = Math.max(rows.length, pen?.importedDays ?? 0)
  const dockets = [...new Set([...rows.flatMap((r) => (r.dockets ?? []).map((d) => d.docket)), ...rows.flatMap((r) => r.importedDockets ?? []), ...(pen?.importedDockets ?? [])])]
  const autoRemark = rows.length ? consolidateRemark(rows) : pen?.autoRemark ?? ''
  if (!pen) {
    const f = rows[0]!
    const penaltyId = await nextId('PEN', 5)
    await Penalty.create(
      [{
        penaltyId, month, atmId, siteId: f.siteId, frId: f.frId, franchiseeName: f.franchiseeName, city: f.city, state: f.state, days, dates, dockets, autoRemark, importedDockets: [],
        amountPaise: null, remarks: '', status: 'Pending', reviews: [], source: rows.every((r) => r.source === 'Import') ? 'Import' : 'Auto',
        history: [hist(`Created automatically from the Non-TXN sheet (${days} day(s) in ${monthLabel(month)})`)],
      }],
      sess(),
    )
    await NonTxnRow.updateMany({ atmId, month }, { $set: { penaltyId } }, sess())
    return true
  }
  if (!rows.length && !pen.importedDays && pen.status === 'Pending' && pen.amountPaise == null) {
    // nothing left to penalise and nobody worked on it yet
    await Penalty.deleteOne({ _id: pen._id }, sess())
    await audit({ entity: 'NonTxnPenalty', ref: pen.penaltyId, action: 'Penalty record removed (no Non-TXN days left)', before: { atmId, month, days: pen.days } })
    return true
  }
  const changed = pen.days !== days || JSON.stringify(pen.dates) !== JSON.stringify(dates)
  const sameDockets = JSON.stringify(pen.dockets) === JSON.stringify(dockets) && pen.autoRemark === autoRemark
  if (!changed && sameDockets) return false
  if (changed) {
    const diff = [{ field: 'days', from: pen.days, to: days }]
    if (pen.status !== 'Pending') {
      pen.history.push(hist(`Re-opened: Non-TXN days changed ${pen.days} → ${days} after it was ${pen.status.toLowerCase()} — review and approve again`, diff))
      await audit({ entity: 'NonTxnPenalty', ref: pen.penaltyId, action: 'Penalty re-opened (Non-TXN days changed)', before: { status: pen.status, days: pen.days }, after: { status: 'Pending', days } })
      pen.status = 'Pending'
      pen.decidedBy = pen.decidedByName = pen.decidedAt = pen.decisionNote = undefined
    } else pen.history.push(hist(`Non-TXN days ${pen.days} → ${days}`, diff))
  }
  pen.set({ days, dates, dockets, autoRemark })
  await pen.save(sess())
  await NonTxnRow.updateMany({ atmId, month, penaltyId: { $ne: pen.penaltyId } }, { $set: { penaltyId: pen.penaltyId } }, sess())
  return true
}

/** Idempotent backfill / rebuild over a date range: every Daily TXN record and Non-TXN row of the range is re-synced. */
export async function rebuild(from: string, to: string) {
  const [txns, rows] = await Promise.all([
    TxnRecord.find({ txnDate: { $gte: from, $lte: to } }, { atmId: 1, txnDate: 1 }, sess()).lean(),
    NonTxnRow.find({ date: { $gte: from, $lte: to } }, { atmId: 1, date: 1, month: 1 }, sess()).lean(),
  ])
  const keys = [...txns.map((t) => ({ atmId: t.atmId, date: t.txnDate })), ...rows.map((r) => ({ atmId: r.atmId, date: r.date }))]
  const r = await syncNonTxn(keys)
  // dockets of untouched rows may still have changed (complaints registered / closed since): relink every month in range
  const touched = new Map<string, Set<string>>()
  for (const x of await NonTxnRow.find({ date: { $gte: from, $lte: to } }, { atmId: 1, month: 1 }, sess()).lean()) touched.set(x.atmId, (touched.get(x.atmId) ?? new Set()).add(x.month))
  let relinked = 0
  for (const [atm, ms] of touched) {
    relinked += await relinkDockets(atm, [...ms])
    for (const m of ms) await rebuildPenalty(atm, m)
  }
  const total = await NonTxnRow.countDocuments({ date: { $gte: from, $lte: to } }, sess())
  await audit({ entity: 'NonTxnRow', ref: `${from}..${to}`, action: 'Non-TXN sheet rebuilt', detail: `${keys.length} ATM-days checked: ${r.added} added, ${r.removed} removed, ${relinked} docket link(s) refreshed, ${total} Non-TXN day(s) in range` })
  return { checked: keys.length, ...r, relinked, total }
}

/** Refresh complaint dockets (and the penalty remarks) for one month, optionally one ATM. */
export async function relinkMonth(month: string, atmId?: string) {
  const atms = atmId ? [atmId] : await NonTxnRow.distinct('atmId', { month }, sess())
  let relinked = 0
  for (const a of atms) {
    relinked += await relinkDockets(a, [month])
    await rebuildPenalty(a, month)
  }
  return { atms: atms.length, relinked }
}

// ── Historical import (Admin) ───────────────────────────────────────────
export const IMPORT_HEADERS = ['atm_id', 'date', 'month', 'txn_count', 'days', 'penalty', 'remarks', 'docket']
export type NonTxnImportRow = { line: number; atmId: string; siteId?: string; date: string; month: string; days?: number; penaltyPaise?: number; remarks: string; dockets: string[]; errors: string[] }
/** 2026-11 / 2026-1 / 11-2026 / 11/2026 → YYYY-MM ('' when not a month). */
const monthOf = (v: string) => {
  let m = /^(\d{4})-(\d{1,2})$/.exec(v)
  if (m) return `${m[1]}-${m[2]!.padStart(2, '0')}`
  m = /^(\d{1,2})[-/.](\d{4})$/.exec(v)
  return m ? `${m[2]}-${m[1]!.padStart(2, '0')}` : ''
}
const pickOf = (r: Record<string, string>, ...ks: string[]) => ks.map((k) => r[k]).find((v) => v !== undefined && String(v).trim() !== '')?.toString().trim() ?? ''

export async function validateNonTxnImport(raw: Record<string, string>[]): Promise<NonTxnImportRow[]> {
  const parsed = raw.map((r, i) => {
    const date = pickOf(r, 'date', 'txn_date', 'non_txn_date')
    const monthRaw = pickOf(r, 'month')
    const daysRaw = pickOf(r, 'days', 'no_of_days', 'non_txn_days')
    const penRaw = pickOf(r, 'penalty', 'penalty_amount', 'amount')
    const txnRaw = pickOf(r, 'txn_count', 'txn', 'transactions')
    const iso = date ? normDate(date) : ''
    const givenMonth = monthOf(monthRaw)
    const month = iso ? iso.slice(0, 7) : givenMonth
    const e: string[] = []
    if (date && (!iso || !isValidIsoDate(iso))) e.push('Date is not a valid date')
    else if (iso && iso > todayIso()) e.push('Date cannot be in the future')
    if (!iso && !monthRaw) e.push('Give the date of the Non-TXN day or the month (YYYY-MM)')
    else if (!iso && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) e.push('Month must be YYYY-MM (or MM-YYYY)')
    if (iso && givenMonth && givenMonth !== month) e.push('Month does not match the date')
    if (txnRaw && !/^0+$/.test(txnRaw.replace(/,/g, ''))) e.push('Only zero-transaction days can be imported (TXN count must be 0)')
    const days = daysRaw ? Number(daysRaw) : undefined
    if (days !== undefined && (!Number.isInteger(days) || days < 0 || days > 31)) e.push('No. of Days must be a whole number 0–31')
    const penaltyPaise = penRaw ? rupeesToPaise(penRaw) : undefined
    if (penaltyPaise !== undefined && Number.isNaN(penaltyPaise)) e.push('Penalty must be an amount in rupees (up to 2 decimals)')
    if (!iso && days === undefined && penaltyPaise === undefined && !pickOf(r, 'remarks', 'remark')) e.push('Nothing to import: give a date, No. of Days, Penalty or Remarks')
    const dockets = pickOf(r, 'docket', 'docket_no', 'complaint_docket').split(/[,;/|]+/).map((x) => x.trim()).filter(Boolean)
    return { line: i + 2, atmId: pickOf(r, 'atm_id', 'atm', 'site_id').toUpperCase(), raw: pickOf(r, 'atm_id', 'atm', 'site_id'), date: iso, month, days, penaltyPaise, remarks: pickOf(r, 'remarks', 'remark').slice(0, 500), dockets, errors: e }
  })
  const refs = [...new Set(parsed.map((p) => p.raw).filter(Boolean))]
  const sites = refs.length ? await Site.find({ $or: [{ atmId: { $in: refs.map((x) => x.toUpperCase()) } }, { siteId: { $in: refs } }] }, { siteId: 1, atmId: 1 }).lean() : []
  const byRef = new Map<string, { siteId: string; atmId: string }>()
  for (const s of sites) {
    byRef.set(s.atmId, s)
    byRef.set(s.siteId.toUpperCase(), s)
  }
  const dayKeys = parsed.map((p) => ({ atmId: byRef.get(p.atmId)?.atmId ?? p.atmId, date: p.date })).filter((k) => k.date)
  const [rowsIn, txIn, pens] = await Promise.all([
    dayKeys.length ? NonTxnRow.find({ $or: dayKeys }, { atmId: 1, date: 1 }).lean() : [],
    dayKeys.length ? TxnRecord.find({ $or: dayKeys.map((k) => ({ atmId: k.atmId, txnDate: k.date })) }, { atmId: 1, txnDate: 1, txnCount: 1 }).lean() : [],
    Penalty.find({ $or: parsed.map((p) => ({ atmId: byRef.get(p.atmId)?.atmId ?? p.atmId, month: p.month })).filter((k) => k.month), status: 'Approved' }, { atmId: 1, month: 1 }).lean(),
  ])
  const inSheet = new Set(rowsIn.map((r) => `${r.atmId}|${r.date}`))
  const txCount = new Map(txIn.map((t) => [`${t.atmId}|${t.txnDate}`, t.txnCount]))
  const approved = new Set(pens.map((p) => `${p.atmId}|${p.month}`))
  const seen = new Set<string>()
  return parsed.map(({ raw, ...p }) => {
    const s = byRef.get(p.atmId)
    if (!raw) p.errors.push('ATM ID is required')
    else if (!s) p.errors.push(`ATM / Site "${raw}" not found in the Site Master`)
    const atmId = s?.atmId ?? p.atmId
    if (s && p.date) {
      const k = `${atmId}|${p.date}`
      if (seen.has(k)) p.errors.push('Duplicate row for this ATM and date in the file')
      else if (inSheet.has(k)) p.errors.push('This ATM and date is already in the Non-TXN sheet')
      else if ((txCount.get(k) ?? 0) > 0) p.errors.push(`Daily TXN data for this date shows ${txCount.get(k)} transactions`)
      seen.add(k)
    }
    if (s && p.month && approved.has(`${atmId}|${p.month}`)) p.errors.push('The penalty for this ATM and month is already approved')
    return { ...p, atmId, siteId: s?.siteId, errors: [...new Set(p.errors)] }
  })
}

export async function commitNonTxnImport(fileName: string, rows: NonTxnImportRow[]) {
  const ok = rows.filter((r) => !r.errors.length)
  const batch = await nextId('NTB', 5)
  const a = currentActor()
  const sites = await sitesByAtm([...new Set(ok.map((r) => r.atmId))])
  const touched = new Map<string, Set<string>>()
  const docs = []
  for (const r of ok.filter((x) => x.date)) {
    const s = sites.get(r.atmId)!
    docs.push({
      rowId: await nextId('NTX', 6), date: r.date, month: r.month, atmId: r.atmId, siteId: s.siteId, frId: s.frId, franchiseeName: await franchiseName(s.frId), city: s.city || s.district || '', state: s.state ?? '',
      txnCount: 0, source: 'Import' as const, consecutiveDays: 1, monthDays: 1, dockets: [], importedDockets: r.dockets, ...(r.remarks ? { importRemark: r.remarks } : {}), importBatch: batch,
      history: [hist(`Imported from ${fileName} (${batch}, line ${r.line})`)],
    })
    touched.set(r.atmId, (touched.get(r.atmId) ?? new Set()).add(r.month))
  }
  if (docs.length) await NonTxnRow.insertMany(docs, sess())
  await recalcAtms(touched) // day rows → counters, dockets, penalty records
  // penalty-level values (No. of Days / Penalty / Remarks / Docket) per ATM + month: the largest given value wins
  const groups = new Map<string, NonTxnImportRow[]>()
  for (const r of ok) groups.set(`${r.atmId}|${r.month}`, [...(groups.get(`${r.atmId}|${r.month}`) ?? []), r])
  for (const [k, list] of groups) {
    const [atmId, month] = k.split('|') as [string, string]
    const days = Math.max(-1, ...list.map((r) => r.days ?? -1))
    const amount = Math.max(-1, ...list.map((r) => r.penaltyPaise ?? -1))
    const monthOnly = list.filter((r) => !r.date)
    const remarks = [...new Set(list.filter((r) => !r.date || r.penaltyPaise !== undefined).map((r) => r.remarks).filter(Boolean))].join('; ')
    const dockets = [...new Set(monthOnly.flatMap((r) => r.dockets))]
    let pen = await Penalty.findOne({ atmId, month }, null, sess())
    if (!pen && (days >= 0 || amount >= 0 || remarks || dockets.length)) {
      const s = sites.get(atmId)!
      const [created] = await Penalty.create(
        [{
          penaltyId: await nextId('PEN', 5), month, atmId, siteId: s.siteId, frId: s.frId, franchiseeName: await franchiseName(s.frId), city: s.city || s.district || '', state: s.state ?? '',
          days: 0, dates: [], dockets: [], autoRemark: '', importedDockets: [], amountPaise: null, remarks: '', status: 'Pending', reviews: [], source: 'Import', history: [hist(`Imported from ${fileName} (${batch})`)],
        }],
        sess(),
      )
      pen = created ?? null
    }
    if (pen) {
      if (days >= 0) pen.importedDays = days
      if (dockets.length) pen.importedDockets = [...new Set([...(pen.importedDockets ?? []), ...dockets])]
      if (amount >= 0) Object.assign(pen, { amountPaise: amount, amountBy: a.userId, amountByName: a.name, amountAt: new Date() })
      if (remarks) pen.remarks = pen.remarks ? `${pen.remarks}; ${remarks}` : remarks
      pen.history.push(hist(`Historical import ${batch}: ${[days >= 0 ? `${days} day(s)` : '', amount >= 0 ? `penalty ₹${(amount / 100).toFixed(2)}` : '', remarks ? 'remarks' : '', dockets.length ? `docket(s) ${dockets.join(', ')}` : ''].filter(Boolean).join(', ')}`))
      await pen.save(sess())
      await rebuildPenalty(atmId, month) // No. of Days = max(Non-TXN rows, imported days)
    }
  }
  const bad = rows.filter((r) => r.errors.length)
  await audit({ entity: 'NonTxnImport', ref: batch, action: 'Non-TXN / penalty history imported', detail: `${fileName}: ${ok.length} accepted (${docs.length} Non-TXN day(s)), ${bad.length} rejected` })
  return { batchId: batch, fileName, total: rows.length, accepted: ok.length, days: docs.length, rejected: bad.length, rowErrors: bad.map((r) => ({ line: r.line, messages: r.errors })) }
}

// ── Penalty actions ─────────────────────────────────────────────────────
export type PenaltyLean = PenaltyDoc & { _id?: unknown }
export const penaltyRemark = (p: Pick<PenaltyDoc, 'remarks' | 'autoRemark'>) => p.remarks?.trim() || p.autoRemark
