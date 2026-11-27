// Shared harness for scripts/seed-demo-flows.ts (npm run seed:demo): HTTP client, persona sign-in with a shared token
// cache, file upload, step runner + result table. Modelled on scripts/e2e-smoke.ts.
//
// - Every persona signs in once (password Dexter@2026, device demo-web-device, OTP from the dev echo) and the token is
//   cached in .data/tmp/demo-tokens.json, so several runs share one session per persona (the security policy is
//   single-session: a new sign-in ends the previous one). Any 401 → re-read the cache / sign in again → retry once.
// - Free-text fields are tagged with DEMO (`demo('...')`) so the demo records can be found again (idempotency) and
//   recognised in the UI.
import fs from 'node:fs'
import path from 'node:path'

/* ─────────────────────────── arguments ─────────────────────────── */
export const argv = process.argv.slice(2)
export const arg = (name: string) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}
export const flag = (name: string) => argv.includes(`--${name}`)

export const BASE = (arg('base') ?? process.env.DEMO_BASE ?? 'http://localhost:4310/api/v1').replace(/\/+$/, '')
export const VERBOSE = flag('verbose')
export const TAG = 'DEMO'
/** Free text tagged for the demo data set, e.g. remarks: demo('slip re-uploaded'). */
export const demo = (text: string) => `${TAG}: ${text}`
export const PASSWORD = process.env.DEMO_PASSWORD ?? 'Dexter@2026'
export const DEVICE_ID = process.env.DEMO_DEVICE_ID ?? 'demo-web-device'

export const PERSONAS = {
  sa: 'admin@dexterindia.com', // Paras Dubey — Super Admin (USR-001, EMP-001)
  admin: 'meera.iyer@dexterindia.in', // Meera Iyer — Admin (USR-002, EMP-002)
  ops: 'ops.lead@dexterindia.in', // Vikram Mehta — Operations Team (USR-003, EMP-003)
  finance: 'priya.nair@dexterindia.in', // Priya Nair — Finance Team (USR-004, EMP-007)
  legal: 'kavita.rao@dexterindia.in', // Kavita Rao — Legal Team (USR-005, EMP-011)
  ph: 'rohit.verma@dexterindia.in', // Rohit Verma — Project Head (USR-006, EMP-009)
  crm: 'arjun.sethi@dexterindia.in', // Arjun Sethi — Sub-Admin / CRM (USR-007, EMP-010)
  mis: 'deepak.joshi@dexterindia.in', // Deepak Joshi — MIS Team (USR-008, EMP-004)
  fr: 'ranjeetpal@gmail.com', // Ranjeet Pal — Franchisee FR-UP-00305 (USR-009)
  eng: 'ajay.chauhan@dexterindia.in', // Ajay Chauhan — Engineer (USR-011, EMP-014)
  // Manoj Kumar (USR-010, Field Officer) is deliberately absent: his account must change the password at first sign-in
  // and the demo keeps that state.
} as const
export type Persona = keyof typeof PERSONAS

