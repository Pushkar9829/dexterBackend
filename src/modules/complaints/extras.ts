// Complaint record state that the current app kept in the browser: last-action / remark / reminder notes, the email
// log written from the record (Compose email), the AI review (computed result + who reviewed / accepted it) and
// manual escalation. Escalation reuses the complaint's own escalationLevel / escalations / history; the rest lives in
// one small document per complaint (complaint_record_state). Staff only: Complaints View to read, Complaints Edit to
// change (franchise users are refused; an Engineer only reaches complaints assigned to them). Every change is audited.
import { assignedComplaintsOnly } from '../access/enforce.js'
import { Router, type Request } from 'express'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import { nextSeq } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { complaintGuard } from './access.js'
import { providers } from '../../providers/index.js'
import { audit } from '../audit/service.js'
import { hist, isFranchisee } from '../opsintel/shared.js'
import { Complaint } from './model.js'
import { escalationTarget } from './escalation.js'

// ── model ──
export type EmailLogEntry = { emailId: string; to: string[]; cc: string[]; subject: string; body: string; at: Date; by: string; byName: string; status: 'Sent' | 'Not sent'; provider: string; message: string; importKey?: string }
export type AiReview = {
  result: Record<string, unknown>
  reviewedBy?: string
  reviewedAt?: Date
  acceptedBy?: string
  acceptedAt?: Date
  acceptedTask?: string
}
export type ComplaintStateDoc = {
  complaintId: string
  lastAction?: { text: string; at: Date; by: string }
  remark: string
  reminderDate?: string
  lastReminder?: { at: Date; task: string; by: string }
  /** Resolution bookkeeping of the record (YYYY-MM-DD dates; evidence = proof of the fix is on file). */
  redressalDate?: string
  outcomeDate?: string
  evidence?: boolean
  emails: EmailLogEntry[]
  ai?: AiReview
  createdAt: Date
  updatedAt: Date
}
const StateSchema = new Schema<ComplaintStateDoc>(
  {
    complaintId: { type: String, required: true, unique: true },
    lastAction: new Schema({ text: String, at: Date, by: String }, { _id: false }),
    remark: { type: String, default: '' },
    reminderDate: String,
    lastReminder: new Schema({ at: Date, task: String, by: String }, { _id: false }),
    redressalDate: String,
    outcomeDate: String,
    evidence: Boolean,
    emails: [{ _id: false, emailId: String, to: [String], cc: [String], subject: String, body: String, at: Date, by: String, byName: String, status: String, provider: String, message: String, importKey: String }],
    ai: new Schema({ result: Schema.Types.Mixed, reviewedBy: String, reviewedAt: Date, acceptedBy: String, acceptedAt: Date, acceptedTask: String }, { _id: false }),
  },
  { versionKey: false, timestamps: true, minimize: false },
)
export const ComplaintState = mongoose.model<ComplaintStateDoc>('ComplaintState', StateSchema, 'complaint_record_state')

/** Record a last action from another module (e.g. the ops dashboard items); runs in the caller's transaction. */
export async function noteLastAction(complaintId: string, text: string) {
  await ComplaintState.updateOne({ complaintId }, { $set: { lastAction: { text: text.slice(0, 300), at: new Date(), by: currentActor().name } } }, { upsert: true, ...sess() })
}

// ── routes ──
export const complaintExtrasRouter = Router()
// §17 matrix (./access.ts) — same rules as the complaint routes
const VIEW = complaintGuard('view')
const EDIT = complaintGuard('work')
const HIDE = { _id: 0 } as const

