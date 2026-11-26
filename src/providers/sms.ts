// SMS / WhatsApp provider. Console (development, default), MSG91 (India — DLT-registered flow templates) and Twilio.
// Real providers use plain HTTPS fetch; keys come only from env (docs/INTEGRATIONS.md).
import { env, type Env } from '../config/env.js'
import { logger } from '../lib/logger.js'
import { basicAuth, requestJson, type FetchLike } from './http.js'

export type SmsMessage = {
  to: string
  text: string
  /** Our template key (e.g. "OTP", "CHARGEBACK_REMINDER") or a provider template id. MSG91 maps keys via MSG91_TEMPLATE_IDS. */
  templateId?: string
  /** Template variables (MSG91 flow / WhatsApp template body values). */
  vars?: Record<string, string>
  channel?: 'sms' | 'whatsapp'
}
export type SmsResult = { ok: boolean; providerId?: string; error?: string }

export interface SmsProvider {
  readonly name: string
  send(msg: SmsMessage): Promise<SmsResult>
}

/** Development provider: logs only and keeps the last 200 messages in memory. */
export class ConsoleSmsProvider implements SmsProvider {
  readonly name = 'console'
  readonly outbox: (SmsMessage & { at: Date })[] = []
  async send(msg: SmsMessage) {
    this.outbox.unshift({ ...msg, at: new Date() })
    this.outbox.length = Math.min(this.outbox.length, 200)
    logger.info({ to: msg.to, channel: msg.channel ?? 'sms' }, '[sms:console] message')
    return { ok: true, providerId: `sms-console-${Date.now()}` }
  }
}

/** "98765 43210" / "+91-9876543210" → digits with country code ("919876543210"). */
export function normaliseMobile(raw: string, countryCode = '91'): string {
  const d = raw.replace(/\D/g, '').replace(/^0+/, '')
  return d.length === 10 ? `${countryCode}${d}` : d
}

/** "OTP=64ab…,CHARGEBACK_REMINDER=64cd…" → map. */
export function parseTemplateMap(spec: string): Record<string, string> {
  return Object.fromEntries(
    spec
      .split(',')
      .map((p) => p.split('=').map((s) => s.trim()))
      .filter((p): p is [string, string] => p.length === 2 && !!p[0] && !!p[1]),
  )
}

export type Msg91Options = { authKey: string; senderId?: string; baseUrl: string; templates: Record<string, string>; defaultTemplateId?: string; whatsappNumber?: string; countryCode: string; timeoutMs: number }

/** MSG91: SMS through the Flow API (template bound to a DLT template id in the MSG91 panel); WhatsApp through the outbound template API. */
export class Msg91SmsProvider implements SmsProvider {
  readonly name = 'msg91'
  constructor(
    private readonly o: Msg91Options,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}
  templateFor(key?: string) {
    return (key && (this.o.templates[key] ?? (/^[a-f0-9]{16,}$/i.test(key) ? key : undefined))) || this.o.defaultTemplateId
  }
  async send(msg: SmsMessage): Promise<SmsResult> {
    const mobile = normaliseMobile(msg.to, this.o.countryCode)
    const template = this.templateFor(msg.templateId)
    if (!template) return { ok: false, error: `No MSG91 template mapped for "${msg.templateId ?? '(none)'}" — set MSG91_TEMPLATE_IDS or MSG91_DEFAULT_TEMPLATE_ID` }
    const vars = msg.vars && Object.keys(msg.vars).length ? msg.vars : { var1: msg.text }
    try {
      if (msg.channel === 'whatsapp') {
        if (!this.o.whatsappNumber) return { ok: false, error: 'MSG91_WHATSAPP_NUMBER is not configured' }
        const components = Object.fromEntries(Object.values(vars).map((v, i) => [`body_${i + 1}`, { type: 'text', value: v }]))
        const out = await requestJson<{ request_id?: string; data?: string }>('msg91', `${this.o.baseUrl}/api/v5/whatsapp/whatsapp-outbound-message/bulk/`, {
          method: 'POST',
          headers: { authkey: this.o.authKey, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ integrated_number: this.o.whatsappNumber, content_type: 'template', payload: { messaging_product: 'whatsapp', type: 'template', template: { name: template, language: { code: 'en', policy: 'deterministic' }, to_and_components: [{ to: [mobile], components }] } } }),
          timeoutMs: this.o.timeoutMs,
          fetchImpl: this.fetchImpl,
        })
        return { ok: true, providerId: out?.request_id ?? out?.data }
      }
      const out = await requestJson<{ type?: string; message?: string; request_id?: string }>('msg91', `${this.o.baseUrl}/api/v5/flow/`, {
        method: 'POST',
        headers: { authkey: this.o.authKey, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ template_id: template, short_url: '0', ...(this.o.senderId ? { sender: this.o.senderId } : {}), recipients: [{ mobiles: mobile, ...vars }] }),
        timeoutMs: this.o.timeoutMs,
        fetchImpl: this.fetchImpl,
      })
      if (out?.type === 'error') return { ok: false, error: out.message ?? 'MSG91 rejected the message' }
      return { ok: true, providerId: out?.request_id ?? out?.message }
    } catch (err) {
      logger.error({ err: (err as Error).message }, 'MSG91 send failed')
      return { ok: false, error: (err as Error).message }
    }
  }
}

