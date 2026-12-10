// Demo data — Business B: HRMS (leave, regularisation, attendance, expense claims), Work Management tasks + workflow
// task remarks, Broadcasts, Mail, Reports (saved views, schedules, sheet rows) and Privacy (DPDP registers).
// Every flow looks for its DEMO record first (matched on its exact tagged text) and only moves it forward, so a re-run
// reports DONE instead of duplicating.
import { Already, Skip, allPages, as, check, demo, expectStatus, flowRunner, upload, type Flows, type Persona } from './lib.js'

/* ─────────────────────────── helpers ─────────────────────────── */
/** ISO timestamp `days` from now (may be fractional / negative). */
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()
const ok = async (p: Persona, method: string, path: string, body?: unknown, ...codes: number[]) => expectStatus(await as(p, method, path, body), ...(codes.length ? codes : [200, 201]))
const EMAIL = {
  mis: 'deepak.joshi@dexterindia.in',
  ops: 'ops.lead@dexterindia.in',
  ph: 'rohit.verma@dexterindia.in',
  admin: 'meera.iyer@dexterindia.in',
  finance: 'priya.nair@dexterindia.in',
  crm: 'arjun.sethi@dexterindia.in',
  legal: 'kavita.rao@dexterindia.in',
  eng: 'ajay.chauhan@dexterindia.in',
}
const EMP = { mis: 'EMP-004', ops: 'EMP-003', ph: 'EMP-009', eng: 'EMP-014', crm: 'EMP-010' }

/** Steps here are independent records, so a failure must not block the rest of the flow: soft by default. */
type Step = ReturnType<typeof flowRunner>
function softRunner(flow: string): Step {
  const s = flowRunner(flow)
  const w = (name: string, fn: () => Promise<unknown>, opts: { soft?: boolean } = { soft: true }) => s(name, fn, opts)
  return Object.assign(w, { stop: s.stop }) as Step
}

/* ─────────────────────────── HRMS: leave ─────────────────────────── */
type LeaveSpec = { applicant: Persona; type: string; from: string; to: string; halfDay?: boolean; reason: string; target: 'Pending' | 'Approved' | 'Rejected' | 'Cancelled'; approver?: Persona; remark?: string }
async function leaveCase(step: Step, s: LeaveSpec) {
  let l: any = (await allPages(s.applicant, '/hrms/leaves?mine=true')).find((x) => x.reason === s.reason)
  await step(`${s.applicant}: ${s.type} ${s.from}…${s.to} → ${s.target}`, async () => {
    if (l?.status === s.target) throw new Already(`${l.leaveId} already ${s.target}`)
    if (l && l.status !== 'Pending') throw new Skip(`${l.leaveId} is ${l.status}, cannot reach ${s.target}`)
    if (!l) l = await ok(s.applicant, 'POST', '/hrms/leaves', { type: s.type, from: s.from, to: s.to, halfDay: !!s.halfDay, reason: s.reason })
    if (s.target === 'Approved' || s.target === 'Rejected') l = await ok(s.approver!, 'POST', `/hrms/leaves/${l.leaveId}/decision`, { decision: s.target, remark: s.remark })
    if (s.target === 'Cancelled') l = await ok(s.applicant, 'POST', `/hrms/leaves/${l.leaveId}/cancel`, { reason: s.remark })
    check(l.status === s.target, `leave ${l.leaveId} is ${l.status}`)
    return `${l.leaveId} ${l.status} (${l.days} day(s))`
  }, { soft: true })
  return l
}

/* ─────────────────────────── HRMS: regularisation ─────────────────────────── */
type RegSpec = { applicant: Persona; date: string; inAt: string; outAt: string; reason: string; target: 'Pending' | 'Approved' | 'Rejected' | 'Cancelled'; approver?: Persona; remark?: string; istLocal?: boolean }
async function regCase(step: Step, s: RegSpec) {
  let r: any = (await allPages(s.applicant, '/hrms/attendance/regularisations?mine=true')).find((x) => x.reason === s.reason)
  await step(`${s.applicant}: regularise ${s.date} → ${s.target}`, async () => {
    if (r?.status === s.target) throw new Already(`${r.regId} already ${s.target}`)
    if (r && r.status !== 'Pending') throw new Skip(`${r.regId} is ${r.status}, cannot reach ${s.target}`)
    // `istLocal`: send the IST wall-clock form "YYYY-MM-DDTHH:mm" (the API interprets it as IST and normalises to UTC)
    const at = (hm: string) => (s.istLocal ? `${s.date}T${hm}` : new Date(`${s.date}T${hm}:00+05:30`).toISOString())
    if (!r) r = await ok(s.applicant, 'POST', '/hrms/attendance/regularisations', { date: s.date, punchIn: at(s.inAt), punchOut: at(s.outAt), reason: s.reason })
    if (s.target === 'Approved' || s.target === 'Rejected') r = await ok(s.approver!, 'POST', `/hrms/attendance/regularisations/${r.regId}/decision`, { decision: s.target, remark: s.remark })
    if (s.target === 'Cancelled') r = await ok(s.applicant, 'POST', `/hrms/attendance/regularisations/${r.regId}/cancel`)
    check(r.status === s.target, `regularisation ${r.regId} is ${r.status}`)
    return `${r.regId} ${r.status}`
  }, { soft: true })
  return r
}

