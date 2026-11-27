// Demo data — Operations A: CBR (Full Funding) and Cash Loading (Self Funding) masters in every lifecycle state
// (draft → pending verification → pending approval → approved / locked, returned → corrected → resubmitted, rejected,
// controlled correction after lock), daily denomination-wise CBR (franchise upload with slip + staff correction after
// lock) and switch-counter clears, ALF (request → verify → email → approve / disburse → recoveries → close; rejected),
// EOD (Routine + Cash Audit across the stages incl. OTC, "Other" audit reason, re-submission after return) and the
// Monthly EOD reconciliation of last month, cash + ALF forecasts (approved / rejected / reversed), ops intel (RP rolls
// incl. a soft delete, HAMP remarks) and one Operations permission override for a non-persona employee.
//
// Every flow is a small state machine: it looks for its DEMO record (a "[key]" inside the DEMO-tagged free text, or the
// EOD counter-slip number "DEMO-<key>"), continues from whatever state the record is in and reports DONE when the
// target state is already there — re-running never duplicates.
//
// Personas: the franchisee persona (fr, FR-UP-00305) is the maker of the franchise-side records (its FFM site for CBR,
// its SF CRM site for Cash Loading / ALF / EOD); CRM (Sub-Admin) / Operations verify, Admin approves (maker-checker),
// Finance prepares forecasts, Super Admin administers the Operations permissions.
import { ACK, Already, Skip, allPages, as, check, daysAgo, demo, eq, expectStatus, flowRunner, me, mentions, monthsAgo, upload, type Flows, type Persona } from './lib.js'

/** DEMO free text carrying a scenario key, e.g. "DEMO: [cbr-returned] slip amount illegible". */
const K = (key: string, text: string) => demo(`[${key}] ${text}`)
const hasKey = (o: unknown, key: string) => mentions(o, `[${key}]`)
const ACK_HI = { lang: 'Hindi', accepted: true }

/* ─────────────────────────── franchisee persona sites ─────────────────────────── */
let mySitesCache: any[] | undefined
async function mySites() {
  mySitesCache ??= (expectStatus(await as('fr', 'GET', '/my/sites?limit=200'), 200).items ?? []) as any[]
  return mySitesCache
}
/** FFM site of the franchisee (CBR); prefers NCR (Perto is used for the staff-entered record). */
async function frFfm(machine?: string) {
  const s = (await mySites()).filter((x) => x.siteType === 'FFM')
  const hit = (machine ? s.find((x) => x.machineType === machine) : undefined) ?? s[0]
  if (!hit) throw new Skip('franchisee persona has no Full Funding site')
  return hit
}
/** SF CRM site of the franchisee (Cash Loading / ALF / EOD / Monthly EOD). */
async function frSfCrm() {
  const hit = (await mySites()).find((x) => x.siteType === 'SF' && x.machineType === 'CRM') ?? (await mySites()).find((x) => x.machineType === 'CRM' && ['FFM', 'SF'].includes(x.siteType))
  if (!hit) throw new Skip('franchisee persona has no CRM machine on a Full / Self Funding site')
  return hit
}

/* ═══════════════════════════ CBR / Cash Loading masters ═══════════════════════════ */
type CashK = 'cbr' | 'cl'
const CASH = {
  cbr: { base: '/cbr', my: '/my/cbr', label: 'CBR', purpose: 'cbr-slip', correctField: 'amountPaise' },
  cl: { base: '/cash-loading', my: '/my/cash-loading', label: 'Cash Loading', purpose: 'cash-loading-slip', correctField: 'openingBalancePaise' },
} as const
type CashTarget = 'draft' | 'pv' | 'pa' | 'returned' | 'resubmitted' | 'rejected' | 'approved' | 'corrected'
type CashScenario = {
  key: string
  target: CashTarget
  date: string
  text: string
  denos: { denomination: number; count: number }[]
  fixDenos?: { denomination: number; count: number }[]
  staff?: boolean // created by CRM on behalf of the franchise (web), verified by Super Admin
  exact?: boolean // the date itself matters (cash-source lookups of other sections): an approved record of any origin on it is enough
  machine?: string
  extra?: Record<string, unknown>
}
const ACTIVE = ['Pending Verification', 'Returned for Correction', 'Pending Approval', 'Approved']
const wasReturned = (r: any) => (r.statusLog ?? []).some((l: any) => l.status === 'Returned for Correction')

const CBR_SCENARIOS: CashScenario[] = [
  { key: 'cbr-draft', target: 'draft', date: '2026-11-25', text: 'cassette count entered, counter slip still to be scanned by FR', denos: [{ denomination: 500, count: 300 }, { denomination: 100, count: 200 }], extra: { dailyIndentPaise: 20_000_000 } },
  { key: 'cbr-pv', target: 'pv', date: '2026-11-20', text: 'replenishment after weekend rush — awaiting CRM verification', denos: [{ denomination: 500, count: 400 }, { denomination: 200, count: 250 }], extra: { dailyIndentPaise: 25_000_000, cashWithdrawalPaise: 18_350_000 } },
  { key: 'cbr-pa', target: 'pa', date: '2026-11-19', text: 'CBR slip matched with EJ, verified by CRM — pending Admin approval', denos: [{ denomination: 500, count: 360 }, { denomination: 100, count: 300 }], extra: { dailyIndentPaise: 21_000_000, cashWithdrawalPaise: 16_420_000 } },
  { key: 'cbr-corrected', target: 'corrected', date: '2026-11-18', text: 'approved CBR, later corrected after cassette recount', denos: [{ denomination: 500, count: 420 }, { denomination: 200, count: 100 }], extra: { dailyIndentPaise: 23_000_000, cashWithdrawalPaise: 19_870_000 } },
  { key: 'cbr-resubmitted', target: 'resubmitted', date: '2026-11-17', text: 'denomination split corrected after Admin return, resubmitted', denos: [{ denomination: 500, count: 300 }, { denomination: 100, count: 150 }], fixDenos: [{ denomination: 500, count: 320 }, { denomination: 100, count: 150 }], extra: { dailyIndentPaise: 17_000_000, cashWithdrawalPaise: 14_100_000 } },
  { key: 'cbr-returned', target: 'returned', date: '2026-11-16', text: 'counter slip photo blurred — returned to FR for a clear copy', denos: [{ denomination: 500, count: 280 }], extra: { dailyIndentPaise: 15_000_000, cashWithdrawalPaise: 12_960_000 } },
  { key: 'cbr-rejected', target: 'rejected', date: '2026-11-15', text: 'duplicate CBR entry for the same replenishment', denos: [{ denomination: 500, count: 200 }], extra: { dailyIndentPaise: 10_000_000 } },
  { key: 'cbr-staff', target: 'approved', date: '2026-11-20', machine: 'Perto', staff: true, text: 'entered by CRM on behalf of FR (FR app down), approved', denos: [{ denomination: 500, count: 240 }, { denomination: 200, count: 100 }], extra: { dailyIndentPaise: 14_000_000, cashWithdrawalPaise: 11_250_000 } },
]
const CL_SCENARIOS: CashScenario[] = [
  { key: 'cl-cash-21', target: 'approved', exact: true, date: '2026-11-21', text: 'daily own-fund loading (cash source for disputes / chargebacks)', denos: [{ denomination: 500, count: 320 }, { denomination: 100, count: 100 }], extra: { openingBalancePaise: 7400000, cashWithdrawalPaise: 14850000 } },
  { key: 'cl-cash-22', target: 'approved', exact: true, date: '2026-11-22', text: 'daily own-fund loading (cash source for disputes / chargebacks)', denos: [{ denomination: 500, count: 300 }, { denomination: 100, count: 100 }], extra: { openingBalancePaise: 8150000, cashWithdrawalPaise: 13900000 } },
  { key: 'cl-cash-23', target: 'approved', exact: true, date: '2026-11-23', text: 'daily own-fund loading (cash source for disputes / chargebacks)', denos: [{ denomination: 500, count: 340 }, { denomination: 100, count: 100 }], extra: { openingBalancePaise: 8350000, cashWithdrawalPaise: 15620000 } },
  { key: 'cl-cash-24', target: 'approved', exact: true, date: '2026-11-24', text: 'daily own-fund loading (cash source for disputes / chargebacks)', denos: [{ denomination: 500, count: 310 }, { denomination: 100, count: 100 }], extra: { openingBalancePaise: 9030000, cashWithdrawalPaise: 14210000 } },
  { key: 'cl-oct-14', target: 'approved', date: '2026-10-14', text: 'October loading (monthly EOD source)', denos: [{ denomination: 500, count: 300 }], extra: { openingBalancePaise: 30_000_000, cashWithdrawalPaise: 12_000_000 } },
  { key: 'cl-oct-15', target: 'approved', date: '2026-10-15', text: 'October loading before Dussehra demand (monthly EOD source)', denos: [{ denomination: 500, count: 400 }], extra: { openingBalancePaise: 33_000_000, cashWithdrawalPaise: 16_000_000 } },
  { key: 'cl-draft', target: 'draft', date: '2026-11-20', text: 'own-fund loading entered, slip upload pending', denos: [{ denomination: 500, count: 250 }], extra: { openingBalancePaise: 8_000_000 } },
  { key: 'cl-pv', target: 'pv', date: '2026-11-19', text: 'self-funded loading from current account — awaiting CRM verification', denos: [{ denomination: 500, count: 300 }, { denomination: 100, count: 100 }], extra: { openingBalancePaise: 9_500_000, cashWithdrawalPaise: 11_200_000 } },
  { key: 'cl-pa', target: 'pa', date: '2026-11-18', text: 'loading verified against bank withdrawal slip — pending Admin approval', denos: [{ denomination: 500, count: 360 }], extra: { openingBalancePaise: 7_200_000, cashWithdrawalPaise: 13_400_000 } },
  { key: 'cl-corrected', target: 'corrected', date: '2026-11-17', text: 'approved loading, opening balance later corrected', denos: [{ denomination: 500, count: 400 }, { denomination: 200, count: 50 }], extra: { openingBalancePaise: 6_800_000, cashWithdrawalPaise: 15_300_000 } },
  { key: 'cl-resubmitted', target: 'resubmitted', date: '2026-11-16', text: 'loading amount corrected after return, resubmitted', denos: [{ denomination: 500, count: 220 }], fixDenos: [{ denomination: 500, count: 240 }], extra: { openingBalancePaise: 5_400_000, cashWithdrawalPaise: 10_050_000 } },
  { key: 'cl-returned', target: 'returned', date: '2026-11-15', text: 'withdrawal slip missing — returned to FR', denos: [{ denomination: 500, count: 200 }], extra: { openingBalancePaise: 6_100_000, cashWithdrawalPaise: 9_000_000 } },
  { key: 'cl-rejected', target: 'rejected', date: '2026-11-13', text: 'loading belongs to another ATM — rejected', denos: [{ denomination: 500, count: 150 }], extra: { openingBalancePaise: 4_000_000 } },
]