/** Staff only; same visibility as GET /complaints/:id for Engineers. */
async function complaintFor(req: Request) {
  if (isFranchisee(req)) throw forbidden('Franchise users cannot use the complaint record tools.', 'FRANCHISEE_SELF_SERVICE_ONLY')
  const c = await Complaint.findOne({ complaintId: String(req.params.id) }, null, sess())
  if (!c || ((await assignedComplaintsOnly(req.auth)) && c.owner !== req.auth!.employeeId)) throw notFound('Complaint')
  return c
}
async function stateOf(complaintId: string) {
  return (await ComplaintState.findOne({ complaintId }, null, sess())) ?? new ComplaintState({ complaintId, remark: '', emails: [] })
}
/** Client view: the latest of the stored last action and the newest complaint update wins. */
function view(c: { updates: { at: Date; by: string; text: string }[] }, s: ComplaintStateDoc | null) {
  const u = c.updates.at(-1)
  const fromUpdate = u ? { text: u.text, at: u.at, by: u.by } : undefined
  const stored = s?.lastAction?.text ? s.lastAction : undefined
  const lastAction = stored && (!fromUpdate || stored.at >= fromUpdate.at) ? stored : fromUpdate
  return {
    lastAction: lastAction ?? null,
    remark: s?.remark ?? '',
    reminderDate: s?.reminderDate ?? null,
    lastReminder: s?.lastReminder ?? null,
    redressalDate: s?.redressalDate ?? null,
    outcomeDate: s?.outcomeDate ?? null,
    evidence: s?.evidence ?? false,
    emails: [...(s?.emails ?? [])].sort((a, b) => b.at.getTime() - a.at.getTime()),
    ai: s?.ai ?? null,
  }
}
const plain = (s: { toObject(): unknown }) => s.toObject() as ComplaintStateDoc

complaintExtrasRouter.get('/:id/record-state', VIEW, async (req, res) => {
  const c = await complaintFor(req)
  res.json(view(c, await ComplaintState.findOne({ complaintId: c.complaintId }, HIDE).lean()))
})

/** Last action / remark / reminder notes (each optional; at least one). */
const notesBody = z
  .object({
    lastAction: z.string().trim().min(1).max(300).optional(),
    remark: z.string().trim().max(2000).optional(),
    reminder: z.object({ date: zIsoDate.optional(), task: z.string().trim().max(40).default('') }).strict().optional(),
    /** YYYY-MM-DD, not in the future; null clears. */
    redressalDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD').nullable().optional(),
    outcomeDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD').nullable().optional(),
    evidence: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to change')
complaintExtrasRouter.patch('/:id/notes', EDIT, validate({ body: notesBody }), async (req, res) => {
  const b = req.valid.body as z.infer<typeof notesBody>
  const out = await withTransaction(async () => {
    const c = await complaintFor(req)
    const s = await stateOf(c.complaintId)
    const istToday = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)
    for (const k of ['redressalDate', 'outcomeDate'] as const) if (b[k] && b[k]! > istToday) throw badRequest(`${k === 'redressalDate' ? 'Redressal' : 'Outcome'} date cannot be in the future`, { field: k }, 'FUTURE_DATE')
    const before = { lastAction: s.lastAction?.text, remark: s.remark, reminderDate: s.reminderDate, redressalDate: s.redressalDate, outcomeDate: s.outcomeDate, evidence: s.evidence }
    const a = currentActor()
    const now = new Date()
    if (b.lastAction !== undefined) s.lastAction = { text: b.lastAction, at: now, by: a.name }
    if (b.remark !== undefined) s.remark = b.remark
    if (b.reminder) {
      s.reminderDate = b.reminder.date ?? new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10)
      s.lastReminder = { at: now, task: b.reminder.task, by: a.name }
    }
    if (b.redressalDate !== undefined) s.redressalDate = b.redressalDate ?? undefined
    if (b.outcomeDate !== undefined) s.outcomeDate = b.outcomeDate ?? undefined
    if (b.evidence !== undefined) s.evidence = b.evidence
    await s.save(sess())
    await audit({ entity: 'Complaint', ref: c.complaintId, action: 'Complaint notes updated', before, after: { lastAction: s.lastAction?.text, remark: s.remark, reminderDate: s.reminderDate, redressalDate: s.redressalDate, outcomeDate: s.outcomeDate, evidence: s.evidence } })
    return view(c, plain(s))
  })
  res.json(out)
})

