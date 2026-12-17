// DMS Database helpers: columns, money parsing, report month, monthly totals, bulk-upload validation and the
// "FFMODEL - Franchisee ATM Report for the Month" e-mail (queued through the workflow mail outbox: email_log + provider
// send after commit — no new provider or credentials).
import { sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { Franchise } from '../franchises/model.js'
import { isValidIsoDate, normDate, type Col } from '../opsintel/shared.js'
import { Site } from '../sites/model.js'
import { queueEmail } from '../workflow/service.js'
import { DMS_MONEY, DMS_SIGNED, DmsMail, DmsRow, type DmsMoneyKey, type DmsRowDoc } from './model.js'

// ── Columns (client sample, in order) ───────────────────────────────────
export const DMS_HEADERS = [
  'ATMID', 'Trans Date', 'Actual ATM Dispense', 'Customer Deposit (ICD)', 'Recon Switch Issue', 'Customer Dispute', 'Refund Amount',
  'Indent Issued Date', 'Indent Issued', 'Indent Withdrawn', 'Cash Balance as On 11:00 PM',
] as const
/** Row key → header label; money keys hold rupees in exports. */
export const DMS_COLS: Col[] = [
  { key: 'atmId', label: 'ATMID' }, { key: 'transDate', label: 'Trans Date' }, { key: 'dispense', label: 'Actual ATM Dispense' }, { key: 'icd', label: 'Customer Deposit (ICD)' },
  { key: 'reconSwitch', label: 'Recon Switch Issue' }, { key: 'dispute', label: 'Customer Dispute' }, { key: 'refund', label: 'Refund Amount' }, { key: 'indentIssuedDate', label: 'Indent Issued Date' },
  { key: 'indentIssued', label: 'Indent Issued' }, { key: 'indentWithdrawn', label: 'Indent Withdrawn' }, { key: 'cashBalance', label: 'Cash Balance as On 11:00 PM' },
]
/** paise key → rupee key used in exports / e-mails. */
export const RUPEE_KEY: Record<DmsMoneyKey, string> = {
  dispensePaise: 'dispense', icdPaise: 'icd', reconSwitchPaise: 'reconSwitch', disputePaise: 'dispute', refundPaise: 'refund',
  indentIssuedPaise: 'indentIssued', indentWithdrawnPaise: 'indentWithdrawn', cashBalancePaise: 'cashBalance',
}
/** Upload header (normalised by parseTable: lower snake_case) → field. "Indent Withdrawan" (client sample) and "Withdrawn" both accepted. */
const HEADER_FIELD: Record<string, string> = {
  atmid: 'atmId', atm_id: 'atmId', trans_date: 'transDate', actual_atm_dispense: 'dispensePaise', customer_deposit_icd: 'icdPaise', recon_switch_issue: 'reconSwitchPaise',
  customer_dispute: 'disputePaise', refund_amount: 'refundPaise', indent_issued_date: 'indentIssuedDate', indent_issued: 'indentIssuedPaise', indent_withdrawan: 'indentWithdrawnPaise',
  indent_withdrawn: 'indentWithdrawnPaise', cash_balance_as_on_11_00_pm: 'cashBalancePaise',
}
const REQUIRED_FIELDS = ['atmId', 'transDate', ...DMS_MONEY, 'indentIssuedDate']

// ── Structure (WhatsApp UAT 17.12.2026) ─────────────────────────────────
// "DMS has two types FFM and SF; each has two types CRM and ATM; for CRM, Deposit TXN data is excluded."
// Type = the Site Master funding model (siteType FFM / SF); machine = CRM when the Site Master machineType is CRM, else ATM
// (same rule as the Monthly EOD, eod/monthly.ts machineTypeOf). Deposit TXN = the Customer Deposit (ICD) column: it is
// stored as entered but left out of every CRM output (list cells, totals, export, summary, e-mail, franchise app, EOD prefill).
export const DMS_TYPES = [
  { key: 'FFM', label: 'Field Force Management' },
  { key: 'SF', label: 'Support Function' },
] as const
export const DMS_MACHINES = ['CRM', 'ATM'] as const
export type DmsMachine = (typeof DMS_MACHINES)[number]
export const dmsMachineOf = (machineType?: string | null): DmsMachine => (String(machineType ?? '').trim().toUpperCase() === 'CRM' ? 'CRM' : 'ATM')
/** Money columns excluded per machine (CRM: Deposit TXN). */
export const DMS_EXCLUDED: Record<DmsMachine, readonly DmsMoneyKey[]> = { CRM: ['icdPaise'], ATM: [] }
/** Export / e-mail columns of one machine (the excluded columns dropped; order unchanged). */
export const colsFor = (machine?: DmsMachine) => (machine ? DMS_COLS.filter((c) => !DMS_EXCLUDED[machine].some((k) => RUPEE_KEY[k] === c.key)) : DMS_COLS)
/** ATM IDs whose Site Master machine is CRM (optionally limited to the given ATMs). */
export async function crmAtmSet(atms?: string[]): Promise<Set<string>> {
  return new Set((await Site.distinct('atmId', { machineType: { $regex: /^\s*crm\s*$/i }, ...(atms ? { atmId: { $in: atms } } : {}) })) as string[])
}

// ── Values ──────────────────────────────────────────────────────────────
const isoAdd = (iso: string, d: number) => {
  const x = new Date(`${iso}T00:00:00Z`)
  x.setUTCDate(x.getUTCDate() + d)
  return x.toISOString().slice(0, 10)
}
/** Trans Date → report month (a Trans Date runs 11:00 PM → 11:00 PM, so it belongs to the month of the next day). */
export const reportMonthOf = (transDate: string) => isoAdd(transDate, 1).slice(0, 7)
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
/** "2026-12" → "December2026" (as in the client's e-mail subject). */
export const monthWord = (month: string) => `${MONTHS[Number(month.slice(5, 7)) - 1] ?? month}${month.slice(0, 4)}`
/** paise → plain rupee figure as the sample prints it (928000, -10500, 1234.5). */
export const rupees = (p: number | undefined | null) => {
  const n = (p ?? 0) / 100
  return Number.isInteger(n) ? n : Number(n.toFixed(2))
}
/** "9,28,000" / "₹ 928000.50" / "-10500" / "(10500)" / "" → paise (blank = 0); NaN when unreadable. */
export function signedPaise(v: unknown): number {
  let s = String(v ?? '').replace(/[₹,\s]|Rs\.?|INR/gi, '')
  if (s === '' || s === '-') return 0
  let neg = false
  if (/^\(.*\)$/.test(s)) {
    neg = true
    s = s.slice(1, -1)
  }
  if (s.startsWith('-')) {
    neg = !neg
    s = s.slice(1)
  }
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return Number.NaN
  const [r, p = ''] = s.split('.')
  const out = Number(r) * 100 + Number(p.padEnd(2, '0'))
  return neg ? -out : out
}
/** Row with rupee figures (exports, e-mail, app). A CRM row leaves the excluded (Deposit TXN) cells blank. */
export function rupeeRow(r: Pick<DmsRowDoc, 'atmId' | 'transDate' | 'indentIssuedDate' | DmsMoneyKey>, machine?: DmsMachine) {
  const out: Record<string, unknown> = { atmId: r.atmId, transDate: r.transDate, indentIssuedDate: r.indentIssuedDate || '' }
  for (const k of DMS_MONEY) out[RUPEE_KEY[k]] = machine && DMS_EXCLUDED[machine].includes(k) ? '' : rupees(r[k])
  return out
}
/** API row: the excluded (Deposit TXN) amounts of a CRM row are null, plus its machine. */
export function apiRow<T extends Partial<Record<DmsMoneyKey, number | null>>>(r: T, machine: DmsMachine): T & { machine: DmsMachine } {
  const out = { ...r, machine } as T & { machine: DmsMachine }
  for (const k of DMS_EXCLUDED[machine]) (out as Record<string, unknown>)[k] = null
  return out
}

/**
 * Totals of a set of rows (paise): sums of the movement columns; Cash Balance = the last Trans Date's balance.
 * Rows of CRM ATMs (`crm`) do not count in the excluded (Deposit TXN) totals.
 */
export function totalsOf(rows: (Pick<DmsRowDoc, 'transDate' | DmsMoneyKey> & { atmId?: string })[], crm: ReadonlySet<string> | boolean = false) {
  const isCrm = (r: { atmId?: string }) => (typeof crm === 'boolean' ? crm : !!r.atmId && crm.has(r.atmId))
  const t = Object.fromEntries(DMS_MONEY.map((k) => [k, 0])) as Record<DmsMoneyKey, number>
  for (const r of rows) for (const k of DMS_MONEY) if (k !== 'cashBalancePaise' && !(isCrm(r) && DMS_EXCLUDED.CRM.includes(k))) t[k] += r[k] ?? 0
  const last = [...rows].sort((a, b) => a.transDate.localeCompare(b.transDate)).at(-1)
  t.cashBalancePaise = last?.cashBalancePaise ?? 0
  return { ...t, days: rows.length }
}

/**
 * Report-month totals of one ATM (Monthly EOD prefill); null when the DMS database has no row for it. A CRM ATM has no
 * DMS deposit figure (icdPaise null), so the EOD ICD Deposit is not prefilled from the DMS for it.
 */
export async function dmsMonthTotals(atmId: string, month: string) {
  const atm = atmId.toUpperCase()
  const rows = await DmsRow.find({ atmId: atm, reportMonth: month, deleted: { $ne: true } }, { transDate: 1, ...Object.fromEntries(DMS_MONEY.map((k) => [k, 1])) }, sess()).lean()
  if (!rows.length) return null
  const machine = dmsMachineOf((await Site.findOne({ atmId: atm }, { machineType: 1 }, sess()).lean())?.machineType)
  const t = totalsOf(rows, machine === 'CRM')
  return { days: t.days, machine, dispensePaise: t.dispensePaise, icdPaise: machine === 'CRM' ? null : t.icdPaise }
}

// ── Bulk upload validation ──────────────────────────────────────────────
export type CheckedRow = { line: number; atmId: string; transDate: string; values?: Record<DmsMoneyKey, number> & { indentIssuedDate: string }; siteId?: string; frId?: string; siteType?: string; action?: 'Create' | 'Update'; errors: string[] }

/** Headers missing from the file (after normalisation and the Withdrawan / Withdrawn alias). */
export function missingHeaders(rows: Record<string, string>[]) {
  const have = new Set(Object.keys(rows[0] ?? {}).map((h) => HEADER_FIELD[h]).filter(Boolean))
  return REQUIRED_FIELDS.filter((f) => !have.has(f)).map((f) => (f === 'atmId' ? 'ATMID' : f === 'transDate' ? 'Trans Date' : f === 'indentIssuedDate' ? 'Indent Issued Date' : DMS_COLS.find((c) => c.key === RUPEE_KEY[f as DmsMoneyKey])!.label))
}

const parseDate = (v: string) => {
  const s = String(v ?? '').trim()
  if (!/^\d{4}-\d{1,2}-\d{1,2}$|^\d{1,2}-\d{1,2}-\d{4}$/.test(s) && !/^\d{4}-\d{2}-\d{2}T/.test(s)) return ''
  const d = normDate(s.slice(0, 10))
  return isValidIsoDate(d) ? d : ''
}

export async function checkUpload(raw: Record<string, string>[]): Promise<CheckedRow[]> {
  const rows = raw.map((r) => Object.fromEntries(Object.entries(r).map(([h, v]) => [HEADER_FIELD[h] ?? h, v])))
  const atms = [...new Set(rows.map((r) => String(r.atmId ?? '').trim().toUpperCase()).filter(Boolean))]
  const sites = await Site.find({ atmId: { $in: atms } }, { siteId: 1, atmId: 1, frId: 1, siteType: 1 }).lean()
  const siteBy = new Map(sites.map((s) => [s.atmId, s]))
  const seen = new Set<string>()
  const out: CheckedRow[] = rows.map((r, i) => {
    const errors: string[] = []
    const atmId = String(r.atmId ?? '').trim().toUpperCase()
    const transRaw = String(r.transDate ?? '').trim()
    const transDate = parseDate(transRaw)
    const site = atmId ? siteBy.get(atmId) : undefined
    if (!atmId) errors.push('ATMID is required')
    else if (!site) errors.push(`ATM ${atmId} is not in the Site Master`)
    if (!transRaw) errors.push('Trans Date is required')
    else if (!transDate) errors.push(`Trans Date "${transRaw}" is not a valid date (yyyy-mm-dd or dd-mm-yyyy)`)
    const issuedRaw = String(r.indentIssuedDate ?? '').trim()
    const indentIssuedDate = issuedRaw ? parseDate(issuedRaw) : ''
    if (issuedRaw && !indentIssuedDate) errors.push(`Indent Issued Date "${issuedRaw}" is not a valid date (yyyy-mm-dd or dd-mm-yyyy)`)
    const values = { indentIssuedDate } as Record<DmsMoneyKey, number> & { indentIssuedDate: string }
    for (const k of DMS_MONEY) {
      const label = DMS_COLS.find((c) => c.key === RUPEE_KEY[k])!.label
      const p = signedPaise(r[k])
      if (Number.isNaN(p)) errors.push(`${label} "${r[k]}" is not an amount`)
      else if (p < 0 && !DMS_SIGNED.includes(k)) errors.push(`${label} cannot be negative`)
      values[k] = Number.isNaN(p) ? 0 : p
    }
    const key = `${atmId}|${transDate}`
    if (atmId && transDate) {
      if (seen.has(key)) errors.push(`Duplicate row for ${atmId} on ${transDate} in this file`)
      seen.add(key)
    }
    return { line: i + 2, atmId, transDate, values, siteId: site?.siteId, frId: site?.frId, siteType: site?.siteType, errors }
  })
  const ok = out.filter((r) => !r.errors.length)
  const existing = ok.length ? await DmsRow.find({ $or: ok.map((r) => ({ atmId: r.atmId, transDate: r.transDate })) }, { atmId: 1, transDate: 1, deleted: 1 }).lean() : []
  const live = new Set(existing.filter((e) => !e.deleted).map((e) => `${e.atmId}|${e.transDate}`))
  for (const r of ok) r.action = live.has(`${r.atmId}|${r.transDate}`) ? 'Update' : 'Create'
  return out
}

// ── "Franchisee ATM Report" e-mail ──────────────────────────────────────
export const NOTE_LINES = [
  'For more understanding, you can get in touch with respective teams as per deductions.',
  '1) Enquiry in Recon Switch Issue/Dispense/ICD(Deposit), Speak with Settlement Team.',
  '2) Enquiry in Indent Issued/Indent Withdrawn/Cash Balance as on 11:00 PM, Speak with Funding Team.',
]
export const reportSubject = (atmId: string, month: string) => `FFMODEL - Franchisee ATM Report for the Month - ${monthWord(month)} For - ${atmId}`
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

/** Plain-text + HTML body exactly as the client's sample: greeting, sentence, "Summary" table, NOTE. A CRM ATM's table has no Deposit TXN column. */
export function reportBody(atmId: string, month: string, rows: DmsRowDoc[], machine: DmsMachine = 'ATM') {
  const sentence = `Please find below details of funds transfer and customer deposit for ${atmId} for the Month of ${monthWord(month)}.`
  const data = rows.map((r) => rupeeRow(r))
  const COLS = colsFor(machine)
  const cells = (r: Record<string, unknown>) => COLS.map((c) => String(r[c.key] ?? ''))
  const text = [
    'Dear Franchisee,',
    '',
    sentence,
    '',
    'Summary',
    COLS.map((c) => c.label).join(' | '),
    ...data.map((r) => cells(r).join(' | ')),
    '',
    'NOTE:',
    ...NOTE_LINES,
    '',
    'Dexter India',
  ].join('\n')
  const th = 'style="border:1px solid #999;padding:4px 8px;background:#1f3864;color:#fff;font-size:12px"'
  const td = 'style="border:1px solid #999;padding:4px 8px;font-size:12px;text-align:right"'
  const html = [
    '<div style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#222">',
    '<p>Dear Franchisee,</p>',
    `<p>${esc(sentence)}</p>`,
    '<p><b>Summary</b></p>',
    '<table style="border-collapse:collapse">',
    `<tr>${COLS.map((c) => `<th ${th}>${esc(c.label)}</th>`).join('')}</tr>`,
    ...data.map((r) => `<tr>${cells(r).map((v) => `<td ${td}>${esc(v)}</td>`).join('')}</tr>`),
    '</table>',
    `<p><b>NOTE:</b> ${esc(NOTE_LINES[0])}<br>${esc(NOTE_LINES[1])}<br>${esc(NOTE_LINES[2])}</p>`,
    '<p>Dexter India</p>',
    '</div>',
  ].join('\n')
  return { text, html }
}

/**
 * Queue the report e-mail of one ATM for a report month (call inside withTransaction): To = the franchise contact
 * e-mail (franchise mapping of the ATM in the Site Master). Writes / updates the per-ATM-month status row.
 */
export async function sendAtmReport(atmId: string, month: string) {
  const rows = await DmsRow.find({ atmId, reportMonth: month, deleted: { $ne: true } }, null, sess()).sort({ transDate: 1 }).lean()
  const site = await Site.findOne({ atmId }, { siteId: 1, frId: 1, machineType: 1 }, sess()).lean()
  const fr = site?.frId ? await Franchise.findOne({ frId: site.frId }, { contactEmail: 1 }, sess()).lean() : null
  const to = [fr?.contactEmail?.trim().toLowerCase()].filter((e): e is string => !!e)
  const subject = reportSubject(atmId, month)
  const { text, html } = reportBody(atmId, month, rows as DmsRowDoc[], dmsMachineOf(site?.machineType))
  const emailId = await queueEmail({ tpl: { code: 'DMS_FRANCHISEE_ATM_REPORT', version: 1, cc: [], bcc: [], push: false }, module: 'DMS', refId: `${atmId}-${month}`, event: 'Franchisee ATM Report', subject, body: text, html, recipients: to, frId: site?.frId })
  const a = currentActor()
  const status = to.length ? 'Pending' : 'Failed'
  const error = to.length ? undefined : 'The franchise has no contact e-mail in the franchise mapping'
  const mailKey = `${atmId}|${month}`
  await DmsMail.updateOne(
    { mailKey },
    {
      $set: { atmId, month, siteId: site?.siteId ?? '', frId: site?.frId ?? '', status, emailId, to, subject, rows: rows.length, error: error ?? '', sentAt: new Date(), sentBy: a.userId, sentByName: a.name },
      $inc: { attempts: 1 },
      $push: { log: { at: new Date(), by: a.name, emailId, status, to } },
    },
    { upsert: true, ...sess() },
  )
  return { atmId, month, emailId, to, status, error, rows: rows.length, subject }
}