function cashDone(t: CashTarget, r: any) {
  switch (t) {
    case 'draft':
      return r.status === 'Draft'
    case 'pv':
      return r.status === 'Pending Verification'
    case 'pa':
      return r.status === 'Pending Approval'
    case 'returned':
      return r.status === 'Returned for Correction'
    case 'rejected':
      return r.status === 'Rejected'
    case 'approved':
      return r.status === 'Approved'
    case 'resubmitted':
      return r.status === 'Approved' && wasReturned(r)
    case 'corrected':
      return r.status === 'Approved' && (r.modifications?.length ?? 0) >= 2
  }
}

/** Drive one cash-master scenario to its target. Returns "<id> <status>" (or throws Already). */
async function cashScenario(k: CashK, sc: CashScenario): Promise<string> {
  const c = CASH[k]
  const site = k === 'cbr' ? await frFfm(sc.machine ?? 'NCR') : await frSfCrm()
  const atmId = site.atmId
  const maker: Persona = sc.staff ? 'crm' : 'fr'
  const verifier: Persona = sc.staff ? 'sa' : 'crm'
  const makerBase = sc.staff ? c.base : c.my
  const list = await allPages('admin', `${c.base}/records?atmId=${atmId}`)
  let r = list.find((x) => hasKey(x.remarks, sc.key))
  if (r && cashDone(sc.target, r)) throw new Already(`${r.recordId} ${r.status}${r.locked ? ' (locked)' : ''}`)
  if (!r && sc.exact) {
    const other = list.find((x) => x.date === sc.date && x.status === 'Approved')
    if (other) throw new Already(`${other.recordId} ${other.status} already covers ${sc.date}`)
    const busy = list.find((x) => x.date === sc.date && ACTIVE.includes(x.status))
    if (busy) throw new Skip(`${busy.recordId} (${busy.status}, not DEMO) holds ${atmId} on ${sc.date}`)
  }
  const get = async () => expectStatus(await as('admin', 'GET', `${c.base}/records/${r.recordId}`), 200)
  if (!r) {
    // preferred date unless another live record already holds it (duplicate rule) → first free date before it
    const used = new Set(list.filter((x) => ACTIVE.includes(x.status)).map((x) => x.date))
    let date = sc.date
    for (let i = 1; used.has(date) && i < 120; i++) date = new Date(Date.parse(`${sc.date}T00:00:00Z`) - i * 86_400_000).toISOString().slice(0, 10)
    const body: Record<string, unknown> = { atmId, date, denominations: sc.denos, remarks: K(sc.key, sc.text), ...sc.extra }
    if (k === 'cbr') delete body.openingBalancePaise
    if (sc.staff) body.onBehalfOfFranchise = true
    r = expectStatus(await as(maker, 'POST', `${makerBase}/records`, body), 201)
  }
  for (let i = 0; i < 12 && !cashDone(sc.target, r); i++) {
    const id = r.recordId
    switch (r.status) {
      case 'Draft': {
        if (sc.target === 'draft') break
        if (!r.documents?.length) {
          const fileId = await upload(maker, `${sc.key}-counter-slip.pdf`, { purpose: c.purpose, entity: `${c.label} record`, ref: id })
          expectStatus(await as(maker, 'POST', `${makerBase}/records/${id}/documents`, { fileId }), 201)
        }
        r = expectStatus(await as(maker, 'POST', `${makerBase}/records/${id}/submit`, ACK), 200)
        break
      }
      case 'Returned for Correction': {
        // franchise corrects the denomination split (+ adds a clearer slip) and resubmits with the Hindi acknowledgement
        const fileId = await upload(maker, `${sc.key}-slip-clear-copy.pdf`, { purpose: c.purpose, entity: `${c.label} record`, ref: id })
        expectStatus(await as(maker, 'POST', `${makerBase}/records/${id}/documents`, { fileId }), 201)
        expectStatus(await as(maker, 'PATCH', `${makerBase}/records/${id}`, { denominations: sc.fixDenos ?? sc.denos, remarks: K(sc.key, `${sc.text} (corrected: denomination count re-checked with the counter slip)`) }), 200)
        r = expectStatus(await as(maker, 'POST', `${makerBase}/records/${id}/submit`, ACK_HI), 200)
        break
      }
      case 'Pending Verification':
        if (sc.target === 'rejected') r = expectStatus(await as(verifier, 'POST', `${c.base}/records/${id}/reject`, { reason: K(sc.key, 'same replenishment already booked under another record — duplicate rejected') }), 200)
        else if (sc.target === 'returned') r = expectStatus(await as(verifier, 'POST', `${c.base}/records/${id}/return`, { reason: K(sc.key, 'counter slip unreadable and denomination split does not match — re-upload a clear slip') }), 200)
        else r = expectStatus(await as(verifier, 'POST', `${c.base}/records/${id}/verify`, { remark: K(sc.key, 'slip, EJ and denomination total checked — OK') }), 200)
        break
      case 'Pending Approval':
        if (sc.target === 'resubmitted' && !wasReturned(r)) r = expectStatus(await as('admin', 'POST', `${c.base}/records/${id}/return`, { reason: K(sc.key, 'denomination split differs from the bank slip — correct ₹500 note count and resubmit') }), 200)
        else r = expectStatus(await as('admin', 'POST', `${c.base}/records/${id}/approve`, { remark: K(sc.key, 'approved and locked in the master') }), 200)
        break
      case 'Approved': {
        if (sc.target !== 'corrected') break
        const mods = r.modifications?.length ?? 0
        if (mods < 1) {
          const field = c.correctField
          const value = (r[field] ?? 0) + (field === 'amountPaise' ? -1_000_000 : 1_500_000)
          r = expectStatus(await as('admin', 'POST', `${c.base}/records/${id}/correct`, { field, value, reason: K(sc.key, field === 'amountPaise' ? 'cassette recount at EOD showed ₹10,000 less loaded — corrected per CRA report' : 'opening balance short by ₹15,000 — corrected per previous day closing') }), 200)
        } else {
          const old = r.documents?.[0]?.fileId
          check(old, `${id} has no document to replace`)
          const fileId = await upload('admin', `${sc.key}-slip-revised.pdf`, { purpose: c.purpose, entity: `${c.label} record`, ref: id })
          r = expectStatus(await as('admin', 'PUT', `${c.base}/records/${id}/documents/${old}`, { fileId, reason: K(sc.key, 'revised counter slip received from CRA — replaced after lock') }), 200)
        }
        break
      }
      default:
        throw new Error(`${id} is ${r.status} — cannot reach ${sc.target}`)
    }
    if (!r.recordId) r = await get()
  }
  r = await get()
  check(cashDone(sc.target, r), `${r.recordId} ended in ${r.status} (target ${sc.target})`)
  return `${r.recordId} ${r.status}${r.locked ? ` locked v${r.version}` : ''}${r.modifications?.length ? ` · ${r.modifications.length} modification(s)` : ''}`
}

