// Bank bulk-payout provider (Payout spec §17). The development implementation builds the NEFT bulk-upload CSV and
// answers status polls / callbacks deterministically (default); RazorpayX payouts (HTTPS, idempotency keys) implements
// the same interface. Bank status webhooks are authenticated with an HMAC-SHA256 signature (verifyWebhookSignature).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { env, type Env } from '../config/env.js'
import { csvCell as safeCsvCell } from '../lib/csv.js'
import { logger } from '../lib/logger.js'
import { basicAuth, requestJson, type FetchLike } from './http.js'

export type BankPayoutItem = {
  ref: string // our line id — echoed back by the bank
  beneficiaryName: string
  accountNo: string
  ifsc: string
  amountPaise: number
  narration: string
  /** 1 for the first release of this line, 2+ for re-releases after a failure (part of the idempotency key). */
  attempt?: number
}
export type BankPayoutRequest = { batchRef: string; debitAccount: string; paymentMode: 'NEFT' | 'RTGS' | 'IMPS'; valueDate: string; items: BankPayoutItem[] }
export type BankPayoutFile = { fileName: string; contentType: 'text/csv'; content: string; sha256: string; totalPaise: number; count: number; providerRef: string; /** line ref → provider payout id of this attempt (when the provider returns one). */ providerIds?: Record<string, string> }
export type BankItemStatus = { ref: string; status: 'Credited' | 'Failed' | 'Pending'; utr?: string; reason?: string; at: string; /** bank attempt the status belongs to (from `reference_id = <lineId>:<attempt>`). */ attempt?: number; providerPayoutId?: string; /** provider event id (webhook de-duplication). */ eventId?: string }

export interface BankPayoutProvider {
  readonly name: string
  /** Build the bulk payment file (NEFT CSV) and hand it to the bank; returns the file and the bank's reference. */
  submit(req: BankPayoutRequest): Promise<BankPayoutFile>
  /** Poll the bank for item statuses of a submitted file (`attempts`: line ref → current attempt). */
  status(providerRef: string, refs: string[], attempts?: Record<string, number>): Promise<BankItemStatus[]>
  /** Signature scheme of this provider's status webhook (default: generic X-Bank-Signature + X-Bank-Timestamp). */
  readonly webhookScheme?: WebhookScheme
  /** Translate this provider's webhook body into item statuses (default: `{ results: BankItemStatus[] }`). */
  parseWebhook?(body: unknown): BankItemStatus[]
  /** Provider event id from the webhook headers (de-duplication); default: X-Bank-Event-Id, else a hash of the raw body. */
  webhookEventId?(headers: Record<string, string | string[] | undefined>): string | undefined
}