/* ─────────────────────────── HTTP ─────────────────────────── */
export type Res = { status: number; body: any; text: string; method: string; path: string }
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function http(method: string, p: string, opts: { token?: string; body?: unknown; form?: FormData; deviceId?: string } = {}): Promise<Res> {
  const headers: Record<string, string> = { 'X-Device-Id': opts.deviceId ?? DEVICE_ID }
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`
  let payload: string | FormData | undefined
  if (opts.form) payload = opts.form
  else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(opts.body)
  }
  // the dev server runs under `tsx watch` and restarts on file changes — retry connection errors for ~40 s
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(BASE + p, { method, headers, body: payload })
      const text = await r.text()
      let body: any = null
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        body = null
      }
      if (VERBOSE) console.log(`  ${method} ${p} → ${r.status}${body?.error ? ` ${body.error.code}` : ''}`)
      return { status: r.status, body, text, method, path: p }
    } catch (e) {
      if (attempt >= 20) throw new Error(`${method} ${p}: ${(e as Error).message} (${String((e as any).cause?.code ?? '')})`, { cause: e })
      await sleep(2000)
    }
  }
}
export const describe = (r: Res) => `${r.method} ${r.path} → ${r.status}${r.body?.error ? ` ${r.body.error.code}: ${r.body.error.message}${r.body.error.details ? ` ${JSON.stringify(r.body.error.details).slice(0, 300)}` : ''}` : ''}`

/** Assert the status (one of `codes`); returns the body. */
export function expectStatus(r: Res, ...codes: number[]) {
  if (!codes.includes(r.status)) throw new Error(`expected ${codes.join('/')} — ${describe(r)}${r.body && !r.body.error ? ` ${JSON.stringify(r.body).slice(0, 300)}` : ''}`)
  return r.body
}
export function expectError(r: Res, codes: number[], errCodes?: string[]) {
  expectStatus(r, ...codes)
  if (errCodes && !errCodes.includes(r.body?.error?.code)) throw new Error(`expected error ${errCodes.join('/')} — ${describe(r)}`)
  return r.body?.error
}
export function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}
export function eq(actual: unknown, expected: unknown, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

/* ─────────────────────────── auth (shared token cache) ─────────────────────────── */
const CACHE_FILE = path.resolve(process.cwd(), '.data/tmp/demo-tokens.json')
type CacheEntry = { token: string; user: any; at: string }
function readCache(): Record<string, CacheEntry> {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'))
  } catch {
    return {}
  }
}
function writeCache(key: string, entry: CacheEntry | undefined) {
  const c = readCache()
  if (entry) c[key] = entry
  else delete c[key]
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true })
  fs.writeFileSync(CACHE_FILE, JSON.stringify(c, null, 1))
}

/**
 * Full sign-in for any identity (persona or an extra demo user). Handles mfa / device_verification with the dev OTP echo
 * and session_conflict. Returns { token, user } or throws (e.g. password_change, DEVICE_APPROVAL_PENDING).
 */
export async function signIn(identity: string, password = PASSWORD, deviceId = DEVICE_ID, deviceName = 'Demo data seeder'): Promise<{ token: string; user: any; body: any }> {
  let r = await http('POST', '/auth/login', { body: { identity, password, deviceId, deviceName }, deviceId })
  for (let i = 0; i < 6; i++) {
    const b = expectStatus(r, 200)
    switch (b.step) {
      case 'done':
        return { token: b.accessToken, user: b.user, body: b }
      case 'mfa':
      case 'device_verification': {
        const code = b.otp?.devOtp
        if (!code) throw new Error(`${identity}: step ${b.step} needs an OTP but the API does not echo it (EXPOSE_DEV_OTP off)`)
        r = await http('POST', b.step === 'mfa' ? '/auth/mfa/verify' : '/auth/device/verify', { body: { challengeId: b.challengeId, code }, deviceId })
        break
      }
      case 'session_conflict':
        r = await http('POST', '/auth/session/transfer', { body: { challengeId: b.challengeId }, deviceId })
        break
      default: {
        const e = new Error(`${identity}: login stopped at step ${b.step}`) as Error & { step?: string; body?: any }
        e.step = b.step
        e.body = b
        throw e
      }
    }
  }
  throw new Error(`${identity}: login did not finish`)
}

const pending = new Map<Persona, Promise<CacheEntry>>()
async function freshLogin(p: Persona): Promise<CacheEntry> {
  const { token, user } = await signIn(PERSONAS[p])
  const e = { token, user, at: new Date().toISOString() }
  writeCache(p, e)
  return e
}
/** Cached token for a persona (validated lazily: a 401 on use triggers re-login). */
export async function tok(p: Persona): Promise<string> {
  const c = readCache()[p]
  if (c) return c.token
  if (!pending.has(p)) pending.set(p, freshLogin(p).finally(() => pending.delete(p)))
  return (await pending.get(p)!).token
}
/** The signed-in user object of a persona ({userId, employeeId, franchiseId, name, role, …}). */
export async function me(p: Persona): Promise<any> {
  await tok(p)
  let c = readCache()[p]
  if (!c?.user) c = await freshLogin(p)
  return c.user
}

/** Persona request with automatic re-login on 401. */
export async function as(p: Persona, method: string, pth: string, body?: unknown): Promise<Res> {
  const t = await tok(p)
  let r = await http(method, pth, { token: t, body })
  if (r.status === 401) {
    const c = readCache()[p]
    let next: string
    if (c && c.token !== t) next = c.token // another run already signed in again
    else {
      if (!pending.has(p)) pending.set(p, freshLogin(p).finally(() => pending.delete(p)))
      next = (await pending.get(p)!).token
    }
    r = await http(method, pth, { token: next, body })
  }
  return r
}
/** Persona multipart request (re-login on 401; the FormData factory is called again for the retry). */
export async function asForm(p: Persona, method: string, pth: string, form: () => FormData): Promise<Res> {
  const t = await tok(p)
  let r = await http(method, pth, { token: t, form: form() })
  if (r.status === 401) {
    if (!pending.has(p)) pending.set(p, freshLogin(p).finally(() => pending.delete(p)))
    r = await http(method, pth, { token: (await pending.get(p)!).token, form: form() })
  }
  return r
}

/* ─────────────────────────── files ─────────────────────────── */
// Minimal valid files (the API checks magic bytes per purpose).
export const PDF = (label: string) => Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% ${TAG} demo document: ${label}\n%%EOF\n`)
// 1×1 PNG
export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201a5f0a8d20000000049454e44ae426082', 'hex')
// 1×1 JPEG
export const JPG = Buffer.from(
  'ffd8ffe000104a46494600010100000100010000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffda0008010100003f00fbd3ffd9',
  'hex',
)
export type UploadMeta = { purpose?: string; entity?: string; ref?: string }
/**
 * Upload a demo file as persona `p` → fileId. `kind` picks the content: pdf (default), png, jpg, csv (text, pass
 * `content`), or raw bytes via `content` + `mime`.
 */