async function cashFlow(k: CashK) {
  const step = flowRunner(`ops.${k}`)
  for (const sc of k === 'cbr' ? CBR_SCENARIOS : CL_SCENARIOS) await step(`${CASH[k].label} [${sc.key}] → ${sc.target}`, () => cashScenario(k, sc), { soft: true })
}

/* ═══════════════════════════ Daily CBR + switch counter clears ═══════════════════════════ */
const q5 = (n500: number, n100 = 0) => [n100, 0, n500, 0, 0] // denominations 100 / 200 / 500 / 1000 / 2000
async function cbrDailyFlow() {
  const step = flowRunner('ops.cbrDaily')
  let atmId = ''
  let perto = ''
  await step('franchisee FFM sites', async () => {
    atmId = (await frFfm('NCR')).atmId
    perto = (await frFfm('Perto')).atmId
    return `${atmId}, ${perto}`
  })
  await step('franchise uploads a daily CBR with the EOD slip (fileId, source Franchise)', async () => {
    const mine = expectStatus(await as('fr', 'GET', `/my/cbr/daily?atmId=${atmId}&limit=100`), 200).items as any[]
    const hit = mine.find((d) => hasKey(d.remarks, 'cbr-daily-fr'))
    if (hit?.fileId) throw new Already(`${hit.dailyId} (fileId ${hit.fileId}, source ${hit.source})`)
    const fileId = await upload('fr', 'cbr-daily-eod-slip.pdf', { purpose: 'cbr-slip', entity: 'CBR Daily' })
    const body = {
      cra: 'CMS', indentNo: 'IND/UP/2611/0042', eodTime: '22:35', remarks: K('cbr-daily-fr', 'daily CBR uploaded from FR app with EOD counter slip'), fileId,
      groups: { opening: q5(380, 120), dispensed: q5(215, 60), purge: q5(0), overage: q5(0), shortage: q5(0), replenishment: q5(300), physical: q5(465, 60), closing: q5(465, 60), switch: q5(465, 60) },
    }
    for (const n of [0, 1]) {
      const r = await as('fr', 'PUT', `/my/cbr/daily/${atmId}/${daysAgo(n)}`, body)
      if (r.status === 200) return `${r.body.dailyId} source ${r.body.source} fileId ${r.body.fileId}`
      if (!['STAFF_ENTRY', 'DAILY_LOCKED'].includes(r.body?.error?.code)) expectStatus(r, 200)
    }
    throw new Skip('today and yesterday are staff-entered / locked for the franchise')
  }, { soft: true })
  await step('CRM corrects a locked day (approved CBR day) with a reason → corrections', async () => {
    const list = await allPages('admin', `/cbr/records?atmId=${atmId}&status=Approved`)
    const day = list.map((x) => x.date).sort()[0] // oldest approved day of this ATM — locked
    check(day, `no approved CBR day on ${atmId}`)
    const all = expectStatus(await as('crm', 'GET', `/cbr/daily?atmId=${atmId}&limit=200`), 200).items as any[]
    const done = all.find((d) => (d.corrections ?? []).some((c: any) => hasKey(c.reason, 'cbr-daily-corr')))
    if (done) throw new Already(`${done.dailyId} · ${done.corrections.length} correction(s)`)
    const b = expectStatus(
      await as('crm', 'PUT', `/cbr/daily/${atmId}/${day}`, {
        eodTime: '22:40', remarks: K('cbr-daily-corr', 'dispense corrected per EJ after lock'), correctionReason: K('cbr-daily-corr', 'EJ shows 12 more ₹500 notes dispensed than the FR entry'),
        groups: { opening: q5(400), dispensed: q5(232), replenishment: q5(300), physical: q5(468), closing: q5(468), switch: q5(468) },
      }),
      200,
    )
    check(b.corrections?.length, 'no correction recorded')
    return `${b.dailyId} (${day}) source ${b.source} · ${b.corrections.length} correction(s)`
  }, { soft: true })
  await step('switch counter clears with remarks (CRM + franchise)', async () => {
    const out: string[] = []
    for (const [p, atm, key, text, h] of [
      ['crm', atmId, 'cbr-counter-crm', 'switch counters cleared after EOD — CRM on call with FR', 2],
      ['fr', perto, 'cbr-counter-fr', 'counters cleared after cash replenishment by CMS', 1],
    ] as const) {
      const path = p === 'fr' ? '/my/cbr/daily/counters' : '/cbr/daily/counters'
      const have = expectStatus(await as(p, 'GET', `${path}?atmId=${atm}`), 200).items as any[]
      if (have.some((x) => hasKey(x.remarks, key))) {
        out.push(`${atm} already`)
        continue
      }
      const at = new Date(`${daysAgo(h)}T22:45:00+05:30`)
      const b = expectStatus(await as(p, 'POST', path, { atmId: atm, clearedAt: at.toISOString(), eodAt: new Date(at.getTime() - 10 * 60_000).toISOString(), remarks: K(key, text) }), 201)
      out.push(`${b.atmId} by ${b.byName}`)
    }
    if (out.every((x) => x.endsWith('already'))) throw new Already(out.join(', '))
    return out.join(', ')
  }, { soft: true })
}