/* ─────────────────────────── HRMS: expense claims ─────────────────────────── */
const STAGE_SIGNER: Record<string, Persona> = { Senior: 'ph', HR: 'crm', Admin: 'admin', Finance: 'finance' }
const STAGES = ['Senior', 'HR', 'Admin', 'Finance']
type ClaimTarget = { status: 'Draft' | 'Pending' | 'Approved' | 'Rejected'; stage?: string }
async function claimCase(step: Step, label: string, segment: string, items: any[], target: ClaimTarget, rejectRemark?: string) {
  const key = items[0].purpose as string
  await step(`claim "${label}" → ${target.status}${target.stage ? ` @ ${target.stage}` : ''}`, async () => {
    let c: any = (await allPages('mis', '/hrms/expenses?mine=true')).find((x) => x.items?.[0]?.purpose === key)
    const reached = (x: any) => x.status === target.status && (!target.stage || x.stage === target.stage)
    if (c && reached(c)) throw new Already(`${c.claimNo} already ${c.status} @ ${c.stage}`)
    if (!c) {
      const fileId = await upload('mis', `receipt-${label.replace(/\W+/g, '-').toLowerCase()}.pdf`, { purpose: 'expense-receipt', entity: 'HrmsExpense' })
      items[0] = { ...items[0], receiptFileId: fileId, receiptName: `receipt-${label}.pdf` }
      c = await ok('mis', 'POST', '/hrms/expenses', { segment, items, submit: target.status !== 'Draft' })
    }
    // walk the approval chain until the target stage / decision
    for (let guard = 0; c.status === 'Pending' && !reached(c) && guard < 5; guard++) {
      const signer = STAGE_SIGNER[c.stage]!
      const rejectHere = target.status === 'Rejected' && (target.stage ?? 'Senior') === c.stage
      c = await ok(signer, 'POST', `/hrms/expenses/${c.claimNo}/decision`, rejectHere ? { decision: 'Rejected', remark: rejectRemark } : { decision: 'Approved', remark: demo(`${c.stage} approval — bills verified against policy`) })
      if (!rejectHere && target.status === 'Pending' && STAGES.indexOf(c.stage) > STAGES.indexOf(target.stage!)) break
    }
    check(reached(c), `${c.claimNo} ended ${c.status} @ ${c.stage}`)
    return `${c.claimNo} ${c.status} @ ${c.stage} (₹${(c.amountPaise / 100).toFixed(2)})`
  }, { soft: true })
}

/* ─────────────────────────── Work tasks ─────────────────────────── */
async function demoTasks() {
  return allPages('ph', '/tasks?view=created&q=DEMO')
}
async function taskDetail(id: string) {
  return ok('ph', 'GET', `/tasks/${id}`)
}
async function ensureTask(tasks: any[], title: string, body: Record<string, unknown>) {
  const found = tasks.find((t) => t.title === title)
  if (found) return { ...(await taskDetail(found.taskId)), _new: false }
  const t = await ok('ph', 'POST', '/tasks', { title, priority: 'Medium', department: 'Operations', approverId: EMP.ph, dueAt: inDays(4), ...body })
  tasks.push(t)
  return { ...t, _new: true }
}
async function addEvidence(p: Persona, t: any, name: string) {
  if (t.evidence?.length) return
  const fileId = await upload(p, name, { purpose: 'evidence', entity: 'WorkTask', ref: t.taskId }, { kind: 'jpg' })
  await ok(p, 'POST', `/tasks/${t.taskId}/evidence`, { name, size: 1024, fileId, label: 'Site photo' })
}
const act = async (p: Persona, id: string, action: string, note = '') => (await ok(p, 'POST', `/tasks/${id}/${action}`, { note })).task

/* ─────────────────────────── Broadcasts ─────────────────────────── */
const AUDIENCE = { allStaff: false, allFranchisees: false, roles: ['MIS Team', 'Engineer'], departments: [], franchiseIds: [], states: [] }
async function demoBroadcasts() {
  return allPages('ops', '/broadcasts?q=DEMO')
}

