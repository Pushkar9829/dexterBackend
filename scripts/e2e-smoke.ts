// End-to-end smoke test against a RUNNING Dexter ERP API (dev, staging, or right after a deploy).
//
//   npx tsx scripts/e2e-smoke.ts --base http://localhost:4310/api/v1
//   npm run e2e -- --base https://staging.example.com/api/v1
//   npm run e2e -- --only cbr,payout          (flows: cbr, cl, eod, complaint, legal, install, payout, rbac, security)
//   npm run e2e -- --list                     (print the flows and exit)
//
// - Signs in as the seeded demo personas (password Dexter@2026, device demo-web-device). The OTP is read from the
//   login response (`otp.devOtp`, needs EXPOSE_DEV_OTP=true). Without it, pass ready-made access tokens:
//   --tokens tokens.json  ({"fr": "...", "crm": "...", ...} — keys as in PERSONAS below).
//   Signing in ends that persona's other sessions (single-session policy).
// - Every record it creates carries the tag "E2E-SMOKE" in its remarks / reason / title / name; nothing is deleted.
//   It DOES move real master data forward (e.g. a site's LOI approved, a site installation approved) — run it on dev /
//   staging; refuses NODE_ENV=production unless --allow-prod.
// - Prints a PASS / FAIL / SKIP table; exit code 1 when any step FAILs.

/* ─────────────────────────── arguments ─────────────────────────── */
const argv = process.argv.slice(2)
const arg = (name: string) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}
const flag = (name: string) => argv.includes(`--${name}`)

const FLOWS = ['cbr', 'cl', 'eod', 'complaint', 'legal', 'install', 'payout', 'rbac', 'security'] as const
type Flow = (typeof FLOWS)[number]
const FLOW_TITLES: Record<Flow, string> = {
  cbr: '1 CBR (Full Funding)',
  cl: '2 Cash Loading (Self Funding)',
  eod: '3 EOD Routine',
  complaint: '4 Complaint',
  legal: '5 Legal',
  install: '6 Site installation',
  payout: '7 Payout',
  rbac: '8 RBAC spot checks',
  security: '9 Security spot checks',
}

if (flag('help') || flag('list')) {
  console.log('Usage: npx tsx scripts/e2e-smoke.ts --base <url>/api/v1 [--only a,b] [--tokens file.json] [--allow-prod] [--verbose]')
  console.log(`Flows: ${FLOWS.map((f) => `${f} (${FLOW_TITLES[f]})`).join(', ')}`)
  process.exit(0)
}
if ((process.env.NODE_ENV ?? '').toLowerCase() === 'production' && !flag('allow-prod')) {
  console.error('Refusing to run with NODE_ENV=production: this smoke test creates (tagged) records and moves workflows forward. Pass --allow-prod if you really mean it.')
  process.exit(2)
}

const BASE = (arg('base') ?? process.env.E2E_BASE ?? 'http://localhost:4310/api/v1').replace(/\/+$/, '')
const VERBOSE = flag('verbose')
const only = arg('only')
const selected: Flow[] = only ? (only.split(',').map((s) => s.trim()).filter(Boolean) as Flow[]) : [...FLOWS]
for (const f of selected)
  if (!FLOWS.includes(f)) {
    console.error(`Unknown flow "${f}". Known: ${FLOWS.join(', ')}`)
    process.exit(2)
  }

const TAG = 'E2E-SMOKE'
const RUN = new Date().toISOString().replace(/\D/g, '').slice(0, 14) // yyyymmddhhmmss
const tagged = (text: string) => `${TAG} ${RUN}: ${text}`
const PASSWORD = process.env.E2E_PASSWORD ?? 'Dexter@2026'
const DEVICE_ID = process.env.E2E_DEVICE_ID ?? 'demo-web-device'

const PERSONAS = {
  sa: 'admin@dexterindia.com', // Super Admin
  admin: 'meera.iyer@dexterindia.in', // Admin
  crm: 'arjun.sethi@dexterindia.in', // Sub-Admin = CRM verifier
  ops: 'ops.lead@dexterindia.in', // Operations Team
  finance: 'priya.nair@dexterindia.in', // Finance Team
  legal: 'kavita.rao@dexterindia.in', // Legal Team
  ph: 'rohit.verma@dexterindia.in', // Project Head
  fr: 'ranjeetpal@gmail.com', // Franchisee FR-UP-00305
  eng: 'ajay.chauhan@dexterindia.in', // Engineer
} as const
type Persona = keyof typeof PERSONAS

