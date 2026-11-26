// GST Suvidha Provider (GSP) for e-invoicing (IRN generation). A deterministic development GSP (default) and a
// configurable HTTP GSP skeleton (GSP_PROVIDER=http) implement the same interface.
import { createHash } from 'node:crypto'
import { env, type Env } from '../config/env.js'
import { logger } from '../lib/logger.js'
import { requestJson, type FetchLike, type ProviderHttpError } from './http.js'

export type EInvoiceRequest = {
  supplierGstin: string
  buyerGstin: string
  invoiceNo: string
  invoiceDate: string // YYYY-MM-DD
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  totalPaise: number
}
export type EInvoiceResult = { ok: true; irn: string; ackNo: string; ackDate: string; signedQr: string } | { ok: false; error: string; code: string }

export interface GspProvider {
  readonly name: string
  generateIrn(req: EInvoiceRequest): Promise<EInvoiceResult>
  cancelIrn(irn: string, reason: string): Promise<{ ok: boolean; error?: string }>
}

export const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/

/** Development GSP: validates the payload like the IRP would and returns a deterministic IRN (SHA-256 of GSTIN + FY + doc no). */
export class DevGsp implements GspProvider {
  readonly name = 'dev-gsp'
  readonly issued = new Map<string, EInvoiceRequest>()
  async generateIrn(req: EInvoiceRequest): Promise<EInvoiceResult> {
    if (!GSTIN_RE.test(req.supplierGstin)) return { ok: false, code: 'INVALID_SUPPLIER_GSTIN', error: 'Supplier GSTIN is invalid' }
    if (!GSTIN_RE.test(req.buyerGstin)) return { ok: false, code: 'INVALID_BUYER_GSTIN', error: 'Buyer GSTIN is invalid' }
    if (req.taxablePaise + req.cgstPaise + req.sgstPaise + req.igstPaise > req.totalPaise + 100 || req.totalPaise <= 0) return { ok: false, code: 'TOTAL_MISMATCH', error: 'Invoice total does not match taxable value + tax' }
    const irn = createHash('sha256').update(`${req.supplierGstin}|${req.invoiceDate.slice(0, 4)}|INV|${req.invoiceNo}`).digest('hex')
    if (this.issued.has(irn)) return { ok: false, code: 'DUPLICATE_IRN', error: 'IRN already generated for this document' }
    this.issued.set(irn, req)
    const ackNo = String(BigInt(`0x${irn.slice(0, 13)}`) % 10n ** 15n).padStart(15, '1')
    return { ok: true, irn, ackNo, ackDate: new Date().toISOString(), signedQr: Buffer.from(JSON.stringify({ irn, ackNo, total: req.totalPaise })).toString('base64') }
  }
  async cancelIrn(irn: string) {
    return this.issued.delete(irn) ? { ok: true } : { ok: false, error: 'IRN not found' }
  }
}

