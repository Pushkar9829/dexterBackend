// Daily digest of approved cash entries (client UAT process sheet 14.12.2026 — "Cash Loading Register", "CBR Register",
// "CBR - CRM"): after the Admin approves an entry, the system shares it with the respective franchise by a
// system-generated e-mail once a day; approved CBR (Full Funding) entries also go to the designated e-mail IDs
// (WLA operator / internal list, Setup › Notifications › "CBR daily digest" recipients).
//
// One run = one transaction: approved records not yet mailed are CLAIMED (dailyMailAt + dailyMailRun = this run) with
// an atomic updateMany, then exactly the claimed records are queued through the workflow mail outbox (email_log,
// provider send after commit). A record therefore goes out once only, also with concurrent runners (a conflicting
// claim makes one transaction retry and find nothing left). Every run leaves a run-log row and an audit entry.
import mongoose, { Schema } from 'mongoose'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { SYSTEM_ACTOR } from '../../lib/context.js'
import { HOUR } from '../../lib/misc.js'
import { audit } from '../audit/service.js'
import { CashLoadingRecord } from '../cashloading/model.js'
import { Franchise } from '../franchises/model.js'
import { recipientsFor } from '../setupcfg/service.js'
import { User } from '../users/model.js'
import { queueEmail } from '../workflow/service.js'
import { CbrRecord } from './model.js'
import { CASH_DETAIL_TYPES, type CashDetails, type CashRecordDoc } from './schema.js'
import { todayIst } from './shared.js'

// ── run log ──
type DigestMail = { emailId: string; frId?: string; to: string[]; records: string[] }
export type CashDigestRunDoc = { runId: string; at: Date; cbr: number; cashLoading: number; mails: DigestMail[]; designated?: DigestMail; note?: string }
const RunSchema = new Schema<CashDigestRunDoc>(
  {
    runId: { type: String, required: true, unique: true },
    at: { type: Date, required: true, index: true },
    cbr: { type: Number, default: 0 },
    cashLoading: { type: Number, default: 0 },
    mails: [{ _id: false, emailId: String, frId: String, to: [String], records: [String] }],
    designated: { _id: false, emailId: String, to: [String], records: [String] },
    note: String,
  },
  { versionKey: false },
)
export const CashDigestRun = mongoose.model<CashDigestRunDoc>('CashDigestRun', RunSchema, 'cash_daily_digest_runs')