/* ─────────────────────────── HTTP ─────────────────────────── */
type Res = { status: number; body: any; text: string; method: string; path: string }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function http(method: string, path: string, opts: { token?: string; body?: unknown; form?: FormData } = {}): Promise<Res> {
  const headers: Record<string, string> = { 'X-Device-Id': DEVICE_ID }
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`
  let payload: string | FormData | undefined
  if (opts.form) payload = opts.form
  else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(opts.body)
  }
  // a dev server under `tsx watch` restarts on file changes — retry connection errors for ~20 s
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(BASE + path, { method, headers, body: payload })
      const text = await r.text()
      let body: any = null
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        body = null
      }
      if (VERBOSE) console.log(`  ${method} ${path} → ${r.status}`)
      return { status: r.status, body, text, method, path }
    } catch (e) {
      if (attempt >= 10) throw new Error(`${method} ${path}: ${(e as Error).message} (${String((e as any).cause?.code ?? '')})`, { cause: e })
      await sleep(2000)
    }
  }
}
const describe = (r: Res) => `${r.method} ${r.path} → ${r.status}${r.body?.error ? ` ${r.body.error.code}: ${r.body.error.message}` : ''}`

/** Assert the status (one of `codes`); returns the body. */
function expectStatus(r: Res, ...codes: number[]) {
  if (!codes.includes(r.status)) throw new Error(`expected ${codes.join('/')} — ${describe(r)}${r.body && !r.body.error ? ` ${JSON.stringify(r.body).slice(0, 300)}` : ''}`)
  return r.body
}
function expectError(r: Res, codes: number[], errCodes?: string[]) {
  expectStatus(r, ...codes)
  if (errCodes && !errCodes.includes(r.body?.error?.code)) throw new Error(`expected error ${errCodes.join('/')} — ${describe(r)}`)
  return r.body?.error
}
function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}
function eq(actual: unknown, expected: unknown, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

/* ─────────────────────────── auth ─────────────────────────── */
const tokenFile = arg('tokens')
const presetTokens: Partial<Record<Persona, string>> = tokenFile ? JSON.parse((await import('node:fs')).readFileSync(tokenFile, 'utf8')) : {}
const tokens = new Map<Persona, Promise<string>>()
const users = new Map<Persona, any>()

async function doLogin(p: Persona): Promise<string> {
  if (presetTokens[p]) {
    const me = expectStatus(await http('GET', '/auth/me', { token: presetTokens[p] }), 200)
    users.set(p, me.user ?? me)
    return presetTokens[p]!
  }
  let r = await http('POST', '/auth/login', { body: { identity: PERSONAS[p], password: PASSWORD, deviceId: DEVICE_ID, deviceName: 'E2E smoke runner' } })
  for (let i = 0; i < 6; i++) {
    const b = expectStatus(r, 200)
    switch (b.step) {
      case 'done':
        users.set(p, b.user)
        return b.accessToken as string
      case 'mfa':
      case 'device_verification': {
        const code = b.otp?.devOtp
        if (!code) throw new Error(`${PERSONAS[p]}: step ${b.step} needs an OTP but the API does not expose it (EXPOSE_DEV_OTP off) — use --tokens`)
        r = await http('POST', b.step === 'mfa' ? '/auth/mfa/verify' : '/auth/device/verify', { body: { challengeId: b.challengeId, code } })
        break
      }
      case 'session_conflict':
        r = await http('POST', '/auth/session/transfer', { body: { challengeId: b.challengeId } })
        break
      case 'password_change':
        throw new Error(`${PERSONAS[p]} must change the password first (step password_change) — not handled by the smoke test`)
      default:
        throw new Error(`${PERSONAS[p]}: unexpected login step ${b.step}`)
    }
  }
  throw new Error(`${PERSONAS[p]}: login did not finish`)
}
function tok(p: Persona) {
  if (!tokens.has(p)) tokens.set(p, doLogin(p))
  return tokens.get(p)!
}
async function as(p: Persona, method: string, path: string, body?: unknown) {
  return http(method, path, { token: await tok(p), body })
}

/* ─────────────────────────── results ─────────────────────────── */
type Outcome = 'PASS' | 'FAIL' | 'SKIP'
const results: { flow: string; step: string; outcome: Outcome; detail: string }[] = []
class Skip extends Error {}

/** A flow: steps run in order; after a failed step the rest of the flow is reported as SKIP (blocked). */
function flowRunner(flow: Flow) {
  let blocked = ''
  return async function step<T>(name: string, fn: () => Promise<T>, opts: { soft?: boolean } = {}): Promise<T | undefined> {
    if (blocked) {
      results.push({ flow: FLOW_TITLES[flow], step: name, outcome: 'SKIP', detail: `blocked: ${blocked}` })
      return undefined
    }
    try {
      const v = await fn()
      results.push({ flow: FLOW_TITLES[flow], step: name, outcome: 'PASS', detail: typeof v === 'string' ? v : '' })
      return v
    } catch (e) {
      if (e instanceof Skip) {
        results.push({ flow: FLOW_TITLES[flow], step: name, outcome: 'SKIP', detail: e.message })
        return undefined
      }
      const msg = (e as Error).message
      results.push({ flow: FLOW_TITLES[flow], step: name, outcome: 'FAIL', detail: msg })
      if (!opts.soft) blocked = `"${name}" failed`
      return undefined
    }
  }
}

/* ─────────────────────────── helpers ─────────────────────────── */
const PDF = Buffer.from(`%PDF-1.4\n% ${TAG} ${RUN} smoke-test document\n%%EOF\n`)
async function uploadPdf(p: Persona, name: string, meta: { purpose?: string; entity?: string; ref?: string } = {}) {
  const form = new FormData()
  form.append('file', new Blob([PDF], { type: 'application/pdf' }), name)
  for (const [k, v] of Object.entries(meta)) if (v) form.append(k, v)
  const b = expectStatus(await http('POST', '/files', { token: await tok(p), form }), 201)
  check(typeof b.fileId === 'string', 'upload returned no fileId')
  return b.fileId as string
}
/** IST business date `n` days ago (YYYY-MM-DD). */
const daysAgo = (n: number) => new Date(Date.now() + 330 * 60_000 - n * 86_400_000).toISOString().slice(0, 10)
const ACK = { lang: 'English', accepted: true }

/** All items of a paginated list endpoint (limit 200 per page, capped). */
async function allPages(p: Persona, path: string, maxPages = 20) {
  const items: any[] = []
  for (let page = 1; page <= maxPages; page++) {
    const sep = path.includes('?') ? '&' : '?'
    const b = expectStatus(await as(p, 'GET', `${path}${sep}page=${page}&limit=200`), 200)
    items.push(...(b.items ?? []))
    if (page >= (b.pages ?? 1)) break
  }
  return items
}
/** First date (from `startDaysAgo` backwards) not in `used`. */
function freeDate(used: Set<string>, startDaysAgo: number) {
  for (let n = startDaysAgo; n < startDaysAgo + 1500; n++) if (!used.has(daysAgo(n))) return daysAgo(n)
  throw new Error('no free date found')
}
async function workflowFor(refId: string) {
  const tasks = expectStatus(await as('admin', 'GET', `/workflow/tasks?refId=${encodeURIComponent(refId)}&limit=50`), 200)
  const emails = expectStatus(await as('admin', 'GET', `/workflow/emails?refId=${encodeURIComponent(refId)}&limit=50`), 200)
  return { tasks: tasks.items as any[], emails: emails.items as any[] }
}

let mySitesCache: any[] | undefined
async function mySites() {
  mySitesCache ??= expectStatus(await as('fr', 'GET', '/my/sites?limit=200'), 200).items as any[]
  return mySitesCache
}
let allSitesCache: any[] | undefined
async function allSites() {
  allSitesCache ??= await allPages('admin', '/sites')
  return allSitesCache
}

/* ─────────────────────────── 1 + 2: CBR / Cash Loading ─────────────────────────── */
async function cashFlow(kind: 'cbr' | 'cl') {
  const step = flowRunner(kind)
  const isCbr = kind === 'cbr'
  const base = isCbr ? '/cbr' : '/cash-loading'
  const my = `/my${base}`
  let atmId = ''
  let date = ''
  let id = ''
  let verifier: Persona = 'crm'

  await step('find a franchisee site of the right funding type', async () => {
    const want = isCbr ? 'FFM' : 'SF'
    const s = (await mySites()).find((x) => x.siteType === want)
    if (!s) throw new Skip(`franchisee ${PERSONAS.fr} has no ${want} site`)
    atmId = s.atmId
    const existing = await allPagesSafe('fr', `${my}/records?atmId=${atmId}`)
    date = freeDate(new Set(existing.map((r) => r.date)), 3)
    return `${atmId} (${s.siteId}) date ${date}`
  })

  if (!isCbr) {
    await step('CBR on a Self Funding site is refused (FUNDING_MISMATCH) — franchise + staff', async () => {
      expectError(await as('fr', 'POST', '/my/cbr/records', { atmId, date, amountPaise: 100_000, remarks: tagged('must be refused') }), [400], ['FUNDING_MISMATCH'])
      expectError(await as('crm', 'POST', '/cbr/records', { atmId, date, amountPaise: 100_000, remarks: tagged('must be refused'), onBehalfOfFranchise: true }), [400], ['FUNDING_MISMATCH'])
    })
  }

  await step('franchisee creates a draft (denominations → amount)', async () => {
    const body: Record<string, unknown> = isCbr
      ? { atmId, date, denominations: [{ denomination: 500, count: 20 }, { denomination: 100, count: 10 }], dailyIndentPaise: 1_000_000, cashWithdrawalPaise: 500_000, remarks: tagged('CBR smoke record') }
      : { atmId, date, denominations: [{ denomination: 500, count: 40 }], openingBalancePaise: 200_000, cashWithdrawalPaise: 300_000, remarks: tagged('Cash Loading smoke record') }
    const b = expectStatus(await as('fr', 'POST', `${my}/records`, body), 201)
    id = b.recordId
    check(new RegExp(`^${isCbr ? 'CBR' : 'CL'}-\\d{4}-\\d{4}$`).test(id), `unexpected record id ${id}`)
    eq(b.status, 'Draft', 'status')
    eq(b.amountPaise, isCbr ? (20 * 500 + 10 * 100) * 100 : 40 * 500 * 100, 'amountPaise (Σ denomination × count × 100)')
    eq(b.channel, 'Franchise App', 'channel')
    return id
  })
  await step('submit without a document → DOCUMENT_REQUIRED', async () => {
    expectError(await as('fr', 'POST', `${my}/records/${id}/submit`, ACK), [400, 409], ['DOCUMENT_REQUIRED'])
  }, { soft: true })
  await step('attach slip (POST /files → documents)', async () => {
    const fileId = await uploadPdf('fr', `${TAG.toLowerCase()}-${kind}-slip.pdf`, { purpose: isCbr ? 'cbr-slip' : 'cash-loading-slip' })
    expectStatus(await as('fr', 'POST', `${my}/records/${id}/documents`, { fileId }), 201)
    return fileId
  })
  await step('submit with acknowledgement → Pending Verification', async () => {
    const b = expectStatus(await as('fr', 'POST', `${my}/records/${id}/submit`, ACK), 200)
    eq(b.status, 'Pending Verification', 'status')
    check(b.trail?.acknowledgement?.version, 'acknowledgement version missing')
  })
  await step('franchisee is blocked from the staff register', async () => {
    expectStatus(await as('fr', 'GET', `${base}/records`), 403)
  }, { soft: true })

  // CBR: Sub-Admin (CRM) verifies, as in the spec. Cash Loading: Super Admin verifies, so the "verifier cannot approve"
  // check below hits the real maker-checker rule (a Sub-Admin approve is refused by the ops matrix before that).
  verifier = isCbr ? 'crm' : 'sa'
  await step(`${verifier === 'crm' ? 'CRM (Sub-Admin)' : 'Super Admin'} verifies → Pending Approval`, async () => {
    const b = expectStatus(await as(verifier, 'POST', `${base}/records/${id}/verify`, { remark: tagged('verified') }), 200)
    eq(b.status, 'Pending Approval', 'status')
  })
  await step('the verifier cannot approve (maker-checker)', async () => {
    const e = expectError(await as(verifier, 'POST', `${base}/records/${id}/approve`, { remark: tagged('self approve must fail') }), [403, 409], verifier === 'sa' ? ['MAKER_CHECKER'] : undefined)
    return e?.code ?? ''
  })
  if (isCbr)
    await step('Admin approves → Approved + locked v1', async () => {
      const b = expectStatus(await as('admin', 'POST', `${base}/records/${id}/approve`, { remark: tagged('approved') }), 200)
      eq(b.status, 'Approved', 'status')
      eq(b.locked, true, 'locked')
      eq(b.version, 1, 'version')
    })
  else
    await step('CRM (no Approve right) is refused; Admin approves → Approved + locked v1', async () => {
      expectStatus(await as('crm', 'POST', `${base}/records/${id}/approve`, { remark: tagged('no right') }), 403)
      const b = expectStatus(await as('admin', 'POST', `${base}/records/${id}/approve`, { remark: tagged('approved') }), 200)
      eq(b.status, 'Approved', 'status')
      eq(b.locked, true, 'locked')
      eq(b.version, 1, 'version')
    })
  await step('edit of the locked record is refused (franchise + staff)', async () => {
    expectStatus(await as('fr', 'PATCH', `${my}/records/${id}`, { remarks: tagged('edit after lock') }), 409, 403)
    expectStatus(await as('crm', 'PATCH', `${base}/records/${id}`, { remarks: tagged('edit after lock') }), 409, 403)
  })
  await step('GET record shows Approved / locked', async () => {
    const b = expectStatus(await as('admin', 'GET', `${base}/records/${id}`), 200)
    eq(b.status, 'Approved', 'status')
    eq(b.locked, true, 'locked')
  })
  await step('workflow task(s) + email(s) were created', async () => {
    const w = await workflowFor(id)
    check(w.tasks.length >= 1, `no workflow task with refId ${id}`)
    check(w.emails.length >= 1, `no email log with refId ${id}`)
    return `${w.tasks.length} task(s), ${w.emails.length} email(s)`
  })
}
async function allPagesSafe(p: Persona, path: string) {
  try {
    return await allPages(p, path, 5)
  } catch {
    return []
  }
}

/* ─────────────────────────── 3: EOD ─────────────────────────── */
async function eodFlow() {
  const step = flowRunner('eod')
  let site: any
  let viaFranchise = false
  let eodDate = ''
  let id = ''
  let token = ''

  await step('find a CRM machine on a Full / Self Funding site', async () => {
    const own = (await mySites()).find((x) => x.machineType === 'CRM' && ['FFM', 'SF'].includes(x.siteType))
    if (own) {
      site = own
      viaFranchise = true
    } else {
      const dir = expectStatus(await as('ops', 'GET', '/sites/directory'), 200).items as any[]
      site = dir.find((x) => x.machineType === 'CRM' && x.siteType === 'FFM') ?? dir.find((x) => x.machineType === 'CRM' && x.siteType === 'SF')
    }
    check(site, 'no CRM FFM/SF site in the Site Master')
    const used = expectStatus(await as('ops', 'GET', `/eod/records?atmId=${site.atmId}&type=Routine&limit=200`), 200).items as any[]
    eodDate = freeDate(new Set(used.map((r) => r.eodDate)), 1)
    return `${site.atmId} (${site.siteId}, ${site.frId}, ${site.siteType}) ${eodDate} — ${viaFranchise ? 'franchise app' : 'CRM exceptional web entry (franchisee persona has no CRM site)'}`
  })
  await step('create + submit the Routine EOD request (slip ≥ ₹40,000 → Pending Verification)', async () => {
    const maker: Persona = viaFranchise ? 'fr' : 'crm'
    const slipFileId = await uploadPdf(maker, `${TAG.toLowerCase()}-eod-slip.pdf`, { purpose: 'eod counter slip' })
    const body: Record<string, unknown> = {
      type: 'Routine', atmId: site.atmId, eodDate, category: 'Routine Clearance', slipFileId, slipNo: `${TAG}-${RUN}`, slipDate: eodDate,
      slipAmountPaise: 4_500_000, declaredCashPaise: 4_500_000, ack: ACK,
    }
    if (site.siteType !== 'FFM') delete body.category
    const r = viaFranchise ? await as('fr', 'POST', '/my/eod/records', body) : await as('crm', 'POST', '/eod/records', { ...body, exceptionalReason: tagged('CRM exceptional entry for the smoke test') })
    const b = expectStatus(r, 201)
    id = b.eodId
    check(/^EOD-RT-\d+$/.test(id), `unexpected EOD id ${id}`)
    eq(b.stage, 'Pending Verification', 'stage')
    return id
  })
  await step('duplicate EOD for the same ATM + date + type is refused', async () => {
    const maker: Persona = viaFranchise ? 'fr' : 'crm'
    const slipFileId = await uploadPdf(maker, `${TAG.toLowerCase()}-eod-slip2.pdf`, { purpose: 'eod counter slip' })
    const body = { type: 'Routine', atmId: site.atmId, eodDate, ...(site.siteType === 'FFM' ? { category: 'Routine Clearance' } : {}), slipFileId, slipNo: `${TAG}-${RUN}-2`, slipDate: eodDate, slipAmountPaise: 4_500_000, declaredCashPaise: 4_500_000, ack: ACK }
    const r = viaFranchise ? await as('fr', 'POST', '/my/eod/records', body) : await as('crm', 'POST', '/eod/records', { ...body, exceptionalReason: tagged('duplicate must fail') })
    expectStatus(r, 400, 409)
  }, { soft: true })
  if (!viaFranchise)
    await step('the creator cannot verify (maker-checker)', async () => {
      expectError(await as('crm', 'POST', `/eod/records/${id}/verify`, { remark: tagged('self verify') }), [403, 409])
    }, { soft: true })
  await step('Operations verifies → Docket Generated (docket no + OTC link)', async () => {
    const b = expectStatus(await as('ops', 'POST', `/eod/records/${id}/verify`, { remark: tagged('slip legible') }), 200)
    eq(b.stage, 'Docket Generated', 'stage')
    check(/^DKT\/\d{8}\/\d+$/.test(b.docket?.no ?? ''), `docket no ${b.docket?.no}`)
    token = b.otcLinkToken ?? ''
    return b.docket.no
  })
  await step('docket is generated once (second verify refused)', async () => {
    expectStatus(await as('ops', 'POST', `/eod/records/${id}/verify`, { remark: tagged('again') }), 409, 400)
  }, { soft: true })
  await step('EOD_DOCKET email logged', async () => {
    const w = await workflowFor(id)
    check(w.emails.some((e) => e.templateCode === 'EOD_DOCKET'), `no EOD_DOCKET email for ${id} (templates: ${w.emails.map((e) => e.templateCode).join(', ')})`)
  }, { soft: true })
  await step('OTC view before generation: generated=false', async () => {
    const b = expectStatus(await as('ops', 'GET', `/eod/records/${id}/otc`), 200)
    eq(b.generated, false, 'generated')
  }, { soft: true })
  await step('OTC generated once via the link (franchise)', async () => {
    if (!viaFranchise) throw new Skip(`site belongs to ${site.frId}; the OTC link is franchise-only and no seeded franchisee persona owns a CRM site`)
    check(token, 'verify returned no otcLinkToken')
    const b = expectStatus(await as('fr', 'POST', `/my/eod/otc/${token}`, { name: 'E2E Smoke', designation: TAG, mobile: '9000000000', purpose: tagged('vault opening') }), 201)
    check(/^OTC-\d{6}$/.test(b.otc?.code ?? ''), `otc code ${b.otc?.code}`)
    return b.otc.code
  })
  await step('second OTC generation refused (OTC_ALREADY_GENERATED)', async () => {
    if (!viaFranchise) throw new Skip('no OTC generated (see above)')
    expectError(await as('fr', 'POST', `/my/eod/otc/${token}`, { name: 'E2E Smoke', designation: TAG, mobile: '9000000000', purpose: tagged('again') }), [409], ['OTC_ALREADY_GENERATED'])
    const v = expectStatus(await as('ops', 'GET', `/eod/records/${id}/otc`), 200)
    eq(v.viewOnly, true, 'viewOnly')
  })
  await step('a staff user cannot use the franchise OTC link', async () => {
    if (!token) throw new Skip('no OTC link token')
    expectStatus(await as('ops', 'POST', `/my/eod/otc/${token}`, { name: 'E2E Smoke', designation: TAG, mobile: '9000000000', purpose: tagged('staff must fail') }), 403, 404)
  }, { soft: true })
}

/* ─────────────────────────── 4: Complaint ─────────────────────────── */
async function complaintFlow() {
  const step = flowRunner('complaint')
  let id = ''
  let engId = ''
  await step('franchisee raises a complaint on an own site', async () => {
    const site = (await mySites())[0]
    check(site, 'franchisee has no site')
    const meta = expectStatus(await as('fr', 'GET', '/complaints/meta'), 200)
    let category = 'Network'
    let subcategory = 'Router fault'
    const cats = meta.categories
    if (Array.isArray(cats) && cats.length && !cats.some((c: any) => (c.name ?? c.category ?? c) === category)) {
      const c0 = cats[0]
      category = c0.name ?? c0.category ?? c0
      subcategory = (c0.subcategories ?? c0.subs ?? [])[0]
    }
    const b = expectStatus(await as('fr', 'POST', '/complaints', { atmOrSite: site.atmId, category, subcategory, priority: 'Low', title: tagged('ATM offline (smoke test)'), details: tagged('raised by the E2E smoke test') }), 201)
    id = b.complaintId
    check(id, 'no complaintId')
    eq(b.status, 'Open', 'status')
    return `${id} on ${site.atmId}`
  })
  await step('franchisee cannot assign', async () => {
    expectStatus(await as('fr', 'POST', `/complaints/${id}/assign`, { employeeId: 'EMP-014' }), 403)
  }, { soft: true })
  await step('CRM (Sub-Admin) assigns to the engineer', async () => {
    await tok('eng')
    engId = users.get('eng')?.employeeId
    check(engId, 'engineer user has no employeeId')
    const b = expectStatus(await as('crm', 'POST', `/complaints/${id}/assign`, { employeeId: engId, note: tagged('assigned') }), 200)
    eq(b.ownerId ?? b.owner ?? engId, engId, 'owner')
    return `${engId} (${b.ownerName ?? ''})`
  })
  await step('close before resolve is refused', async () => {
    expectStatus(await as('admin', 'POST', `/complaints/${id}/close`, { hdValidation: true, frSignOff: true, note: tagged('too early') }), 409)
  }, { soft: true })
  await step('engineer posts an update', async () => {
    const b = expectStatus(await as('eng', 'POST', `/complaints/${id}/updates`, { kind: 'Engineer', text: tagged('router replaced, testing'), subStatus: 'In progress' }), 200)
    check(b.complaintId === id || b.updates || b.history, 'unexpected update response')
  })
  await step('engineer resolves', async () => {
    const b = expectStatus(await as('eng', 'POST', `/complaints/${id}/resolve`, { outcome: 'Resolved', note: tagged('router replaced'), downtimeH: 1 }), 200)
    eq(b.status, 'Resolved', 'status')
  })
  await step('close without HD validation refused (VALIDATION_REQUIRED)', async () => {
    expectError(await as('admin', 'POST', `/complaints/${id}/close`, { hdValidation: false, note: tagged('no validation') }), [400, 409], ['VALIDATION_REQUIRED'])
  }, { soft: true })
  await step('Admin closes with HD validation + franchise sign-off', async () => {
    const b = expectStatus(await as('admin', 'POST', `/complaints/${id}/close`, { hdValidation: true, frSignOff: true, note: tagged('closed') }), 200)
    eq(b.status, 'Closed', 'status')
  })
}

/* ─────────────────────────── 5: Legal ─────────────────────────── */
async function legalFlow() {
  const step = flowRunner('legal')
  let siteA: any
  let siteB: any
  let docA = ''
  let docB = ''
  let fileA = ''
  await step('find two sites without an LOI document', async () => {
    const used = new Set((await allPages('legal', '/legal/docs?kind=LOI')).map((d) => d.siteId))
    const free = (await allSites()).filter((s) => !used.has(s.siteId)).sort((a, b) => (a.siteId < b.siteId ? 1 : -1))
    check(free.length >= 2, 'fewer than two sites without an LOI')
    ;[siteA, siteB] = free
    return `${siteA.siteId}, ${siteB.siteId}`
  })
  await step('Legal Team uploads the LOI PDF (POST /files + /legal/docs/upload) → Under Review', async () => {
    fileA = await uploadPdf('legal', `${TAG.toLowerCase()}-loi-${siteA.siteId}.pdf`, { purpose: 'legal', entity: 'LegalDocument' })
    const b = expectStatus(await as('legal', 'POST', '/legal/docs/upload', { siteId: siteA.siteId, kind: 'LOI', fileId: fileA, fileName: `${TAG.toLowerCase()}-loi.pdf`, fileSizeKb: 1, remarks: tagged('LOI upload') }), 201)
    docA = b.docId
    eq(b.status, 'Under Review', 'status')
    return docA
  })
  await step('the uploader cannot review (MAKER_CHECKER)', async () => {
    expectError(await as('legal', 'POST', `/legal/docs/${docA}/review`, { decision: 'Approved', reason: tagged('self review') }), [403], ['MAKER_CHECKER'])
  })
  await step('Admin approves → Approved + locked', async () => {
    const b = expectStatus(await as('admin', 'POST', `/legal/docs/${docA}/review`, { decision: 'Approved', reason: tagged('LOI approved') }), 200)
    eq(b.status, 'Approved', 'status')
    eq(b.locked, true, 'locked')
  })
  await step('upload on the locked LOI refused (LOCKED)', async () => {
    expectError(await as('legal', 'POST', '/legal/docs/upload', { siteId: siteA.siteId, kind: 'LOI', fileName: `${TAG.toLowerCase()}-loi-again.pdf`, fileSizeKb: 1, remarks: tagged('must fail') }), [409], ['LOCKED'])
  })
  await step('Site Master legal tracker: LOI final Complete', async () => {
    const b = expectStatus(await as('admin', 'GET', `/sites/${siteA.siteId}`), 200)
    eq(b.site?.legal?.LOI?.final, 'Complete', 'site.legal.LOI.final')
  }, { soft: true })
  await step('reject path: LOI on a second site → reject needs a reason', async () => {
    const f = await uploadPdf('legal', `${TAG.toLowerCase()}-loi-${siteB.siteId}.pdf`, { purpose: 'legal', entity: 'LegalDocument' })
    const b = expectStatus(await as('legal', 'POST', '/legal/docs/upload', { siteId: siteB.siteId, kind: 'LOI', fileId: f, fileName: `${TAG.toLowerCase()}-loi.pdf`, fileSizeKb: 1, remarks: tagged('LOI upload (reject path)') }), 201)
    docB = b.docId
    expectError(await as('admin', 'POST', `/legal/docs/${docB}/review`, { decision: 'Rejected' }), [400], ['REASON_REQUIRED'])
    return docB
  })
  await step('Admin rejects → Resubmission Required + re-upload task', async () => {
    const b = expectStatus(await as('admin', 'POST', `/legal/docs/${docB}/review`, { decision: 'Rejected', reason: tagged('stamp missing') }), 200)
    eq(b.status, 'Resubmission Required', 'status')
    eq(b.locked ?? false, false, 'locked')
    const w = await workflowFor(docB)
    check(w.tasks.some((t) => /re-upload/i.test(t.title ?? '')), `no re-upload task for ${docB} (tasks: ${w.tasks.map((t) => t.title).join(' | ')})`)
  })
  legalFileForSecurity = fileA
}
let legalFileForSecurity = ''

/* ─────────────────────────── 6: Site installation ─────────────────────────── */
async function installFlow() {
  const step = flowRunner('install')
  let site: any
  let id = ''
  await step('find a site without an installation record', async () => {
    const inst = new Set((await allPages('ph', '/installations')).map((r) => r.siteId))
    site = (await allSites()).filter((s) => !inst.has(s.siteId) && s.installation !== 'Completed').sort((a, b) => (a.siteId < b.siteId ? 1 : -1))[0]
    check(site, 'every site already has an installation record')
    return `${site.siteId} / ${site.atmId}`
  })
  await step('Project Head starts the installation (201, no duplicate)', async () => {
    const b = expectStatus(await as('ph', 'POST', '/installations', { site: site.atmId, executive: 'E2E Smoke Executive', crmExecutive: 'E2E Smoke CRM', targetDate: daysAgo(-60) }), 201)
    id = b.record?.installId
    check(id, 'no installId')
    const again = expectStatus(await as('ph', 'POST', '/installations', { site: site.siteId, executive: 'E2E Smoke Executive', crmExecutive: 'E2E Smoke CRM', targetDate: daysAgo(-60) }), 200)
    eq(again.existed, true, 'existed')
    return id
  })
  await step('incomplete record cannot be submitted (VALIDATION_FAILED)', async () => {
    expectError(await as('ph', 'POST', `/installations/${id}/submit`), [400], ['VALIDATION_FAILED'])
  }, { soft: true })
  await step('fill checklists, documentation, activation + photos', async () => {
    const cl = expectStatus(await as('ph', 'GET', '/installations/checklists'), 200)
    for (const it of cl.readiness ?? []) {
      if (it.active === false) continue
      expectStatus(await as('ph', 'PATCH', `/installations/${id}/entries/readiness/${it.key}`, { status: it.statuses?.includes('Complete') ? 'Complete' : it.statuses?.[0] }), 200)
      if (it.photos !== 'None') expectStatus(await as('ph', 'POST', `/installations/${id}/photos`, { stage: 'readiness', itemKey: it.key, name: `${TAG.toLowerCase()}-${it.key}.jpg` }), 201)
    }
    for (const it of (cl.equipment ?? []).filter((x: any) => x.mandatory && x.active !== false)) {
      expectStatus(await as('ph', 'PATCH', `/installations/${id}/entries/equipment/${it.key}`, { status: it.statuses[0] }), 200)
      if (it.photos !== 'None') expectStatus(await as('ph', 'POST', `/installations/${id}/photos`, { stage: 'equipment', itemKey: it.key, name: `${TAG.toLowerCase()}-${it.key}.jpg` }), 201)
    }
    const view0 = expectStatus(await as('ph', 'GET', `/installations/${id}`), 200)
    const docKeys: string[] = (view0.stages?.documentation ?? view0.record?.documentation ?? view0.documentation ?? []).map?.((d: any) => d.key).filter(Boolean) ?? []
    for (const d of docKeys.length ? docKeys : ['loi', 'affidavit', 'agreement', 'apnaApp', 'wla', 'payout', 'gst']) expectStatus(await as('ph', 'PATCH', `/installations/${id}/entries/documentation/${d}`, { status: 'Complete' }), 200)
    expectStatus(await as('ph', 'PATCH', `/installations/${id}/activation`, { techLive: 'Live', techLiveDate: daysAgo(2), cashLive: 'Live', cashLiveDate: daysAgo(1), remarks: tagged('activation') }), 200)
    expectStatus(await as('ph', 'POST', `/installations/${id}/photos`, { stage: 'activation', itemKey: 'proof', name: `${TAG.toLowerCase()}-first-txn.jpg` }), 201)
    const view = expectStatus(await as('ph', 'GET', `/installations/${id}`), 200)
    check(Array.isArray(view.validation) && view.validation.length === 0, `validation issues: ${JSON.stringify(view.validation)}`)
    return `completion ${view.completion?.pct}%`
  })
  await step('submit → Pending Admin Approval', async () => {
    const b = expectStatus(await as('ph', 'POST', `/installations/${id}/submit`), 200)
    eq(b.status, 'Pending Admin Approval', 'status')
  })
  await step('Project Head cannot decide; Admin approves → Approved, locked, version 1', async () => {
    expectStatus(await as('ph', 'POST', `/installations/${id}/decision`, { decision: 'Approved', remarks: tagged('self approve') }), 403)
    const b = expectStatus(await as('admin', 'POST', `/installations/${id}/decision`, { decision: 'Approved', remarks: tagged('installation approved') }), 200)
    eq(b.status, 'Approved', 'status')
    eq(b.locked, true, 'locked')
    eq(b.versions?.length, 1, 'versions.length')
  })
  await step('locked: entry edit refused', async () => {
    expectStatus(await as('ph', 'PATCH', `/installations/${id}/activation`, { remarks: tagged('edit after lock') }), 409, 403)
  }, { soft: true })
  await step('Site Master synced (GET /sites/:id: installation Completed, operational, siteSetup Completed)', async () => {
    const b = expectStatus(await as('admin', 'GET', `/sites/${site.siteId}`), 200)
    eq(b.site?.installation, 'Completed', 'site.installation')
    eq(b.site?.operational, true, 'site.operational')
    eq(b.site?.steps?.siteSetup?.status, 'Completed', 'site.steps.siteSetup.status')
  })
}

/* ─────────────────────────── 7: Payout ─────────────────────────── */
async function payoutFlow() {
  const step = flowRunner('payout')
  let code = ''
  let site: any
  let month = ''
  let batchId = ''
  let line: any
  let adjId = ''
  const planPayload = () => ({
    name: `${TAG} Plan ${RUN}`, vertical: 'Franchise Model', siteCategory: 'WLA ATM', planType: 'Upfront Fee Model', modelType: 'ATM', applicableFor: 'Both', eligibility: tagged('smoke-test plan'),
    investment: { initial: 21_000_000, refundableDeposit: 6_000_000, upfrontFee: 15_000_000, gstRate: 18 }, planCategory: 'Slab Wise Per TXN',
    txnSlabs: [{ from: 1, to: 1000, fr: { cash: 300, nonCash: 50 }, mf: { cash: 100, nonCash: 10 }, tl: { cash: 20, nonCash: 5 } }, { from: 1001, to: null, fr: { cash: 600, nonCash: 50 }, mf: { cash: 150, nonCash: 10 }, tl: { cash: 30, nonCash: 5 } }],
    depositSlabs: [{ from: 1, to: null, fr: 1300, mf: 100, tl: 50 }], incentives: [], rentalMg: [], guaranteeType: 'None', noFixedMonthlyGuarantee: true, fixedFee: 0, tdsPct: 2,
    effectiveFrom: '2099-01-01', effectiveTo: null,
  })

  await step('Finance creates a plan draft', async () => {
    const b = expectStatus(await as('finance', 'POST', '/payout/plans', planPayload()), 201)
    code = b.code
    check(/^PLN\d+$/.test(code), `plan code ${code}`)
    eq(b.status, 'Draft', 'status')
    return `${code} (effective 2099-01-01, so it never resolves for real months)`
  })
  await step('Finance submits the plan', async () => {
    const b = expectStatus(await as('finance', 'POST', `/payout/plans/${code}/v/1/submit`), 200)
    check(['Pending Approval', 'Submitted', 'Pending'].includes(b.status), `status ${b.status}`)
    return b.status
  })
  await step('the maker cannot approve the plan (MAKER_CHECKER)', async () => {
    expectError(await as('finance', 'POST', `/payout/plans/${code}/v/1/approve`, { note: tagged('self approve') }), [403, 409], ['MAKER_CHECKER'])
  })
  await step('Admin approves the plan → Active', async () => {
    const b = expectStatus(await as('admin', 'POST', `/payout/plans/${code}/v/1/approve`, { note: tagged('plan approved') }), 200)
    eq(b.status, 'Active', 'status')
  })

  await step('pick a payable franchisee site and a month without any batch', async () => {
    const batches = await allPages('finance', '/payout/batches')
    const usedMonths = new Set(batches.map((b) => b.month))
    const candidates = (await mySites()).map((s) => s.atmId)
    const now = new Date(Date.now() + 330 * 60_000)
    for (let back = 1; back <= 36 && !month; back++) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))
      const m = d.toISOString().slice(0, 7)
      if (usedMonths.has(m)) continue
      for (const atmId of candidates) {
        const r = await as('finance', 'GET', `/payout/plans/resolve?atmId=${atmId}&month=${m}`)
        if (r.status === 200 && (r.body?.plan || r.body?.code || r.body?.planCode)) {
          month = m
          site = { atmId }
          break
        }
      }
    }
    check(month, 'no month without a batch where a franchisee site resolves to a plan')
    return `${site.atmId} ${month}`
  })
  await step('Finance creates a Manual batch + manual line', async () => {
    const b = expectStatus(await as('finance', 'POST', '/payout/batches', { name: `${TAG}-${RUN}`, month, type: 'Manual Payout' }), 201)
    batchId = b.batchId
    check(batchId, 'no batchId')
    const l = expectStatus(await as('finance', 'PUT', `/payout/batches/${batchId}/lines`, { atmId: site.atmId, txn: { cash: 1500, nonCash: 200 }, taxPct: 2, remarks: tagged('manual line') }), 200)
    line = l.line ?? l
    if (!line?.lineId) {
      const lines = expectStatus(await as('finance', 'GET', `/payout/batches/${batchId}/lines`), 200)
      line = (lines.items ?? lines)[0]
    }
    check(line?.lineId, 'no lineId')
    check(line.net > 0, `line net ${line.net} not > 0`)
    return `${batchId} line ${line.lineId} net ${line.net}`
  })
  await step('Finance submits the batch → Pending Approval', async () => {
    const b = expectStatus(await as('finance', 'POST', `/payout/batches/${batchId}/submit`), 200)
    eq(b.status, 'Pending Approval', 'status')
  })
  await step('the maker cannot approve the batch (MAKER_CHECKER)', async () => {
    expectError(await as('finance', 'POST', `/payout/batches/${batchId}/approve`, { note: tagged('self approve') }), [403, 409], ['MAKER_CHECKER'])
  })
  await step('Admin approves the batch → Approved', async () => {
    const b = expectStatus(await as('admin', 'POST', `/payout/batches/${batchId}/approve`, { note: tagged('batch approved') }), 200)
    eq(b.status, 'Approved', 'status')
  })
  await step('Finance requests an adjustment (Pending)', async () => {
    const b = expectStatus(await as('finance', 'POST', `/payout/batches/${batchId}/lines/${line.lineId}/adjustments`, { after: line.net - 1000, reason: tagged('recovery missed'), kind: 'Adjustment' }), 201)
    adjId = b.adjustment?.adjId
    check(adjId, 'no adjId')
    eq(b.adjustment.status, 'Pending', 'adjustment status')
  })
  await step('the adjustment requester cannot approve it (MAKER_CHECKER)', async () => {
    expectError(await as('finance', 'POST', `/payout/batches/${batchId}/lines/${line.lineId}/adjustments/${adjId}/decision`, { decision: 'Approved', remark: tagged('self') }), [403, 409], ['MAKER_CHECKER'])
  })
  await step('Admin approves the adjustment', async () => {
    const b = expectStatus(await as('admin', 'POST', `/payout/batches/${batchId}/lines/${line.lineId}/adjustments/${adjId}/decision`, { decision: 'Approved', remark: tagged('adjustment ok') }), 200)
    check(b.adjTotal === -1000 || b.line?.adjTotal === -1000 || b.adjustment?.status === 'Approved', `unexpected decision response ${JSON.stringify(b).slice(0, 200)}`)
  })
  await step('the batch maker / adjuster cannot release (MAKER_CHECKER)', async () => {
    expectError(await as('finance', 'POST', `/payout/batches/${batchId}/release`, { paymentMode: 'NEFT', debitAccount: 'E2E-SMOKE debit account', valueDate: daysAgo(0) }), [403], ['MAKER_CHECKER'])
  })
  await step('Super Admin (not maker / adjuster) releases → 1 line to the bank', async () => {
    const b = expectStatus(await as('sa', 'POST', `/payout/batches/${batchId}/release`, { paymentMode: 'NEFT', debitAccount: 'E2E-SMOKE debit account', valueDate: daysAgo(0) }), 200)
    eq(b.count, 1, 'released count')
    eq(b.totalPaise, line.net - 1000, 'released total (net + adjustment)')
    return b.releaseId
  })
  await step('bank status: Credited with UTR → line Credited, batch Completed', async () => {
    const utr = `E2E${RUN.slice(2)}`.slice(0, 22)
    expectError(await as('sa', 'POST', `/payout/batches/${batchId}/bank-status`, { results: [{ ref: line.lineId, status: 'Credited' }] }), [400], ['INVALID_UTR'])
    expectStatus(await as('sa', 'POST', `/payout/batches/${batchId}/bank-status`, { results: [{ ref: line.lineId, status: 'Credited', utr }] }), 200)
    const lines = expectStatus(await as('finance', 'GET', `/payout/batches/${batchId}/lines`), 200)
    const l = (lines.items ?? lines).find((x: any) => x.lineId === line.lineId)
    // "Credited" is stored as pay Released + utrStatus Reconciled + UTR (payout/monthly/service.ts applyBankStatus)
    eq(l?.utrStatus, 'Reconciled', 'line.utrStatus')
    eq(l?.utr, utr, 'line.utr')
    check(l?.paidDate, 'line.paidDate missing')
    const batch = expectStatus(await as('finance', 'GET', `/payout/batches/${batchId}`), 200)
    eq(batch.status ?? batch.batch?.status, 'Completed', 'batch status')
    return utr
  })
  await step('cleanup: deactivate the smoke-test plan', async () => {
    expectStatus(await as('admin', 'POST', `/payout/plans/${code}/v/1/deactivate`, { reason: tagged('smoke-test plan retired') }), 200)
  }, { soft: true })
}

/* ─────────────────────────── 8: RBAC ─────────────────────────── */
async function rbacFlow() {
  const step = flowRunner('rbac')
  const soft = { soft: true }
  await step('Engineer POST /legal/docs/upload → 403', async () => {
    const s = (await mySites())[0]
    expectStatus(await as('eng', 'POST', '/legal/docs/upload', { siteId: s.siteId, kind: 'LOI', fileName: `${TAG.toLowerCase()}.pdf`, fileSizeKb: 1, remarks: tagged('must be refused') }), 403)
  }, soft)
  await step('Operations GET /sites → 403', async () => {
    expectStatus(await as('ops', 'GET', '/sites'), 403)
  }, soft)
  await step('Operations GET /sites/directory → 200', async () => {
    const b = expectStatus(await as('ops', 'GET', '/sites/directory'), 200)
    check(Array.isArray(b.items) && b.items.length > 0, 'directory is empty')
    check(!('account' in b.items[0]) && !('legal' in b.items[0]), 'directory leaks account / legal data')
    return `${b.items.length} sites`
  }, soft)
  await step("Franchisee GET another franchise's complaint → 404", async () => {
    await tok('fr')
    const frId = users.get('fr')?.franchiseId
    const list = expectStatus(await as('admin', 'GET', '/complaints?limit=100'), 200).items as any[]
    const other = list.find((c) => c.frId && c.frId !== frId)
    check(other, 'no complaint of another franchise found')
    expectStatus(await as('fr', 'GET', `/complaints/${other.complaintId}`), 404)
    return `${other.complaintId} (${other.frId})`
  }, soft)
  await step('Franchisee GET /finance/clf → 403', async () => {
    expectStatus(await as('fr', 'GET', '/finance/clf'), 403)
  }, soft)
}

/* ─────────────────────────── 9: Security ─────────────────────────── */
async function securityFlow() {
  const step = flowRunner('security')
  const soft = { soft: true }
  await step('Legal file: Operations Team download → 403/404 (Legal uploader → 200)', async () => {
    const fileId = legalFileForSecurity || (await uploadPdf('legal', `${TAG.toLowerCase()}-legal-access.pdf`, { purpose: 'legal', entity: 'LegalDocument' }))
    const r = await as('ops', 'GET', `/files/${fileId}/download`)
    expectStatus(r, 403, 404)
    expectStatus(await as('ops', 'GET', `/files/${fileId}`), 403, 404)
    expectStatus(await as('legal', 'GET', `/files/${fileId}/download`), 200)
    return `${fileId}: ops ${r.status}${r.body?.error ? ` ${r.body.error.code}` : ''}`
  }, soft)
  await step('forgot-password: unknown identity answers exactly like a known one', async () => {
    const known = await http('POST', '/auth/password/forgot', { body: { identity: PERSONAS.eng } })
    const unknown = await http('POST', '/auth/password/forgot', { body: { identity: `e2e-smoke-nobody-${RUN}@example.invalid` } })
    eq(unknown.status, known.status, 'status')
    expectStatus(known, 200, 202)
    // `devOtp` is the development OTP echo (EXPOSE_DEV_OTP=true, refused by env.ts in production) — ignore it here
    const strip = (b: any) => {
      const { devOtp: _d, ...rest } = b ?? {}
      return rest
    }
    const shape = (b: any) => JSON.stringify(Object.keys(strip(b)).sort())
    eq(shape(unknown.body), shape(known.body), 'response keys')
    eq(JSON.stringify(strip(unknown.body)), JSON.stringify(strip(known.body)), 'response body')
    return `${known.status} ${JSON.stringify(strip(known.body))}${known.body?.devOtp ? ' (known identity also carries the dev-only devOtp echo)' : ''}`
  }, soft)
}

/* ─────────────────────────── main ─────────────────────────── */
console.log(`Dexter ERP E2E smoke — ${BASE} — run ${TAG} ${RUN} — flows: ${selected.join(', ')}`)
const health = await http('GET', '/health').catch((e: Error) => ({ status: 0, body: null, text: e.message }) as unknown as Res)
if (health.status !== 200) {
  console.error(`API not healthy: ${health.status} ${health.text?.slice(0, 200)}`)
  process.exit(1)
}

const RUNNERS: Record<Flow, () => Promise<void>> = {
  cbr: () => cashFlow('cbr'),
  cl: () => cashFlow('cl'),
  eod: eodFlow,
  complaint: complaintFlow,
  legal: legalFlow,
  install: installFlow,
  payout: payoutFlow,
  rbac: rbacFlow,
  security: securityFlow,
}
for (const f of selected) {
  try {
    await RUNNERS[f]()
  } catch (e) {
    results.push({ flow: FLOW_TITLES[f], step: '(flow crashed)', outcome: 'FAIL', detail: (e as Error).stack ?? String(e) })
  }
}

// login failures surface inside the steps; report personas that could not sign in
const w = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n))
console.log('')
console.log(`${w('Flow', 30)} ${w('Step', 78)} Result  Detail`)
console.log('-'.repeat(150))
let lastFlow = ''
for (const r of results) {
  console.log(`${w(r.flow === lastFlow ? '' : r.flow, 30)} ${w(r.step, 78)} ${w(r.outcome, 7)} ${r.detail.replace(/\s+/g, ' ').slice(0, 400)}`)
  lastFlow = r.flow
}
const n = (o: Outcome) => results.filter((r) => r.outcome === o).length
console.log('-'.repeat(150))
console.log(`PASS ${n('PASS')}  FAIL ${n('FAIL')}  SKIP ${n('SKIP')}  (records tagged "${TAG} ${RUN}")`)
process.exit(n('FAIL') ? 1 : 0)
