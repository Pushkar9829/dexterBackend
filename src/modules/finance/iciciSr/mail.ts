// ICICI SR e-mail (client sample, WhatsApp UAT 17.12.2026). One editable template of the existing e-mail template system
// (workflow EmailTemplate, Setup › Templates), code ICICI_SR_MAIL:
//   Subject  "<ATM ID>_ICICI SR_<DD.Mon.YYYY>"   e.g. "MPZ08746_ICICI SR_17.Dec.2026"
//   Body     "Dear Sir / Madam, SR Number of ATM ID <ATMID> is SR No:- <SRNO> and the amount is Rs. <AMOUNT>. …H2H…"
// The template is inserted insert-only ($setOnInsert): an Admin's edits are never overwritten. A later wording change of
// the default is applied by upgradeTemplate() only while the stored copy is still exactly a previous system default
// (never edited), as a new version with the history kept.
// Stored as module Finance / event 'Close' (like the GST invoice template): the finance registers only emit Submit /
// Verify / Approve / Reject, so the generic workflow mails never pick it up.
// Sending: preview (GET) and send (POST) per SR record; queued through the workflow mail outbox (email log + provider
// send after commit), so a dev / test server with the console provider never sends a real mail.
import { env } from '../../../config/env.js'
import { sess, withTransaction } from '../../../db/transaction.js'
import { currentActor } from '../../../lib/context.js'
import { badRequest, conflict, notFound } from '../../../lib/errors.js'
import { audit } from '../../audit/service.js'
import { Franchise } from '../../franchises/model.js'
import { EmailLog, EmailTemplate, type EmailTemplateDoc } from '../../workflow/model.js'
import { fillTemplate, queueEmail } from '../../workflow/service.js'
import { financeModel } from '../engine.js'

