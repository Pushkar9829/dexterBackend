// Chargeback mailbox ingest (Operations spec §11.2 steps 1-2, UAT 19): a raw bank / NPCI email (.eml upload, or the
// raw RFC 822 text) becomes extracted DRAFT chargebacks through the pluggable extractor. Each email is ingested once
// (Message-ID). Optional mailbox polling is configured here (IMAP settings, DISABLED by default); the server ships no
// IMAP client, so polling runs only when a fetcher is registered with setMailboxFetcher() — tests use a stub, never a
// real mailbox. The mailbox password is never stored: the config names the environment variable that holds it.
import { Router } from 'express'
import mongoose, { Schema } from 'mongoose'
import multer from 'multer'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { badRequest, conflict } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { validate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { opsGuard } from '../opsintel/shared.js'
import { checkDrafts, createDrafts, detectSource } from './chargeback.js'
import { chargebackExtractor, parseEml } from './extractors.js'
import { Chargeback } from './model.js'

export type MailboxConfigDoc = {
  _id: string
  enabled: boolean
  host: string
  port: number
  secure: boolean
  username: string
  passwordEnv: string
  folder: string
  pollMinutes: number
  allowedSenders: string[]
  updatedBy?: string
  lastPollAt?: Date
  lastPollResult?: string
}
const MailboxSchema = new Schema<MailboxConfigDoc>(
  {
    _id: { type: String, default: 'default' },
    enabled: { type: Boolean, default: false },
    host: { type: String, default: '' },
    port: { type: Number, default: 993 },
    secure: { type: Boolean, default: true },
    username: { type: String, default: '' },
    passwordEnv: { type: String, default: '' },
    folder: { type: String, default: 'INBOX' },
    pollMinutes: { type: Number, default: 15 },
    allowedSenders: { type: [String], default: [] },
    updatedBy: String,
    lastPollAt: Date,
    lastPollResult: String,
  },
  { versionKey: false, timestamps: true },
)
export const ChargebackMailbox = mongoose.model<MailboxConfigDoc>('ChargebackMailbox', MailboxSchema, 'chargeback_mailbox')
const DEFAULTS = { _id: 'default', enabled: false, host: '', port: 993, secure: true, username: '', passwordEnv: '', folder: 'INBOX', pollMinutes: 15, allowedSenders: [] as string[] }
export const mailboxConfig = async () => ({ ...DEFAULTS, ...((await ChargebackMailbox.findById('default').lean()) ?? {}) })

/** Fetches new raw emails from the configured mailbox (plug in an IMAP client here). */
export type MailboxFetcher = (cfg: MailboxConfigDoc & { password?: string }) => Promise<string[]>
let fetcher: MailboxFetcher | undefined
export function setMailboxFetcher(f?: MailboxFetcher) {
  fetcher = f
}

export type IngestResult = { messageId: string; from: string; subject: string; source: 'NPCI' | 'Bank'; duplicate?: string; created: string[]; drafts: Awaited<ReturnType<typeof checkDrafts>> }

/** Parse one raw email, extract a draft and (unless dryRun) create the chargeback drafts. Idempotent per Message-ID. */
export async function ingestEmail(raw: string, opts: { kind: 'Email' | 'Mailbox'; dryRun?: boolean; source?: 'NPCI' | 'Bank'; allowedSenders?: string[] }): Promise<IngestResult> {
  const mail = parseEml(raw)
  if (!mail.text) throw badRequest('The email has no readable text body', undefined, 'EMAIL_UNREADABLE')
  if (opts.allowedSenders?.length && !opts.allowedSenders.some((s) => mail.from.toLowerCase().includes(s.toLowerCase()))) throw badRequest(`Sender ${mail.from} is not in the allowed sender list`, undefined, 'SENDER_NOT_ALLOWED')
  const text = `${mail.subject}\n${mail.text}`
  const source = opts.source ?? detectSource(`${mail.from} ${text}`)
  const base = { messageId: mail.messageId, from: mail.from, subject: mail.subject, source }
  if (mail.messageId) {
    const dup = await Chargeback.findOne({ 'intake.messageId': mail.messageId }, { cbId: 1 }).lean()
    if (dup) return { ...base, duplicate: dup.cbId, created: [], drafts: [] }
  }
  const drafts = await checkDrafts([await chargebackExtractor().fromText(text)])
  if (opts.dryRun) return { ...base, created: [], drafts }
  if (drafts[0]!.errors.length) throw badRequest(drafts[0]!.errors[0]!, drafts[0], 'EXTRACTION_INCOMPLETE')
  const created = await createDrafts(drafts, { kind: opts.kind, raw: text, fileName: mail.subject.slice(0, 150) || undefined, messageId: mail.messageId || undefined, from: mail.from, subject: mail.subject }, source, mail.date ?? new Date())
  return { ...base, created, drafts }
}

/** Poll the configured mailbox once (job). Returns why it skipped when disabled / not wired. */
export async function pollMailbox() {
  const cfg = await mailboxConfig()
  if (!cfg.enabled) return { skipped: 'disabled' }
  if (!fetcher) {
    await ChargebackMailbox.updateOne({ _id: 'default' }, { lastPollAt: new Date(), lastPollResult: 'No mailbox client is installed on the server' }, { upsert: true })
    return { skipped: 'no mailbox client' }
  }
  const password = cfg.passwordEnv ? process.env[cfg.passwordEnv] : undefined
  let raws: string[] = []
  try {
    raws = await fetcher({ ...cfg, password } as MailboxConfigDoc & { password?: string })
  } catch (err) {
    logger.error({ err }, 'chargeback mailbox fetch failed')
    await ChargebackMailbox.updateOne({ _id: 'default' }, { lastPollAt: new Date(), lastPollResult: `Fetch failed: ${(err as Error).message}`.slice(0, 300) }, { upsert: true })
    return { skipped: 'fetch failed' }
  }
  let created = 0
  let duplicates = 0
  let failed = 0
  for (const raw of raws) {
    try {
      const r = await ingestEmail(raw, { kind: 'Mailbox', allowedSenders: cfg.allowedSenders })
      if (r.duplicate) duplicates++
      created += r.created.length
    } catch (err) {
      failed++
      logger.warn({ err }, 'chargeback mailbox email not ingested')
    }
  }
  const result = `${raws.length} email(s): ${created} draft(s), ${duplicates} duplicate(s), ${failed} not usable`
  await ChargebackMailbox.updateOne({ _id: 'default' }, { lastPollAt: new Date(), lastPollResult: result }, { upsert: true })
  return { emails: raws.length, created, duplicates, failed }
}

// ── Routes (mounted at /disputes/chargebacks/mailbox) ──
export const mailboxRouter = Router()
const CRM = opsGuard('Chargeback Dispute', ['Verify', 'Process'])
const CONTROL = opsGuard('Chargeback Dispute', ['Approve'])
const emlUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: Math.min(env.UPLOAD_MAX_MB, 10) * 1024 * 1024, files: 1, fields: 10 },
  fileFilter: (_req, file, cb) => {
    const ext = file.originalname.split('.').pop()?.toLowerCase() ?? ''
    if (!['eml', 'txt'].includes(ext)) return cb(badRequest('Upload the email as an .eml (or .txt) file', { allowed: ['eml', 'txt'] }, 'FILE_TYPE_NOT_ALLOWED'))
    cb(null, true)
  },
})