/* ═══════════════════════════ ALF ═══════════════════════════ */
type AlfTarget = 'draft' | 'submitted' | 'emailed' | 'rejected' | 'outstanding' | 'closed'
type AlfScenario = { key: string; target: AlfTarget; date: string; amount: number; approved?: number; purpose: string; text: string }
const ALF_SCENARIOS: AlfScenario[] = [
  { key: 'alf-closed', target: 'closed', date: '2026-11-03', amount: 50_000_000, approved: 40_000_000, purpose: 'High weekend / festival demand', text: 'Diwali week cash demand — own funds short by ₹5 lakh' },
  { key: 'alf-outstanding', target: 'outstanding', date: '2026-11-18', amount: 30_000_000, approved: 30_000_000, purpose: 'Delayed settlement credit', text: 'settlement credit of 14-Nov delayed by the sponsor bank' },
  { key: 'alf-emailed', target: 'emailed', date: '2026-11-24', amount: 25_000_000, purpose: 'Salary-day demand', text: 'month-end salary withdrawals expected at the market ATM' },
  { key: 'alf-rejected', target: 'rejected', date: '2026-11-12', amount: 60_000_000, purpose: 'Cash-out risk (low cassette balance)', text: 'cassette balance low after long weekend' },
  { key: 'alf-draft', target: 'draft', date: '2026-11-26', amount: 20_000_000, purpose: 'Bank holiday buffer', text: 'buffer for the upcoming bank holiday — amount to be confirmed' },
]
const alfDone = (t: AlfTarget, r: any) =>
  t === 'draft' ? r.status === 'Draft' : t === 'submitted' ? r.status === 'Submitted' : t === 'emailed' ? r.status === 'Verified' && !!r.emailSubmittedAt : t === 'rejected' ? r.status === 'Rejected' : t === 'outstanding' ? r.status === 'Approved' && (r.recoveries?.length ?? 0) >= 1 : r.status === 'Closed'