// ── Generic HTTP GSP (skeleton) ──────────────────────────────────────────
export type HttpGspOptions = { baseUrl: string; authPath: string; irnPath: string; cancelPath: string; clientId?: string; clientSecret?: string; username?: string; password?: string; gstin?: string; timeoutMs: number }
const rupees = (p: number) => Math.round(p) / 100
const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`

/** NIC e-invoice (schema 1.1) core fields from our request. Real invoices also need addresses + ItemList — extend EInvoiceRequest before go-live. */
export function toNicPayload(req: EInvoiceRequest) {
  return {
    Version: '1.1',
    TranDtls: { TaxSch: 'GST', SupTyp: 'B2B' },
    DocDtls: { Typ: 'INV', No: req.invoiceNo, Dt: ddmmyyyy(req.invoiceDate) },
    SellerDtls: { Gstin: req.supplierGstin },
    BuyerDtls: { Gstin: req.buyerGstin },
    ValDtls: { AssVal: rupees(req.taxablePaise), CgstVal: rupees(req.cgstPaise), SgstVal: rupees(req.sgstPaise), IgstVal: rupees(req.igstPaise), TotInvVal: rupees(req.totalPaise) },
  }
}

/**
 * Configurable HTTP GSP: token auth + JSON IRN generation / cancellation. GSPs differ in paths, header names and
 * envelope (most accept plain JSON and handle the IRP encryption themselves) — paths come from env, response fields
 * are read leniently (Irn / AckNo / AckDt / SignedQRCode, top level or under `data` / `result`). SKELETON: validate
 * against the chosen GSP's sandbox before enabling.
 */
export class HttpGsp implements GspProvider {
  readonly name = 'http-gsp'
  private token?: { value: string; until: number }
  constructor(
    private readonly o: HttpGspOptions,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}
  private headers(token?: string): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json',
      ...(this.o.clientId ? { client_id: this.o.clientId } : {}),
      ...(this.o.clientSecret ? { client_secret: this.o.clientSecret } : {}),
      ...(this.o.gstin ? { gstin: this.o.gstin } : {}),
      ...(this.o.username ? { user_name: this.o.username } : {}),
      ...(token ? { authorization: `Bearer ${token}`, authtoken: token } : {}),
    }
  }
  async authToken(): Promise<string> {
    if (this.token && this.token.until > Date.now() + 60_000) return this.token.value
    const out = await requestJson<Record<string, any>>('gsp', `${this.o.baseUrl}${this.o.authPath}`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ username: this.o.username, password: this.o.password, client_id: this.o.clientId, client_secret: this.o.clientSecret, gstin: this.o.gstin }),
      timeoutMs: this.o.timeoutMs,
      fetchImpl: this.fetchImpl,
    })
    const d = out?.data ?? out?.result ?? out
    const value = d?.AuthToken ?? d?.access_token ?? d?.token
    if (!value) throw new Error('GSP auth response has no token')
    const ttlSec = Number(d?.expires_in ?? 3600)
    this.token = { value, until: d?.TokenExpiry ? Date.parse(d.TokenExpiry) : Date.now() + ttlSec * 1000 }
    return value
  }
  private async post(path: string, body: unknown) {
    const token = await this.authToken()
    return requestJson<Record<string, any>>('gsp', `${this.o.baseUrl}${path}`, { method: 'POST', headers: this.headers(token), body: JSON.stringify(body), timeoutMs: this.o.timeoutMs, fetchImpl: this.fetchImpl })
  }
  private static errorOf(out: Record<string, any> | undefined, e?: unknown): { code: string; error: string } {
    const det = (e as ProviderHttpError)?.body as Record<string, any> | undefined
    const src = det ?? out
    const first = src?.ErrorDetails?.[0] ?? src?.error ?? src?.errors?.[0]
    return { code: String(first?.ErrorCode ?? first?.code ?? 'GSP_ERROR'), error: String(first?.ErrorMessage ?? first?.message ?? (e as Error)?.message ?? 'GSP rejected the request') }
  }
  async generateIrn(req: EInvoiceRequest): Promise<EInvoiceResult> {
    if (!GSTIN_RE.test(req.supplierGstin)) return { ok: false, code: 'INVALID_SUPPLIER_GSTIN', error: 'Supplier GSTIN is invalid' }
    if (!GSTIN_RE.test(req.buyerGstin)) return { ok: false, code: 'INVALID_BUYER_GSTIN', error: 'Buyer GSTIN is invalid' }
    try {
      const out = await this.post(this.o.irnPath, toNicPayload(req))
      const d = out?.data ?? out?.result ?? out
      if (!d?.Irn) return { ok: false, ...HttpGsp.errorOf(out) }
      return { ok: true, irn: String(d.Irn), ackNo: String(d.AckNo ?? ''), ackDate: String(d.AckDt ?? new Date().toISOString()), signedQr: String(d.SignedQRCode ?? '') }
    } catch (e) {
      logger.error({ err: (e as Error).message }, 'GSP IRN generation failed')
      return { ok: false, ...HttpGsp.errorOf(undefined, e) }
    }
  }
  async cancelIrn(irn: string, reason: string) {
    try {
      const out = await this.post(this.o.cancelPath, { Irn: irn, CnlRsn: '4', CnlRem: reason.slice(0, 100) })
      const d = out?.data ?? out?.result ?? out
      return d?.Irn || d?.CancelDate ? { ok: true } : { ok: false, error: HttpGsp.errorOf(out).error }
    } catch (e) {
      return { ok: false, error: HttpGsp.errorOf(undefined, e).error }
    }
  }
}

/** GSP_PROVIDER → implementation (development GSP stays the default). */
export function selectGsp(e: Env = env, fetchImpl: FetchLike = fetch): GspProvider {
  if (e.GSP_PROVIDER === 'http')
    return new HttpGsp({ baseUrl: e.GSP_BASE_URL ?? '', authPath: e.GSP_AUTH_PATH, irnPath: e.GSP_IRN_PATH, cancelPath: e.GSP_CANCEL_PATH, clientId: e.GSP_CLIENT_ID, clientSecret: e.GSP_CLIENT_SECRET, username: e.GSP_USERNAME, password: e.GSP_PASSWORD, gstin: e.GSP_GSTIN, timeoutMs: e.GSP_TIMEOUT_MS }, fetchImpl)
  return new DevGsp()
}

let current: GspProvider | undefined
export const gsp = () => (current ??= selectGsp())
export function setGsp(p: GspProvider) {
  current = p
}