export async function upload(p: Persona, name: string, meta: UploadMeta = {}, opts: { kind?: 'pdf' | 'png' | 'jpg' | 'csv'; content?: string | Buffer; mime?: string } = {}) {
  const kind = opts.kind ?? (name.endsWith('.png') ? 'png' : name.endsWith('.jpg') || name.endsWith('.jpeg') ? 'jpg' : name.endsWith('.csv') ? 'csv' : 'pdf')
  const data = opts.content !== undefined ? (typeof opts.content === 'string' ? Buffer.from(opts.content) : opts.content) : kind === 'png' ? PNG : kind === 'jpg' ? JPG : kind === 'csv' ? Buffer.from('a,b\n1,2\n') : PDF(name)
  const mime = opts.mime ?? (kind === 'png' ? 'image/png' : kind === 'jpg' ? 'image/jpeg' : kind === 'csv' ? 'text/csv' : 'application/pdf')
  const b = expectStatus(
    await asForm(p, 'POST', '/files', () => {
      const form = new FormData()
      form.append('file', new Blob([new Uint8Array(data)], { type: mime }), name)
      for (const [k, v] of Object.entries(meta)) if (v) form.append(k, v)
      return form
    }),
    201,
  )
  check(typeof b.fileId === 'string', 'upload returned no fileId')
  return b.fileId as string
}

/* ─────────────────────────── dates / lists ─────────────────────────── */
/** IST business date `n` days ago (YYYY-MM-DD); negative = future. */
export const daysAgo = (n: number) => new Date(Date.now() + 330 * 60_000 - n * 86_400_000).toISOString().slice(0, 10)
/** IST month `n` months ago (YYYY-MM). */
export const monthsAgo = (n: number) => {
  const now = new Date(Date.now() + 330 * 60_000)
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1)).toISOString().slice(0, 7)
}
export const ACK = { lang: 'English', accepted: true }