// ── record → mail line ──
const rs = (p: number) => `Rs ${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
/** Σ note counts × denomination of one cashDetails row (Type 1-4 = ₹200, ₹100, ₹500, ₹2,000), paise; undefined when blank. */
const detailPaise = (d: CashDetails | undefined, key: keyof CashDetails) => {
  const q = d?.[key]
  if (!q?.some((n) => typeof n === 'number')) return undefined
  return q.reduce<number>((s, n, i) => s + (n ?? 0) * (CASH_DETAIL_TYPES[i] ?? 0) * 100, 0)
}
const pos = (n: number | undefined | null) => (typeof n === 'number' && n > 0 ? n : undefined)

/** The balances the record holds: WLA box values first, then the Cash Loading fields, then the denomination grid. */
export function digestFigures(r: CashRecordDoc) {
  const cl = r.kind === 'Cash Loading'
  const opening = r.boxType === 'WLA Account' && typeof r.boxOpeningBalancePaise === 'number' ? r.boxOpeningBalancePaise : (cl ? r.openingBalancePaise : undefined) ?? detailPaise(r.cashDetails, 'opening')
  const dispense = pos(r.cashWithdrawalPaise) ?? detailPaise(r.cashDetails, 'dispensed')
  const closing = typeof r.closingBalancePaise === 'number' ? r.closingBalancePaise : detailPaise(r.cashDetails, 'closing') ?? (cl ? r.openingBalancePaise + r.amountPaise - r.cashWithdrawalPaise : undefined)
  return { opening, dispense, loading: r.amountPaise, closing, indent: pos(r.dailyIndentPaise), settlement: r.givenSettlementPaise ?? undefined }
}

const ist = (d?: Date) => (d ? d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '—')
const dmy = (iso: string) => iso.split('-').reverse().join('-')

function line(r: CashRecordDoc, i: number, withFranchise = false) {
  const f = digestFigures(r)
  const amt = (label: string, p: number | undefined) => (p === undefined ? null : `${label} ${rs(p)}`)
  const parts = [
    `${i}. ${r.recordId} · ATM ${r.atmId} (${r.siteId})${withFranchise ? ` · ${r.franchiseName || r.frId} (${r.frId})` : ''}`,
    `   Date ${dmy(r.date)}${r.eodTime ? ` · ${r.kind === 'CBR' ? 'CBR' : 'Loading'} time ${r.eodTime}` : ''}${r.bank ? ` · ${r.bank}` : ''}${r.boxType ? ` · ${r.boxType} based` : ''}`,
    `   ${[amt('Opening', f.opening), amt('Dispense', f.dispense), amt(r.kind === 'CBR' ? 'Injection' : 'Loading', f.loading), amt('Closing', f.closing), amt('Daily indent', f.indent), amt('Given settlement', f.settlement)].filter(Boolean).join(' · ')}`,
    `   Approved ${ist(r.trail?.approvedAt)} by ${r.trail?.approvedByName ?? '—'}${r.version > 1 ? ` (version ${r.version})` : ''}`,
  ]
  return parts.join('\n')
}

function section(title: string, rows: CashRecordDoc[], withFranchise = false) {
  if (!rows.length) return ''
  const total = rows.reduce((s, r) => s + r.amountPaise, 0)
  return `${title} — ${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}, total ${rs(total)}\n\n${rows.map((r, i) => line(r, i + 1, withFranchise)).join('\n\n')}\n`
}

async function franchiseEmails(frId: string) {
  const fr = await Franchise.findOne({ frId }, { contactEmail: 1, name: 1 }, sess()).lean()
  const users = await User.find({ role: 'Franchisee', franchiseId: frId, status: 'Active' }, { email: 1 }, sess()).lean()
  return { name: fr?.name, emails: [...new Set([fr?.contactEmail, ...users.map((u) => u.email)].map((e) => e?.trim().toLowerCase()).filter((e): e is string => !!e))] }
}

const byKey = (a: CashRecordDoc, b: CashRecordDoc) => a.date.localeCompare(b.date) || a.atmId.localeCompare(b.atmId) || a.recordId.localeCompare(b.recordId)

/**
 * Collects the CBR + Cash Loading records approved since the last run that were never mailed and sends, per franchise,
 * one e-mail listing them; approved CBR entries of all franchises also go (one consolidated mail) to the designated
 * e-mail IDs. Records approved more than 24 h before the very first run are history and are never mailed.
 */
export async function runCashDailyDigest(now = new Date()) {
  return withTransaction(async () => {
    const runId = await nextId('CDD', 6)
    const first = await CashDigestRun.findOne({}, { at: 1 }, sess()).sort({ at: 1 }).lean()
    const floor = new Date((first?.at ?? now).getTime() - 24 * HOUR)
    const claim = { status: 'Approved', dailyMailAt: { $exists: false }, 'trail.approvedAt': { $gt: floor, $lte: now } }
    const mark = { $set: { dailyMailAt: now, dailyMailRun: runId } }
    await CbrRecord.updateMany(claim, mark, sess())
    await CashLoadingRecord.updateMany(claim, mark, sess())
    const cbr = (await CbrRecord.find({ dailyMailRun: runId }, null, sess()).lean()).sort(byKey)
    const cl = (await CashLoadingRecord.find({ dailyMailRun: runId }, null, sess()).lean()).sort(byKey)
    const day = dmy(todayIst(now))
    const mails: DigestMail[] = []

    // one e-mail per franchise (its CBR + Cash Loading entries)
    for (const frId of [...new Set([...cbr, ...cl].map((r) => r.frId))].sort()) {
      const own = (rows: CashRecordDoc[]) => rows.filter((r) => r.frId === frId)
      const mine = [...own(cbr), ...own(cl)]
      const { name, emails } = await franchiseEmails(frId)
      const who = name || mine[0]!.franchiseName || frId
      const subject = `Approved CBR / Cash Loading entries — ${day} — ${who} (${mine.length})`
      const body = [
        `Dear ${who},`,
        `The following entries of your franchise (${frId}) were verified by the CRM team and approved by the Admin. They are now locked in the Dexter master records.`,
        section('CBR (Full Funding)', own(cbr)),
        section('Cash Loading (Self Funding)', own(cl)),
        'If any figure is incorrect, please contact the Dexter CRM team — approved entries change only through a controlled correction.',
        'This is a system-generated e-mail sent once a day.\nDexter India',
      ].filter(Boolean).join('\n\n')
      const emailId = await queueEmail({ tpl: { code: 'CASH_DAILY_DIGEST', version: 1, cc: [], bcc: [], push: false }, module: own(cbr).length ? 'CBR' : 'Cash Loading', refId: runId, event: 'Daily Digest', subject, body, recipients: emails, frId })
      mails.push({ emailId, frId, to: emails, records: mine.map((r) => r.recordId) })
    }

    // CBR - CRM: approved CBR entries to the designated e-mail IDs (one consolidated mail)
    let designated: DigestMail | undefined
    let note: string | undefined
    if (cbr.length) {
      const to = await recipientsFor('cbr_daily_recipients')
      if (to.length) {
        const subject = `Approved CBR entries (Full Funding) — ${day} — ${cbr.length} entr${cbr.length === 1 ? 'y' : 'ies'}`
        const body = [
          'Approved CBR (Full Funding) entries since the last daily digest, verified by the CRM team and approved by the Admin:',
          section('CBR (Full Funding)', cbr, true),
          'This is a system-generated e-mail sent once a day. Recipients are maintained by the Admin in Setup › Notifications.\nDexter India',
        ].join('\n\n')
        const emailId = await queueEmail({ tpl: { code: 'CBR_DAILY_DIGEST', version: 1, cc: [], bcc: [], push: false }, module: 'CBR', refId: runId, event: 'Daily Digest', subject, body, recipients: to })
        designated = { emailId, to, records: cbr.map((r) => r.recordId) }
      } else note = 'No designated e-mail IDs configured for the CBR digest'
    }

    await CashDigestRun.create([{ runId, at: now, cbr: cbr.length, cashLoading: cl.length, mails, designated, note }], sess())
    const detail = `${cbr.length} CBR + ${cl.length} Cash Loading approved entr${cbr.length + cl.length === 1 ? 'y' : 'ies'} · ${mails.length} franchise mail(s)${designated ? ` · designated: ${designated.to.join(', ')}` : ''}${note ? ` · ${note}` : ''}`
    await audit({ category: 'workflow', entity: 'CashDailyDigest', ref: runId, action: 'Daily approved-entries digest run', detail, actor: SYSTEM_ACTOR, after: { mails, designated } })
    return { runId, cbr: cbr.length, cashLoading: cl.length, mails, designated, note }
  })
}