/* ─────────────────────────── flows ─────────────────────────── */
export const flows: Flows = {
  /** Leave (Pending / Approved / Rejected / Cancelled), regularisations, punch-in with location, HR-marked day, claims. */
  'biz2.hrms': async () => {
    const step = softRunner('biz2.hrms')
    // leave — future December dates (FY 2026-27), approvals by Sub-Admin / Project Head (maker-checker)
    await leaveCase(step, { applicant: 'mis', type: 'Casual Leave', from: '2026-12-14', to: '2026-12-15', reason: demo('Family function in Kanpur — sister’s engagement ceremony'), target: 'Approved', approver: 'crm', remark: demo('Approved — MIS daily reports covered by Ravi for both days') })
    await leaveCase(step, { applicant: 'ops', type: 'Earned Leave', from: '2026-12-21', to: '2026-12-24', reason: demo('Year-end family trip to Jaipur, planned in advance'), target: 'Pending' })
    await leaveCase(step, { applicant: 'legal', type: 'Casual Leave', from: '2026-12-28', to: '2026-12-29', reason: demo('Personal work — property registration at Noida sub-registrar office'), target: 'Rejected', approver: 'ph', remark: demo('Rejected — RBI WLA agreement renewals due on 29 Dec; please re-apply for January') })
    await leaveCase(step, { applicant: 'finance', type: 'Casual Leave', from: '2026-12-31', to: '2026-12-31', halfDay: true, reason: demo('Half day — bank KYC update at SBI Sector 18 branch'), target: 'Cancelled', remark: demo('Plan changed — bank visit moved to Saturday') })
    await leaveCase(step, { applicant: 'ops', type: 'Sick Leave', from: '2026-12-08', to: '2026-12-08', reason: demo('Dental surgery appointment — advised one day rest'), target: 'Approved', approver: 'ph', remark: demo('Approved — get well soon; CBR escalations to Arjun for the day') })

    // attendance regularisations (past days, punch times in IST)
    await regCase(step, { applicant: 'mis', date: '2026-11-19', inAt: '09:35', outAt: '18:40', reason: demo('Forgot to punch in — was at the Noida HO data room for the monthly MIS freeze'), target: 'Approved', approver: 'crm', remark: demo('Verified with the visitor register') })
    await regCase(step, { applicant: 'ops', date: '2026-11-20', inAt: '10:05', outAt: '19:15', reason: demo('Mobile app could not get GPS at the Ghaziabad cash vault; punched manually on paper'), target: 'Pending' })
    await regCase(step, { applicant: 'legal', date: '2026-11-18', inAt: '11:30', outAt: '15:00', reason: demo('Attended Allahabad High Court hearing for FR-UP-00305 dispute, reached office late'), target: 'Rejected', approver: 'ph', remark: demo('Rejected — court visit is on-duty; please raise an On-Duty request instead') })
    await regCase(step, { applicant: 'finance', date: '2026-11-24', inAt: '09:50', outAt: '18:30', reason: demo('Biometric device at Sector 63 was down in the morning'), target: 'Cancelled' })
    await regCase(step, { applicant: 'mis', date: '2026-11-13', inAt: '08:45', outAt: '17:30', reason: demo('Site visit DXUP70035 from 08:45 IST — punched from the web form with IST local times'), target: 'Approved', approver: 'crm', remark: demo('Confirmed with the site visit log'), istLocal: true })

    // today's punch-in with location (MIS on mobile, Legal on web)
    for (const [p, src, loc] of [['mis', 'Mobile', 'Noida HO — A-12, Sector 63 (GPS 28.62, 77.38)'], ['legal', 'Web', 'Noida HO — Legal cell, 2nd floor']] as const) {
      await step(`${p}: punch-in today with location`, async () => {
        const me = (await ok(p, 'GET', '/hrms/attendance?mine=true&limit=5')).items as any[]
        const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)
        const row = me.find((x) => x.date === today)
        if (row?.location) throw new Already(`${row.attId} at ${row.location}`)
        if (row?.punchIn) throw new Skip(`${row.attId} already punched in without a location`)
        if (row?.status === 'On Leave') throw new Skip(`${row.attId} is On Leave today`)
        const a = await ok(p, 'POST', '/hrms/attendance/punch-in', { source: src, location: loc })
        return `${a.attId} ${a.status} @ ${a.location}`
      })
    }
    // HR marks a day with a remark (Sub-Admin has HRMS Edit)
    await step('crm: mark EMP-003 half day on 2026-11-21 with remark', async () => {
      const rows = (await ok('crm', 'GET', `/hrms/attendance?employeeId=${EMP.ops}&date=2026-11-21`)).items as any[]
      if (rows.some((r) => String(r.remark ?? '').includes('DEMO'))) throw new Already(`${rows[0].attId} already marked`)
      const a = await ok('crm', 'POST', '/hrms/attendance/mark', { employeeId: EMP.ops, date: '2026-11-21', status: 'Half Day', punchIn: '2026-11-21T04:00:00.000Z', punchOut: '2026-11-21T08:15:00.000Z', remark: demo('Saturday half day — left after the Ghaziabad cash audit') })
      return `${a.attId} ${a.status}`
    })

    // expense claims (claimant: Deepak Joshi, MIS) at every stage of Senior → HR → Admin → Finance
    const line = (purpose: string, category: string, amount: number, extra: Record<string, unknown> = {}) => ({ date: '2026-11-20', category, purpose, vendorRef: 'N/A', amountPaise: amount * 100, paymentMode: 'UPI', remarks: demo('bill attached'), ...extra })
    await claimCase(step, 'draft', 'Office', [line(demo('Printer toner for MIS reports desk'), 'Office supplies', 2450)], { status: 'Draft' })
    await claimCase(step, 'senior', 'Field', [line(demo('Cab to Ghaziabad cash vault for CBR reconciliation'), 'Local Transportation (Auto/Taxi/Bus)', 860, { route: 'Noida Sec 63 → Ghaziabad', travelMode: 'Cab', km: 24 })], { status: 'Pending', stage: 'Senior' })
    await claimCase(step, 'hr', 'Field', [line(demo('Train fare Noida to Lucknow for franchise MIS training'), 'Field Visit Conveyance', 1840, { route: 'New Delhi → Lucknow', travelMode: 'Train' }), line(demo('Hotel stay Lucknow, 1 night'), 'Accommodation Expenses', 3200)], { status: 'Pending', stage: 'HR' })
    await claimCase(step, 'admin', 'Office', [line(demo('Team lunch for month-end MIS closing'), 'Staff Welfare & Tea', 4200)], { status: 'Pending', stage: 'Admin' })
    await claimCase(step, 'finance', 'Field', [line(demo('Two-wheeler fuel for ATM site visits — Noida Extension'), 'Fuel & Vehicle Running Expenses', 1260, { travelMode: 'Bike', km: 140 })], { status: 'Pending', stage: 'Finance' })
    await claimCase(step, 'approved', 'Other', [line(demo('Data card recharge for remote MIS access'), 'Recharge (Mobile/Internet)', 599)], { status: 'Approved' })
    await claimCase(step, 'rejected', 'Office', [line(demo('Personal mobile accessories purchase'), 'Office supplies', 1899)], { status: 'Rejected', stage: 'HR' }, demo('Rejected — accessories are not reimbursable under the expense policy'))
  },

  /** Work Management: every status, a returned task, a dependency (parent / depLabel / blockedBy) and workflow task remarks. */
  'biz2.tasks': async () => {
    const step = softRunner('biz2.tasks')
    const tasks = await demoTasks()
    const T = (s: string) => demo(s)

    await step('New (unassigned)', async () => {
      const t = await ensureTask(tasks, T('Collect pending KYC copies for Lucknow franchise renewals'), { department: 'Franchise', priority: 'Low', entityLabel: 'FR-UP-00305 renewals' })
      if (!t._new) throw new Already(`${t.taskId} is ${t.status}`)
      return `${t.taskId} ${t.status}`
    })
    await step('Assigned (to Ajay Chauhan)', async () => {
      const t = await ensureTask(tasks, T('Replace faulty EPP keypad at DXUP70035 Station Road'), { assigneeId: EMP.eng, priority: 'High', entityId: 'DXUP70035', entityLabel: 'DXUP70035 — Station Road, Lucknow' })
      if (!t._new) throw new Already(`${t.taskId} is ${t.status}`)
      return `${t.taskId} ${t.status}`
    })
    await step('In Progress', async () => {
      let t = await ensureTask(tasks, T('Weekly UPS battery health check — Lucknow cluster'), { assigneeId: EMP.eng, kind: 'Daily Routine', department: 'Operations' })
      if (t.status === 'In Progress') throw new Already(`${t.taskId} In Progress`)
      t = await act('eng', t.taskId, 'start')
      return `${t.taskId} ${t.status}`
    })
    await step('Pending Approval (evidence + submit)', async () => {
      let t = await ensureTask(tasks, T('Install anti-skimming device at DXUP70042'), { assigneeId: EMP.eng, priority: 'Critical', entityId: 'DXUP70042' })
      if (t.status === 'Pending Approval') throw new Already(`${t.taskId} Pending Approval`)
      if (t.status === 'Assigned') t = await act('eng', t.taskId, 'start')
      await addEvidence('eng', await taskDetail(t.taskId), 'anti-skimming-fitment.jpg')
      t = await act('eng', t.taskId, 'submit', T('Device fitted and tested with a dummy card'))
      return `${t.taskId} ${t.status}`
    })
    await step('Returned for rework (Pending Approval → In Progress)', async () => {
      let t = await ensureTask(tasks, T('Repaint ATM cabin signage as per Dexter brand guide'), { assigneeId: EMP.eng, entityLabel: 'Kanpur Mall Road site' })
      if ((t.audit ?? []).some((a: any) => a.kind === 'return')) throw new Already(`${t.taskId} already returned (${t.status})`)
      if (t.status === 'Assigned') t = await act('eng', t.taskId, 'start')
      await addEvidence('eng', await taskDetail(t.taskId), 'signage-after.jpg')
      if (t.status === 'In Progress') t = await act('eng', t.taskId, 'submit')
      t = await act('ph', t.taskId, 'return', T('Logo colour does not match the brand guide (Pantone 2945C); repaint the fascia'))
      return `${t.taskId} returned → ${t.status}`
    })
    await step('Closed (approved + closed)', async () => {
      let t = await ensureTask(tasks, T('Verify cash vault CCTV retention at Ghaziabad'), { assigneeId: EMP.ops, priority: 'High', department: 'Operations' })
      if (t.status === 'Closed') throw new Already(`${t.taskId} Closed`)
      if (t.status === 'Assigned') t = await act('ops', t.taskId, 'start')
      await addEvidence('ops', await taskDetail(t.taskId), 'cctv-retention-screen.jpg')
      if (t.status === 'In Progress') t = await act('ops', t.taskId, 'submit', T('NVR shows 90 days of footage'))
      if (!t.approved) t = await act('ph', t.taskId, 'approve', T('Checked the NVR screenshot'))
      t = await act('ph', t.taskId, 'close')
      return `${t.taskId} ${t.status}`
    })
    let parent: any
    await step('dependency: parent task (In Progress)', async () => {
      parent = await ensureTask(tasks, T('Site survey for new ATM at Gomti Nagar, Lucknow'), { assigneeId: EMP.ops, priority: 'High', department: 'Projects', entityLabel: 'Gomti Nagar new site' })
      if (parent.status !== 'Assigned') throw new Already(`${parent.taskId} ${parent.status}`)
      parent = await act('ops', parent.taskId, 'start')
      return `${parent.taskId} ${parent.status}`
    })
    await step('dependency: sub-task blocked by parent (Waiting/Blocked, depLabel)', async () => {
      check(parent, 'no parent task')
      const title = T('Order ATM cabin fabrication for Gomti Nagar')
      if (tasks.some((t) => t.title === title)) {
        const t = await taskDetail(tasks.find((x) => x.title === title).taskId)
        throw new Already(`${t.taskId} ${t.status} (parent ${t.parentId}, ${t.depLabel})`)
      }
      const t = await ensureTask(tasks, title, { assigneeId: EMP.eng, department: 'Projects', parentId: parent.taskId, blockedBy: [parent.taskId], depLabel: 'Needs site survey sign-off' })
      check(t.status === 'Waiting/Blocked', `sub-task is ${t.status}`)
      return `${t.taskId} ${t.status} ← ${parent.taskId}`
    })
    await step('Waiting/Blocked (put on hold with a reason)', async () => {
      let t = await ensureTask(tasks, T('Restore network link at DXUP70035 — awaiting ISP'), { assigneeId: EMP.eng, priority: 'High', entityId: 'DXUP70035' })
      if (t.status === 'Waiting/Blocked') throw new Already(`${t.taskId} Waiting/Blocked`)
      if (t.status === 'Assigned') t = await act('eng', t.taskId, 'start')
      t = await act('eng', t.taskId, 'block', T('Airtel ticket #AIR-55123 open; field engineer visit tomorrow'))
      return `${t.taskId} ${t.status}`
    })
    await step('comment on the returned task', async () => {
      const t = tasks.find((x) => x.title === T('Repaint ATM cabin signage as per Dexter brand guide'))
      check(t, 'returned task missing')
      const d = await taskDetail(t.taskId)
      if ((d.comments ?? []).some((c: any) => String(c.text).includes('DEMO'))) throw new Already('comment exists')
      await ok('eng', 'POST', `/tasks/${t.taskId}/comments`, { text: T('Will repaint on Monday — paint vendor delivering Pantone 2945C on Saturday') })
      return t.taskId
    })

    // workflow (system) tasks raised by the HRMS submissions — remarks + In Progress
    for (const [label, path] of [['pending leave', '/hrms/leaves?mine=true'], ['pending regularisation', '/hrms/attendance/regularisations?mine=true']] as const) {
      await step(`workflow task remarks for the ${label} (ops)`, async () => {
        const rec = (await allPages('ops', path)).find((x) => x.status === 'Pending' && String(x.reason).startsWith('DEMO'))
        if (!rec) throw new Skip(`no pending DEMO ${label} — run biz2.hrms first`)
        const ref = rec.leaveId ?? rec.regId
        const wt = (await ok('admin', 'GET', `/workflow/tasks?refId=${ref}`)).items as any[]
        const t = wt.find((x) => x.status !== 'Completed' && x.status !== 'Cancelled') ?? wt[0]
        if (!t) throw new Skip(`no workflow task for ${ref}`)
        if (String(t.remarks ?? '').includes('DEMO')) throw new Already(`${t.taskId} has remarks`)
        const u = await ok('admin', 'PATCH', `/workflow/tasks/${t.taskId}`, { status: 'In Progress', remarks: demo(`Picked up by HR desk — checking team cover before deciding ${ref}`) })
        return `${u.taskId} ${u.status}`
      })
    }
  },

  /** Broadcasts: published with attachment + acknowledgements, rejected, changes requested, scheduled, pending, draft. */
  'biz2.broadcast': async () => {
    const step = softRunner('biz2.broadcast')
    const list = await demoBroadcasts()
    const find = (title: string) => list.find((b) => b.title === title)
    const base = (title: string, message: string, extra: Record<string, unknown> = {}) => ({ title, subject: title.replace(/^DEMO: /, ''), type: 'Announcement', audienceLabel: 'MIS Team + Engineers', audience: AUDIENCE, priority: 'Normal', language: 'English', message, channels: ['In-App'], ...extra })
    const decide = (id: string, decision: string, remarks?: string) => ok('ph', 'POST', `/broadcasts/${id}/decision`, { decision, remarks })

    let published: any
    await step('Published (with attachment, ack required)', async () => {
      const title = demo('Revised cash-loading SOP from 1 December')
      published = find(title)
      if (published?.status === 'Published') throw new Already(`${published.broadcastId} Published`)
      if (!published) {
        const fileId = await upload('ops', 'cash-loading-sop-v3.pdf', { purpose: 'broadcast', entity: 'Broadcast' })
        published = await ok('ops', 'POST', '/broadcasts', base(title, demo('All engineers and MIS staff: the revised cash-loading SOP (v3) applies from 1 December. Dual custody and CCTV time-stamps are mandatory for every load. Please read the attached SOP and acknowledge.'), { priority: 'Important', ackRequired: true, attachment: { fileId, name: 'cash-loading-sop-v3.pdf', sizeKb: 1 } }))
      }
      published = await decide(published.broadcastId, 'Approve', demo('Approved — SOP vetted by Operations and Legal'))
      return `${published.broadcastId} ${published.status} (${published.recipientsCount} recipients)`
    })
    for (const [p, ack] of [['eng', true], ['mis', true]] as const) {
      await step(`${p}: ${ack ? 'acknowledge' : 'read'} the published broadcast`, async () => {
        const b = published ?? find(demo('Revised cash-loading SOP from 1 December'))
        check(b, 'published broadcast missing')
        const inbox = (await ok(p, 'GET', '/broadcasts/inbox')).items as any[]
        const mine = inbox.find((x) => x.broadcastId === b.broadcastId)
        if (!mine) throw new Skip(`${p} is not in the audience of ${b.broadcastId}`)
        if (ack ? mine.ackAt : mine.readAt) throw new Already(`${p} already ${ack ? 'acknowledged' : 'read'}`)
        const d = await ok(p, 'POST', `/broadcasts/${b.broadcastId}/${ack ? 'ack' : 'read'}`)
        return `${b.broadcastId} ${ack ? `ack ${d.ackAt}` : `read ${d.readAt}`}`
      })
    }
    const simple = async (name: string, title: string, message: string, extra: Record<string, unknown>, target: string, go: (b: any) => Promise<any>) =>
      step(name, async () => {
        let b = find(title)
        if (b?.status === target) throw new Already(`${b.broadcastId} ${target}`)
        if (!b) b = await ok('ops', 'POST', '/broadcasts', base(title, message, extra))
        b = await go(b)
        check(b.status === target, `${b.broadcastId} is ${b.status}`)
        return `${b.broadcastId} ${b.status}${b.reviewerRemarks ? ` — ${b.reviewerRemarks}` : ''}`
      })
    await simple('Rejected (reviewer remarks)', demo('Diwali bonus announcement draft'), demo('Diwali bonus will be credited with November salary.'), {}, 'Rejected', (b) => decide(b.broadcastId, 'Reject', demo('Rejected — bonus communication must come from HR after Board approval, not Operations')))
    await simple('Changes Requested', demo('Holiday list 2027 — ATM support roster'), demo('Holiday roster for 2027 is attached in the HR portal. Engineers on duty will get compensatory off.'), {}, 'Changes Requested', (b) => decide(b.broadcastId, 'Request Changes', demo('Add the Holi and Eid on-call engineer names before publishing')))
    await simple('Scheduled (approved, publishes later)', demo('Planned switch maintenance — Sunday 6 December'), demo('The ATM switch will be under maintenance on Sunday 6 December from 01:00 to 04:00 IST. Expect transaction declines in that window.'), { publishType: 'Scheduled', scheduledFor: inDays(8), priority: 'Critical', channels: ['In-App', 'Email'] }, 'Scheduled', (b) => decide(b.broadcastId, 'Approve', demo('Approved — schedule confirmed with the switch vendor')))
    await step('Approved → Published: status history shows both steps', async () => {
      const title = demo('ATM cabin cleaning vendor change from 1 December')
      let b = find(title)
      if (b?.status === 'Published' && b.approvedAt) throw new Already(`${b.broadcastId} Approved ${b.approvedAt} → Published`)
      if (!b) b = await ok('ops', 'POST', '/broadcasts', base(title, demo('Cabin cleaning moves to the new vendor (Swachh Facility Services) from 1 December. Report missed visits to Operations.')))
      if (b.status === 'Pending Approval') b = await decide(b.broadcastId, 'Approve', demo('Approved — vendor contract signed'))
      const full = await ok('ops', 'GET', `/broadcasts/${b.broadcastId}`)
      const actions = ((full.history ?? full.broadcast?.history ?? []) as any[]).map((h) => h.action)
      check(actions.includes('Approved') && actions.includes('Published'), `history: ${actions.join(' → ')}`)
      return `${b.broadcastId} ${b.status} (approved by ${b.approvedBy}) — ${actions.join(' → ')}`
    })
    await simple('Pending Approval', demo('Monsoon readiness checklist for ATM cabins'), demo('Please complete the monsoon readiness checklist (earthing, seepage, UPS stand height) for every cabin by 15 December.'), {}, 'Pending Approval', async (b) => b)
    await simple('Draft (not submitted)', demo('New MIS dashboard walkthrough session'), demo('A 30-minute walkthrough of the new MIS dashboard will be held on Teams. Details to follow.'), { submit: false }, 'Draft', async (b) => b)
  },

  /** Mail: cc / bcc / department / attachment / external recipient, a scheduled send, a reply and a draft. */
  'biz2.mail': async () => {
    const step = softRunner('biz2.mail')
    const subject = demo('CBR variance at DXUP70035 — November closing')
    const sent = async (p: Persona, folder: string, subj: string) => ((await ok(p, 'GET', `/mail?folder=${folder}&q=${encodeURIComponent(subj.replace(/^DEMO: /, ''))}&limit=50`)).items as any[]).find((m) => m.subject === subj)
    await step('crm: send with cc / bcc / department / attachment / external', async () => {
      const m = await sent('crm', 'sent', subject)
      if (m) throw new Already(`${m.mailId} sent (${m.externalRecipients?.length ?? 0} external)`)
      const fileId = await upload('crm', 'cbr-variance-dxup70035.pdf', { purpose: 'mail-attachment', entity: 'Mail' })
      const r = await ok('crm', 'POST', '/mail/send', {
        to: [EMAIL.mis, 'cms.partner.desk@example.com'], cc: [EMAIL.ops], bcc: [EMAIL.admin], subject, department: 'Operations', priority: 'High',
        body: demo('Deepak, the November CBR for DXUP70035 shows a ₹12,400 shortfall against the switch total. Please check the EOD upload and the CMS partner’s vault report (attached) and confirm by Monday.'),
        attachments: [{ fileId, name: 'cbr-variance-dxup70035.pdf', size: 1024 }], link: { module: 'CBR', refId: 'DXUP70035' },
      })
      return `${r.mailId} ${r.sendState} — ${r.delivery?.internal} internal / ${r.delivery?.external} external`
    })
    await step('mis: reply (replyTo)', async () => {
      const re = `Re: ${subject}`
      const done = await sent('mis', 'sent', re)
      if (done) throw new Already(`${done.mailId} reply to ${done.replyTo}`)
      const inbox = await sent('mis', 'inbox', subject)
      check(inbox, 'original mail not in Deepak’s inbox')
      const r = await ok('mis', 'POST', '/mail/send', { to: [EMAIL.crm], cc: [EMAIL.ops], subject: re, replyTo: inbox.mailId, body: demo('Arjun, the shortfall is a double-counted ₹12,400 reversal on 18 Nov. Corrected EOD re-uploaded; variance is now nil.') })
      return `${r.mailId} → thread ${r.threadId} (replyTo ${r.replyTo})`
    })
    await step('crm: scheduled send (scheduledAt)', async () => {
      const subj = demo('Reminder: December payout statement cut-off')
      const m = ((await ok('crm', 'GET', '/mail?folder=scheduled&limit=50')).items as any[]).find((x) => x.subject === subj) ?? (await sent('crm', 'sent', subj))
      if (m) throw new Already(`${m.mailId} ${m.sendState} for ${m.scheduledAt}`)
      const r = await ok('crm', 'POST', '/mail/send', { to: [EMAIL.finance], cc: [EMAIL.mis], subject: subj, department: 'Finance', body: demo('Priya, a reminder that franchise payout statements for December close on the 3rd at 18:00.'), scheduledAt: inDays(3) })
      return `${r.mailId} ${r.sendState} at ${r.scheduledAt}`
    })
    await step('crm: draft with cc', async () => {
      const subj = demo('Draft: Q3 franchise MIS review agenda')
      const m = await sent('crm', 'drafts', subj)
      if (m) throw new Already(`${m.mailId} draft`)
      const r = await ok('crm', 'POST', '/mail/drafts', { to: [EMAIL.ph], cc: [EMAIL.mis], subject: subj, department: 'Operations', body: demo('Agenda: 1) transaction trend 2) cash-out incidents 3) top 10 low-yield sites') })
      return `${r.mailId} ${r.folder}`
    })
  },

  /** Reports: saved views with a query, schedules (one soft-deleted), sheet row edits with history and a soft-deleted row. */
  'biz2.reports': async () => {
    const step = softRunner('biz2.reports')
    const views = (await ok('mis', 'GET', '/reports/saved-views')).items as any[]
    for (const v of [
      { name: 'DEMO Lucknow cash recon — last 30 days', reportId: 'cash-reconciliation', category: 'financial', range: '30d', query: 'Lucknow' },
      { name: 'DEMO CLF — IMPS payments', reportId: 'clf', category: 'financial', range: 'all', query: 'IMPS' },
    ]) {
      await step(`saved view "${v.name}"`, async () => {
        const x = views.find((y) => y.name === v.name)
        if (x) throw new Already(`${x.viewId} query "${x.query}"`)
        const r = await ok('mis', 'POST', '/reports/saved-views', v)
        return `${r.viewId} query "${r.query}"`
      })
    }
    const schedules = (await ok('mis', 'GET', '/reports/schedules')).items as any[]
    await step('schedule: weekly CLF to MIS', async () => {
      const x = schedules.find((s) => s.recipients?.includes('mis.weekly.demo@example.com'))
      if (x) throw new Already(`${x.scheduleId} ${x.frequency} ${x.time}`)
      const r = await ok('mis', 'POST', '/reports/schedules', { reportId: 'clf', frequency: 'Weekly', time: '09:30', recipients: [EMAIL.mis, 'mis.weekly.demo@example.com'], format: '.csv' })
      return `${r.scheduleId}`
    })
    await step('schedule: weekly CLF run now (lastRunAt / lastRunRows)', async () => {
      const x = ((await ok('mis', 'GET', '/reports/schedules')).items as any[]).find((s) => s.recipients?.includes('mis.weekly.demo@example.com'))
      check(x, 'weekly DEMO schedule missing')
      if (x.lastRunAt) throw new Already(`${x.scheduleId} last run ${x.lastRunAt} (${x.lastRunRows} rows)`)
      const r = await ok('mis', 'POST', `/reports/schedules/${x.scheduleId}/run`)
      return `${x.scheduleId} sent=${r.sent}, ${r.rows} row(s) → ${r.recipients.join(', ')}`
    })
    await step('schedule: monthly cash recon (paused)', async () => {
      const x = schedules.find((s) => s.recipients?.includes('finance.monthly.demo@example.com'))
      if (x && !x.active) throw new Already(`${x.scheduleId} paused`)
      const s = x ?? (await ok('mis', 'POST', '/reports/schedules', { reportId: 'cash-reconciliation', frequency: 'Monthly', time: '08:00', recipients: [EMAIL.finance, 'finance.monthly.demo@example.com'], format: '.xlsx' }))
      const r = await ok('mis', 'PATCH', `/reports/schedules/${s.scheduleId}`, { active: false })
      return `${r.scheduleId} active=${r.active}`
    })
    await step('schedule: soft-deleted with reason', async () => {
      const aud = (await ok('admin', 'GET', '/audit?entity=ReportSchedule&q=DEMO&limit=20')).items as any[]
      const hit = aud.find((a) => a.action === 'Report schedule deleted (soft)')
      if (hit) throw new Already(`${hit.ref} deleted`)
      const s = await ok('mis', 'POST', '/reports/schedules', { reportId: 'bs', frequency: 'Daily', time: '07:00', recipients: ['old.bs.feed.demo@example.com'], format: '.csv' })
      await ok('mis', 'DELETE', `/reports/schedules/${s.scheduleId}`, { reason: demo('BS daily feed retired — replaced by the weekly CLF schedule') })
      return `${s.scheduleId} soft-deleted`
    })
    const rows = await allPages('mis', '/reports/sheets/clf')
    await step('CLF row added + edited twice (history, updatedBy)', async () => {
      const key = demo('Second CLF tranche — awaiting UTR from Axis')
      let r = rows.find((x) => x.data?.remarks === key)
      if (r && r.version >= 3) throw new Already(`${r.rowId} v${r.version}`)
      if (!r) r = await ok('mis', 'POST', '/reports/sheets/clf', { data: { atmId: 'DXUP70035', franchise: 'Awadh Banking Point', location: 'Station Road, Lucknow', clfStatus: '2nd', amount: '1500000', paymentType: 'NEFT', date: '2026-11-18', remarks: key } })
      if (r.version < 2) r = await ok('mis', 'PATCH', `/reports/sheets/clf/${r.rowId}`, { data: { amount: '1450000' }, version: r.version })
      if (r.version < 3) r = await ok('finance', 'PATCH', `/reports/sheets/clf/${r.rowId}`, { data: { paymentType: 'RTGS', utr: 'UTIBR52026112100481' }, version: r.version })
      return `${r.rowId} v${r.version} (${r.history?.length} history entries)`
    })
    await step('CLF duplicate row soft-deleted', async () => {
      const aud = (await ok('admin', 'GET', '/audit?entity=ReportSheetRow&q=DEMO&limit=20')).items as any[]
      const hit = aud.find((a) => String(a.action).includes('deleted (soft)'))
      if (hit) throw new Already(`${hit.ref} deleted`)
      const r = await ok('mis', 'POST', '/reports/sheets/clf', { data: { atmId: 'DXUP70035', franchise: 'Awadh Banking Point', location: 'Station Road, Lucknow', clfStatus: '2nd', amount: '1500000', paymentType: 'NEFT', date: '2026-11-18', remarks: demo('duplicate of the second tranche row') } })
      await ok('mis', 'DELETE', `/reports/sheets/clf/${r.rowId}`, { reason: demo('Duplicate entry — same tranche already recorded') })
      return `${r.rowId} soft-deleted`
    })
  },

  /** Privacy (DPDP): grievance with evidence, breach with Board extension, nominee + erasure requests, deletion approval, consent withdrawal note, retention / vendor updates. */
  'biz2.privacy': async () => {
    const step = softRunner('biz2.privacy')
    await step('grievance with evidence → Under Review', async () => {
      const subject = demo('Payout SMS shared my account number with another franchisee')
      let g = ((await ok('legal', 'GET', `/privacy/grievances?q=${encodeURIComponent('Payout SMS shared')}`)).items as any[]).find((x) => x.subject === subject)
      if (g?.status === 'Under Review' && g.evidence?.length) throw new Already(`${g.grievanceId} Under Review, escalated=${g.escalated}`)
      if (!g) {
        const fileId = await upload('legal', 'sms-screenshot.png', { purpose: 'privacy-evidence', entity: 'PrivacyGrievance' }, { kind: 'png' })
        g = await ok('legal', 'POST', '/privacy/grievances', {
          complainant: { name: 'Sunita Sharma', mobile: '9800000000', email: 'sunita.sharma@example.com' }, category: 'Data Leak', subject, priority: 'High', verificationMethod: 'Mobile OTP',
          description: demo('Franchisee reports that the November payout SMS showed the last 6 digits of another franchisee’s bank account. Screenshot attached.'), evidence: [{ fileId, name: 'sms-screenshot.png', size: 70 }],
        })
      }
      g = await ok('legal', 'PATCH', `/privacy/grievances/${g.grievanceId}`, { status: 'Under Review', verified: true, communication: { channel: 'Phone', message: demo('Called the complainant; SMS template issue confirmed and escalated to the SMS gateway vendor') } })
      return `${g.grievanceId} ${g.status} (${g.evidence.length} evidence file)`
    })
    await step('escalate overdue grievances (system job)', async () => {
      const r = await ok('legal', 'POST', '/privacy/grievances/escalate-overdue')
      if (!r.escalated) throw new Skip('no overdue grievance to escalate (a new DEMO grievance is due in 7 days — SLA minimum is 1 day)')
      return `${r.escalated} escalated`
    }, { soft: true })
    await step('breach → contained, investigated, Board extension', async () => {
      const title = demo('Payout statement export exposed to wrong franchise login')
      let b = ((await ok('legal', 'GET', `/privacy/breaches?q=${encodeURIComponent('Payout statement export')}`)).items as any[]).find((x) => x.title === title)
      if (b?.boardExtension) throw new Already(`${b.breachId} extension ${b.boardExtension.letterRef}`)
      const detectedAt = inDays(-0.15)
      if (!b) b = await ok('legal', 'POST', '/privacy/breaches', { title, detectedAt, source: 'Franchisee report', severity: 'High', dataTypes: ['Bank account number', 'Payout amount'], systems: 'Franchise portal — payout statement export', description: demo('A caching bug served FR-UP-00305’s payout statement PDF to another franchise login for about 40 minutes.') })
      const actn = (body: unknown) => ok('legal', 'POST', `/privacy/breaches/${b.breachId}/actions`, body)
      if (!b.accessBlocks?.length) b = await actn({ kind: 'block', blockKind: 'API', target: '/franchise/payout-statements/export' })
      if (!b.evidence?.length) b = await actn({ kind: 'evidence', item: demo('CDN access logs 26-27 Nov'), location: 'S3 bucket dexter-security-evidence/BR-payout' })
      if (!b.rootCause) b = await actn({ kind: 'investigation', rootCause: demo('CDN cached a signed URL without the Vary: Authorization header'), securityGap: demo('No cache-control on personal-data downloads') })
      if (!b.boardInitial) b = await actn({ kind: 'board-initial', ref: 'DPB/INT/2026/1127-01' })
      if (!b.correctiveActions?.length) b = await actn({ kind: 'corrective-add', action: demo('Add Cache-Control: private, no-store to all statement downloads'), owner: 'Platform team', due: '2026-12-05' })
      const deadline = new Date(b.timer?.deadline ?? Date.now() + 72 * 3_600_000).getTime()
      b = await actn({ kind: 'board-extension', until: new Date(deadline + 4 * 86_400_000).toISOString(), letterRef: 'DPB/EXT/2026/0091' })
      return `${b.breachId} ${b.status}, extension until ${b.boardExtension?.until}`
    })
    const rights = (await allPages('legal', '/privacy/rights')) as any[]
    await step('rights request with nominee (Nominate)', async () => {
      const details = demo('Nominate my son to exercise my data rights in case of death or incapacity')
      let r = rights.find((x) => x.details === details)
      if (r) throw new Already(`${r.requestId} ${r.status} nominee ${r.nominee?.name}`)
      r = await ok('legal', 'POST', '/privacy/rights', { principal: 'Ramesh Chandra Gupta', principalRef: 'APP-2026-0418', contact: 'ramesh.gupta@example.com', type: 'Nominate', details, nominee: { name: 'Aman Gupta', relation: 'Son', contact: 'aman.gupta@example.com' } })
      r = await ok('legal', 'PATCH', `/privacy/rights/${r.requestId}`, { status: 'Identity Verification' })
      return `${r.requestId} ${r.status}`
    })
    let erasure: any
    await step('erasure request completed → deletion queue (requestedBy)', async () => {
      const details = demo('Withdrawn franchise application — erase my KYC documents and contact details')
      erasure = rights.find((x) => x.details === details)
      if (erasure?.status === 'Completed') throw new Already(`${erasure.requestId} Completed`)
      if (!erasure) erasure = await ok('legal', 'POST', '/privacy/rights', { principal: 'Sanjay Kulkarni', principalRef: 'APP-2026-0377', contact: 'sanjay.kulkarni@example.com', type: 'Erasure', details })
      erasure = await ok('legal', 'PATCH', `/privacy/rights/${erasure.requestId}`, { status: 'Completed', response: demo('Your application data is queued for secure deletion; a certificate will be emailed once done') })
      return `${erasure.requestId} ${erasure.status}`
    })
    await step('deletion item approved by a second officer', async () => {
      const ref = erasure?.requestId ?? rights.find((x) => x.details === demo('Withdrawn franchise application — erase my KYC documents and contact details'))?.requestId
      check(ref, 'no erasure request')
      const d = ((await ok('admin', 'GET', '/privacy/deletion')).items as any[]).find((x) => x.recordRef === ref)
      check(d, `no deletion item for ${ref}`)
      if (d.status !== 'Due') throw new Already(`${d.itemId} ${d.status} (requested by ${d.requestedBy}, approved by ${d.approvedBy})`)
      const r = await ok('admin', 'POST', `/privacy/deletion/${d.itemId}/approve`, {})
      return `${r.itemId} ${r.status} (requested by ${r.requestedBy}, approved by ${r.approvedBy})`
    })
    await step('consent recorded then withdrawn with a note', async () => {
      const purpose = demo('SMS alerts about new ATM franchise openings in Uttar Pradesh')
      let c = ((await ok('legal', 'GET', `/privacy/consents?q=${encodeURIComponent('Neha Agarwal')}`)).items as any[]).find((x) => x.purpose === purpose)
      if (c?.status === 'Withdrawn') throw new Already(`${c.consentId} Withdrawn`)
      if (!c) c = await ok('legal', 'POST', '/privacy/consents', { principal: 'Neha Agarwal', principalRef: 'APP-2026-0391', contact: 'neha.agarwal@example.com', principalType: 'Applicant', purpose, legalBasis: 'Consent', channel: 'Web Portal', noticeVersion: 'v2.0' })
      await ok('legal', 'POST', `/privacy/consents/${c.consentId}/withdraw`, { channel: 'Phone', note: demo('Applicant called the helpline — no longer interested in a franchise') })
      const ev = (await ok('legal', 'GET', `/privacy/consents/events?consentId=${c.consentId}`)).items as any[]
      return `${c.consentId} withdrawn; ${ev.length} event(s), note "${ev.find((e) => e.note)?.note ?? ''}"`
    })
    await step('retention policy updated (updatedBy)', async () => {
      const items = (await ok('legal', 'GET', '/privacy/retention')).items as any[]
      const p = items.find((x) => x.policyId === 'RET-03') ?? items[0]
      check(p, 'no retention policy')
      if (p.updatedBy) throw new Already(`${p.policyId} updated by ${p.updatedBy}`)
      const { category, purpose, legalBasis, periodMonths, afterExpiry } = p
      const r = await ok('legal', 'PUT', `/privacy/retention/${p.policyId}`, { category, purpose, legalBasis, periodMonths, afterExpiry, owner: 'HR (reviewed by DPO)' })
      return `${r.policyId} owner ${r.owner}, by ${r.updatedBy}`
    })
    await step('vendor DPA review updated (updatedBy)', async () => {
      const items = (await ok('legal', 'GET', '/privacy/vendors')).items as any[]
      const v = items.find((x) => x.vendorId === 'VND-04') ?? items[0]
      check(v, 'no vendor')
      if (v.updatedBy) throw new Already(`${v.vendorId} updated by ${v.updatedBy}`)
      const { name, service, dataShared, location, dpaStatus, dpaSignedOn, dpaExpiry, contact } = v
      const r = await ok('legal', 'PUT', `/privacy/vendors/${v.vendorId}`, { name, service, dataShared, location, dpaStatus, ...(dpaSignedOn ? { dpaSignedOn } : {}), ...(dpaExpiry ? { dpaExpiry } : {}), lastReview: '2026-11-27', contact, notes: demo('Annual DPA review done; DR drill report for Q3 received') })
      return `${r.vendorId} ${r.dpaStatus}, by ${r.updatedBy}`
    })
  },
}
