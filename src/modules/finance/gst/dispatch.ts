// Automatic GST invoice e-mail (Finance spec §5.11): on Admin approval the approved invoice PDF is mailed with the
// "GST Invoice Approved" template of the existing e-mail template system (workflow EmailTemplate, editable in Setup ›
// Templates). To = the franchise's configured e-mail (GST mapping contact e-mail, else the franchise master e-mail,
// else the franchise users); CC = the template's CC list + the Finance module owner and the configured approver from
// the workflow hierarchy. A sent copy is saved in the approver's Sent mail, a row goes to the workflow e-mail log, and
// every attempt is kept in the GST dispatch log (dispatch id, invoice, recipients, CC, template version, sent at,
// status, failure reason, retry count). Duplicate control: one automatic dispatch per invoice version; a re-send needs
// a reason and is refused while a send is in flight or when the last one went out less than 10 minutes ago.
import mongoose, { Schema } from 'mongoose'
import { env } from '../../../config/env.js'
import { nextId } from '../../../db/counter.js'
import { afterCommit, sess, withTransaction } from '../../../db/transaction.js'
import { currentActor } from '../../../lib/context.js'
import { conflict, notFound } from '../../../lib/errors.js'
import { logger } from '../../../lib/logger.js'
import { providers } from '../../../providers/index.js'
import { audit } from '../../audit/service.js'
import { Franchise } from '../../franchises/model.js'
import { StoredFile } from '../../files/model.js'
import { MailMessage } from '../../mail/model.js'
import { bizId } from '../../projects/common.js'
import { User } from '../../users/model.js'
import { EmailLog, EmailTemplate } from '../../workflow/model.js'
import { activeEmployee, fillTemplate, getConfig } from '../../workflow/service.js'
import { trail } from '../../payout/common.js'
import { financeModel, type FinRecord } from '../engine.js'
import { monthName, storeInvoicePdf } from './pdf.js'

export const GST_TEMPLATE_CODE = 'GST_INVOICE_APPROVED'
const SUBJECT = '{ATM_ID} - GST Invoice - {Invoice_Month} - {Dispatch_Date}'
const BODY = `Dear {Franchise_Name},\n\nPlease find attached the approved GST invoice {Invoice_No} (system invoice {Record_ID}) for ATM {ATM_ID}, {Invoice_Month} (FY {Financial_Year}).\nGross invoice amount: Rs {Invoice_Amount}. Net payable: Rs {Net_Amount}.\n\nThis is an automatic message from Dexter India ERP.\n\nRegards,\nFinance Team`

/**
 * Make sure the GST template exists (never overwrites edits). Stored as module Finance / event 'Close': the finance
 * registers only emit Submit / Approve / Reject (and Verify), so the generic workflow mails never pick it up.
 */
export async function ensureGstTemplate() {
  const at = new Date()
  await EmailTemplate.updateOne(
    { code: GST_TEMPLATE_CODE },
    { $setOnInsert: { code: GST_TEMPLATE_CODE, name: 'GST Invoice Approved', module: 'Finance', event: 'Close', subject: SUBJECT, body: BODY, to: 'Franchise', cc: [], bcc: [], escalationLevel: 0, timing: 'Immediate', reminderEveryHours: 24, version: 1, status: 'Active', history: [{ version: 1, at, by: 'System', subject: SUBJECT, body: BODY, to: 'Franchise', cc: [], bcc: [] }], updatedBy: 'System' } },
    { upsert: true, ...sess() },
  )
}

export const DISPATCH_STATUSES = ['Queued', 'Sent', 'Failed'] as const
export type GstDispatchDoc = {
  dispatchId: string
  recordId: string
  version: number
  trigger: 'Auto' | 'Resend'
  reason?: string
  frId?: string
  atmId?: string
  month?: string
  to: string[]
  cc: string[]
  subject: string
  body: string
  templateCode: string
  templateVersion: number
  attachment?: { fileId: string; name: string; size: number; kind: 'Signed' | 'Approved' }
  status: (typeof DISPATCH_STATUSES)[number]
  error?: string
  retryCount: number
  provider?: string
  providerId?: string
  sentAt?: Date
  mailId?: string
  emailLogId?: string
  by: string
  byName: string
  createdAt: Date
  updatedAt: Date
}
const DispatchSchema = new Schema<GstDispatchDoc>(
  {
    dispatchId: { type: String, required: true, unique: true },
    recordId: { type: String, index: true },
    version: Number,
    trigger: { type: String, enum: ['Auto', 'Resend'] },
    reason: String,
    frId: { type: String, index: true },
    atmId: String,
    month: String,
    to: [String],
    cc: [String],
    subject: String,
    body: String,
    templateCode: String,
    templateVersion: Number,
    attachment: { type: Schema.Types.Mixed },
    status: { type: String, enum: DISPATCH_STATUSES, default: 'Queued', index: true },
    error: String,
    retryCount: { type: Number, default: 0 },
    provider: String,
    providerId: String,
    sentAt: Date,
    mailId: String,
    emailLogId: String,
    by: String,
    byName: String,
  },
  { versionKey: false, timestamps: true },
)
// duplicate-send control: one automatic dispatch per invoice version
DispatchSchema.index({ recordId: 1, version: 1 }, { unique: true, partialFilterExpression: { trigger: 'Auto' } })
export const GstDispatch = (mongoose.models.GstDispatch as mongoose.Model<GstDispatchDoc>) ?? mongoose.model<GstDispatchDoc>('GstDispatch', DispatchSchema, 'finance_gst_dispatches')

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
const uniq = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x && EMAIL_RE.test(x)).map((x) => x.trim().toLowerCase()))]