/**
 * Email from the record: always logged on the complaint; delivered through the configured EMAIL_PROVIDER. The
 * development "console" provider only writes to the server log, so it counts as NOT sent (as netreg reports it).
 */
const emails = z.array(z.string().trim().email('Enter valid email addresses')).max(20)
const emailBody = z.object({ to: emails.min(1, 'Add a recipient'), cc: emails.default([]), subject: z.string().trim().min(2).max(300), body: z.string().trim().min(2).max(10_000) }).strict()
complaintExtrasRouter.post('/:id/emails', EDIT, validate({ body: emailBody }), async (req, res) => {
  const b = req.valid.body as z.infer<typeof emailBody>
  const c = await complaintFor(req)
  const provider = providers.email
  const devOnly = provider.name === 'console'
  let r: { ok: boolean; error?: string }
  try {
    r = await provider.send({ to: b.to, cc: b.cc.length ? b.cc : undefined, subject: b.subject, text: `${b.body}\n\n— ${currentActor().name}, Dexter India (complaint ${c.complaintId})` })
  } catch (err) {
    r = { ok: false, error: (err as Error).message }
  }
  const sent = r.ok && !devOnly
  const message = sent
    ? `Sent to ${b.to.join(', ')}.`
    : devOnly
      ? 'Not sent: no email provider is configured on the server (EMAIL_PROVIDER=console only writes the message to the server log). The email is logged on the complaint.'
      : `Not sent: the email provider (${provider.name}) failed${r.error ? ` — ${r.error}` : ''}. The email is logged on the complaint.`
  const out = await withTransaction(async () => {
    const s = await stateOf(c.complaintId)
    const a = currentActor()
    const entry: EmailLogEntry = { emailId: `CEM-${String(await nextSeq('complaint-email')).padStart(5, '0')}`, to: b.to, cc: b.cc, subject: b.subject, body: b.body, at: new Date(), by: a.userId, byName: a.name, status: sent ? 'Sent' : 'Not sent', provider: provider.name, message }
    s.emails.push(entry)
    s.lastAction = { text: `Email ${sent ? 'sent' : 'logged (not sent)'} · ${b.subject}`.slice(0, 300), at: entry.at, by: a.name }
    await s.save(sess())
    await audit({ entity: 'Complaint', ref: c.complaintId, action: sent ? 'Complaint email sent' : 'Complaint email logged (not sent)', detail: `${entry.emailId} · ${b.subject} → ${b.to.join(', ')}` })
    return { sent, message, email: entry, state: view(c, plain(s)) }
  })
  res.status(201).json(out)
})

/**
 * One-time import of an email-log line the current app kept only in the browser (before this log was stored on the
 * server). POST …/emails cannot take it: it would send the email again and the browser line has no recipients or body.
 * The line is logged as "Not sent" (provider browser-import) with its original time; nothing is sent. The browser id
 * (importKey) is kept, so importing the same line again is skipped (200, imported: false).
 */
const importEmailBody = z
  .object({
    importKey: z.string().trim().min(1).max(80),
    subject: z.string().trim().min(1).max(300),
    at: z.string().datetime({ offset: true }),
    status: z.string().trim().max(40).default(''),
    route: z.string().trim().max(200).default(''),
    meta: z.string().trim().max(500).default(''),
  })
  .strict()
complaintExtrasRouter.post('/:id/emails/import', EDIT, validate({ body: importEmailBody }), async (req, res) => {
  const b = req.valid.body as z.infer<typeof importEmailBody>
  const out = await withTransaction(async () => {
    const c = await complaintFor(req)
    const s = await stateOf(c.complaintId)
    if (s.emails.some((e) => e.importKey === b.importKey)) return { status: 200, body: { imported: false, reason: 'Already imported', state: view(c, plain(s)) } }
    const a = currentActor()
    const message = [`Imported from the browser-only log of the earlier app (never sent by the server)`, b.status && `original status "${b.status}"`, b.route && `route ${b.route}`, b.meta].filter(Boolean).join('; ').slice(0, 1000)
    const entry: EmailLogEntry = { emailId: `CEM-${String(await nextSeq('complaint-email')).padStart(5, '0')}`, to: [], cc: [], subject: b.subject, body: '', at: new Date(b.at), by: a.userId, byName: a.name, status: 'Not sent', provider: 'browser-import', message, importKey: b.importKey }
    s.emails.push(entry)
    await s.save(sess())
    await audit({ entity: 'Complaint', ref: c.complaintId, action: 'Complaint email imported from browser', detail: `${entry.emailId} · ${b.subject} (browser id ${b.importKey})` })
    return { status: 201, body: { imported: true, email: entry, state: view(c, plain(s)) } }
  })
  res.status(out.status).json(out.body)
})

