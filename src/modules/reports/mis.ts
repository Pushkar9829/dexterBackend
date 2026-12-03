// Monthly MIS computed from the real operations data, and the DLR2 / DLR3 sheets kept on the server.
//  • Monthly TXNs (/reports/monthly-txns): Transaction Data (txn_records) per ATM × day of the month, joined with the
//    Site Master (model), the installation record (cash-live date) and the franchise name.
//  • Monthly CBR MIS (/reports/monthly-cbr-mis): the daily denomination-wise CBR (cbr_daily) per ATM × date, one
//    line per denomination plus a TOTAL line, with the status of the CBR master record (cbr_records) or, failing
//    that, the CRM EOD record (eod_records) of the same ATM and date.
//  • DLR2 / DLR3: rows live in report_sheet_rows (sheet dlr2 / dlr3, linked to the ATM); the summary lists every
//    ATM of the Site Master with its latest sheet date.
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { CbrDaily, GROUP_KEYS, type GroupKey, type Qty } from '../cbr/model.js'
import { CbrRecord } from '../cbr/model.js'
import { DENOS } from '../cbr/schema.js'
import { EodRecord } from '../eod/model.js'
import { Franchise } from '../franchises/model.js'
import { bizId } from '../projects/common.js'
import { SiteInstallation } from '../projects/model.js'
import { Site } from '../sites/model.js'
import { TxnRecord } from '../txndata/model.js'
import { ReportSheetRow, SHEET_NAMES } from './model.js'