/** Ingest a raw email: multipart "file" (.eml) or JSON { raw }. dryRun shows the extraction first. */
mailboxRouter.post('/ingest', CRM, emlUpload.single('file'), validate({ query: z.object({ dryRun: z.enum(['true', 'false']).optional(), source: z.enum(['NPCI', 'Bank']).optional() }) }), async (req, res) => {
  const raw = req.file ? req.file.buffer.toString('utf8') : typeof req.body?.raw === 'string' ? (req.body.raw as string) : ''
  if (raw.length < 20) throw badRequest('Attach the .eml file in "file" or send the raw email as "raw"', undefined, 'EMAIL_REQUIRED')
  if (raw.length > 2_000_000) throw badRequest('The email is too large', undefined, 'EMAIL_TOO_LARGE')
  const r = await ingestEmail(raw, { kind: 'Email', dryRun: req.valid.query.dryRun === 'true', source: req.valid.query.source })
  if (r.duplicate) throw conflict(`This email was already ingested as ${r.duplicate}`, 'DUPLICATE_EMAIL', { cbId: r.duplicate })
  res.status(req.valid.query.dryRun === 'true' ? 200 : 201).json({ dryRun: req.valid.query.dryRun === 'true', ...r })
})

mailboxRouter.get('/config', CRM, async (_req, res) => {
  const cfg = await mailboxConfig()
  res.json({ ...cfg, clientInstalled: !!fetcher, passwordSet: !!(cfg.passwordEnv && process.env[cfg.passwordEnv]) })
})
mailboxRouter.put(
  '/config',
  CONTROL,
  validate({
    body: z.object({
      enabled: z.boolean(), host: z.string().trim().max(200).default(''), port: z.number().int().min(1).max(65535).default(993), secure: z.boolean().default(true), username: z.string().trim().max(200).default(''),
      passwordEnv: z.string().regex(/^[A-Z][A-Z0-9_]{2,60}$/, 'Name of the environment variable holding the password (e.g. CHARGEBACK_MAILBOX_PASSWORD)').or(z.literal('')).default(''),
      folder: z.string().trim().min(1).max(100).default('INBOX'), pollMinutes: z.number().int().min(5).max(1440).default(15), allowedSenders: z.array(z.string().trim().min(3).max(200)).max(50).default([]),
    }),
  }),
  async (req, res) => {
    const b = req.valid.body
    if (b.enabled && (!b.host || !b.username)) throw badRequest('Host and username are required to enable mailbox polling', undefined, 'MAILBOX_INCOMPLETE')
    const before = await mailboxConfig()
    await ChargebackMailbox.updateOne({ _id: 'default' }, { ...b, updatedBy: req.auth!.userId }, { upsert: true })
    await audit({ entity: 'ChargebackMailbox', ref: 'default', action: 'Chargeback mailbox settings changed', before, after: b })
    res.json(await mailboxConfig())
  },
)