/** Manual escalation to the next level of the department's matrix (reason mandatory; reuses the complaint's escalations). */
complaintExtrasRouter.post('/:id/escalate', EDIT, validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }).strict() }), async (req, res) => {
  const out = await withTransaction(async () => {
    const c = await complaintFor(req)
    if (c.status !== 'Open') throw conflict(`Complaint is ${c.status}`, 'NOT_OPEN')
    if (c.escalationLevel >= 3) throw conflict('The complaint is already at the highest level (L3)', 'MAX_LEVEL')
    const level = c.escalationLevel + 1
    const target = await escalationTarget(c, level)
    const to = target.to
    const note = `Manual · ${req.valid.body.reason}`
    c.escalationLevel = level
    c.escalations.push({ level, at: new Date(), note, to })
    c.history.push(hist(`Escalated to L${level} (${to}) — ${req.valid.body.reason}`))
    await c.save(sess())
    await noteLastAction(c.complaintId, `Escalated to L${level} · ${to}`)
    await audit({ entity: 'Complaint', ref: c.complaintId, action: 'Complaint escalated (manual)', detail: `L${level} → ${to}: ${req.valid.body.reason}` })
    const { _id, ...rest } = c.toObject()
    void _id
    return rest
  })
  res.json(out)
})

/** AI review: the computed result as shown, plus who reviewed it and (optionally) who accepted it as a follow-up task. */
const aiBody = z
  .object({
    decision: z.enum(['Reviewed', 'Accepted']),
    result: z.record(z.string().max(40), z.union([z.string().max(2000), z.number(), z.boolean(), z.null()])).refine((o) => Object.keys(o).length <= 30, 'Too many fields'),
    acceptedTask: z.string().trim().max(40).optional(),
  })
  .strict()
complaintExtrasRouter.post('/:id/ai-review', EDIT, validate({ body: aiBody }), async (req, res) => {
  const b = req.valid.body as z.infer<typeof aiBody>
  const out = await withTransaction(async () => {
    const c = await complaintFor(req)
    const s = await stateOf(c.complaintId)
    const a = currentActor()
    const now = new Date()
    if (b.decision === 'Accepted' && s.ai?.acceptedAt) throw conflict(`Already accepted by ${s.ai.acceptedBy}`, 'ALREADY_ACCEPTED')
    const ai: AiReview = { ...(s.ai ?? {}), result: b.result }
    if (!ai.reviewedAt || b.decision === 'Reviewed') Object.assign(ai, { reviewedBy: a.name, reviewedAt: now })
    if (b.decision === 'Accepted') Object.assign(ai, { acceptedBy: a.name, acceptedAt: now, acceptedTask: b.acceptedTask ?? '' })
    s.ai = ai
    s.markModified('ai')
    if (b.decision === 'Accepted') s.lastAction = { text: `AI recommendation accepted${b.acceptedTask ? ` · ${b.acceptedTask}` : ''}`, at: now, by: a.name }
    await s.save(sess())
    await audit({ entity: 'Complaint', ref: c.complaintId, action: b.decision === 'Accepted' ? 'AI recommendation accepted' : 'AI summary reviewed', detail: String(b.result.nextAction ?? b.result.summary ?? '').slice(0, 300) })
    return view(c, plain(s))
  })
  res.json(out)
})