export const ICICI_SR_TEMPLATE_CODE = 'ICICI_SR_MAIL'
export const ICICI_SR_SUBJECT = '{ATM_ID}_ICICI SR_{SR_Date}'
export const ICICI_SR_BODY = [
  'Dear Sir / Madam,',
  '',
  'SR Number of ATM ID {ATM_ID} is SR No:- {SR_Number} and the amount is Rs. {Amount}.',
  '',
  'Due to ongoing delays in Service Request (SR) generation and the impact of high handling charges, we strongly recommend switching your settlement account to H2H (Current Account).',
  '',
  'Transitioning to H2H will streamline your transactions and minimize the manual overhead currently affecting your account.',
].join('\n')
/** Earlier system defaults (subject + body) that may be upgraded in place when never edited. None yet. */
const PREVIOUS_DEFAULTS: { subject: string; body: string }[] = []
export const ICICI_SR_VARS = ['{ATM_ID}', '{SR_Number}', '{SR_Date}', '{Amount}', '{Franchise_Name}', '{Record_ID}', '{Site_ID}']

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "2026-12-17" → "17.Dec.2026" (the client's subject format). */
export const srDateLabel = (iso: string) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso.slice(8, 10)}.${MON[Number(iso.slice(5, 7)) - 1]}.${iso.slice(0, 4)}` : iso)
/** paise → "1,25,000" / "1,25,000.50" (Indian grouping). */
export const srAmount = (p?: number) => {
  const n = (p ?? 0) / 100
  return n.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })
}

function defaultDoc(at: Date): Omit<EmailTemplateDoc, 'updatedBy'> {
  return {
    code: ICICI_SR_TEMPLATE_CODE, name: 'ICICI SR – SR number e-mail', module: 'Finance', event: 'Close', subject: ICICI_SR_SUBJECT, body: ICICI_SR_BODY, to: 'Franchise', cc: [], bcc: [],
    escalationLevel: 0, timing: 'Immediate', reminderEveryHours: 24, push: false, version: 1, status: 'Active',
    history: [{ version: 1, at, by: 'System', subject: ICICI_SR_SUBJECT, body: ICICI_SR_BODY, to: 'Franchise', cc: [], bcc: [] }],
  }
}

/** Insert the template when missing (never overwrites), then upgrade a never-edited previous default. */
export async function ensureIciciSrTemplate() {
  await EmailTemplate.updateOne({ code: ICICI_SR_TEMPLATE_CODE }, { $setOnInsert: { ...defaultDoc(new Date()), updatedBy: 'System' } }, { upsert: true, ...sess() })
  await upgradeTemplate()
}
/** Exposed for tests: `previous` = the system defaults that may be replaced. */
export async function upgradeTemplate(previous = PREVIOUS_DEFAULTS) {
  const doc = await EmailTemplate.findOne({ code: ICICI_SR_TEMPLATE_CODE }, null, sess())
  if (!doc || (doc.subject === ICICI_SR_SUBJECT && doc.body === ICICI_SR_BODY)) return false
  // only a copy nobody edited: every version so far written by the System and the live text equal to an old default
  const untouched = doc.history.every((h) => h.by === 'System') && previous.some((d) => d.subject === doc.subject && d.body === doc.body)
  if (!untouched) return false
  doc.version += 1
  doc.subject = ICICI_SR_SUBJECT
  doc.body = ICICI_SR_BODY
  doc.history.push({ version: doc.version, at: new Date(), by: 'System', subject: ICICI_SR_SUBJECT, body: ICICI_SR_BODY, to: doc.to, cc: doc.cc, bcc: doc.bcc, note: 'Default wording updated (the template had not been edited)' })
  doc.updatedBy = 'System'
  await doc.save(sess())
  return true
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
async function load(recordId: string) {
  const rec = await financeModel<Record<string, any>>('icici-sr').findOne({ recordId }, { _id: 0, versions: 0 }, sess()).lean()
  if (!rec) throw notFound('ICICI SR')
  return rec
}

/** The filled subject / body and the default recipients (franchise contact e-mail) of one SR. */
export async function srMailPreview(recordId: string) {
  await ensureIciciSrTemplate()
  const rec = await load(recordId)
  const tpl = await EmailTemplate.findOne({ code: ICICI_SR_TEMPLATE_CODE }, null, sess()).lean()
  const fr = rec.frId ? await Franchise.findOne({ frId: rec.frId }, { name: 1, contactEmail: 1 }, sess()).lean() : null
  const vars: Record<string, string> = {
    ATM_ID: rec.atmId ?? '', SR_Number: String(rec.data?.srNumber ?? ''), SR_Date: srDateLabel(String(rec.data?.srDate ?? '')), Amount: srAmount(rec.data?.requestedAmount),
    Franchise_Name: String(rec.data?.frName || fr?.name || ''), Record_ID: rec.recordId, Site_ID: rec.siteId ?? '', Portal_Link: `${env.PORTAL_URL}/`,
  }
  const to = [fr?.contactEmail?.trim().toLowerCase()].filter((e): e is string => !!e && EMAIL_RE.test(e))
  const sent = await EmailLog.find({ templateCode: ICICI_SR_TEMPLATE_CODE, refId: recordId }, { _id: 0, emailId: 1, at: 1, to: 1, cc: 1, status: 1, error: 1, subject: 1 }).sort({ at: -1 }).limit(20).lean()
  return {
    recordId, templateCode: ICICI_SR_TEMPLATE_CODE, templateVersion: tpl?.version ?? 1, templateStatus: tpl?.status ?? 'Active',
    subject: fillTemplate(tpl?.subject ?? ICICI_SR_SUBJECT, vars), body: fillTemplate(tpl?.body ?? ICICI_SR_BODY, vars), to, cc: tpl?.cc ?? [], sent,
  }
}

/** Queue the SR e-mail (To = the given addresses, else the franchise contact e-mail). */
export async function sendSrMail(recordId: string, input: { to?: string[]; cc?: string[] }) {
  return withTransaction(async () => {
    const p = await srMailPreview(recordId)
    if (p.templateStatus !== 'Active') throw conflict('The ICICI SR e-mail template is inactive (Setup › Templates)', 'TEMPLATE_INACTIVE')
    const to = [...new Set((input.to?.length ? input.to : p.to).map((e) => e.trim().toLowerCase()))]
    if (!to.length) throw badRequest('No recipient: the franchise has no contact e-mail — enter the To address', { fields: ['to'] }, 'NO_RECIPIENT')
    const bad = [...to, ...(input.cc ?? [])].filter((e) => !EMAIL_RE.test(e.trim()))
    if (bad.length) throw badRequest(`Not an e-mail address: ${bad.join(', ')}`, { fields: ['to'] }, 'BAD_EMAIL')
    const emailId = await queueEmail({ tpl: { code: ICICI_SR_TEMPLATE_CODE, version: p.templateVersion, cc: p.cc, bcc: [], push: false }, module: 'Finance', refId: recordId, event: 'ICICI SR mail', subject: p.subject, body: p.body, recipients: to, cc: input.cc })
    await audit({ entity: 'Finance:icici-sr', ref: recordId, action: 'ICICI SR e-mail queued', detail: `${p.subject} → ${to.join(', ')} · ${emailId} · by ${currentActor().name}` })
    return { emailId, to, subject: p.subject }
  })
}