/** All items of a paginated list endpoint (limit 200 per page, capped). */
export async function allPages(p: Persona, pth: string, maxPages = 20) {
  const items: any[] = []
  for (let page = 1; page <= maxPages; page++) {
    const sep = pth.includes('?') ? '&' : '?'
    const b = expectStatus(await as(p, 'GET', `${pth}${sep}page=${page}&limit=200`), 200)
    const list = Array.isArray(b) ? b : (b.items ?? [])
    items.push(...list)
    if (Array.isArray(b) || page >= (b.pages ?? 1)) break
  }
  return items
}
/** True when any string value (shallow + one level deep) of `o` contains `needle`. Handy for "is the DEMO record there". */
export function mentions(o: any, needle: string): boolean {
  try {
    return JSON.stringify(o).includes(needle)
  } catch {
    return false
  }
}

/* ─────────────────────────── results / steps ─────────────────────────── */
export type Outcome = 'PASS' | 'FAIL' | 'SKIP' | 'DONE'
export const results: { flow: string; step: string; outcome: Outcome; detail: string }[] = []
/** Throw to skip a step with a reason (not a failure). */
export class Skip extends Error {}
/** Throw when the target state already exists (idempotent re-run) — reported as DONE. */
export class Already extends Error {}

/**
 * A flow: steps run in order; after a failed step the rest of the flow is reported as SKIP (blocked) unless the step
 * is `soft`. Throw `Already` from a step (or from a guard at the top of a flow) to report it as already done.
 */
export function flowRunner(flow: string) {
  let blocked = ''
  const step = async function <T>(name: string, fn: () => Promise<T>, opts: { soft?: boolean } = {}): Promise<T | undefined> {
    if (blocked) {
      results.push({ flow, step: name, outcome: 'SKIP', detail: `blocked: ${blocked}` })
      return undefined
    }
    try {
      const v = await fn()
      results.push({ flow, step: name, outcome: 'PASS', detail: typeof v === 'string' ? v : '' })
      return v
    } catch (e) {
      if (e instanceof Already) {
        results.push({ flow, step: name, outcome: 'DONE', detail: e.message })
        return undefined
      }
      if (e instanceof Skip) {
        results.push({ flow, step: name, outcome: 'SKIP', detail: e.message })
        return undefined
      }
      const msg = (e as Error).message
      results.push({ flow, step: name, outcome: 'FAIL', detail: msg })
      if (!opts.soft) blocked = `"${name}" failed`
      return undefined
    }
  }
  /** Stop the rest of the flow (reported as SKIP with this reason) — e.g. after an "already done" guard. */
  const stop = (why: string) => {
    blocked = why
  }
  return Object.assign(step, { stop })
}

export function printResults() {
  const w = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n))
  console.log('')
  console.log(`${w('Flow', 28)} ${w('Step', 74)} Result  Detail`)
  console.log('-'.repeat(150))
  let lastFlow = ''
  for (const r of results) {
    console.log(`${w(r.flow === lastFlow ? '' : r.flow, 28)} ${w(r.step, 74)} ${w(r.outcome, 7)} ${r.detail.replace(/\s+/g, ' ').slice(0, 400)}`)
    lastFlow = r.flow
  }
  const n = (o: Outcome) => results.filter((r) => r.outcome === o).length
  console.log('-'.repeat(150))
  console.log(`PASS ${n('PASS')}  DONE ${n('DONE')}  FAIL ${n('FAIL')}  SKIP ${n('SKIP')}  (records tagged "${TAG}")`)
  return n('FAIL')
}

/** A section module exports `flows`: name → runner. Names are unique across sections (e.g. "ops.cbr"). */
export type Flows = Record<string, () => Promise<void>>