export type TwilioOptions = { accountSid: string; authToken: string; from?: string; messagingServiceSid?: string; whatsappFrom?: string; baseUrl: string; countryCode: string; timeoutMs: number }

/** Twilio Programmable Messaging (SMS + WhatsApp). India SMS still needs DLT registration on the Twilio side. */
export class TwilioSmsProvider implements SmsProvider {
  readonly name = 'twilio'
  constructor(
    private readonly o: TwilioOptions,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}
  async send(msg: SmsMessage): Promise<SmsResult> {
    const e164 = `+${normaliseMobile(msg.to, this.o.countryCode)}`
    const form = new URLSearchParams({ Body: msg.text })
    if (msg.channel === 'whatsapp') {
      if (!this.o.whatsappFrom) return { ok: false, error: 'TWILIO_WHATSAPP_FROM is not configured' }
      form.set('To', `whatsapp:${e164}`)
      form.set('From', this.o.whatsappFrom.startsWith('whatsapp:') ? this.o.whatsappFrom : `whatsapp:${this.o.whatsappFrom}`)
    } else {
      form.set('To', e164)
      if (this.o.messagingServiceSid) form.set('MessagingServiceSid', this.o.messagingServiceSid)
      else form.set('From', this.o.from ?? '')
    }
    try {
      const out = await requestJson<{ sid?: string; status?: string }>('twilio', `${this.o.baseUrl}/2010-04-01/Accounts/${encodeURIComponent(this.o.accountSid)}/Messages.json`, {
        method: 'POST',
        headers: { authorization: basicAuth(this.o.accountSid, this.o.authToken), 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        timeoutMs: this.o.timeoutMs,
        fetchImpl: this.fetchImpl,
      })
      return { ok: true, providerId: out?.sid }
    } catch (err) {
      logger.error({ err: (err as Error).message }, 'Twilio send failed')
      return { ok: false, error: (err as Error).message }
    }
  }
}

/** SMS_PROVIDER → implementation (console stays the default). */
export function selectSmsProvider(e: Env = env, fetchImpl: FetchLike = fetch): SmsProvider {
  if (e.SMS_PROVIDER === 'msg91')
    return new Msg91SmsProvider({ authKey: e.MSG91_AUTH_KEY ?? '', senderId: e.MSG91_SENDER_ID, baseUrl: e.MSG91_BASE_URL, templates: parseTemplateMap(e.MSG91_TEMPLATE_IDS), defaultTemplateId: e.MSG91_DEFAULT_TEMPLATE_ID, whatsappNumber: e.MSG91_WHATSAPP_NUMBER, countryCode: e.SMS_DEFAULT_COUNTRY_CODE, timeoutMs: e.SMS_TIMEOUT_MS }, fetchImpl)
  if (e.SMS_PROVIDER === 'twilio')
    return new TwilioSmsProvider({ accountSid: e.TWILIO_ACCOUNT_SID ?? '', authToken: e.TWILIO_AUTH_TOKEN ?? '', from: e.TWILIO_FROM, messagingServiceSid: e.TWILIO_MESSAGING_SERVICE_SID, whatsappFrom: e.TWILIO_WHATSAPP_FROM, baseUrl: e.TWILIO_BASE_URL, countryCode: e.SMS_DEFAULT_COUNTRY_CODE, timeoutMs: e.SMS_TIMEOUT_MS }, fetchImpl)
  return new ConsoleSmsProvider()
}
