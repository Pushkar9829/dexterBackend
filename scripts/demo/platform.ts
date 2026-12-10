// Platform section of the demo data (npm run seed:demo -- --only plat): transfers & exits, employee exit with a
// replacement, Site Master maker-checker changes, franchise entity / status changes, extra demo users in varied
// security states (blocked, unblocked, MFA reset, locked, OTP-restricted, password changed, device approved /
// rejected, refreshed session), push tokens, read notifications, handled security alerts and email templates with
// cc / bcc.
//
// Everything runs through the real API as the right persona. Records live in a deliberately quiet corner of the
// network (Telangana franchises / sites, never FR-UP-00305), free text is tagged DEMO, and every flow first checks
// whether its target state already exists (re-runs report DONE instead of duplicating).
import {
  Already, Skip, allPages, as, check, daysAgo, demo, eq, expectError, expectStatus, flowRunner, http, me,
  type Flows, type Persona, type Res,
} from './lib.js'

/* ─────────────────────────── fixed demo picks (Telangana — away from FR-UP-00305) ─────────────────────────── */
const PERSONA_FR = 'FR-UP-00305'
const TRF = { subject: 'FR-TS-94781', sites: ['SITE-TS-0435', 'SITE-TS-0436'], target: 'FR-TS-85864' }
const EXIT = { frId: 'FR-TS-72992', networkTo: 'FR-TS-86518' } // Master franchise → its network moves to another MF
const FR_ENTITY = 'FR-TS-00158' // Individual → Private Limited
const FR_HOLD = 'FR-TS-00362' // Active → Hold (left on hold)
const FR_REACTIVATED = 'FR-TS-01003' // Active → Inactive → Active
const SITE = {
  account: 'SITE-TS-0421', // account re-mapping (accountHistory) + settlement Stopped approved, Active rejected
  settlementPending: 'SITE-TS-0422', // settlement change left awaiting approval (settlementRequest)
  payout: 'SITE-TS-0417', // payout mapped, re-mapped (payoutHistory), third change pending (payoutRequest)
  payoutRejected: 'SITE-TS-0418', // payout change rejected
  people: 'SITE-TS-0379', // engineer + manager reassignment (engineerHistory, managerHistory)
}

/** Extra demo logins (never personas). Passwords are known so the demo can sign in with them. */
const TEMP_PASSWORD = 'Demo#Temp2026!'
const NEW_PASSWORD = 'Demo#Pass2026!'
const USERS = {
  u1: { email: 'demo.user1@dexterindia.in', name: 'Harish Kulkarni', mobile: '7000012301', role: 'Operations Team' },
  u2: { email: 'demo.user2@dexterindia.in', name: 'Swati Deshpande', mobile: '7000012302', role: 'MIS Team' },
  u3: { email: 'demo.user3@dexterindia.in', name: 'Imran Qureshi', mobile: '7000012303', role: 'Project Team' },
  u4: { email: 'demo.user4@dexterindia.in', name: 'Lavanya Reddy', mobile: '7000012304', role: 'Finance Team' },
} as const
const EMPS = {
  e1: { email: 'demo.emp1@dexterindia.in', name: 'Nitin Bhosale', mobile: '7000022301', designation: 'Operations Executive', department: 'Operations', reportsTo: 'EMP-003' },
  e2: { email: 'demo.emp2@dexterindia.in', name: 'Pooja Raghavan', mobile: '7000022302', designation: 'CRM Executive', department: 'Operations', reportsTo: 'EMP-003' },
}

/* ─────────────────────────── helpers ─────────────────────────── */
const ok = (r: Res, ...codes: number[]) => expectStatus(r, ...(codes.length ? codes : [200]))
const getSite = async (siteId: string) => ok(await as('admin', 'GET', `/sites/${siteId}`)).site as any
const findUser = async (email: string) => {
  const items = (ok(await as('admin', 'GET', `/users?q=${encodeURIComponent(email)}&limit=5`)).items ?? []) as any[]
  return items.find((u) => u.email === email)
}
const findEmployee = async (email: string) => {
  const items = (ok(await as('admin', 'GET', `/employees?q=${encodeURIComponent(email)}&limit=5`)).items ?? []) as any[]
  return items.find((e) => e.email === email)
}
async function ensureUser(key: keyof typeof USERS) {
  const u = USERS[key]
  const found = await findUser(u.email)
  if (found) return found
  const b = ok(await as('admin', 'POST', '/users', { name: u.name, email: u.email, mobile: u.mobile, role: u.role, temporaryPassword: TEMP_PASSWORD }), 201)
  return b.user
}
const wrongCode = (code?: string) => String((Number(code ?? '0') + 500_001) % 1_000_000).padStart(6, '0')

/**
 * Full sign-in for an extra demo user on a given device, completing MFA / device OTP (dev echo), session transfer and
 * the forced password change (when `newPassword` is given). Returns the final `done` body (accessToken, refreshToken).
 */