export function monthDays(month: string) {
  const [y, m] = month.split('-').map(Number) as [number, number]
  const n = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return Array.from({ length: n }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`)
}
const uniqSorted = (xs: (string | undefined | null)[]) => [...new Set(xs.filter((x): x is string => !!x))].sort()

async function franchiseNames(frIds: string[]) {
  const rows = await Franchise.find({ frId: { $in: [...new Set(frIds)] } }, { frId: 1, name: 1 }).lean()
  return new Map(rows.map((f) => [f.frId, f.name]))
}

// ══════════════════════════════ Monthly TXNs ══════════════════════════════

export type TxnFilters = { siteId?: string; atmId?: string; model?: string; frId?: string }

/**
 * Per-ATM daily TXN count / amount for one month. Records returned for correction are left out; records still
 * pending verification are counted and reported (`unverifiedDays`) so the screen can say so.
 */
export async function txnsDaily(month: string, f: TxnFilters = {}) {
  const days = monthDays(month)
  const base = { month, verification: { $ne: 'Returned for Correction' } }
  const all = await TxnRecord.find(base, { _id: 0, atmId: 1, siteId: 1, frId: 1, franchiseName: 1, txnDate: 1, txnCount: 1, amountPaise: 1, verification: 1 }).limit(200_000).lean()
  const atmIds = uniqSorted(all.map((r) => r.atmId))
  const [sites, installs] = await Promise.all([
    Site.find({ atmId: { $in: atmIds } }, { atmId: 1, siteId: 1, frId: 1, siteType: 1 }).lean(),
    SiteInstallation.find({ atmId: { $in: atmIds } }, { atmId: 1, activation: 1 }).lean(),
  ])
  const site = new Map(sites.map((s) => [s.atmId, s]))
  const live = new Map(installs.map((i) => [i.atmId, i.activation?.cashLiveDate ?? '']))
  const names = await franchiseNames(all.map((r) => r.frId))
  const modelOf = (atmId: string) => site.get(atmId)?.siteType ?? ''
  const frName = (r: { frId: string; franchiseName?: string }) => names.get(r.frId) ?? r.franchiseName ?? r.frId

  const options = {
    sites: uniqSorted(all.map((r) => r.siteId)),
    atms: atmIds,
    models: uniqSorted(atmIds.map(modelOf)),
    franchises: [...new Map(all.map((r) => [r.frId, { frId: r.frId, name: frName(r) }])).values()].sort((a, b) => a.name.localeCompare(b.name)),
  }
  const pick = all.filter((r) => (!f.siteId || r.siteId === f.siteId) && (!f.atmId || r.atmId === f.atmId) && (!f.frId || r.frId === f.frId) && (!f.model || modelOf(r.atmId) === f.model))
  const byAtm = new Map<string, typeof pick>()
  for (const r of pick) byAtm.set(r.atmId, [...(byAtm.get(r.atmId) ?? []), r])
  const idx = new Map(days.map((d, i) => [d, i]))
  const rows = [...byAtm.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([atmId, recs]) => {
      const counts: (number | null)[] = days.map(() => null)
      const amountsPaise: (number | null)[] = days.map(() => null)
      for (const r of recs) {
        const i = idx.get(r.txnDate)
        if (i === undefined) continue
        counts[i] = (counts[i] ?? 0) + r.txnCount
        amountsPaise[i] = (amountsPaise[i] ?? 0) + r.amountPaise
      }
      const first = recs[0]!
      return {
        atmId,
        siteId: site.get(atmId)?.siteId ?? first.siteId,
        frId: first.frId,
        franchiseName: frName(first),
        model: modelOf(atmId),
        cashLiveDate: live.get(atmId) ?? '',
        counts,
        amountsPaise,
        totalCount: recs.reduce((s, r) => s + r.txnCount, 0),
        totalAmountPaise: recs.reduce((s, r) => s + r.amountPaise, 0),
        days: recs.length,
        unverifiedDays: recs.filter((r) => r.verification !== 'Verified').length,
      }
    })
  const months = (await TxnRecord.distinct('month')).sort().reverse()
  return {
    month,
    days,
    available: all.length > 0,
    months,
    options,
    rows,
    totals: { atms: rows.length, txnCount: rows.reduce((s, r) => s + r.totalCount, 0), amountPaise: rows.reduce((s, r) => s + r.totalAmountPaise, 0), unverifiedDays: rows.reduce((s, r) => s + r.unverifiedDays, 0) },
  }
}

// ══════════════════════════════ Monthly CBR MIS ══════════════════════════════

export type CbrMisFilters = { from?: string; to?: string; siteId?: string; atmId?: string; frId?: string; status?: string; eod?: string; deno?: number; minDispense?: number }

/** Screen column → daily CBR group. Cash in cassettes and Deposit have no source field and stay blank (null). */
const COL_GROUP: Record<string, GroupKey | null> = { opening: 'opening', dispense: 'dispensed', purgeBin: 'purge', cassettes: null, overage: 'overage', shortage: 'shortage', physicalBefore: 'physical', deposit: null, loading: 'replenishment', closing: 'closing', switchCounter: 'switch' }
const COLS = Object.keys(COL_GROUP)
const CBR_RANK: Record<string, number> = { Approved: 0, 'Pending Approval': 1, 'Pending Verification': 2, 'Returned for Correction': 3, Draft: 4, Rejected: 5 }

type MisLine = Record<string, string | number | null | boolean>

/**
 * CBR MIS for a month (optionally narrowed to From / To dates inside it). Notes are counts; amounts are rupees
 * (notes × denomination). The TOTAL line of an ATM-date always covers all its denominations; the denomination and
 * minimum-dispense filters only narrow the denomination lines, as on the screen.
 */
export async function cbrMisDetail(month: string, f: CbrMisFilters = {}) {
  const days = monthDays(month)
  const from = f.from && f.from > days[0]! ? f.from : days[0]!
  const to = f.to && f.to < days[days.length - 1]! ? f.to : days[days.length - 1]!
  const monthDocs = await CbrDaily.find({ date: { $gte: days[0], $lte: days[days.length - 1] } }, { _id: 0, corrections: 0 }).sort({ date: 1, atmId: 1 }).limit(20_000).lean()
  const atmIds = uniqSorted(monthDocs.map((d) => d.atmId))
  const [cbrs, eods, names] = await Promise.all([
    CbrRecord.find({ atmId: { $in: atmIds }, date: { $gte: days[0], $lte: days[days.length - 1] } }, { _id: 0, recordId: 1, atmId: 1, date: 1, status: 1, cashWithdrawalPaise: 1, dailyIndentPaise: 1, version: 1 }).lean(),
    EodRecord.find({ atmId: { $in: atmIds }, eodDate: { $gte: days[0], $lte: days[days.length - 1] } }, { _id: 0, eodId: 1, atmId: 1, eodDate: 1, status: 1, type: 1 }).lean(),
    franchiseNames(monthDocs.map((d) => d.frId)),
  ])
  const key = (a: string, d: string) => `${a}|${d}`
  const cbrBy = new Map<string, (typeof cbrs)[number]>()
  for (const c of cbrs.sort((a, b) => (CBR_RANK[b.status] ?? 9) - (CBR_RANK[a.status] ?? 9) || a.version - b.version)) cbrBy.set(key(c.atmId, c.date), c) // best one wins (set last)
  const eodBy = new Map(eods.map((e) => [key(e.atmId, e.eodDate), e]))
  const statusOf = (d: (typeof monthDocs)[number]) => cbrBy.get(key(d.atmId, d.date))?.status ?? eodBy.get(key(d.atmId, d.date))?.status ?? 'Uploaded'
  const stamp = (d: (typeof monthDocs)[number]) => `${d.date}${d.eodTime ? ` ${d.eodTime}` : ''}`

  const options = {
    sites: uniqSorted(monthDocs.map((d) => d.siteId)),
    atms: atmIds,
    franchises: [...new Map(monthDocs.map((d) => [d.frId, { frId: d.frId, name: names.get(d.frId) ?? d.frId }])).values()].sort((a, b) => a.name.localeCompare(b.name)),
    eodTimes: uniqSorted(monthDocs.map(stamp)),
    statuses: uniqSorted(monthDocs.map(statusOf)),
    denominations: [...DENOS],
  }
  const docs = monthDocs.filter(
    (d) => d.date >= from && d.date <= to && (!f.siteId || d.siteId === f.siteId) && (!f.atmId || d.atmId === f.atmId) && (!f.frId || d.frId === f.frId) && (!f.status || statusOf(d) === f.status) && (!f.eod || stamp(d) === f.eod),
  )

  const rows: MisLine[] = []
  const totals: Record<string, number> = {}
  for (const d of docs) {
    const groups = (d.groups ?? {}) as Partial<Record<GroupKey, Qty>>
    const cbr = cbrBy.get(key(d.atmId, d.date))
    const eod = eodBy.get(key(d.atmId, d.date))
    const total: MisLine = { atmId: d.atmId, siteId: d.siteId, frId: d.frId, franchiseName: names.get(d.frId) ?? d.frId, date: d.date, dateTime: stamp(d), denomination: null, isTotal: true, status: statusOf(d) }
    for (const c of COLS) (total[c] = COL_GROUP[c] ? 0 : null), (total[`${c}Amount`] = COL_GROUP[c] ? 0 : null)
    const lines: MisLine[] = []
    DENOS.forEach((deno, i) => {
      const has = GROUP_KEYS.some((g) => groups[g]?.[i] !== null && groups[g]?.[i] !== undefined)
      if (!has) return
      const line: MisLine = { atmId: d.atmId, siteId: d.siteId, frId: d.frId, franchiseName: names.get(d.frId) ?? d.frId, date: d.date, dateTime: stamp(d), denomination: deno, isTotal: false, status: statusOf(d) }
      for (const c of COLS) {
        const g = COL_GROUP[c]
        const notes = g ? (groups[g]?.[i] ?? null) : null
        line[c] = notes
        line[`${c}Amount`] = notes === null ? null : notes * deno
        if (g && notes !== null) {
          total[c] = (total[c] as number) + notes
          total[`${c}Amount`] = (total[`${c}Amount`] as number) + notes * deno
        }
      }
      for (const k of ['remark', 'issuedIndent', 'withdrawalIndent', 'loadedAmount', 'cashInHand']) line[k] = ''
      lines.push(line)
    })
    for (const c of COLS) if (COL_GROUP[c]) totals[`${c}Amount`] = (totals[`${c}Amount`] ?? 0) + (total[`${c}Amount`] as number)
    total.remark = [d.remarks, eod ? `EOD ${eod.eodId} (${eod.type}) · ${eod.status}` : ''].filter(Boolean).join(' · ')
    total.issuedIndent = d.indentNo || (cbr?.dailyIndentPaise ? String(cbr.dailyIndentPaise / 100) : '')
    total.withdrawalIndent = cbr?.cashWithdrawalPaise ? String(cbr.cashWithdrawalPaise / 100) : ''
    total.loadedAmount = (total.loadingAmount as number) || ''
    total.cashInHand = ''
    total.cbrRef = cbr?.recordId ?? ''
    total.eodRef = eod?.eodId ?? ''
    const shown = lines.filter((l) => (!f.deno || l.denomination === f.deno) && (f.minDispense === undefined || ((l.dispenseAmount as number | null) ?? 0) >= f.minDispense))
    rows.push(...shown, total)
  }
  const months = (await CbrDaily.aggregate<{ _id: string }>([{ $group: { _id: { $substrCP: ['$date', 0, 7] } } }, { $sort: { _id: -1 } }])).map((m) => m._id)
  return { month, from, to, available: monthDocs.length > 0, months, options, entries: docs.length, atms: new Set(docs.map((d) => d.atmId)).size, rows, totals }
}

// ══════════════════════════════ DLR2 / DLR3 ══════════════════════════════

export type DlrKind = 'dlr2' | 'dlr3'
const DLR_DATE: Record<DlrKind, string> = { dlr2: 'fundsDate', dlr3: 'date' }
const DLR3_DENO_ORDER: Record<string, number> = { '100': 0, '200': 1, '500': 2 }

/** Summary-only rows (the older import / seed shape: cbrDate + uploaded, no sheet date) — not sheet rows. */
const isLegacy = (kind: DlrKind, data: Record<string, string>) => data.uploaded !== undefined && !data[DLR_DATE[kind]]

/**
 * Every ATM of the Site Master with its DLR sheet state: Uploaded once a sheet has rows, with the latest sheet date.
 * ATMs that only have a summary-only row (cbrDate / uploaded, from an import of the summary) show those values.
 */
export async function dlrSummary(kind: DlrKind) {
  const [sites, rows] = await Promise.all([
    Site.find({ atmId: { $exists: true, $ne: '' } }, { _id: 0, atmId: 1, siteId: 1, frId: 1 }).sort('atmId').lean(),
    ReportSheetRow.find({ sheet: kind }, { _id: 0, atmId: 1, data: 1 }).lean(),
  ])
  const names = await franchiseNames(sites.map((s) => s.frId))
  const by = new Map<string, { rows: number; latest: string; legacyDate: string; legacyUploaded?: string }>()
  for (const r of rows) {
    if (!r.atmId) continue
    const a = by.get(r.atmId) ?? { rows: 0, latest: '', legacyDate: '' }
    const data = (r.data ?? {}) as Record<string, string>
    if (isLegacy(kind, data)) {
      if ((data.cbrDate ?? '') >= a.legacyDate) Object.assign(a, { legacyDate: data.cbrDate ?? '', legacyUploaded: data.uploaded })
    } else {
      a.rows += 1
      if ((data[DLR_DATE[kind]] ?? '') > a.latest) a.latest = data[DLR_DATE[kind]]!
    }
    by.set(r.atmId, a)
  }
  const items = sites.map((s) => {
    const a = by.get(s.atmId)
    const uploaded: 'Uploaded' | 'Pending' = a?.rows ? 'Uploaded' : a?.legacyUploaded === 'Uploaded' ? 'Uploaded' : 'Pending'
    return { id: s.atmId, atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchise: names.get(s.frId) ?? s.frId, cbrDate: a?.latest || a?.legacyDate || '', rows: a?.rows ?? 0, uploaded }
  })
  return { kind, name: SHEET_NAMES[kind], total: items.length, uploaded: items.filter((i) => i.uploaded === 'Uploaded').length, items }
}

async function siteOf(atmId: string) {
  const s = await Site.findOne({ atmId: atmId.toUpperCase() }, { _id: 0, atmId: 1, siteId: 1, frId: 1 }, sess()).lean()
  if (!s) throw notFound(`ATM ${atmId} in the Site Master`)
  return s
}

const sortDlr = (kind: DlrKind) => (a: { rowId: string; data: Record<string, string> }, b: { rowId: string; data: Record<string, string> }) =>
  (a.data[DLR_DATE[kind]] ?? '').localeCompare(b.data[DLR_DATE[kind]] ?? '') || (kind === 'dlr3' ? (DLR3_DENO_ORDER[a.data.deno ?? ''] ?? 9) - (DLR3_DENO_ORDER[b.data.deno ?? ''] ?? 9) : 0) || a.rowId.localeCompare(b.rowId)

/** One ATM's DLR sheet (rows sorted by date; DLR3 by date then denomination). */
export async function dlrSheet(kind: DlrKind, atmId: string) {
  const s = await siteOf(atmId)
  const rows = (await ReportSheetRow.find({ sheet: kind, atmId: s.atmId }, { _id: 0, history: 0 }).lean()).filter((r) => !isLegacy(kind, (r.data ?? {}) as Record<string, string>)).sort(sortDlr(kind))
  const names = await franchiseNames([s.frId])
  return { kind, atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchise: names.get(s.frId) ?? s.frId, rows: rows.map((r) => ({ rowId: r.rowId, version: r.version, data: r.data, updatedAt: r.updatedAt })) }
}

const DATE_RX = /^\d{4}-\d{2}-\d{2}$/
/**
 * Save one ATM's DLR sheet: the rows sent replace the sheet (previous rows are soft-deleted, so they stay
 * auditable). DLR3 rows need a date and a denomination of 100 / 200 / 500 (one row per date × denomination);
 * the Total= rows are computed on screen and never stored.
 */
export async function saveDlrSheet(kind: DlrKind, atmId: string, input: Record<string, string | number | null>[]) {
  return withTransaction(async () => {
    const s = await siteOf(atmId)
    const errors: { row: number; message: string }[] = []
    const seen = new Set<string>()
    const clean = input.map((raw, i) => {
      const d = Object.fromEntries(Object.entries(raw).filter(([k]) => !['id', 'rowId', '_id', 'isTotal', 'atmId'].includes(k)).map(([k, v]) => [k, v === null || v === undefined ? '' : String(v).trim()]))
      const date = d[DLR_DATE[kind]] ?? ''
      if (date && !DATE_RX.test(date)) errors.push({ row: i + 1, message: `${DLR_DATE[kind]} must be YYYY-MM-DD` })
      if (kind === 'dlr2' && d.loadingDate && !DATE_RX.test(d.loadingDate)) errors.push({ row: i + 1, message: 'loadingDate must be YYYY-MM-DD' })
      if (kind === 'dlr3') {
        if (!date) errors.push({ row: i + 1, message: 'date is required' })
        if (!(d.deno! in DLR3_DENO_ORDER)) errors.push({ row: i + 1, message: 'deno must be 100, 200 or 500' })
        const k = `${date}|${d.deno}`
        if (seen.has(k)) errors.push({ row: i + 1, message: `duplicate row for ${date} / ${d.deno}` })
        seen.add(k)
        d.group = `${s.atmId}-${date}`
      }
      return d
    })
    if (errors.length) throw badRequest(`${errors.length} row(s) failed validation; nothing was saved`, { errors: errors.slice(0, 50) }, 'DLR_INVALID')
    const a = currentActor()
    const old = await ReportSheetRow.updateMany({ sheet: kind, atmId: s.atmId }, { $set: { deleted: true, deletedAt: new Date(), deletedBy: a.userId, deletedByName: a.name, deleteReason: 'Replaced by sheet save' } }, sess())
    const docs = []
    for (const d of clean) docs.push({ sheet: kind, rowId: await bizId(`SHEET-${kind}`, kind.toUpperCase(), 5), atmId: s.atmId, siteId: s.siteId, frId: s.frId, data: { ...d, atmId: s.atmId }, version: 1, history: [], createdBy: a.userId })
    if (docs.length) await ReportSheetRow.insertMany(docs, sess())
    await audit({ entity: 'ReportSheetRow', ref: `${kind}/${s.atmId}`, action: `${SHEET_NAMES[kind]} sheet saved`, detail: `${docs.length} row(s); ${old.modifiedCount} previous row(s) replaced` })
    return { saved: docs.length, replaced: old.modifiedCount }
  })
}