// ── webhook signature verification ───────────────────────────────────────
export type WebhookScheme = 'generic' | 'razorpay'
export type SignatureCheck = { ok: true } | { ok: false; reason: 'NO_SECRET' | 'MISSING_SIGNATURE' | 'MISSING_TIMESTAMP' | 'STALE_TIMESTAMP' | 'BAD_SIGNATURE' }
const hmacHex = (secret: string, payload: Buffer | string) => createHmac('sha256', secret).update(payload).digest('hex')
const safeEqualHex = (a: string, b: string) => {
  const x = Buffer.from(a.toLowerCase(), 'utf8')
  const y = Buffer.from(b.toLowerCase(), 'utf8')
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * HMAC-SHA256 over the RAW request body.
 *  - generic (dev bank / bank H2H gateways): header `X-Bank-Signature: sha256=<hex>` over `<X-Bank-Timestamp>.<body>`;
 *    the unix-seconds timestamp must be within the tolerance window (replay protection).
 *  - razorpay: header `X-Razorpay-Signature: <hex>` over `<body>` (RazorpayX webhook secret).
 */
export function verifyWebhookSignature(input: { scheme: WebhookScheme; rawBody: Buffer; headers: Record<string, string | string[] | undefined>; secret?: string; toleranceSec?: number; nowMs?: number }): SignatureCheck {
  const { scheme, rawBody, secret } = input
  if (!secret) return { ok: false, reason: 'NO_SECRET' }
  const h = (name: string) => {
    const v = input.headers[name]
    return (Array.isArray(v) ? v[0] : v)?.trim()
  }
  if (scheme === 'razorpay') {
    const sig = h('x-razorpay-signature')
    if (!sig) return { ok: false, reason: 'MISSING_SIGNATURE' }
    return safeEqualHex(sig, hmacHex(secret, rawBody)) ? { ok: true } : { ok: false, reason: 'BAD_SIGNATURE' }
  }
  const sig = h('x-bank-signature')?.replace(/^sha256=/i, '')
  if (!sig) return { ok: false, reason: 'MISSING_SIGNATURE' }
  const ts = h('x-bank-timestamp')
  if (!ts || !/^\d{9,11}$/.test(ts)) return { ok: false, reason: 'MISSING_TIMESTAMP' }
  const skew = Math.abs((input.nowMs ?? Date.now()) / 1000 - Number(ts))
  if (skew > (input.toleranceSec ?? 300)) return { ok: false, reason: 'STALE_TIMESTAMP' }
  return safeEqualHex(sig, hmacHex(secret, Buffer.concat([Buffer.from(`${ts}.`), rawBody]))) ? { ok: true } : { ok: false, reason: 'BAD_SIGNATURE' }
}
/** Signs a generic webhook body (tests, and documentation of the scheme for the bank). */
export const signGenericWebhook = (secret: string, rawBody: string, ts = Math.floor(Date.now() / 1000)) => ({ 'x-bank-timestamp': String(ts), 'x-bank-signature': `sha256=${hmacHex(secret, `${ts}.${rawBody}`)}` })

// NEFT file cells use the shared formula-injection guard (a beneficiary name like "=HYPERLINK(...)" is neutralised).
const csvCell = (v: string) => safeCsvCell(v)
export const NEFT_HEADERS = ['Txn Type', 'Beneficiary Account No', 'Beneficiary Name', 'IFSC', 'Amount (INR)', 'Value Date', 'Debit Account', 'Customer Ref', 'Narration']

/** NEFT bulk CSV (amounts in rupees with 2 decimals, derived from integer paise — no float math). */
export function buildNeftCsv(req: BankPayoutRequest): string {
  const rupees = (p: number) => `${Math.trunc(p / 100)}.${String(Math.abs(p % 100)).padStart(2, '0')}`
  const rows = req.items.map((i) => [req.paymentMode, i.accountNo, i.beneficiaryName, i.ifsc, rupees(i.amountPaise), req.valueDate, req.debitAccount, i.ref, i.narration.slice(0, 30)].map(csvCell).join(','))
  return [NEFT_HEADERS.join(','), ...rows].join('\n') + '\n'
}

/** Development bank: no network; every item with a valid IFSC credits on the first status poll, deterministic UTRs. */
export class DevBankPayout implements BankPayoutProvider {
  readonly name = 'dev-bank'
  readonly submitted = new Map<string, BankPayoutRequest>()
  /** Item refs that the dev bank will fail (tests). */
  readonly failRefs = new Set<string>()
  async submit(req: BankPayoutRequest): Promise<BankPayoutFile> {
    const content = buildNeftCsv(req)
    const sha256 = createHash('sha256').update(content).digest('hex')
    const providerRef = `DEVBANK-${sha256.slice(0, 12).toUpperCase()}`
    this.submitted.set(providerRef, req)
    return { fileName: `${req.batchRef}_${req.paymentMode}_${req.valueDate}.csv`, contentType: 'text/csv', content, sha256, totalPaise: req.items.reduce((a, b) => a + b.amountPaise, 0), count: req.items.length, providerRef }
  }
  async status(providerRef: string, refs: string[]): Promise<BankItemStatus[]> {
    const req = this.submitted.get(providerRef)
    const at = new Date().toISOString()
    return refs.map((ref) => {
      const item = req?.items.find((i) => i.ref === ref)
      if (!item) return { ref, status: 'Pending', at }
      if (this.failRefs.has(ref) || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(item.ifsc)) return { ref, status: 'Failed', reason: 'Beneficiary account / IFSC rejected by bank', at }
      const utr = `DEVN${createHash('sha1').update(`${providerRef}|${ref}`).digest('hex').slice(0, 14).toUpperCase()}`
      return { ref, status: 'Credited', utr, at }
    })
  }
}

// ── RazorpayX payouts ────────────────────────────────────────────────────
export type RazorpayXOptions = { keyId: string; keySecret: string; accountNumber: string; baseUrl: string; timeoutMs?: number }
type RzpPayout = { id: string; reference_id?: string; status: string; utr?: string | null; failure_reason?: string | null; status_details?: { description?: string } | null; created_at?: number; notes?: Record<string, string> }

/** Deterministic idempotency key per (batch, line, attempt, amount, beneficiary, date): a retried release never pays twice. */
export const payoutIdempotencyKey = (req: Pick<BankPayoutRequest, 'batchRef' | 'valueDate' | 'paymentMode'>, i: BankPayoutItem) =>
  createHash('sha256').update([req.batchRef, i.ref, i.attempt ?? 1, i.amountPaise, i.accountNo, i.ifsc, req.valueDate, req.paymentMode].join('|')).digest('hex').slice(0, 40)

/** RazorpayX `reference_id` of one attempt: `<lineId>:<attempt>` — a re-release is a distinct payout, never confused with the old one. */
export const payoutReferenceId = (ref: string, attempt = 1) => `${ref}:${attempt}`
export function parseReferenceId(referenceId: string): { ref: string; attempt?: number } {
  const m = /^(.+):(\d{1,4})$/.exec(referenceId)
  return m ? { ref: m[1]!, attempt: Number(m[2]) } : { ref: referenceId }
}

export function mapRazorpayStatus(p: RzpPayout): BankItemStatus {
  const at = new Date((p.created_at ?? Date.now() / 1000) * 1000).toISOString()
  const parsed = parseReferenceId(p.reference_id ?? p.notes?.ref ?? p.id)
  const noteAttempt = p.notes?.attempt && /^\d+$/.test(p.notes.attempt) ? Number(p.notes.attempt) : undefined
  const base = { ref: parsed.ref, attempt: parsed.attempt ?? noteAttempt, providerPayoutId: p.id, at }
  if (p.status === 'processed') return { ...base, status: 'Credited', utr: p.utr ? p.utr.toUpperCase() : undefined }
  if (['reversed', 'rejected', 'cancelled', 'failed'].includes(p.status)) return { ...base, status: 'Failed', reason: (p.status_details?.description ?? p.failure_reason ?? `Payout ${p.status}`).slice(0, 200) }
  return { ...base, status: 'Pending' }
}

/**
 * RazorpayX Payouts API (composite payout with an inline fund account), one payout per line with
 * `X-Payout-Idempotency`. SKELETON: verify field names / limits against the current RazorpayX docs and run it on the
 * RazorpayX test mode before enabling in production. The NEFT CSV is still produced as the release record.
 */
export class RazorpayXPayout implements BankPayoutProvider {
  readonly name = 'razorpayx'
  readonly webhookScheme = 'razorpay' as const
  constructor(
    private readonly o: RazorpayXOptions,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}
  private call<T>(path: string, init: RequestInit = {}) {
    return requestJson<T>('razorpayx', `${this.o.baseUrl}${path}`, {
      ...init,
      headers: { authorization: basicAuth(this.o.keyId, this.o.keySecret), 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
      timeoutMs: this.o.timeoutMs ?? 20_000,
      fetchImpl: this.fetchImpl,
    })
  }
  async submit(req: BankPayoutRequest): Promise<BankPayoutFile> {
    const content = buildNeftCsv(req)
    const sha256 = createHash('sha256').update(content).digest('hex')
    const failed: string[] = []
    const providerIds: Record<string, string> = {}
    for (const i of req.items) {
      try {
        const created = await this.call<RzpPayout>('/payouts', {
          method: 'POST',
          headers: { 'X-Payout-Idempotency': payoutIdempotencyKey(req, i) },
          body: JSON.stringify({
            account_number: this.o.accountNumber,
            amount: i.amountPaise,
            currency: 'INR',
            mode: req.paymentMode,
            purpose: 'payout',
            queue_if_low_balance: true,
            reference_id: payoutReferenceId(i.ref, i.attempt ?? 1),
            narration: i.narration.replace(/[^A-Za-z0-9 ]/g, ' ').slice(0, 30).trim(),
            fund_account: { account_type: 'bank_account', bank_account: { name: i.beneficiaryName.slice(0, 120), ifsc: i.ifsc, account_number: i.accountNo }, contact: { name: i.beneficiaryName.slice(0, 120), type: 'vendor', reference_id: i.ref } },
            notes: { batchRef: req.batchRef, ref: i.ref, attempt: String(i.attempt ?? 1) },
          }),
        })
        if (created?.id) providerIds[i.ref] = created.id
      } catch (err) {
        logger.error({ ref: i.ref, err: (err as Error).message }, 'RazorpayX payout failed')
        failed.push(i.ref)
      }
    }
    // Retrying the release re-sends the same idempotency keys, so payouts already created are not duplicated.
    if (failed.length) throw new Error(`RazorpayX rejected ${failed.length} of ${req.items.length} payout(s) (${failed.slice(0, 5).join(', ')}${failed.length > 5 ? '…' : ''}); retry the release`)
    return { fileName: `${req.batchRef}_${req.paymentMode}_${req.valueDate}.csv`, contentType: 'text/csv', content, sha256, totalPaise: req.items.reduce((a, b) => a + b.amountPaise, 0), count: req.items.length, providerRef: `RZPX-${req.batchRef}-${sha256.slice(0, 10).toUpperCase()}`, providerIds }
  }
  async status(_providerRef: string, refs: string[], attempts: Record<string, number> = {}): Promise<BankItemStatus[]> {
    const out: BankItemStatus[] = []
    for (const ref of refs) {
      const q = new URLSearchParams({ account_number: this.o.accountNumber, reference_id: payoutReferenceId(ref, attempts[ref] ?? 1), count: '5' })
      const list = await this.call<{ items?: RzpPayout[] }>(`/payouts?${q.toString()}`)
      const latest = [...(list.items ?? [])].sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))[0]
      out.push(latest ? { ...mapRazorpayStatus(latest), ref } : { ref, status: 'Pending', at: new Date().toISOString() })
    }
    return out
  }
  /** payout.processed / payout.reversed / payout.failed / payout.rejected / payout.updated → item status. */
  parseWebhook(body: unknown): BankItemStatus[] {
    const p = (body as { payload?: { payout?: { entity?: RzpPayout } } })?.payload?.payout?.entity
    return p?.reference_id ? [mapRazorpayStatus(p)] : []
  }
  /** RazorpayX sends a unique `X-Razorpay-Event-Id` per event (re-deliveries reuse it). */
  webhookEventId(headers: Record<string, string | string[] | undefined>): string | undefined {
    const v = headers['x-razorpay-event-id']
    return (Array.isArray(v) ? v[0] : v)?.trim() || undefined
  }
}

/** BANK_PAYOUT_PROVIDER → implementation (development NEFT-file bank stays the default). */
export function selectBankPayout(e: Env = env, fetchImpl: FetchLike = fetch): BankPayoutProvider {
  if (e.BANK_PAYOUT_PROVIDER === 'razorpayx') return new RazorpayXPayout({ keyId: e.RAZORPAYX_KEY_ID ?? '', keySecret: e.RAZORPAYX_KEY_SECRET ?? '', accountNumber: e.RAZORPAYX_ACCOUNT_NUMBER ?? '', baseUrl: e.RAZORPAYX_BASE_URL }, fetchImpl)
  return new DevBankPayout()
}

let current: BankPayoutProvider | undefined
export const bankPayout = () => (current ??= selectBankPayout())
export function setBankPayout(p: BankPayoutProvider) {
  current = p
}