async function signInDemo(identity: string, password: string, deviceId: string, deviceName: string, platform: string, newPassword?: string) {
  let r = await http('POST', '/auth/login', { body: { identity, password, deviceId, deviceName, platform, location: 'Hyderabad, Telangana' }, deviceId })
  const steps: string[] = []
  for (let i = 0; i < 8; i++) {
    const b = ok(r)
    steps.push(b.step)
    switch (b.step) {
      case 'done':
        return { ...b, steps }
      case 'mfa':
      case 'device_verification':
        check(b.otp?.devOtp, `${identity}: ${b.step} without dev OTP echo`)
        r = await http('POST', b.step === 'mfa' ? '/auth/mfa/verify' : '/auth/device/verify', { body: { challengeId: b.challengeId, code: b.otp.devOtp }, deviceId })
        break
      case 'session_conflict':
        r = await http('POST', '/auth/session/transfer', { body: { challengeId: b.challengeId }, deviceId })
        break
      case 'password_change':
        if (!newPassword) throw new Error(`${identity}: password change required`)
        r = await http('POST', '/auth/password/change-on-login', { body: { challengeId: b.challengeId, newPassword }, deviceId })
        break
      default:
        throw new Error(`${identity}: unexpected step ${b.step}`)
    }
  }
  throw new Error(`${identity}: sign-in did not finish (${steps.join(' → ')})`)
}