/** To: configured franchise e-mail. CC: template CC + Finance module owner + configured approver (hierarchy). */
export async function recipientsFor(rec: FinRecord<Record<string, any>>, tplCc: string[]) {
  const { gstMappingFor } = await import('./index.js')
  const m = rec.frId ? await gstMappingFor(rec.frId, rec.data.invoiceDate ?? '9999-12-31') : null
  const fr = rec.frId ? await Franchise.findOne({ frId: rec.frId }, { contactEmail: 1, name: 1 }, sess()).lean() : null
  let to = uniq([m?.data?.contactEmail, fr?.contactEmail])
  if (!to.length && rec.frId) to = uniq((await User.find({ franchiseId: rec.frId, status: 'Active' }, { email: 1 }, sess()).lean()).map((u) => u.email))
  const cfg = await getConfig()
  const owner = await activeEmployee(cfg.moduleOwners?.Finance)
  const approver = await activeEmployee(cfg.approverEmployeeId)
  const cc = uniq([...tplCc, owner?.email, approver?.email]).filter((e) => !to.includes(e))
  return { to, cc }
}

const ddmmyy = (d: Date) => d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: '2-digit' }).replace(/\//g, '.')
const rupee = (p?: number) => ((p ?? 0) / 100).toFixed(2)

/**
 * Queue the invoice e-mail (call inside the approval transaction or on its own): writes the dispatch log row, the
 * sent-mail copy and the workflow e-mail log, then sends through the e-mail provider after commit with the PDF
 * attached and records the outcome on the dispatch row and on the invoice (`ext.emailStatus`).
 * Returns the ext fields to merge into the invoice.
 */
export async function queueDispatch(rec: FinRecord<Record<string, any>>, opts: { trigger: 'Auto' | 'Resend'; reason?: string }) {
  await ensureGstTemplate()
  const tpl = await EmailTemplate.findOne({ code: GST_TEMPLATE_CODE }, null, sess()).lean()
  const a = currentActor()
  const now = new Date()
  const dispatchId = await nextId('GSTML', 5)
  // attachment: the franchise's signed copy when there is one, else an approved system copy
  let attachment: GstDispatchDoc['attachment']
  if (rec.ext?.signed?.fileId) {
    const f = await StoredFile.findOne({ fileId: rec.ext.signed.fileId }, { fileId: 1, originalName: 1, size: 1 }, sess()).lean()
    if (f) attachment = { fileId: f.fileId, name: f.originalName, size: f.size, kind: 'Signed' }
  }
  if (!attachment) attachment = { ...(await storeInvoicePdf(rec, 'APPROVED')), kind: 'Approved' }
  const vars: Record<string, string> = {
    ATM_ID: rec.atmId ?? '', Site_ID: rec.siteId ?? '', Record_ID: rec.recordId, Invoice_No: String(rec.data.invoiceNumber ?? ''), Invoice_Month: monthName(rec.data.month), Financial_Year: String(rec.data.fYear ?? ''),
    Dispatch_Date: ddmmyy(now), Franchise_Name: String(rec.data.franchiseeName ?? ''), Invoice_Amount: rupee(rec.data.invoiceAmount), Net_Amount: rupee(rec.data.netAmount), Portal_Link: `${env.PORTAL_URL}/`,
  }
  const subject = fillTemplate(tpl?.subject ?? SUBJECT, vars)
  const body = fillTemplate(tpl?.body ?? BODY, vars)
  const { to, cc } = await recipientsFor(rec, tpl?.cc ?? [])
  const base = { dispatchId, recordId: rec.recordId, version: rec.version, trigger: opts.trigger, reason: opts.reason, frId: rec.frId, atmId: rec.atmId, month: rec.data.month, to, cc, subject, body, templateCode: GST_TEMPLATE_CODE, templateVersion: tpl?.version ?? 1, attachment, retryCount: 0, by: a.userId, byName: a.name }
  const blocked = tpl?.status !== 'Active' ? 'GST e-mail template is inactive' : !to.length ? 'No franchise e-mail configured (GST mapping contact e-mail / franchise e-mail)' : undefined
  if (blocked) {
    await GstDispatch.create([{ ...base, status: 'Failed', error: blocked }], sess())
    await audit({ entity: 'Finance:gst-invoices', ref: rec.recordId, action: 'GST invoice e-mail not sent', detail: blocked })
    return { emailStatus: 'Failed', emailDispatchId: dispatchId, emailError: blocked }
  }
  // sent-mail copy (existing mail module, Sent folder of the person who approved / re-sent) + workflow e-mail log
  const mailId = await bizId('MAIL', 'ML', 6)
  await MailMessage.create(
    [{ mailId, msgId: mailId, ownerUserId: a.userId, folder: 'sent', threadId: mailId, fromName: 'Dexter Finance', fromEmail: env.EMAIL_FROM ?? '', to, cc, bcc: [], subject, body, at: now, read: true, priority: 'Normal', department: 'Finance', attachments: [{ fileId: attachment.fileId, name: attachment.name, size: attachment.size }], sendState: 'Sent', link: { module: 'Finance', refId: rec.recordId }, externalRecipients: [...to, ...cc], mentions: [], mentionsScanned: true }],
    sess(),
  )
  const emailLogId = await nextId('EML', 6)
  await EmailLog.create([{ emailId: emailLogId, at: now, templateCode: GST_TEMPLATE_CODE, templateVersion: tpl?.version ?? 1, module: 'Finance', refId: rec.recordId, event: 'GST invoice dispatch', to, cc, bcc: [], subject, body, status: 'Pending' }], sess())
  await GstDispatch.create([{ ...base, status: 'Queued', mailId, emailLogId }], sess())
  await audit({ entity: 'Finance:gst-invoices', ref: rec.recordId, action: opts.trigger === 'Auto' ? 'GST invoice e-mail queued' : 'GST invoice e-mail re-sent', detail: `${dispatchId} to ${to.join(', ')}${opts.reason ? ` — ${opts.reason}` : ''}` })
  await afterCommit(() => deliver(dispatchId))
  return { emailStatus: 'Queued', emailDispatchId: dispatchId, emailError: undefined }
}

/** Provider send (after commit); never throws. Exposed for retries. */
export async function deliver(dispatchId: string) {
  const d = await GstDispatch.findOne({ dispatchId }).lean()
  if (!d) return
  let res: { ok: boolean; providerId?: string; error?: string }
  try {
    const f = d.attachment ? await StoredFile.findOne({ fileId: d.attachment.fileId }).lean() : null
    const content = f ? await providers.storage.get(f.storageKey) : undefined
    // `attachments` is passed through for providers that support it (console outbox, nodemailer-style transports)
    const msg = { to: d.to, cc: d.cc, subject: d.subject, text: d.body, attachments: content && d.attachment ? [{ filename: d.attachment.name, content, contentType: 'application/pdf' }] : [] }
    res = await providers.email.send(msg as Parameters<typeof providers.email.send>[0])
  } catch (err) {
    logger.error({ err, dispatchId }, 'GST invoice e-mail failed')
    res = { ok: false, error: (err as Error).message }
  }
  const status = res.ok ? 'Sent' : 'Failed'
  const at = new Date()
  await GstDispatch.updateOne({ dispatchId }, { $set: { status, error: res.error, provider: providers.email.name, providerId: res.providerId, ...(res.ok ? { sentAt: at } : {}) } })
  if (d.emailLogId) await EmailLog.updateOne({ emailId: d.emailLogId }, { status, provider: providers.email.name, providerId: res.providerId, error: res.error })
  // the invoice shows the status of its latest dispatch only
  await financeModel('gst-invoices').updateOne({ recordId: d.recordId, 'ext.emailDispatchId': dispatchId }, { $set: { 'ext.emailStatus': status, 'ext.emailError': res.error, ...(res.ok ? { 'ext.emailSentAt': at } : {}) } })
}

/** Manual re-send (Finance Approve right): reason required; duplicate control as described above. */
export async function resend(recordId: string, reason: string) {
  return withTransaction(async () => {
    const doc = await financeModel<Record<string, any>>('gst-invoices').findOne({ recordId }, null, sess())
    if (!doc) throw notFound('GST invoice')
    if (doc.status !== 'Approved') throw conflict('Only approved GST invoices are e-mailed', 'INVALID_STATE')
    const last = await GstDispatch.findOne({ recordId }, null, sess()).sort({ createdAt: -1 }).lean()
    if (last?.status === 'Queued') throw conflict('An e-mail for this invoice is still being sent', 'DUPLICATE_SEND')
    if (last?.status === 'Sent' && last.sentAt && Date.now() - new Date(last.sentAt).getTime() < 10 * 60_000) throw conflict('This invoice was e-mailed less than 10 minutes ago', 'DUPLICATE_SEND')
    const prev = last ? await GstDispatch.countDocuments({ recordId, version: doc.version }, sess()) : 0
    const ext = await queueDispatch(doc.toObject(), { trigger: 'Resend', reason })
    await GstDispatch.updateOne({ dispatchId: ext.emailDispatchId }, { $set: { retryCount: prev } }, sess())
    doc.ext = { ...(doc.ext ?? {}), ...ext }
    doc.markModified('ext')
    doc.trail.push(trail('GST invoice e-mail re-sent', reason))
    await doc.save(sess())
    return { ...ext, retryCount: prev }
  })
}