async function alfScenario(sc: AlfScenario, clIds: string[]) {
  const site = await frSfCrm()
  const list = await allPages('admin', `/alf/records?atmId=${site.atmId}`)
  let r = list.find((x) => hasKey(x.remarks, sc.key))
  if (r && alfDone(sc.target, r)) throw new Already(`${r.alfId} ${r.status}`)
  if (!r) r = expectStatus(await as('fr', 'POST', '/my/alf/records', { atmId: site.atmId, requestDate: sc.date, requestedAmountPaise: sc.amount, purpose: sc.purpose, remarks: K(sc.key, sc.text), submit: sc.target !== 'draft' }), 201)
  const get = async () => expectStatus(await as('admin', 'GET', `/alf/records/${r.alfId}`), 200)
  for (let i = 0; i < 12 && !alfDone(sc.target, r); i++) {
    const id = r.alfId
    switch (r.status) {
      case 'Draft':
        r = expectStatus(await as('fr', 'POST', `/my/alf/records/${id}/submit`), 200)
        break
      case 'Submitted':
        if (sc.target === 'rejected') r = expectStatus(await as('crm', 'POST', `/alf/records/${id}/reject`, { reason: K(sc.key, 'previous ALF of this ATM still outstanding — new request rejected') }), 200)
        else r = expectStatus(await as('crm', 'POST', `/alf/records/${id}/verify`, { remark: K(sc.key, 'cassette balance and settlement delay confirmed with FR') }), 200)
        break
      case 'Verified':
        if (!r.emailSubmittedAt) r = expectStatus(await as('crm', 'POST', `/alf/records/${id}/submit-email`), 200)
        else {
          const disb = sc.date
          const exp = new Date(Date.parse(`${disb}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10)
          r = expectStatus(await as('admin', 'POST', `/alf/records/${id}/approve`, { approvedAmountPaise: sc.approved ?? sc.amount, disbursementDate: disb, disbursementRef: `NEFT/DEMO/${id.replace(/\D/g, '')}`, expectedRecoveryDate: exp }), 200)
        }
        break
      case 'Approved': {
        if (!r.clRefs?.length && clIds.length) r = expectStatus(await as('crm', 'POST', `/alf/records/${id}/cash-loading`, { clIds }), 200)
        const outstanding = r.outstandingPaise ?? (r.approvedAmountPaise ?? 0) - (r.recoveries ?? []).reduce((s: number, x: any) => s + x.amountPaise, 0)
        const after = new Date(Date.parse(`${r.disbursementDate}T00:00:00Z`) + 4 * 86_400_000).toISOString().slice(0, 10)
        if (!r.recoveries?.length) {
          const amt = sc.target === 'closed' ? 25_000_000 : 10_000_000
          r = expectStatus(await as('crm', 'POST', `/alf/records/${id}/recoveries`, { date: after, amountPaise: Math.min(amt, outstanding), mode: 'Recovery', clRef: clIds[0], remarks: K(sc.key, 'recovered from settlement credit') }), 201)
        } else if (sc.target === 'closed') {
          r = expectStatus(await as('ops', 'POST', `/alf/records/${id}/recoveries`, { date: new Date(Date.parse(`${after}T00:00:00Z`) + 3 * 86_400_000).toISOString().slice(0, 10), amountPaise: outstanding, mode: 'Adjustment', remarks: K(sc.key, 'balance adjusted against next Cash Loading cycle') }), 201)
        }
        break
      }
      case 'Recovered':
        r = expectStatus(await as('admin', 'POST', `/alf/records/${id}/close`), 200)
        break
      default:
        throw new Error(`${id} is ${r.status} — cannot reach ${sc.target}`)
    }
    r = await get()
  }
  r = await get()
  check(alfDone(sc.target, r), `${r.alfId} ended in ${r.status} (target ${sc.target})`)
  return `${r.alfId} ${r.status}${r.emailRef ? ` email ${r.emailRef}` : ''} · tasks ${r.taskRefs?.length ?? 0}${r.recoveries?.length ? ` · ${r.recoveries.length} recover(ies), outstanding ₹${(r.outstandingPaise ?? 0) / 100}` : ''}`
}

async function alfFlow() {
  const step = flowRunner('ops.alf')
  let clIds: string[] = []
  await step('Cash Loading records of the ALF ATM to map (approved DEMO records)', async () => {
    const site = await frSfCrm()
    const cl = await allPages('admin', `/cash-loading/records?atmId=${site.atmId}&status=Approved`)
    clIds = cl.filter((x) => hasKey(x.remarks, 'cl-corrected') || hasKey(x.remarks, 'cl-resubmitted')).map((x) => x.recordId)
    if (!clIds.length) clIds = cl.slice(0, 1).map((x) => x.recordId)
    return clIds.join(', ') || '(none)'
  }, { soft: true })
  for (const sc of ALF_SCENARIOS) await step(`ALF [${sc.key}] → ${sc.target}`, () => alfScenario(sc, clIds), { soft: true })
  await step('CRM raises an ALF on behalf of the franchise (reason) → Submitted; CRM cannot verify it (crm)', async () => {
    const key = 'alf-on-behalf'
    const all = (await allPages('crm', '/alf/records')) as any[]
    const hit = all.find((x) => hasKey(x.onBehalfReason, key))
    if (hit) throw new Already(`${hit.alfId} ${hit.status} — on behalf by ${hit.onBehalfByName}`)
    const site = await frSfCrm()
    const r = expectStatus(
      await as('crm', 'POST', '/alf/records', {
        atmId: site.atmId, requestDate: daysAgo(1), requestedAmountPaise: 15_000_000, purpose: 'Bank holiday buffer', remarks: K(key, 'Weekend + bank holiday — cassette top-up'),
        frId: site.frId, onBehalfReason: K(key, 'Franchise app could not sync at the site; owner requested the ALF over phone'), submit: true,
      }),
      201,
    )
    const v = await as('crm', 'POST', `/alf/records/${r.alfId}/verify`, {})
    check(v.status === 403 && v.body?.error?.code === 'MAKER_CHECKER', `raiser verify should be refused, got ${v.status}`)
    return `${r.alfId} ${r.status} (${r.channel}) — maker-checker blocks CRM verify`
  }, { soft: true })
}

/* ═══════════════════════════ EOD (Routine / Cash Audit) ═══════════════════════════ */
type EodTarget = 'returned' | 'rejected' | 'otc' | 'acknowledged' | 'approved'
type EodScenario = { key: string; type: 'Routine' | 'Cash Audit'; date: string; slip: number; resubmitSlip?: number; target: EodTarget; auditReason?: string; auditReasonOther?: string; verifier: Persona; events?: number; ack?: number }
const EOD_SCENARIOS: EodScenario[] = [
  { key: 'eod-oct', type: 'Routine', date: '2026-10-15', slip: 4_500_000, target: 'approved', verifier: 'ops', events: 1, ack: 19_500_000 },
  { key: 'eod-resub', type: 'Routine', date: '2026-11-10', slip: 3_250_000, resubmitSlip: 4_200_000, target: 'otc', verifier: 'ops' },
  { key: 'eod-ca-other', type: 'Cash Audit', date: '2026-11-12', slip: 4_800_000, target: 'acknowledged', verifier: 'crm', events: 2, ack: 15_000_000, auditReason: 'Other operational requirement / dispute', auditReasonOther: K('eod-ca-other', 'bank asked for a joint cash count after a customer dispute on ₹4,500 deposit (RRN 631214587702)') },
  { key: 'eod-ca-jam', type: 'Cash Audit', date: '2026-11-05', slip: 4_100_000, target: 'approved', verifier: 'ops', events: 1, ack: 12_000_000, auditReason: 'Cash jam during cash loading' },
  { key: 'eod-rej', type: 'Routine', date: '2026-11-08', slip: 4_000_000, target: 'rejected', verifier: 'ops' },
  { key: 'eod-ret', type: 'Routine', date: '2026-11-06', slip: 4_400_000, target: 'returned', verifier: 'ops' },
]
const eodDone = (t: EodTarget, r: any) =>
  t === 'returned' ? r.stage === 'Returned for Correction' : t === 'rejected' ? r.stage === 'Rejected' : t === 'otc' ? r.stage === 'OTC Generated' : t === 'acknowledged' ? r.stage === 'Cash Acknowledged' : r.stage === 'Approved'
const slipNo = (key: string) => `DEMO-${key}`

async function eodScenario(sc: EodScenario) {
  const site = await frSfCrm()
  const list = await allPages('ops', `/eod/records?atmId=${site.atmId}`)
  let r = list.find((x) => String(x.counterSlip?.slipNo ?? '').startsWith(slipNo(sc.key)))
  if (r && eodDone(sc.target, r)) throw new Already(`${r.eodId} ${r.stage}`)
  if (!r) {
    const taken = new Set(list.filter((x) => x.type === sc.type && x.stage !== 'Rejected').map((x) => x.eodDate))
    let date = sc.date
    for (let i = 1; taken.has(date) && i < 120; i++) date = new Date(Date.parse(`${sc.date}T00:00:00Z`) - i * 86_400_000).toISOString().slice(0, 10)
    const slipFileId = await upload('fr', `${sc.key}-counter-slip.jpg`, { purpose: 'eod counter slip', entity: 'EOD' }, { kind: 'jpg' })
    const body: Record<string, unknown> = { type: sc.type, atmId: site.atmId, eodDate: date, slipFileId, slipNo: slipNo(sc.key), slipDate: date, slipAmountPaise: sc.slip, declaredCashPaise: sc.slip, ack: ACK }
    if (site.siteType === 'FFM') body.category = 'Routine Clearance'
    if (sc.auditReason) body.auditReason = sc.auditReason
    if (sc.auditReasonOther) body.auditReasonOther = sc.auditReasonOther
    r = expectStatus(await as('fr', 'POST', '/my/eod/records', body), 201)
  }
  const get = async () => expectStatus(await as('ops', 'GET', `/eod/records/${r.eodId}`), 200)
  for (let i = 0; i < 14 && !eodDone(sc.target, r); i++) {
    const id = r.eodId
    switch (r.stage) {
      case 'Exception Review':
        if (sc.resubmitSlip && !(r.modifications?.length)) r = expectStatus(await as('ops', 'POST', `/eod/records/${id}/review-exception`, { decision: 'Returned', remark: K(sc.key, 'counter slip shows less than ₹40,000 — print the full EOD counter slip and re-submit') }), 200)
        else r = expectStatus(await as('ops', 'POST', `/eod/records/${id}/review-exception`, { decision: 'Cleared', remark: K(sc.key, 'partial slip accepted — confirmed with the CRA over call') }), 200)
        break
      case 'Returned for Correction': {
        check(sc.resubmitSlip, `${id} is returned but the scenario has no re-submission`)
        const slipFileId = await upload('fr', `${sc.key}-counter-slip-full.jpg`, { purpose: 'eod counter slip', entity: 'EOD' }, { kind: 'jpg' })
        r = expectStatus(await as('fr', 'POST', `/my/eod/records/${id}/resubmit`, { slipFileId, slipNo: `${slipNo(sc.key)}-R`, slipAmountPaise: sc.resubmitSlip, ack: ACK_HI }), 200)
        break
      }
      case 'Pending Verification':
        if (sc.target === 'rejected') r = expectStatus(await as('ops', 'POST', `/eod/records/${id}/reject`, { reason: K(sc.key, 'EOD raised for a day the ATM was out of service — rejected') }), 200)
        else if (sc.target === 'returned') r = expectStatus(await as('ops', 'POST', `/eod/records/${id}/return`, { reason: K(sc.key, 'slip date does not match the EOD date — correct and re-submit') }), 200)
        else r = expectStatus(await as(sc.verifier, 'POST', `/eod/records/${id}/verify`, { remark: K(sc.key, 'counter slip legible, amount matches the declared cash') }), 200)
        break
      case 'Docket Generated': {
        const token = r.otcLinkToken ?? (await get()).otcLinkToken
        check(token, `${id} has no OTC link token`)
        expectStatus(await as('fr', 'POST', `/my/eod/otc/${token}`, { name: 'Ranjeet Pal', designation: 'Franchise Owner', mobile: '9839012345', purpose: K(sc.key, sc.type === 'Routine' ? 'vault opening for routine EOD cash replacement' : 'vault opening for cash audit') }), 201)
        break
      }
      case 'OTC Generated':
      case 'Vault Opened': {
        const evs = r.events ?? []
        if (evs.length < (sc.events ?? 1)) {
          const n = evs.length
          const fileId = await upload('fr', `${sc.key}-vault-photo-${n + 1}.jpg`, { purpose: 'eod vault photo', entity: 'EOD' }, { kind: 'jpg' })
          const expected = n === 0 ? 15_000_000 : 9_000_000
          const actual = n === 0 && sc.type === 'Cash Audit' ? expected - 450_000 : expected
          r = expectStatus(
            await as('fr', 'POST', `/my/eod/records/${id}/events`, {
              date: r.eodDate, boltOpenedAt: n === 0 ? '10:40' : '15:20', boltClosedAt: n === 0 ? '11:05' : '15:50', authorizedBy: 'Ranjeet Pal (FR)', countedBy: n === 0 ? 'CMS custodian Rakesh Yadav' : 'CRM Arjun Sethi (video call)',
              expectedCashPaise: expected, actualCashPaise: actual, fileIds: [fileId], remarks: K(sc.key, n === 0 ? (actual < expected ? 'shortage of ₹4,500 found in reject bin count' : 'cash counted, no difference') : 'second opening after jam cleared — tallied'),
            }),
            200,
          )
          break
        }
        const unverified = evs.filter((e: any) => !e.verifiedBy)
        if (unverified.length) {
          for (const e of unverified) r = expectStatus(await as('ops', 'POST', `/eod/records/${id}/events/${e.eventId}/verify`), 200)
          break
        }
        r = expectStatus(await as('fr', 'POST', `/my/eod/records/${id}/acknowledge`, { amountPaise: sc.ack ?? 10_000_000, remarks: K(sc.key, 'cash replacement acknowledged by FR'), ack: ACK }), 200)
        break
      }
      case 'Cash Acknowledged':
        r = expectStatus(await as('admin', 'POST', `/eod/records/${id}/approve`, { remark: K(sc.key, 'EOD complete — approved and locked') }), 200)
        break
      default:
        throw new Error(`${id} is ${r.stage} — cannot reach ${sc.target}`)
    }
    r = await get()
  }
  r = await get()
  check(eodDone(sc.target, r), `${r.eodId} ended in ${r.stage} (target ${sc.target})`)
  return `${r.eodId} ${r.type} ${r.eodDate} ${r.stage}${r.otc?.code ? ` ${r.otc.code}` : ''}${r.modifications?.length ? ` · ${r.modifications.length} modification(s)` : ''}`
}

async function eodFlow() {
  const step = flowRunner('ops.eod')
  for (const sc of EOD_SCENARIOS) await step(`${sc.type} EOD [${sc.key}] → ${sc.target}`, () => eodScenario(sc), { soft: true })
  await step('CRM exceptional web entry (exceptionalReason) on another franchise → Docket Generated', async () => {
    const key = 'eod-crm-exc'
    const all = await allPages('ops', '/eod/records')
    let r = all.find((x) => String(x.counterSlip?.slipNo ?? '').startsWith(slipNo(key)))
    if (r && !['Pending Verification', 'Exception Review'].includes(r.stage)) throw new Already(`${r.eodId} ${r.atmId} ${r.stage}`)
    if (!r) {
      const own = (await me('fr')).franchiseId
      const dir = expectStatus(await as('ops', 'GET', '/sites/directory'), 200).items as any[]
      const sites = dir.filter((x) => x.machineType === 'CRM' && ['FFM', 'SF'].includes(x.siteType) && x.frId !== own).sort((a, b) => a.atmId.localeCompare(b.atmId))
      check(sites.length, 'no CRM FFM/SF site of another franchise')
      const taken = new Set(all.filter((x) => x.type === 'Routine' && x.stage !== 'Rejected').map((x) => `${x.atmId}|${x.eodDate}`))
      let site: any
      let date = ''
      for (let n = 2; n < 60 && !site; n++) {
        date = daysAgo(n)
        site = sites.find((s) => !taken.has(`${s.atmId}|${date}`))
      }
      const slipFileId = await upload('crm', `${key}-counter-slip.pdf`, { purpose: 'eod counter slip', entity: 'EOD' })
      r = expectStatus(
        await as('crm', 'POST', '/eod/records', {
          type: 'Routine', atmId: site.atmId, eodDate: date, ...(site.siteType === 'FFM' ? { category: 'Routine Clearance' } : {}), slipFileId, slipNo: slipNo(key), slipDate: date,
          slipAmountPaise: 4_600_000, declaredCashPaise: 4_600_000, ack: ACK, exceptionalReason: K(key, 'FR mobile app not syncing at the site — CRM raised the EOD from the web on the FR call'),
        }),
        201,
      )
    }
    if (r.stage === 'Exception Review') r = expectStatus(await as('ops', 'POST', `/eod/records/${r.eodId}/review-exception`, { decision: 'Cleared', remark: K(key, 'slip confirmed with CRA') }), 200)
    r = expectStatus(await as('ops', 'POST', `/eod/records/${r.eodId}/verify`, { remark: K(key, 'web entry checked against the counter slip — docket issued') }), 200)
    eq(r.stage, 'Docket Generated', 'stage')
    return `${r.eodId} ${r.atmId} (${r.frId}) ${r.eodDate} ${r.stage} ${r.docket?.no}`
  }, { soft: true })
  await step('Admin controlled correction of an approved (locked) EOD → v2 (admin)', async () => {
    const key = 'eod-correct'
    const approved = (await allPages('admin', '/eod/records?stage=Approved')) as any[]
    const done = approved.find((x) => (x.corrections ?? []).some((c: any) => hasKey(c.reason, key)))
    if (done) throw new Already(`${done.eodId} v${done.version} (${done.corrections.length} correction(s))`)
    const adminId = (await me('admin')).userId
    const r = approved.find((x) => hasKey(x.counterSlip?.slipNo, 'eod-oct') || String(x.counterSlip?.slipNo ?? '').startsWith(slipNo('eod-oct'))) ?? approved.find((x) => x.trail?.createdBy !== adminId && x.trail?.submittedBy !== adminId)
    if (!r) throw new Skip('no approved EOD record to correct')
    const changes = r.cash ? { cashRemarks: K(key, 'cash count re-confirmed against the CRA hand-over sheet') } : { slipNo: `${r.counterSlip.slipNo}-C` }
    const out = expectStatus(await as('admin', 'POST', `/eod/records/${r.eodId}/correct`, { changes, reason: K(key, 'remarks missed at acknowledgement — corrected after Operations review') }), 200)
    eq(out.status, 'Locked', 'status')
    return `${out.eodId} v${out.version}: ${out.corrections.map((c: any) => c.label).join(', ')}`
  }, { soft: true })
}

/* ═══════════════════════════ Monthly EOD (last month) ═══════════════════════════ */
async function eodMonthlyFlow() {
  const step = flowRunner('ops.eodMonthly')
  const month = monthsAgo(1)
  let atm = ''
  await step(`Monthly EOD ${month} on the franchisee CRM site: review → correct → reconcile → verify → approve`, async () => {
    atm = (await frSfCrm()).atmId
    const url = `/eod/monthly/${atm}/${month}`
    let m = expectStatus(await as('ops', 'GET', url), 200)
    if (m.status === 'Approved') throw new Already(`${m.monthlyId} Approved (${m.meta?.corrections?.length ?? 0} correction(s))`)
    if (!(m.days ?? []).some((d: any) => d.eodAcknowledged)) throw new Skip(`no CRM EOD cash acknowledgement on ${atm} in ${month} yet (ops.eod [eod-oct] not done)`)
    for (let i = 0; i < 10 && m.status !== 'Approved'; i++) {
      const reviews = m.meta?.reviews ?? []
      if (!reviews.some((x: any) => hasKey(x.text, 'meod-review'))) {
        m = expectStatus(await as('finance', 'POST', `${url}/review`, { text: K('meod-review', `${m.mismatchDays} day(s) differ: EOD acknowledgement vs Cash Loading Master — checking with FR`) }), 200)
        continue
      }
      const bad = (m.days ?? []).find((d: any) => d.mismatch)
      if (bad) {
        for (const f of ['loaded', 'closing'] as const)
          if (bad.eod[f] !== bad.source[f])
            m = expectStatus(await as('ops', 'POST', `${url}/correct`, { date: bad.date, field: f, valuePaise: bad.source[f], reason: K('meod-correct', `EOD ${f} aligned to Cash Loading Master — FR acknowledged a partial amount`) }), 200)
        const still = (m.days ?? []).find((d: any) => d.date === bad.date && d.mismatch)
        if (still) m = expectStatus(await as('ops', 'POST', `${url}/accept`, { date: bad.date, reason: K('meod-accept', 'residual difference accepted — CRA rounding') }), 200)
        continue
      }
      if (!m.meta?.reconciledBy && !m.meta?.verifiedBy && !reviews.some((x: any) => x.kind === 'Reconcile')) {
        m = expectStatus(await as('finance', 'POST', `${url}/reconcile`, { text: K('meod-reconcile', 'all days match after correction — reconciled by Finance') }), 200)
        continue
      }
      if (!m.meta?.verifiedBy) {
        m = expectStatus(await as('crm', 'POST', `${url}/verify`), 200)
        continue
      }
      m = expectStatus(await as('admin', 'POST', `${url}/approve`), 200)
    }
    eq(m.status, 'Approved', 'monthly status')
    return `${m.monthlyId} Approved · days ${m.days?.length} · corrections ${m.meta?.corrections?.length ?? 0} · reviews ${m.meta?.reviews?.length ?? 0}`
  }, { soft: true })
  await step(`Monthly EOD ${month} on a Full Funding mismatch site → Under Review (Finance note)`, async () => {
    const list = expectStatus(await as('ops', 'GET', `/eod/monthly?month=${month}&limit=200`), 200).items as any[]
    const mine = list.find((x) => (x.meta?.reviews ?? []).some((r: any) => hasKey(r.text, 'meod-under-review')))
    if (mine) throw new Already(`${mine.monthlyId} ${mine.status}`)
    const pick = list.find((x) => x.funding === 'Full Funding' && x.status === 'Mismatch' && x.atmId !== atm)
    if (!pick) throw new Skip(`no Full Funding site with an open mismatch in ${month}`)
    const m = expectStatus(await as('finance', 'POST', `/eod/monthly/${pick.atmId}/${month}/review`, { text: K('meod-under-review', 'daily CBR closing differs from master — awaiting CRA closing report') }), 200)
    return `${m.monthlyId} ${m.status} · ${m.mismatchDays} mismatch day(s)`
  }, { soft: true })
  await step(`Monthly EOD ${month} on another mismatch site → difference accepted by Operations (Corrected)`, async () => {
    const list = expectStatus(await as('ops', 'GET', `/eod/monthly?month=${month}&limit=200`), 200).items as any[]
    const mine = list.find((x) => (x.meta?.accepted ?? []).some((a: any) => hasKey(a.reason, 'meod-accepted')))
    if (mine) throw new Already(`${mine.monthlyId} ${mine.status}`)
    const pick = list.find((x) => x.status === 'Mismatch' && x.atmId !== atm && !(x.meta?.reviews ?? []).length)
    if (!pick) throw new Skip(`no untouched site with an open mismatch in ${month}`)
    const full = expectStatus(await as('ops', 'GET', `/eod/monthly/${pick.atmId}/${month}`), 200)
    const day = (full.days ?? []).find((d: any) => d.mismatch)
    check(day, 'no mismatch day')
    const m = expectStatus(await as('ops', 'POST', `/eod/monthly/${pick.atmId}/${month}/accept`, { date: day.date, reason: K('meod-accepted', 'difference is the CRA overage booked next morning — accepted') }), 200)
    return `${m.monthlyId} ${m.status} · accepted ${day.date}`
  }, { soft: true })
}

/* ═══════════════════════════ Forecasts (cash + ALF) ═══════════════════════════ */
async function forecastFlow() {
  const step = flowRunner('ops.forecast')
  const cashSc = [
    { key: 'fc-approved', kind: 'FFM', atm: async () => (await frFfm('NCR')).atmId, to: 'approve', mb: 32_000_000, disp: 21_000_000, today: 40_000_000, req: 50_000_000, cra: 'CMS', text: 'salary-week demand — revised indent ₹5,00,000 in ₹500 notes' },
    { key: 'fc-rejected', kind: 'BM', atm: async () => 'DXDL70336', to: 'reject', mb: 18_000_000, disp: 9_000_000, today: 20_000_000, req: 35_000_000, cra: 'SIS', text: 'revised indent raised for a local fair — Admin finds the demand overstated' },
  ] as const
  for (const sc of cashSc)
    await step(`cash forecast [${sc.key}] → ${sc.to === 'approve' ? 'Approved' : 'Rejected'}`, async () => {
      const all = expectStatus(await as('finance', 'GET', `/forecast/cash?kind=${sc.kind}`), 200).items as any[]
      let f = all.find((x) => hasKey(x.reason, sc.key))
      const want = sc.to === 'approve' ? 'Approved' : 'Rejected'
      if (f?.status === want) throw new Already(`${f.forecastId} ${f.status} by ${f.checkerName}`)
      const atmId = await sc.atm()
      if (!f)
        for (let n = -1; n >= -7 && !f; n--) {
          const r = await as('finance', 'POST', '/forecast/cash', { kind: sc.kind, date: daysAgo(n), atmId, craFeasibility: sc.cra, morningBalancePaise: sc.mb, dispensedPaise: sc.disp, todaysIndentPaise: sc.today, requiredIndentPaise: sc.req, reason: K(sc.key, sc.text) })
          if (r.status === 201) f = r.body
          else if (r.body?.error?.code !== 'DUPLICATE_FORECAST') expectStatus(r, 201)
        }
      check(f, 'no free forecast date in the next week')
      if (f.status === 'Draft') eq(expectStatus(await as('finance', 'POST', '/forecast/cash/submit', { ids: [f.forecastId] }), 200).updated?.[0], f.forecastId, 'submitted')
      const b = expectStatus(await as('admin', 'POST', `/forecast/cash/${sc.to}`, { ids: [f.forecastId] }), 200)
      eq(b.updated?.[0], f.forecastId, `${sc.to}d (skipped: ${JSON.stringify(b.skipped)})`)
      return `${f.forecastId} ${sc.kind} ${atmId} ${f.date} → ${want}`
    }, { soft: true })

  const alfSc = [
    { key: 'alffc-approved', start: '2026-11-28', rev: '2026-12-04', amt: 30_000_000, to: ['approve'], want: 'Approved', text: 'weekly ALF for month-end salary demand' },
    { key: 'alffc-rejected', start: '2026-12-05', rev: '2026-12-11', amt: 45_000_000, to: ['reject'], want: 'Rejected', text: 'weekly ALF — rejected, previous ALF not yet reversed' },
    { key: 'alffc-reversed', start: '2026-12-12', rev: '2026-12-18', amt: 20_000_000, to: ['approve', 'reverse'], want: 'Reversed', text: 'weekly ALF for the bank holiday — reversed early, FR funded itself' },
  ] as const
  for (const sc of alfSc)
    await step(`ALF forecast [${sc.key}] → ${sc.want}`, async () => {
      const atmId = (await frSfCrm()).atmId
      const all = expectStatus(await as('finance', 'GET', `/forecast/alf?atmId=${atmId}`), 200).items as any[]
      let f = all.find((x) => hasKey(x.purpose, sc.key))
      if (f?.status === sc.want) throw new Already(`${f.alfFcId} ${f.status}${f.checkerName ? ` by ${f.checkerName}` : ''}`)
      f ??= expectStatus(await as('finance', 'POST', '/forecast/alf', { atmId, type: 'Weekly', start: sc.start, reversal: sc.rev, amountPaise: sc.amt, purpose: K(sc.key, sc.text) }), 201)
      if (f.status === 'Draft') eq(expectStatus(await as('finance', 'POST', '/forecast/alf/submit', { ids: [f.alfFcId] }), 200).updated?.[0], f.alfFcId, 'submitted')
      for (const to of sc.to) {
        const cur = (expectStatus(await as('finance', 'GET', `/forecast/alf?atmId=${atmId}`), 200).items as any[]).find((x) => x.alfFcId === f.alfFcId)
        if ((to === 'approve' && ['Approved', 'Reversed'].includes(cur.status)) || (to === 'reverse' && cur.status === 'Reversed')) continue
        const b = expectStatus(await as('admin', 'POST', `/forecast/alf/${to}`, { ids: [f.alfFcId] }), 200)
        eq(b.updated?.[0], f.alfFcId, `${to} (skipped: ${JSON.stringify(b.skipped)})`)
      }
      return `${f.alfFcId} ${atmId} ${sc.start}→${sc.rev} ${sc.want}`
    }, { soft: true })
}

/* ═══════════════════════════ Ops intel: RP rolls + HAMP ═══════════════════════════ */
async function intelFlow() {
  const step = flowRunner('ops.intel')
  const rpAll = async () => allPages('ops', '/ops-intel/rp-rolls')
  const rpSc = [
    { key: 'rp-delivered', atm: async () => (await frSfCrm()).atmId, challan: 'DC/RP/DEMO/2611/01', courier: 'Blue Dart', docket: 'BD77120045', rolls: 20, d: 6, status: 'Delivered', doc: true, text: 'received by FR in good condition, POD attached' },
    { key: 'rp-rto', atm: async () => (await frFfm('NCR')).atmId, challan: 'DC/RP/DEMO/2611/02', courier: 'DTDC', docket: 'D45123987', rolls: 12, d: 9, status: 'RTO', doc: false, text: 'shop closed on three delivery attempts — returned to origin' },
  ] as const
  for (const sc of rpSc)
    await step(`RP rolls [${sc.key}] → ${sc.status} (frNumber, remarks, document)`, async () => {
      let r = (await rpAll()).find((x) => hasKey(x.remarks, sc.key))
      if (r?.deliveryStatus === sc.status) throw new Already(`${r.rpId} ${r.deliveryStatus}`)
      if (!r) {
        const documentFileId = sc.doc ? await upload('ops', `${sc.key}-pod.pdf`, { purpose: 'rp-roll-pod', entity: 'RpRoll' }) : undefined
        r = expectStatus(
          await as('ops', 'POST', '/ops-intel/rp-rolls', {
            atmOrSite: await sc.atm(), hubLocation: 'LUCKNOW - HUB100', frNumber: '9839012345', despatchChallanNo: sc.challan, courierName: sc.courier, docketNo: sc.docket, rolls: sc.rolls,
            dispatchDate: daysAgo(sc.d), deliveryStatus: 'In Transit', remarks: K(sc.key, 'dispatched from hub, tracking shared with FR'), ...(documentFileId ? { documentFileId } : {}),
          }),
          201,
        )
      }
      r = expectStatus(await as('ops', 'PATCH', `/ops-intel/rp-rolls/${r.rpId}`, { deliveryStatus: sc.status, deliveryStatusDate: daysAgo(sc.d - 3), remarks: K(sc.key, sc.text) }), 200)
      return `${r.rpId} ${r.atmId} ${r.deliveryStatus}${r.documentFileId ? ` doc ${r.documentFileId}` : ''}`
    }, { soft: true })

  await step('RP rolls [rp-deleted] duplicate dispatch soft-deleted by Admin (deleteReason)', async () => {
    const audit = expectStatus(await as('admin', 'GET', '/audit?entity=RpRoll&q=rp-deleted&limit=20'), 200).items as any[]
    const del = audit.find((a) => /deleted/.test(a.action ?? '') && hasKey(a.detail, 'rp-deleted'))
    if (del) throw new Already(`${del.ref} soft-deleted`)
    let r = (await rpAll()).find((x) => hasKey(x.remarks, 'rp-deleted'))
    r ??= expectStatus(
      await as('ops', 'POST', '/ops-intel/rp-rolls', {
        atmOrSite: (await frFfm('Perto')).atmId, hubLocation: 'LUCKNOW - HUB100', frNumber: '9839012345', despatchChallanNo: 'DC/RP/DEMO/2611/03', courierName: 'DTDC', docketNo: 'D45123990', rolls: 10,
        dispatchDate: daysAgo(5), deliveryStatus: 'Dispatched', remarks: K('rp-deleted', 'entered twice from the hub sheet'),
      }),
      201,
    )
    expectStatus(await as('admin', 'DELETE', `/ops-intel/rp-rolls/${r.rpId}`, { reason: K('rp-deleted', 'duplicate of DC/RP/DEMO/2611/02 — entered twice from the hub sheet') }), 204)
    check(!(await rpAll()).some((x) => x.rpId === r.rpId), 'deleted row still listed')
    return `${r.rpId} soft-deleted`
  }, { soft: true })

  await step('HAMP rows with remarks (new CRM row + status follow-up)', async () => {
    const all = await allPages('ops', '/ops-intel/hamp')
    let h = all.find((x) => hasKey(x.remarks, 'hamp-crm'))
    if (h?.status === 'Hamp Updated') throw new Already(`${h.hampId} ${h.status}`)
    const site = await frSfCrm()
    h ??= expectStatus(await as('ops', 'POST', '/ops-intel/hamp', { type: 'CRM', spoc: 'Sunil Yadav', atmOrSite: site.atmId, cbrDate: daysAgo(3), counterDate: daysAgo(3), status: 'Counter Not Received', remarks: K('hamp-crm', 'counter report not received from FR, reminder sent on WhatsApp'), date: daysAgo(2) }), 201)
    h = expectStatus(await as('ops', 'PATCH', `/ops-intel/hamp/${h.hampId}`, { status: 'Hamp Updated', counterDate: daysAgo(1), remarks: K('hamp-crm', 'counter report received next day, HAMP updated') }), 200)
    return `${h.hampId} ${h.atmId} ${h.status}`
  }, { soft: true })
  await step('HAMP row [hamp-atm] left open with remarks', async () => {
    const all = await allPages('ops', '/ops-intel/hamp')
    const h0 = all.find((x) => hasKey(x.remarks, 'hamp-atm'))
    if (h0) throw new Already(`${h0.hampId} ${h0.status}`)
    const h = expectStatus(await as('ops', 'POST', '/ops-intel/hamp', { type: 'ATM', spoc: 'Kiran Rao', atmOrSite: (await frFfm('NCR')).atmId, cbrDate: daysAgo(1), status: 'Discussion Pending at FR End', remarks: K('hamp-atm', 'FR disputes the dispense figure, call scheduled'), date: daysAgo(1) }), 201)
    return `${h.hampId} ${h.status}`
  }, { soft: true })
}

/* ═══════════════════════════ Operations permission override ═══════════════════════════ */
async function opsPermFlow() {
  const step = flowRunner('ops.perm')
  await step('Super Admin grants EMP-006 Sunil Yadav "Analyze" on Forecasting (DEMO reason)', async () => {
    const s = expectStatus(await as('sa', 'GET', '/ops-permissions'), 200)
    const hit = (s.overrides ?? []).find((o: any) => hasKey(o.reason, 'opsperm-grant'))
    if (hit) throw new Already(`${hit.id ?? ''} ${hit.employeeId} ${hit.effect} ${hit.module}/${hit.action}`)
    const b = expectStatus(await as('sa', 'POST', '/ops-permissions/overrides', { employeeId: 'EMP-006', module: 'Forecasting', action: 'Analyze', effect: 'Grant', reason: K('opsperm-grant', 'covering cash forecasting for the UP cluster while Finance executive is on leave') }), 201)
    check(b.id && hasKey(b.reason, 'opsperm-grant'), 'override not stored')
    const eff = expectStatus(await as('sa', 'GET', '/ops-permissions/employees/EMP-006'), 200)
    return `${b.id} EMP-006 Grant Forecasting/Analyze → effective ${JSON.stringify(eff.modules?.Forecasting)}`
  }, { soft: true })
}

export const flows: Flows = {
  'ops.cbr': () => cashFlow('cbr'),
  'ops.cbrDaily': cbrDailyFlow,
  'ops.cl': () => cashFlow('cl'),
  'ops.alf': alfFlow,
  'ops.eod': eodFlow,
  'ops.eodMonthly': eodMonthlyFlow,
  'ops.forecast': forecastFlow,
  'ops.intel': intelFlow,
  'ops.perm': opsPermFlow,
}