/* ─────────────────────────── flows ─────────────────────────── */
export const flows: Flows = {
  /** Email templates: internal cc / bcc on the Finance templates so the Master Data finance emails below carry them. */
  'plat.templates': async () => {
    const step = flowRunner('plat.templates')
    const want: Record<string, { cc: string[]; bcc: string[] }> = {
      FIN_SUBMIT: { cc: ['finance.controller@dexterindia.in'], bcc: [] },
      FIN_APPROVE: { cc: ['finance.controller@dexterindia.in'], bcc: ['audit.desk@dexterindia.in'] },
    }
    for (const [code, w] of Object.entries(want)) {
      await step(`${code}: cc ${w.cc.join(', ')}${w.bcc.length ? ` · bcc ${w.bcc.join(', ')}` : ''}`, async () => {
        const t = ok(await as('admin', 'GET', `/workflow/templates/${code}`))
        if (JSON.stringify(t.cc ?? []) === JSON.stringify(w.cc) && JSON.stringify(t.bcc ?? []) === JSON.stringify(w.bcc)) throw new Already(`v${t.version} already has cc/bcc`)
        const u = ok(await as('admin', 'PATCH', `/workflow/templates/${code}`, { ...w, note: demo('Finance controller copied on Master Data finance approvals; audit desk in bcc') }))
        return `v${u.version}`
      })
    }
  },

  /** Selected-sites transfer FR-TS-94781 → FR-TS-85864 through every stage (NOC, acceptance, CRM verify, SA approve). */
  'plat.transfers': async () => {
    const step = flowRunner('plat.transfers')
    let t: any
    await step('find / raise the DEMO selected-sites transfer (Project Head)', async () => {
      const items = (ok(await as('ph', 'GET', `/transfers?subjectId=${TRF.subject}&q=DEMO&limit=20`)).items ?? []) as any[]
      t = items.find((x) => x.scope === 'Selected Sites' && x.status !== 'Rejected')
      if (t) return `${t.transferId} found at stage ${t.stage} (${t.status})`
      const open = ok(await as('ph', 'GET', `/transfers?subjectId=${TRF.subject}&limit=20`)).items.find((x: any) => ['Pending', 'Under Review', 'Approved'].includes(x.status))
      if (open) throw new Skip(`${TRF.subject} already has a non-demo open transfer ${open.transferId}`)
      t = ok(
        await as('ph', 'POST', '/transfers', {
          type: 'FR to FR/MF', subjectIds: [TRF.subject], scope: 'Selected Sites', next: { kind: 'Company' }, siteIds: TRF.sites, targetFrId: TRF.target,
          reason: demo('Two Hyderabad sites handed over to the neighbouring franchise, which already services the cluster'), effectiveDate: daysAgo(-7),
          documents: { requestLetter: 'Request_letter_FR-TS-94781.pdf', supporting: ['Site_handover_list.pdf'] }, emailRef: 'CRM/2026/DEMO-TRF-01',
          correspondence: demo('Both franchisees confirmed the handover by email; cash-loading agency unchanged'),
        }),
        201,
      )
      return `${t.transferId} raised`
    })
    if (!t) return step.stop('no transfer')
    if (t.status === 'Completed') {
      await step('transfer completed', async () => {
        throw new Already(`${t.transferId} Completed (crm verified by ${t.crmVerifiedBy})`)
      })
      return
    }
    await step('NOC submitted (Project Head)', async () => {
      if (t.stage > 1) throw new Already('NOC stage passed')
      t = ok(await as('ph', 'POST', `/transfers/${t.transferId}/noc`, { noc: 'NOC_FR-TS-94781_signed.pdf' }))
    })
    await step('new parent acceptance (Project Head)', async () => {
      if (t.stage > 2) throw new Already('accepted')
      t = ok(await as('ph', 'POST', `/transfers/${t.transferId}/accept`, { remark: demo('FR-TS-85864 accepted both sites on call') }))
    })
    await step('CRM verification (Sub-Admin, maker-checker)', async () => {
      if (t.stage > 3) throw new Already('verified')
      // CRM (Sub-Admin) first; the live role rights may withhold Franchise → Approve from Sub-Admin, then Admin verifies
      const body = { remark: demo('Site list and NOC verified against CRM records') }
      let who: Persona = 'crm'
      let r = await as('crm', 'POST', `/transfers/${t.transferId}/verify`, body)
      if (r.status === 403) {
        who = 'admin'
        r = await as('admin', 'POST', `/transfers/${t.transferId}/verify`, body)
      }
      t = ok(r)
      eq(t.crmVerifiedByUserId, (await me(who)).userId, 'crmVerifiedByUserId')
      return `verified by ${t.crmVerifiedBy}${who === 'admin' ? ' (Sub-Admin lacks Franchise → Approve in the live role rights)' : ''}`
    })
    await step('final approval (Super Admin) → sites move', async () => {
      t = ok(await as('sa', 'POST', `/transfers/${t.transferId}/approve`, { remark: demo('Approved – effective next week') }))
      eq(t.status, 'Completed', 'transfer status')
      return `${t.transferId}: sites moved ${t.result?.sitesMoved?.join(', ')}`
    })
    await step('sites carry franchiseHistory', async () => {
      for (const id of TRF.sites) {
        const s = await getSite(id)
        eq(s.frId, TRF.target, `${id} frId`)
        check(s.franchiseHistory?.some((h: any) => h.transferId === t.transferId), `${id} franchiseHistory missing ${t.transferId}`)
      }
    })
  },

  /** Exit of a Master franchise with its network moved to another MF (approved by Super Admin). */
  'plat.exits': async () => {
    const step = flowRunner('plat.exits')
    let e: any
    await step('find / request the DEMO exit (Project Head)', async () => {
      const items = (ok(await as('ph', 'GET', `/exits?frId=${EXIT.frId}&limit=20`)).items ?? []) as any[]
      e = items.find((x) => String(x.reason).startsWith('DEMO') && x.status !== 'Rejected')
      if (e) return `${e.exitId} found (${e.status})`
      const kids = ok(await as('ph', 'GET', `/franchises/${EXIT.frId}/children`)).items as any[]
      if (kids.some((k) => k.frId === PERSONA_FR)) throw new Skip(`${EXIT.frId} is the parent of ${PERSONA_FR}`)
      e = ok(await as('ph', 'POST', '/exits', { frId: EXIT.frId, reason: demo('Master franchisee retiring; network handed over to a Telangana MF'), networkTo: { kind: 'MF', id: EXIT.networkTo } }), 201)
      return `${e.exitId} requested (${kids.length} child franchise(s))`
    })
    if (!e) return step.stop('no exit')
    if (e.status === 'Exited') {
      await step('exit approved', async () => {
        throw new Already(`${e.exitId} Exited, approved by ${e.approvedBy}`)
      })
      return
    }
    await step('exit checklist complete (settlement, documents, NOC)', async () => {
      if (e.settlementCleared && e.documentsReturned && e.nocIssued) throw new Already('checklist complete')
      e = ok(await as('ph', 'PATCH', `/exits/${e.exitId}/checklist`, { settlementCleared: true, documentsReturned: true, nocIssued: true }))
    })
    await step('final approval (Super Admin) → network remapped', async () => {
      e = ok(await as('sa', 'POST', `/exits/${e.exitId}/approve`, { remark: demo('Settlement cleared, NOC issued — exit approved') }))
      eq(e.status, 'Exited', 'exit status')
      check(e.approvedByUserId && e.decidedAt, 'approvedByUserId / decidedAt missing')
      return `${e.exitId}: remapped ${e.result?.remapped?.join(', ') || 'none'} → ${EXIT.networkTo}`
    })
  },

  /** Two new employees; one's manager changes, then the other exits with the first as replacement. */
  'plat.empExit': async () => {
    const step = flowRunner('plat.empExit')
    let e1: any, e2: any
    await step('create demo employees (with mobile, reportsTo)', async () => {
      e1 = await findEmployee(EMPS.e1.email)
      e2 = await findEmployee(EMPS.e2.email)
      const made: string[] = []
      if (!e1) {
        e1 = ok(await as('admin', 'POST', '/employees', EMPS.e1), 201)
        made.push(e1.employeeId)
      }
      if (!e2) {
        e2 = ok(await as('admin', 'POST', '/employees', EMPS.e2), 201)
        made.push(e2.employeeId)
      }
      if (!made.length) throw new Already(`${e1.employeeId}, ${e2.employeeId} exist`)
      return `created ${made.join(', ')}`
    })
    if (!e1 || !e2) return step.stop('employees missing')
    await step(`reporting line change: ${EMPS.e2.name} → ${EMPS.e1.name}`, async () => {
      if (e2.reportsToHistory?.length > 1 || e1.status === 'Exited') throw new Already('reportsToHistory already has the change')
      e2 = ok(await as('admin', 'PATCH', `/employees/${e2.employeeId}`, { reportsTo: e1.employeeId, reason: demo('CRM desk now reports to the Operations executive') }))
    })
    await step(`exit ${EMPS.e1.name} with ${EMPS.e2.name} as replacement`, async () => {
      if (e1.status === 'Exited') throw new Already(`${e1.employeeId} exited, replaced by ${e1.replacedBy}`)
      const b = ok(await as('admin', 'POST', `/employees/${e1.employeeId}/exit`, { replacementId: e2.employeeId, reason: demo('Resigned – relocating to Pune') }))
      eq(b.employee.replacedBy, e2.employeeId, 'replacedBy')
      return `${e1.employeeId} → ${e2.employeeId} (${b.tasksReassigned} task(s) moved)`
    })
  },

  /** Site Master maker-checker changes: Finance (Priya) makes, Admin / Super Admin decide. */
  'plat.siteChanges': async () => {
    const step = flowRunner('plat.siteChanges')
    await step(`${SITE.account}: account re-mapped + approved (accountHistory)`, async () => {
      const s = await getSite(SITE.account)
      if (s.accountHistory?.length) throw new Already(`${s.accountHistory.length} previous mapping(s) kept`)
      if (s.account?.approval === 'Pending' && s.account?.mappedBy) throw new Skip('a pending mapping by someone else is open')
      ok(await as('finance', 'PUT', `/sites/${SITE.account}/account`, { type: 'HDFC', bank: 'HDFC Bank', holder: 'Deccan ATM Services', accountNo: '50100481234567', ifsc: 'HDFC0001234', branch: 'Hyderabad Banjara Hills' }))
      // 09.12.2026: the Master Data account approval was removed (Finance › Settlement account approves); older APIs still have it
      const r = await as('admin', 'POST', `/sites/${SITE.account}/account/decision`, { decision: 'Approved', remark: demo('Cancelled cheque matches the new account') })
      const d = r.status === 404 ? await getSite(SITE.account) : ok(r)
      return `account ${d.account?.approval ?? 'Approved'}, settlement ${d.account?.settlement ?? ''}`
    }, { soft: true })
    await step(`${SITE.account}: settlement → Stopped approved, → Active rejected (settlementHistory)`, async () => {
      const s = await getSite(SITE.account)
      if ((s.settlementHistory?.length ?? 0) >= 2) throw new Already(`${s.settlementHistory.length} decisions in history`)
      if (s.settlementRequest) throw new Skip(`a settlement request to ${s.settlementRequest.to} is already pending`)
      if (!s.settlementHistory?.length) {
        if (s.account?.settlement === 'Stopped') throw new Skip('settlement already Stopped')
        ok(await as('finance', 'POST', `/sites/${SITE.account}/account/settlement`, { status: 'Stopped', reason: demo('Bank flagged a mismatch in the holder name; stop settlements until re-KYC') }))
        ok(await as('admin', 'POST', `/sites/${SITE.account}/account/settlement/decision`, { decision: 'Approved', remark: demo('Stopped pending re-KYC') }))
      }
      ok(await as('finance', 'POST', `/sites/${SITE.account}/account/settlement`, { status: 'Active', reason: demo('Re-KYC documents received from the franchisee') }))
      ok(await as('sa', 'POST', `/sites/${SITE.account}/account/settlement/decision`, { decision: 'Rejected', remark: demo('Bank confirmation letter still awaited') }))
      return 'Stopped approved, Active rejected'
    })
    await step(`${SITE.settlementPending}: settlement change left awaiting approval (settlementRequest)`, async () => {
      const s = await getSite(SITE.settlementPending)
      if (s.settlementRequest) throw new Already(`request to ${s.settlementRequest.to} pending`)
      if (!s.account) throw new Skip('site has no account mapping')
      const to = s.account.settlement === 'Stopped' ? 'Pending' : 'Stopped'
      ok(await as('finance', 'POST', `/sites/${SITE.settlementPending}/account/settlement`, { status: to, reason: demo('Franchisee disputes two months of commission; hold settlements') }))
      return `→ ${to} pending`
    })
    await step(`${SITE.payout}: payout mapped, re-mapped (payoutHistory), third change pending`, async () => {
      let s = await getSite(SITE.payout)
      if (s.payoutRequest && s.payoutHistory?.length) throw new Already(`${s.payoutHistory.length} previous payout mapping(s), change pending`)
      if (s.payoutRequest) throw new Skip('a payout change by someone else is pending')
      const changes = [
        { bank: 'State Bank of India', accountNo: '38201945671', ifsc: 'SBIN0020123' },
        { bank: 'ICICI Bank', accountNo: '624501238877', ifsc: 'ICIC0006245' },
      ]
      if (!s.payoutHistory?.length) {
        for (const [i, c] of changes.entries()) {
          if (i === 0 && s.payout?.accountNo) continue // already has a mapping → one change fills the history
          ok(await as('finance', 'PUT', `/sites/${SITE.payout}/payout`, c), 202)
          ok(await as(i ? 'sa' : 'admin', 'POST', `/sites/${SITE.payout}/payout/decision`, { decision: 'Approved', remark: demo(i ? 'Franchisee moved its current account to ICICI' : 'First payout account verified') }))
        }
      }
      ok(await as('finance', 'PUT', `/sites/${SITE.payout}/payout`, { bank: 'Axis Bank', accountNo: '921020045566778', ifsc: 'UTIB0001567' }), 202)
      s = await getSite(SITE.payout)
      return `history ${s.payoutHistory?.length}, pending → ${s.payoutRequest?.bank}`
    })
    await step(`${SITE.payoutRejected}: payout change rejected`, async () => {
      const s = await getSite(SITE.payoutRejected)
      if (s.payoutRequest) throw new Skip('a payout change is pending')
      if (s.payout?.accountNo === '50200077881234' || s.payout?.bank === 'Kotak Mahindra Bank') throw new Already('demo change already applied')
      // a rejection leaves no trail on the site itself — the audit log is the marker
      const audit = await as('admin', 'GET', `/audit?entity=Site&ref=${SITE.payoutRejected}&limit=100`)
      if (audit.status === 200 && JSON.stringify(audit.body).includes('Payout mapping change rejected')) throw new Already('rejected change in audit')
      ok(await as('finance', 'PUT', `/sites/${SITE.payoutRejected}/payout`, { bank: 'Kotak Mahindra Bank', accountNo: '50200077881234', ifsc: 'KKBK0007461' }), 202)
      ok(await as('admin', 'POST', `/sites/${SITE.payoutRejected}/payout/decision`, { decision: 'Rejected', remark: demo('Account holder name does not match the franchise entity') }))
    })
    await step(`${SITE.people}: engineer + manager reassigned (engineerHistory, managerHistory)`, async () => {
      let s = await getSite(SITE.people)
      if (s.engineerHistory?.length && s.managerHistory?.length) throw new Already('engineer and manager history present')
      if (!s.engineerHistory?.length) {
        if (!s.engineer) ok(await as('ph', 'PUT', `/sites/${SITE.people}/engineer`, { engineerId: 'ENG-2207', name: 'Srinivas Reddy', mobile: '9848012207', type: 'ATM' }))
        ok(await as('ph', 'PUT', `/sites/${SITE.people}/engineer`, { engineerId: 'EMP-014', name: 'Ajay Chauhan', mobile: '9888899900', type: 'ATM' }))
      }
      if (!s.managerHistory?.length) {
        if (!s.manager) ok(await as('ph', 'PUT', `/sites/${SITE.people}/manager`, { managerId: 'RM-106', name: 'Suresh Gupta', empCode: 'DX-EMP-2045', mobile: '9990123455', email: 'suresh.gupta@dexterindia.in', department: 'Project', reportingManager: 'Meera Iyer' }))
        ok(await as('ph', 'PUT', `/sites/${SITE.people}/manager`, { managerId: 'RM-112', name: 'Lakshmi Prasad', empCode: 'DX-EMP-2112', mobile: '9849012112', email: 'lakshmi.prasad@dexterindia.in', department: 'Project', reportingManager: 'Rohit Verma' }))
      }
      s = await getSite(SITE.people)
      return `engineer ${s.engineer?.name}, manager ${s.manager?.name}`
    })
  },

  /** Franchise entity change (entityHistory) and status changes (statusHistory). */
  'plat.franchise': async () => {
    const step = flowRunner('plat.franchise')
    const hist = async (frId: string) => ok(await as('admin', 'GET', `/franchises/${frId}/history`))
    await step(`${FR_ENTITY}: entity Individual → Private Limited`, async () => {
      const h = await hist(FR_ENTITY)
      if (h.entityHistory?.length) throw new Already(`${h.entityHistory.length} entity change(s)`)
      const f = ok(await as('admin', 'GET', `/franchises/${FR_ENTITY}`))
      const to = f.entity === 'Private Limited' ? 'Partnership' : 'Private Limited'
      ok(await as('admin', 'PATCH', `/franchises/${FR_ENTITY}`, { entity: to }))
      return `${f.entity} → ${to}`
    })
    await step(`${FR_HOLD}: Active → Hold`, async () => {
      const h = await hist(FR_HOLD)
      if (h.statusHistory?.some((x: any) => String(x.reason).startsWith('DEMO'))) throw new Already('status change recorded')
      ok(await as('ph', 'POST', `/franchises/${FR_HOLD}/status`, { status: 'Hold', reason: demo('Agreement renewal pending; new sites on hold') }))
    })
    await step(`${FR_REACTIVATED}: Active → Inactive → Active`, async () => {
      const h = await hist(FR_REACTIVATED)
      const mine = (h.statusHistory ?? []).filter((x: any) => String(x.reason).startsWith('DEMO'))
      if (mine.length >= 2) throw new Already('both changes recorded')
      const f = ok(await as('admin', 'GET', `/franchises/${FR_REACTIVATED}`))
      if (f.status === 'Active') ok(await as('ph', 'POST', `/franchises/${FR_REACTIVATED}/status`, { status: 'Inactive', reason: demo('Franchisee unreachable for 30 days') }))
      ok(await as('sa', 'POST', `/franchises/${FR_REACTIVATED}/status`, { status: 'Active', reason: demo('Franchisee back in contact; dues cleared') }))
    })
  },

  /** Extra demo users in varied security states (personas are never touched). */
  'plat.users': async () => {
    const step = flowRunner('plat.users')
    const u: Record<string, any> = {}
    await step('create demo users (admin)', async () => {
      const before = await Promise.all(Object.values(USERS).map((x) => findUser(x.email)))
      for (const k of Object.keys(USERS) as (keyof typeof USERS)[]) u[k] = await ensureUser(k)
      const made = before.filter((x) => !x).length
      if (!made) throw new Already(Object.values(u).map((x) => x.userId).join(', '))
      return `${made} created: ${Object.values(u).map((x) => `${x.userId} ${x.email}`).join(', ')}`
    })
    if (!u.u1) return step.stop('users missing')
    for (const x of Object.values(u)) check(!/^USR-0(0\d|1[01])$/.test(x.userId), `refusing to act on persona ${x.userId}`)

    // u1 — first sign-in with the temporary password → forced change (passwordHistory); laptop approved, tablet rejected;
    // final session refreshed (prevRefreshHash); push token registered.
    const laptop = { id: 'demo-u1-laptop', name: 'Dell Latitude 5440 (demo)', platform: 'Windows' }
    const tablet = { id: 'demo-u1-tablet', name: 'Lenovo Tab M10 (demo)', platform: 'Android' }
    await step(`${USERS.u1.email}: first sign-in, password changed`, async () => {
      const cur = ok(await as('admin', 'GET', `/users/${u.u1.userId}`))
      if (!cur.mustChangePassword) throw new Already('password already changed')
      const b = await signInDemo(USERS.u1.email, TEMP_PASSWORD, laptop.id, laptop.name, laptop.platform, NEW_PASSWORD)
      return b.steps.join(' → ')
    })
    const devices = async () => (ok(await as('admin', 'GET', `/security/devices?userId=${u.u1.userId}&limit=50`)).items ?? []) as any[]
    await step('laptop approved by Admin (decisionNote)', async () => {
      const d = (await devices()).find((x) => x.deviceIdentifier === laptop.id)
      if (!d) throw new Skip('laptop device not registered')
      if (d.status !== 'Pending Approval') throw new Already(`${d.deviceId} ${d.status}`)
      ok(await as('admin', 'POST', `/security/devices/${d.deviceId}/approve`, { note: demo('Company-issued laptop, asset tag DX-LT-0412') }))
      return d.deviceId
    })
    await step('tablet sign-in → device rejected by Super Admin (decisionNote)', async () => {
      let d = (await devices()).find((x) => x.deviceIdentifier === tablet.id)
      if (d && d.status !== 'Pending Approval') throw new Already(`${d.deviceId} ${d.status}`)
      if (!d) {
        await signInDemo(USERS.u1.email, NEW_PASSWORD, tablet.id, tablet.name, tablet.platform)
        d = (await devices()).find((x) => x.deviceIdentifier === tablet.id)
        check(d, 'tablet device not created')
      }
      ok(await as('sa', 'POST', `/security/devices/${d.deviceId}/reject`, { note: demo('Personal tablet — not on the approved device list') }))
      return d.deviceId
    })
    await step('laptop session refreshed (rotated refresh token) + push token', async () => {
      const sessions = (ok(await as('admin', 'GET', `/security/sessions?userId=${u.u1.userId}&limit=50`)).items ?? []) as any[]
      if (sessions.length >= 3) throw new Already(`${sessions.length} sessions`)
      const b = await signInDemo(USERS.u1.email, NEW_PASSWORD, laptop.id, laptop.name, laptop.platform)
      const r = ok(await http('POST', '/auth/refresh', { body: { refreshToken: b.refreshToken }, deviceId: laptop.id }))
      check(r.accessToken && r.refreshToken !== b.refreshToken, 'refresh did not rotate')
      const pushToken = `demo-web-push-${u.u1.userId}-7d3f9a2c41b8e6f0a1b2c3d4`
      ok(await http('POST', '/my/devices/push-token', { token: r.accessToken, body: { token: pushToken, platform: 'Web', deviceId: laptop.id, appVersion: 'web-2026.11' }, deviceId: laptop.id }), 200, 201)
      return b.sessionId
    })

    await step(`${USERS.u1.email}: signed in and signed out (loginevents.logoutAt)`, async () => {
      const events = await allPages('admin', `/security/login-events?userId=${u.u1.userId}`)
      if (events.some((e) => e.logoutAt)) throw new Already('a sign-out is already recorded')
      const b = await signInDemo(USERS.u1.email, NEW_PASSWORD, laptop.id, laptop.name, laptop.platform)
      ok(await http('POST', '/auth/logout', { token: b.accessToken, deviceId: laptop.id }), 204)
      const after = await allPages('admin', `/security/login-events?userId=${u.u1.userId}`)
      check(after.some((e) => e.sessionId === b.sessionId && e.logoutAt), 'logoutAt not recorded')
      return `${b.sessionId} signed out`
    })

    // u2 — blocked then unblocked, then OTP verification restricted by wrong password-reset codes
    await step(`${USERS.u2.email}: blocked → unblocked`, async () => {
      const cur = ok(await as('admin', 'GET', `/users/${u.u2.userId}`))
      if (cur.otpRestrictedUntil) throw new Already('done earlier (OTP restriction follows the unblock)')
      if (cur.status !== 'Blocked') ok(await as('admin', 'POST', `/users/${u.u2.userId}/block`, { reason: demo('Shared login suspected during MIS audit') }))
      ok(await as('sa', 'POST', `/users/${u.u2.userId}/unblock`, { reason: demo('Audit closed — no misuse found') }))
    })
    await step(`${USERS.u2.email}: OTP restricted after 5 wrong reset codes`, async () => {
      const cur = ok(await as('admin', 'GET', `/users/${u.u2.userId}`))
      if (cur.otpRestrictedUntil) throw new Already(`restricted until ${cur.otpRestrictedUntil}`)
      const f = ok(await http('POST', '/auth/password/forgot', { body: { identity: USERS.u2.email } }))
      const bad = wrongCode(f.devOtp)
      for (let i = 0; i < 5; i++) expectError(await http('POST', '/auth/password/reset', { body: { identity: USERS.u2.email, code: bad, newPassword: NEW_PASSWORD } }), [400])
      const after = ok(await as('admin', 'GET', `/users/${u.u2.userId}`))
      check(after.otpRestrictedUntil, 'otpRestrictedUntil not set')
      eq(after.status, 'Active', 'u2 status')
      return `until ${after.otpRestrictedUntil}`
    })

    // u3 — left Blocked
    await step(`${USERS.u3.email}: blocked (left blocked)`, async () => {
      const cur = ok(await as('admin', 'GET', `/users/${u.u3.userId}`))
      if (cur.status === 'Blocked') throw new Already(`blocked by ${cur.blockedBy}`)
      ok(await as('sa', 'POST', `/users/${u.u3.userId}/block`, { reason: demo('Left the project team; access blocked pending HR clearance') }))
    })

    // u4 — MFA reset, then locked by wrong passwords + wrong reset codes (no CAPTCHA involved: lock at 5 failures)
    await step(`${USERS.u4.email}: MFA reset by Admin`, async () => {
      const cur = ok(await as('admin', 'GET', `/users/${u.u4.userId}`))
      if (cur.mfaResetAt) throw new Already(`reset by ${cur.mfaResetBy}`)
      ok(await as('admin', 'POST', `/users/${u.u4.userId}/mfa/reset`, { reason: demo('Lost access to the registered email inbox'), mfaMethod: 'Email OTP' }))
    })
    await step(`${USERS.u4.email}: locked after failed sign-ins`, async () => {
      let cur = ok(await as('admin', 'GET', `/users/${u.u4.userId}`))
      if (cur.status === 'Locked') throw new Already(`locked: ${cur.lockReason}`)
      for (let i = cur.failedAttempts ?? 0; i < 3; i++)
        expectError(await http('POST', '/auth/login', { body: { identity: USERS.u4.email, password: 'Wrong#Pass2026', deviceId: 'demo-u4-laptop' }, deviceId: 'demo-u4-laptop' }), [401], ['INVALID_CREDENTIALS'])
      const f = ok(await http('POST', '/auth/password/forgot', { body: { identity: USERS.u4.email } }))
      const bad = wrongCode(f.devOtp)
      for (let i = 0; i < 2; i++) expectError(await http('POST', '/auth/password/reset', { body: { identity: USERS.u4.email, code: bad, newPassword: NEW_PASSWORD } }), [400])
      cur = ok(await as('admin', 'GET', `/users/${u.u4.userId}`))
      eq(cur.status, 'Locked', 'u4 status')
      return `${cur.lockReason} (lockCount ${cur.lockCount})`
    })
  },

  /** FCM / APNs / web push tokens for several personas (push_tokens was empty). */
  'plat.pushTokens': async () => {
    const step = flowRunner('plat.pushTokens')
    const rows: [Persona, 'Android' | 'iOS' | 'Web', string][] = [
      ['fr', 'Android', 'dexter-franchise-app 2.4.1'],
      ['eng', 'Android', 'dexter-field-app 1.9.0'],
      ['ops', 'iOS', 'dexter-field-app 1.9.0'],
      ['sa', 'Web', 'web-2026.11'],
      ['admin', 'Web', 'web-2026.11'],
      ['finance', 'Web', 'web-2026.11'],
      ['crm', 'Android', 'dexter-field-app 1.9.0'],
    ]
    for (const [p, platform, appVersion] of rows) {
      await step(`${p}: ${platform} push token`, async () => {
        const token = `demo-${platform.toLowerCase()}-push-${p}-c0ffee${'0123456789abcdef'.repeat(2)}`
        const r = ok(await as(p, 'POST', '/my/devices/push-token', { token, platform, deviceId: `demo-${p}-${platform.toLowerCase()}`, appVersion }), 200, 201)
        if (!r.created) throw new Already('token registered')
      })
    }
  },

  /** Notifications read by several personas (a few each, never all). */
  'plat.notifications': async () => {
    const step = flowRunner('plat.notifications')
    for (const p of ['sa', 'admin', 'ops', 'finance', 'legal', 'crm', 'ph', 'mis'] as Persona[]) {
      await step(`${p}: mark 2 notifications read`, async () => {
        const items = await allPages(p, '/notifications')
        if (items.some((n) => n.readAt)) throw new Already(`${items.filter((n) => n.readAt).length} read`)
        const unread = items.filter((n) => !n.read)
        if (unread.length < 3) throw new Skip(`only ${unread.length} unread notification(s)`)
        const pick = unread.slice(-2) // the oldest two; the newer ones stay unread
        for (const n of pick) ok(await as(p, 'POST', `/notifications/${n.notificationId}/read`))
        return pick.map((n) => n.notificationId).join(', ')
      })
    }
  },

  /** Security alerts acknowledged / resolved by Admin and Super Admin (others stay open). */
  'plat.alerts': async () => {
    const step = flowRunner('plat.alerts')
    const handled = async () => [
      ...((ok(await as('admin', 'GET', '/security/alerts?status=Acknowledged&limit=100')).items ?? []) as any[]),
      ...((ok(await as('admin', 'GET', '/security/alerts?status=Resolved&limit=100')).items ?? []) as any[]),
    ].filter((a) => a.handledBy)
    await step('acknowledge 2 + resolve 2 open alerts', async () => {
      const done = await handled()
      if (done.length >= 4) throw new Already(`${done.length} handled`)
      const open = (ok(await as('admin', 'GET', '/security/alerts?status=Open&limit=100')).items ?? []) as any[]
      if (open.length < 5) throw new Skip(`only ${open.length} open alert(s)`)
      const oldest = open.slice(-4)
      for (const [i, a] of oldest.entries()) ok(await as(i < 2 ? 'admin' : 'sa', 'PATCH', `/security/alerts/${a.alertId}`, { status: i < 2 ? 'Acknowledged' : 'Resolved' }))
      return oldest.map((a, i) => `${a.alertId} ${i < 2 ? 'ack' : 'resolved'}`).join(', ')
    })
    await step('one acknowledged alert later resolved', async () => {
      const ack = ((ok(await as('admin', 'GET', '/security/alerts?status=Acknowledged&limit=100')).items ?? []) as any[]).filter((a) => a.handledBy)
      const res = ((ok(await as('admin', 'GET', '/security/alerts?status=Resolved&limit=100')).items ?? []) as any[]).filter((a) => a.handledBy)
      if (res.length >= 3) throw new Already(`${res.length} resolved`)
      if (ack.length < 2) throw new Skip('nothing acknowledged to resolve')
      const a = ack[ack.length - 1]
      ok(await as('sa', 'PATCH', `/security/alerts/${a.alertId}`, { status: 'Resolved' }))
      return a.alertId
    })
  },
}
