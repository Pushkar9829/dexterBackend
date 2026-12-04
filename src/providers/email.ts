import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2'
import nodemailer, { type Transporter } from 'nodemailer'
import { env, type Env } from '../config/env.js'
import { logger } from '../lib/logger.js'

export type EmailAttachment = { filename: string; content: Buffer | string; contentType?: string }
export type EmailMessage = { to: string[]; cc?: string[]; bcc?: string[]; subject: string; text: string; html?: string; attachments?: EmailAttachment[] }
export type SendResult = { ok: boolean; providerId?: string; error?: string }

export interface EmailProvider {
  readonly name: string
  send(msg: EmailMessage): Promise<SendResult>
}

/** Development provider: logs the message and keeps the last 200 in memory (tests read `outbox`). */
export class ConsoleEmailProvider implements EmailProvider {
  readonly name = 'console'
  readonly outbox: (EmailMessage & { at: Date })[] = []
  async send(msg: EmailMessage): Promise<SendResult> {
    this.outbox.unshift({ ...msg, at: new Date() })
    this.outbox.length = Math.min(this.outbox.length, 200)
    logger.info({ to: msg.to, cc: msg.cc, subject: msg.subject }, '[email:console] message')
    logger.debug({ text: msg.text }, '[email:console] body')
    return { ok: true, providerId: `console-${Date.now()}` }
  }
}

export class SmtpEmailProvider implements EmailProvider {
  readonly name = 'smtp'
  private transporter: Transporter
  constructor() {
    this.transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    })
  }
  async send(msg: EmailMessage): Promise<SendResult> {
    try {
      const info = await this.transporter.sendMail({ from: env.EMAIL_FROM, to: msg.to, cc: msg.cc, bcc: msg.bcc, subject: msg.subject, text: msg.text, html: msg.html, attachments: msg.attachments })
      return { ok: true, providerId: info.messageId }
    } catch (err) {
      logger.error({ err }, 'SMTP send failed')
      return { ok: false, error: (err as Error).message }
    }
  }
}

/** Minimal client shape (SESv2Client satisfies it; unit tests pass a fake). */
export type SesLikeClient = { send(cmd: SendEmailCommand): Promise<{ MessageId?: string }> }
export type SesOptions = { region: string; from: string; configurationSet?: string }

/** Amazon SES (API v2). Credentials come from the AWS default chain (instance role / AWS_* env), never from code. */
export class SesEmailProvider implements EmailProvider {
  readonly name = 'ses'
  private readonly client: SesLikeClient
  constructor(
    private readonly opts: SesOptions,
    client?: SesLikeClient,
  ) {
    this.client = client ?? new SESv2Client({ region: opts.region })
  }
  /** The SES request for a message (exposed for tests). */
  command(msg: EmailMessage) {
    return new SendEmailCommand({
      FromEmailAddress: this.opts.from,
      Destination: { ToAddresses: msg.to, CcAddresses: msg.cc?.length ? msg.cc : undefined, BccAddresses: msg.bcc?.length ? msg.bcc : undefined },
      Content: {
        Simple: {
          Subject: { Data: msg.subject, Charset: 'UTF-8' },
          Body: { Text: { Data: msg.text, Charset: 'UTF-8' }, ...(msg.html ? { Html: { Data: msg.html, Charset: 'UTF-8' } } : {}) },
        },
      },
      ConfigurationSetName: this.opts.configurationSet,
    })
  }
  /**
   * A message with attachments (e.g. the PDF of a statement / letter): SES "Simple" content cannot carry files, so
   * the full MIME message is built with nodemailer and sent as Raw content (Bcc stays in Destination only).
   */
  async rawCommand(msg: EmailMessage) {
    const built = await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' }).sendMail({ from: this.opts.from, to: msg.to, cc: msg.cc, subject: msg.subject, text: msg.text, html: msg.html, attachments: msg.attachments })
    return new SendEmailCommand({
      FromEmailAddress: this.opts.from,
      Destination: { ToAddresses: msg.to, CcAddresses: msg.cc?.length ? msg.cc : undefined, BccAddresses: msg.bcc?.length ? msg.bcc : undefined },
      Content: { Raw: { Data: new Uint8Array(built.message as Buffer) } },
      ConfigurationSetName: this.opts.configurationSet,
    })
  }
  async send(msg: EmailMessage): Promise<SendResult> {
    try {
      const out = await this.client.send(msg.attachments?.length ? await this.rawCommand(msg) : this.command(msg))
      return { ok: true, providerId: out.MessageId }
    } catch (err) {
      logger.error({ err: (err as Error).message }, 'SES send failed')
      return { ok: false, error: (err as Error).message }
    }
  }
}

/** EMAIL_PROVIDER → implementation (console stays the default). */
export function selectEmailProvider(e: Env = env): EmailProvider {
  if (e.EMAIL_PROVIDER === 'ses') return new SesEmailProvider({ region: e.SES_REGION ?? e.AWS_REGION, from: e.EMAIL_FROM, configurationSet: e.SES_CONFIGURATION_SET })
  if (e.EMAIL_PROVIDER === 'smtp') return new SmtpEmailProvider()
  return new ConsoleEmailProvider()
}
