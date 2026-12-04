// Demo data for the Communications section (v2): Email (mail_messages), Announcements (broadcasts + broadcast_deliveries)
// and Push notifications (push_campaigns + push_tokens). LOCAL MongoDB only.
//
//   npx tsx scripts/seed-communications.ts            (seed / re-seed)
//   npx tsx scripts/seed-communications.ts --remove   (only delete this script's docs)
//
// - Writes straight to Mongo (documents are built with the real Mongoose models and validated against them), so every
//   optional field can be filled, history / approval timestamps can lie in the past and per-user mail copies follow the
//   mail service's model: the sender keeps a "sent" copy, every internal recipient (to / cc / bcc) gets an "inbox" copy,
//   all copies of one delivery share msgId (and assignedTo).
// - Seeded docs are recognisable by id prefix and removed first on every run (idempotent; never touches other docs):
//     mail_messages        mailId ML-CD-*  (+ any copy whose msgId is ML-CD-*, e.g. made later by assign / scheduler)
//     broadcasts           broadcastId BR-CD-*
//     broadcast_deliveries broadcastId BR-CD-*
//     push_campaigns       campaignId PN-CD-*
//     push_tokens          token comm-demo-*
// - Refuses any URI that is not a local mongodb:// host (never Atlas / mongodb+srv). Does not read .env.
import mongoose from 'mongoose'
import { MailMessage, type MailDoc } from '../src/modules/mail/model.js'
import { Broadcast, BroadcastDelivery, PushCampaign, type Audience, type BroadcastDoc } from '../src/modules/broadcast/model.js'

const URI = process.env.COMM_SEED_URI ?? 'mongodb://127.0.0.1:27081/dexter_erp?replicaSet=rs0&directConnection=true'
// --live: the v2 demo DB only (Atlas db `dexter_v2_demo`, URI passed in COMM_SEED_URI) — never the v1 `dexter_demo` or any other db
const LIVE_OK = process.argv.includes('--live') && /^mongodb(\+srv)?:\/\/[^/]+\/dexter_v2_demo(\?|$)/.test(URI)
if (!LIVE_OK && !/^mongodb:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(URI)) {
  console.error(`Refusing to seed a non-local database: ${URI.replace(/\/\/[^@]*@/, '//***@')}`)
  process.exit(2)
}
const REMOVE_ONLY = process.argv.includes('--remove')

const NOW = Date.now()
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const ago = (ms: number) => new Date(NOW - ms)
const ahead = (ms: number) => new Date(NOW + ms)
const utcDay = (d: Date | number) => new Date(d).toISOString().slice(0, 10)

await mongoose.connect(URI)
const db = mongoose.connection.db!
console.log(`Connected to ${db.databaseName} @ ${URI.replace(/\?.*$/, '')}`)

// ── cleanup (own docs only) ──
const rm = {
  mail: (await db.collection('mail_messages').deleteMany({ $or: [{ mailId: /^ML-CD-/ }, { msgId: /^ML-CD-/ }] })).deletedCount,
  deliveries: (await db.collection('broadcast_deliveries').deleteMany({ broadcastId: /^BR-CD-/ })).deletedCount,
  broadcasts: (await db.collection('broadcasts').deleteMany({ broadcastId: /^BR-CD-/ })).deletedCount,
  campaigns: (await db.collection('push_campaigns').deleteMany({ campaignId: /^PN-CD-/ })).deletedCount,
  tokens: (await db.collection('push_tokens').deleteMany({ token: /^comm-demo-/ })).deletedCount,
}
console.log('Removed previous comm-demo docs:', rm)
if (REMOVE_ONLY) {
  await mongoose.disconnect()
  process.exit(0)
}

// ── reference data from the local DB ──
type U = { userId: string; name: string; email: string; role: string; status: string; employeeId?: string; franchiseId?: string }
const users = (await db.collection('users').find({}, { projection: { userId: 1, name: 1, email: 1, role: 1, status: 1, employeeId: 1, franchiseId: 1 } }).toArray()) as unknown as U[]
const byId = new Map(users.map((u) => [u.userId, u]))
const need = (id: string) => {
  const u = byId.get(id)
  if (!u) throw new Error(`User ${id} not found in the local DB — run the base seed first`)
  return u
}
const active = users.filter((u) => u.status === 'Active')
const staff = active.filter((u) => u.role !== 'Franchisee')
const first = (u: U) => u.name.split(' ')[0]!

const ids = async (col: string, field: string, n: number, fallback: string[]) => {
  const rows = await db.collection(col).find({ [field]: { $exists: true } }, { projection: { [field]: 1 } }).limit(n).toArray()
  const got = rows.map((r) => String(r[field]))
  return got.length ? got : fallback
}
const CMP = await ids('complaints', 'complaintId', 8, ['CMP-000001', 'CMP-000002', 'CMP-000003'])
const SITES = await ids('sites', 'siteId', 6, ['SITE-UP-0005'])
const ATMS = await ids('sites', 'atmId', 6, ['DXUP70035'])
const SAL = await ids('finance_salaries', 'recordId', 3, ['SAL-0001'])
const GST = await ids('finance_gst_invoices', 'recordId', 3, ['GST-0001'])
const BAT = await ids('payout_batches', 'batchId', 3, ['BAT-00001'])
const LEGD = await ids('legal_documents', 'docId', 4, ['LEG-LOI-SITE-UP-0005'])
const CHQ = await ids('legal_cheques', 'chequeId', 3, ['CHQ-00001'])
const FRS = (await db.collection('franchises').find({}, { projection: { frId: 1, state: 1 } }).toArray()) as unknown as { frId: string; state?: string }[]
const files = (await db.collection('files').find({}, { projection: { fileId: 1, originalName: 1, size: 1 } }).limit(12).toArray()) as unknown as { fileId: string; originalName: string; size: number }[]
const pick = <T>(xs: T[], i: number) => xs[((i % xs.length) + xs.length) % xs.length]!

// ═══════════════════════════════ 1. EMAIL ═══════════════════════════════
const MAIL_DEPTS = ['Support', 'Finance', 'Legal', 'Verification', 'Projects', 'Sales']
const STATUSES = ['Open', 'Pending', 'Resolved'] as const
const PRIORITIES = ['High', 'Medium', 'Normal', 'Low'] as const

// mentions: same rule as mail/service.ts mentionsIn (@first-name or full name, sender excluded)
const L = '[\\p{L}\\p{N}_]'
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const cands = active.map((u) => ({ userId: u.userId, email: u.email.toLowerCase(), first: new RegExp(`@${esc(first(u))}(?!${L})`, 'iu'), full: new RegExp(`(?<!${L})${esc(u.name.trim()).replace(/ /g, '\\s+')}(?!${L})`, 'iu') }))
const mentionsIn = (subject: string, body: string, fromEmail: string) => {
  const text = `${subject}\n${body.replace(/<[^>]+>/g, ' ')}`
  return cands.filter((c) => c.email !== fromEmail.toLowerCase() && (c.first.test(text) || c.full.test(text))).map((c) => c.userId)
}

let mailSeq = 0
const nextMailId = () => `ML-CD-${String(++mailSeq).padStart(5, '0')}`
const mailDocs: Partial<MailDoc>[] = []
type Att = { fileId?: string; name: string; size: number }
type Link = { module: string; refId: string }
type CopyFlags = Partial<Pick<MailDoc, 'read' | 'starred' | 'archived' | 'followUp' | 'followUpAt'>>
type Spec = {
  from: U
  to: (U | string)[]
  cc?: (U | string)[]
  bcc?: (U | string)[]
  subject: string
  body: string
  at: Date
  priority: MailDoc['priority']
  department: string
  status: MailDoc['status']
  attachments?: Att[]
  link?: Link
  assignedTo?: U
  threadId?: string
  replyTo?: string // mailId of the parent in the sender's own mailbox
  flags?: Record<string, CopyFlags> // per-owner copy flags (sender copy included)
}
const addr = (x: U | string) => (typeof x === 'string' ? x.toLowerCase() : x.email.toLowerCase())
const internalOf = (xs: (U | string)[]) => xs.map((x) => (typeof x === 'string' ? active.find((u) => u.email.toLowerCase() === x.toLowerCase()) : x.status === 'Active' ? x : undefined)).filter((u): u is U => !!u)

/** Deliver like mail/service.ts deliver(): sender "sent" copy + one inbox copy per internal recipient. Returns mailIds per owner. */
function deliver(s: Spec): Record<string, string> {
  const senderId = nextMailId()
  const to = s.to.map(addr)
  const cc = (s.cc ?? []).map(addr)
  const bcc = (s.bcc ?? []).map(addr)
  const internal = [...new Map(internalOf([...s.to, ...(s.cc ?? []), ...(s.bcc ?? [])]).map((u) => [u.userId, u])).values()]
  const internalEmails = new Set(internal.map((u) => u.email.toLowerCase()))
  const external = [...new Set([...to, ...cc, ...bcc])].filter((e) => !internalEmails.has(e))
  const threadId = s.threadId ?? senderId
  const base = {
    threadId, fromName: s.from.name, fromEmail: s.from.email.toLowerCase(), to, cc, subject: s.subject, body: s.body, at: s.at, deleted: false,
    priority: s.priority, department: s.department, status: s.status, attachments: s.attachments ?? [], link: s.link, msgId: senderId,
    assignedTo: s.assignedTo?.userId, assignedToName: s.assignedTo?.name, mentions: mentionsIn(s.subject, s.body, s.from.email), mentionsScanned: true,
    createdAt: s.at, updatedAt: s.at,
  }
  const out: Record<string, string> = { [s.from.userId]: senderId }
  const sf = s.flags?.[s.from.userId] ?? {}
  mailDocs.push({ ...base, mailId: senderId, ownerUserId: s.from.userId, folder: 'sent', bcc, read: true, starred: sf.starred ?? false, archived: sf.archived ?? false, followUp: sf.followUp ?? false, followUpAt: sf.followUpAt, sendState: 'Sent', replyTo: s.replyTo, externalRecipients: external })
  for (const u of internal) {
    if (u.userId === s.from.userId) continue
    const f = s.flags?.[u.userId] ?? {}
    const id = nextMailId()
    out[u.userId] = id
    mailDocs.push({ ...base, mailId: id, ownerUserId: u.userId, folder: 'inbox', bcc: [], read: f.read ?? (mailSeq % 3 !== 0), starred: f.starred ?? false, archived: f.archived ?? false, followUp: f.followUp ?? false, followUpAt: f.followUp ? f.followUpAt : undefined, replyTo: s.replyTo, externalRecipients: [] })
  }
  return out
}

const ATT_POOL: Att[] = [
  ...files.slice(0, 6).map((f) => ({ fileId: f.fileId, name: f.originalName, size: f.size })),
  { name: 'CBR_reconciliation_Nov26.xlsx', size: 48_312 },
  { name: 'site_photos_DXUP70035.zip', size: 2_412_544 },
  { name: 'LOI_signed_scan.pdf', size: 384_120 },
  { name: 'cash_loading_SOP_v3.docx', size: 96_808 },
  { name: 'payout_variance_report.csv', size: 12_904 },
  { name: 'engineer_visit_report.jpg', size: 641_022 },
]
const attachmentsFor = (i: number): Att[] => (i % 3 === 1 ? [pick(ATT_POOL, i), pick(ATT_POOL, i + 5)] : i % 3 === 2 && i % 2 === 0 ? [pick(ATT_POOL, i)] : [])

// 18 inbound scenarios: [department, subject, body (u = recipient first name, s = sender), link]
type Scn = { dept: string; subject: string; body: (u: string, s: string) => string; link?: Link }
const SCN: Scn[] = [
  { dept: 'Support', subject: `ATM ${pick(ATMS, 0)} — repeated cash-out complaint`, body: (u, s) => `Hi ${u},\n\nThe site has logged three cash-out complaints this week. Engineer visit is booked for tomorrow 10 AM. Please confirm the CRA slot.\n\nRegards,\n${s}`, link: { module: 'Complaint', refId: pick(CMP, 0) } },
  { dept: 'Finance', subject: `Payout batch ${pick(BAT, 0)} awaiting your approval`, body: (u, s) => `@${u} the November payout batch is reconciled; variance is ₹1,240 on two sites (report attached). Please approve before the 5 PM bank cut-off.\n\n— ${s}`, link: { module: 'Payout', refId: pick(BAT, 0) } },
  { dept: 'Legal', subject: `LOI verification — ${pick(LEGD, 0)}`, body: (u, s) => `Dear ${u},\n\nPage 2 of the signed LOI is missing the stamp. I have asked the franchisee to re-share; holding the site profile until then.\n\n${s}`, link: { module: 'Legal', refId: pick(LEGD, 0) } },
  { dept: 'Verification', subject: 'KYC re-verification for franchise FR-UP-00305', body: (u, s) => `${u}, the PAN on file does not match the bank account holder name. Can you raise a re-verification request?\n\nThanks, ${s}` },
  { dept: 'Projects', subject: `Installation checklist — ${pick(SITES, 1)}`, body: (u, s) => `Hi ${u}, the installation checklist is 9/12 complete. UPS earthing and signage are pending. Photos attached.\n\n${s}`, link: { module: 'ATM Site', refId: pick(SITES, 1) } },
  { dept: 'Sales', subject: 'New franchise enquiry — Lucknow cluster (6 sites)', body: (u, s) => `Hello ${u},\n\nA partner in Lucknow wants to take 6 sites in the Gomti Nagar cluster. Shall I schedule a call this week?\n\n${s}` },
  { dept: 'Support', subject: `Card retained at ${pick(ATMS, 2)} — customer escalation`, body: (u, s) => `@${u} customer escalated on Twitter; card retained twice at the same ATM. Please treat as priority.\n\n${s}`, link: { module: 'Complaint', refId: pick(CMP, 2) } },
  { dept: 'Finance', subject: `GST invoice ${pick(GST, 0)} — mismatch in HSN code`, body: (u, s) => `Hi ${u}, the GST invoice shows HSN 9971 instead of 9984. Can we reissue before filing?\n\n${s}`, link: { module: 'Finance', refId: pick(GST, 0) } },
  { dept: 'Legal', subject: `Cheque ${pick(CHQ, 0)} bounced — notice under Sec 138`, body: (u, s) => `Dear ${u},\n\nThe security cheque bounced (funds insufficient). Draft legal notice is attached for review.\n\n${s}`, link: { module: 'Legal', refId: pick(CHQ, 0) } },
  { dept: 'Verification', subject: 'Police verification pending — 3 CRA custodians', body: (u, s) => `${u}, PVC is pending for 3 custodians in the Agra zone. Deadline is Friday.\n\n${s}` },
  { dept: 'Projects', subject: 'Site survey report — Jaipur Regional Office', body: (u, s) => `Hi ${u}, survey done for 4 shortlisted locations; two meet footfall criteria. Summary attached.\n\n${s}`, link: { module: 'ATM Site', refId: pick(SITES, 3) } },
  { dept: 'Sales', subject: 'Q3 franchise acquisition target review', body: (u, s) => `Team,\n\nWe are at 78% of the Q3 target. @${u} please share the pipeline for December.\n\n${s}` },
  { dept: 'Support', subject: `Dispense error at ${pick(ATMS, 4)} resolved`, body: (u, s) => `Hi ${u}, the dispenser module was replaced; site is back in service. Closing the complaint once the customer confirms.\n\n${s}`, link: { module: 'Complaint', refId: pick(CMP, 4) } },
  { dept: 'Finance', subject: `Salary record ${pick(SAL, 0)} — arrears query`, body: (u, s) => `${u}, two field officers raised arrears queries for October. Please check against the attendance sheet.\n\n${s}`, link: { module: 'Finance', refId: pick(SAL, 0) } },
  { dept: 'Legal', subject: `Rent agreement renewal — ${pick(LEGD, 1)}`, body: (u, s) => `Dear ${u},\n\nThe rent agreement for this site expires on 31 Dec. Landlord wants a 7% escalation.\n\n${s}`, link: { module: 'Legal', refId: pick(LEGD, 1) } },
  { dept: 'Verification', subject: 'Address proof re-upload — franchise onboarding', body: (u, s) => `Hi ${u}, the electricity bill uploaded is older than 3 months; asked the applicant for a fresh one.\n\n${s}` },
  { dept: 'Projects', subject: 'Brand refresh — signage vendor quotes', body: (u, s) => `${u}, three vendor quotes received for the new signage. Recommending vendor B (lowest landed cost).\n\n${s}` },
  { dept: 'Sales', subject: 'Festival scheme launch — franchisee incentives', body: (u, s) => `Hello ${u},\n\nDraft incentive slab for the festival scheme is attached. Comments by Monday please.\n\n${s}` },
]
// age of each inbound scenario: today (minutes), last 7 days, last 30 days, older
const AGE = [25 * MIN, 2 * HOUR, 4 * HOUR + 10 * MIN, 1 * DAY + 3 * HOUR, 2 * DAY, 3 * DAY + 5 * HOUR, 5 * DAY, 6 * DAY + 2 * HOUR, 9 * DAY, 12 * DAY, 15 * DAY, 19 * DAY, 23 * DAY, 27 * DAY, 29 * DAY, 38 * DAY, 52 * DAY, 75 * DAY]
const EXTERNAL = ['rbi.liaison@hitachi-payments.example', 'ops@cra-logistics.example', 'legal@khaitan-associates.example', 'accounts@bankpartner.example']

const FOCUS = ['USR-002', 'USR-001', 'USR-003', 'USR-004', 'USR-005', 'USR-006', 'USR-007'].map(need)
const senders = staff.filter((u) => u.userId !== 'USR-012' && u.userId !== 'USR-013')
const franchisee = active.find((u) => u.role === 'Franchisee')

FOCUS.forEach((me, k) => {
  const others = senders.filter((u) => u.userId !== me.userId)
  const otherFocus = FOCUS.filter((u) => u.userId !== me.userId)
  // ── inbound ──
  SCN.forEach((sc, i) => {
    const from = i === 15 && franchisee ? franchisee : pick(others, i + k)
    const subj = i % 5 === 2 ? `${sc.subject} — attn ${first(me)}` : sc.subject
    let body = sc.body(first(me), from.name)
    if (i === 9) body += `\n\nCc'ing ${me.name} for visibility.` // full-name mention
    if (i % 5 === 2 && !body.includes(`@${first(me)}`)) body = `@${first(me)} ${body}`
    const bccMe = i % 8 === 7
    const to: (U | string)[] = bccMe ? [pick(otherFocus, i).userId === from.userId ? pick(otherFocus, i + 1) : pick(otherFocus, i)] : [me]
    const cc: (U | string)[] = i % 4 === 1 ? [pick(otherFocus.filter((u) => u.userId !== from.userId), i + k)] : i % 4 === 3 ? [pick(EXTERNAL, i)] : []
    const assignedTo = i % 6 === 0 ? me : i % 6 === 3 ? pick(otherFocus, i + 2) : undefined
    const followUp = i % 4 === 2
    const flags: Record<string, CopyFlags> = {
      [me.userId]: { read: i % 3 !== 0, starred: i % 5 === 1 || i === 6, archived: i % 7 === 3, followUp, followUpAt: followUp ? (i % 8 === 2 ? ago(1 * DAY) : ahead((i % 5 + 1) * DAY)) : undefined },
    }
    const ids = deliver({
      from, to, cc, bcc: bccMe ? [me] : [], subject: subj, body, at: ago(AGE[i]! + k * 7 * MIN), priority: PRIORITIES[(i + k) % 4]!, department: sc.dept, status: STATUSES[(i + k) % 3]!,
      attachments: attachmentsFor(i + k), link: sc.link, assignedTo, flags,
    })
    // threads: me replies, then the sender replies again (scenarios 0 and 4)
    if (i === 0 || i === 4) {
      const t0 = AGE[i]! + k * 7 * MIN
      const tid = ids[from.userId]!
      const r1 = deliver({ from: me, to: [from], cc: cc.filter((x) => typeof x !== 'string'), subject: `Re: ${subj}`, body: `Thanks ${first(from)} — noted. @${first(from)} please share the ETA and keep this thread updated.\n\n${me.name}`, at: new Date(NOW - t0 + Math.min(t0 / 3, 40 * MIN)), priority: PRIORITIES[(i + k) % 4]!, department: sc.dept, status: 'Pending', link: sc.link, threadId: tid, replyTo: ids[me.userId], attachments: [] })
      deliver({ from, to: [me], subject: `Re: ${subj}`, body: `Hi ${first(me)}, ETA is tomorrow 11 AM. Engineer report attached.\n\n${from.name}`, at: new Date(NOW - t0 + Math.min((t0 * 2) / 3, 80 * MIN)), priority: PRIORITIES[(i + k) % 4]!, department: sc.dept, status: i === 0 ? 'Resolved' : 'Pending', link: sc.link, threadId: tid, replyTo: r1[from.userId], attachments: [pick(ATT_POOL, i + 11)], flags: { [me.userId]: { read: false, starred: true } } })
    }
  })

  // ── outbound (sent) ──
  const OUT: { to: (U | string)[]; cc?: (U | string)[]; bcc?: (U | string)[]; subject: string; body: string; dept: string; link?: Link; age: number; flags?: CopyFlags }[] = [
    { to: [pick(otherFocus, 0), pick(otherFocus, 1)], cc: [pick(otherFocus, 2)], subject: 'Weekly ops review — agenda', body: `Team, agenda for Monday: CBR backlog, payout holds, pending LOIs. @${first(pick(otherFocus, 0))} please bring the complaint ageing report.\n\n${me.name}`, dept: 'Support', age: 50 * MIN, flags: { starred: true } },
    { to: [pick(otherFocus, 3)], bcc: [pick(otherFocus, 4)], subject: `Re-verification approved — ${pick(SITES, k)}`, body: `Approved. Please proceed with the site activation.\n\n${me.name}`, dept: 'Verification', link: { module: 'ATM Site', refId: pick(SITES, k) }, age: 2 * DAY + 4 * HOUR, flags: { followUp: true, followUpAt: ahead(2 * DAY) } },
    { to: [pick(EXTERNAL, k)], cc: [pick(otherFocus, 1)], subject: 'Cash replenishment schedule — December', body: `Dear partner,\n\nPlease find the December replenishment schedule attached. Kindly confirm vehicle allocation.\n\nRegards,\n${me.name}\nDexter India`, dept: 'Finance', link: { module: 'Payout', refId: pick(BAT, k) }, age: 8 * DAY },
    { to: [pick(otherFocus, 2)], subject: `Legal hold — ${pick(LEGD, k)}`, body: `Putting this site on legal hold until the rent dispute is settled. @${first(pick(otherFocus, 2))} FYI.\n\n${me.name}`, dept: 'Legal', link: { module: 'Legal', refId: pick(LEGD, k) }, age: 21 * DAY, flags: { archived: true } },
    { to: [pick(otherFocus, 4), pick(otherFocus, 5)], subject: 'Franchise meet — Agra zone', body: `Hi both, let's meet the Agra franchisees on the 12th. Venue and deck to follow.\n\n${me.name}`, dept: 'Sales', age: 44 * DAY },
  ]
  OUT.forEach((o, j) => {
    deliver({ from: me, to: o.to, cc: o.cc, bcc: o.bcc, subject: o.subject, body: o.body, at: ago(o.age + k * 11 * MIN), priority: PRIORITIES[(j + k + 1) % 4]!, department: o.dept, status: STATUSES[(j + k + 1) % 3]!, attachments: attachmentsFor(j + k + 1), link: o.link, assignedTo: j === 1 ? pick(otherFocus, 3) : undefined, flags: { [me.userId]: o.flags ?? {} } })
  })

  // ── scheduled (folder sent, sendState Scheduled, scheduledAt in the future; recipients get nothing until delivery) ──
  ;[
    { to: [pick(otherFocus, 0)], cc: [pick(EXTERNAL, k + 1)], subject: 'Reminder: month-end CBR submission', body: `Gentle reminder — month-end CBR must be submitted by 11 AM on the 1st. @${first(pick(otherFocus, 0))}\n\n${me.name}`, dept: 'Support', inMs: 1 * DAY + 3 * HOUR, link: { module: 'Complaint', refId: pick(CMP, k + 1) } },
    { to: [pick(otherFocus, 2), pick(otherFocus, 3)], bcc: [pick(otherFocus, 4)], subject: 'Payout release confirmation', body: `The payout batch will be released at 10 AM. Please keep the bank portal ready.\n\n${me.name}`, dept: 'Finance', inMs: 4 * DAY, link: { module: 'Payout', refId: pick(BAT, k + 1) } },
  ].forEach((s, j) => {
    const id = nextMailId()
    const at = ago((j + 1) * 3 * HOUR)
    mailDocs.push({
      mailId: id, ownerUserId: me.userId, folder: 'sent', threadId: id, fromName: me.name, fromEmail: me.email.toLowerCase(), to: s.to.map(addr), cc: (s.cc ?? []).map(addr), bcc: (s.bcc ?? []).map(addr),
      subject: s.subject, body: s.body, at, read: true, starred: j === 0, archived: false, deleted: false, priority: PRIORITIES[(j + k + 2) % 4]!, department: s.dept, status: 'Open',
      attachments: [pick(ATT_POOL, j + k)], sendState: 'Scheduled', scheduledAt: ahead(s.inMs + k * HOUR), link: s.link, externalRecipients: (s.cc ?? []).filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase()),
      msgId: id, followUp: j === 1, followUpAt: j === 1 ? ahead(5 * DAY) : undefined, mentions: mentionsIn(s.subject, s.body, me.email), mentionsScanned: true, createdAt: at, updatedAt: at,
    })
  })

  // ── drafts (owner copy only, read) ──
  const threadParent = mailDocs.find((m) => m.ownerUserId === me.userId && m.folder === 'inbox' && m.subject?.startsWith('Re: '))
  ;[
    { to: [pick(otherFocus, 1)], cc: [] as (U | string)[], subject: 'Draft: escalation matrix update', body: `Proposed escalation matrix for L1/L2/L3 complaints — @${first(pick(otherFocus, 1))} please review before I circulate.`, dept: 'Support', link: { module: 'Complaint', refId: pick(CMP, k + 3) }, age: 35 * MIN },
    { to: [pick(EXTERNAL, k + 2)], cc: [pick(otherFocus, 2)], subject: 'Draft: response to bank audit observation', body: 'Dear Sir/Madam,\n\nWith reference to your observation dated…', dept: 'Legal', link: { module: 'Legal', refId: pick(CHQ, k) }, age: 3 * DAY },
    { to: threadParent ? [threadParent.fromEmail!] : [pick(otherFocus, 3)], cc: [], subject: threadParent ? `Re: ${threadParent.subject!.replace(/^Re: /, '')}` : 'Draft: follow-up', body: 'Thanks for the update — one more question on the…', dept: threadParent?.department ?? 'Projects', link: threadParent?.link, age: 14 * DAY, reply: threadParent },
  ].forEach((d, j) => {
    const id = nextMailId()
    const at = ago(d.age + k * 5 * MIN)
    mailDocs.push({
      mailId: id, ownerUserId: me.userId, folder: 'drafts', threadId: d.reply?.threadId ?? id, fromName: me.name, fromEmail: me.email.toLowerCase(), to: d.to.map(addr), cc: d.cc.map(addr), bcc: j === 1 ? [pick(otherFocus, 4).email] : [],
      subject: d.subject, body: d.body, at, read: true, starred: false, archived: false, deleted: false, priority: PRIORITIES[(j + k + 3) % 4]!, department: d.dept, status: 'Open',
      attachments: j === 1 ? [pick(ATT_POOL, k + 2)] : [], replyTo: d.reply?.mailId, link: d.link, externalRecipients: [], followUp: false, mentions: [], mentionsScanned: false, createdAt: at, updatedAt: at,
    })
  })
})

// validate against the Mongoose model, insert raw (keeps the past createdAt / updatedAt)
const asRaw = <T>(M: mongoose.Model<T>, docs: Partial<T>[]) =>
  docs.map((d) => {
    const m = new M(d)
    const err = m.validateSync()
    if (err) throw err
    const o = m.toObject() as Record<string, unknown>
    for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]
    return o
  })
await db.collection('mail_messages').insertMany(asRaw(MailMessage, mailDocs))

// ═══════════════════════════════ 2. ANNOUNCEMENTS ═══════════════════════════════
const B_TYPES = ['Policy Circular', 'SOP Update', 'Compliance Alert', 'Festival Greeting', 'System Maintenance', 'Scheme Launch', 'Training Notice', 'Announcement']
const B_PRIORITIES = ['Critical', 'Urgent', 'Important', 'Normal'] as const
const LANGUAGES = ['English', 'Hindi', 'English + Hindi', 'Multi-Lingual']
const APPROVAL_LEVELS = ['HOD', 'Admin', 'Super Admin']
const AUD = (p: Partial<Audience>): Audience => ({ allStaff: false, allFranchisees: false, roles: [], departments: [], franchiseIds: [], states: [], ...p })
const describe = (a: Audience) => {
  const parts: string[] = []
  if (a.allStaff) parts.push('All staff')
  if (a.allFranchisees) parts.push('All franchisees')
  if (a.roles.length) parts.push(a.roles.length <= 2 ? a.roles.join(', ') : `${a.roles.length} roles`)
  if (a.departments.length) parts.push(a.departments.length <= 2 ? `${a.departments.join(', ')} dept.` : `${a.departments.length} departments`)
  if (a.states.length) parts.push(a.states.length <= 2 ? `Franchisees in ${a.states.join(', ')}` : `Franchisees in ${a.states.length} states`)
  if (a.franchiseIds.length) parts.push(`${a.franchiseIds.length} franchise${a.franchiseIds.length === 1 ? '' : 's'}`)
  return parts.join(' · ')
}
// same resolution as broadcast/service.ts resolveAudience (local DB)
const emps = (await db.collection('employees').find({ status: 'Active' }, { projection: { employeeId: 1, department: 1 } }).toArray()) as unknown as { employeeId: string; department: string }[]
const resolve = (a: Audience) =>
  active.filter((u) => {
    const fr = u.role === 'Franchisee'
    const frState = FRS.find((f) => f.frId === u.franchiseId)?.state
    return (
      (a.allStaff && !fr) || (a.allFranchisees && fr) || a.roles.includes(u.role) ||
      (a.departments.length > 0 && !!u.employeeId && emps.some((e) => e.employeeId === u.employeeId && a.departments.includes(e.department))) ||
      (fr && !!u.franchiseId && a.franchiseIds.includes(u.franchiseId)) || (fr && !!frState && a.states.includes(frState))
    )
  })
const frState = FRS[0]?.state ?? 'Uttar Pradesh'
const frIds = FRS.slice(0, 3).map((f) => f.frId)

const P = (id: string) => need(id)
const meera = P('USR-002'), paras = P('USR-001'), vikram = P('USR-003'), priya = P('USR-004'), kavita = P('USR-005'), rohit = P('USR-006'), arjun = P('USR-007')
type BSpec = {
  status: BroadcastDoc['status']; title: string; msg: string; aud: Audience; by: U; reviewer?: U; remarks?: string; created: number; sched?: number; channels: string[]; ack: boolean; att?: boolean; cancelReason?: string; rescheduled?: boolean; viaScheduler?: boolean
}
const BS: BSpec[] = [
  // Drafts
  { status: 'Draft', title: 'Revised SOP for card retention handling', msg: 'Card retained at ATM: log the complaint within 30 minutes, inform the bank branch, and hand over the card only against ID proof and a signed acknowledgement.', aud: AUD({ departments: ['Operations', 'Field Operations'] }), by: meera, created: 2 * HOUR, channels: ['In-App', 'Email'], ack: true, att: true },
  { status: 'Draft', title: 'Holiday calendar 2027', msg: 'Attached is the holiday calendar for 2027. Regional holidays apply as per the state of posting.', aud: AUD({ allStaff: true }), by: priya, created: 1 * DAY, sched: 20 * DAY, channels: ['In-App'], ack: false, att: true },
  { status: 'Draft', title: 'Network downtime window (draft)', msg: 'Switch upgrade at the Mumbai DC; ATMs on the old switch may show "Out of service" for up to 20 minutes.', aud: AUD({ allFranchisees: true }), by: arjun, created: 3 * DAY, channels: ['SMS', 'WhatsApp'], ack: false },
  // Pending approval (others' — Admin can decide; one of Meera's own)
  { status: 'Pending Approval', title: 'Mandatory cash loading cut-off: 11:00 AM', msg: 'From 15 Dec, cash loading must be confirmed in the ERP before 11:00 AM. Late confirmations will be flagged in the daily MIS.', aud: AUD({ allFranchisees: true, departments: ['Operations'] }), by: vikram, created: 5 * HOUR, channels: ['In-App', 'WhatsApp', 'Push'], ack: true, att: true },
  { status: 'Pending Approval', title: 'Quarterly GST reconciliation deadline', msg: 'All franchisees must upload GST invoices for Q3 by 20 Dec. Missing invoices will hold the payout.', aud: AUD({ allFranchisees: true, departments: ['Finance'] }), by: priya, created: 1 * DAY + 2 * HOUR, sched: 2 * DAY, channels: ['Email', 'SMS'], ack: true },
  { status: 'Pending Approval', title: 'Compliance alert: RBI circular on ATM uptime', msg: 'RBI has revised the penalty for cash-outs beyond 10 hours a month. Please read the attached circular.', aud: AUD({ departments: ['Legal', 'Management'], roles: ['Legal Team'] }), by: kavita, created: 2 * DAY, channels: ['All Channels'], ack: true, att: true },
  { status: 'Pending Approval', title: 'Admin desk relocation notice', msg: 'The admin desk moves to the 3rd floor from Monday. Courier and dak will be received there.', aud: AUD({ departments: ['Administration'] }), by: meera, created: 6 * HOUR, channels: ['In-App'], ack: false },
  // Changes requested
  { status: 'Changes Requested', title: 'Festival scheme — franchisee incentive slabs', msg: 'Earn up to ₹15,000 extra by hitting 120% of the transaction target between 1 and 31 Jan.', aud: AUD({ allFranchisees: true, states: [frState] }), by: rohit, reviewer: meera, remarks: 'Please add the T&C link and clarify how the target is measured for new sites.', created: 4 * DAY, channels: ['In-App', 'WhatsApp'], ack: false, att: true },
  { status: 'Changes Requested', title: 'Training: new complaint workflow', msg: 'Mandatory 45-minute training on the new complaint workflow on 18 Dec, 3 PM, on Teams.', aud: AUD({ departments: ['Technical', 'Field Operations'] }), by: meera, reviewer: paras, remarks: 'Add a second slot for the field team and the Teams link.', created: 6 * DAY, channels: ['Email'], ack: true },
  // Rejected
  { status: 'Rejected', title: 'Salary advance policy (draft v1)', msg: 'Employees may avail a salary advance of up to 50% of net pay once a quarter.', aud: AUD({ allStaff: true }), by: priya, reviewer: meera, remarks: 'Policy not yet approved by management; do not circulate.', created: 9 * DAY, channels: ['Email'], ack: false },
  { status: 'Rejected', title: 'Weekend site visits for all engineers', msg: 'All engineers must visit at least two sites every Saturday until further notice.', aud: AUD({ roles: ['Engineer', 'Field Officer / Team Leader'] }), by: arjun, reviewer: paras, remarks: 'Conflicts with the labour policy; route through HR.', created: 12 * DAY, channels: ['SMS'], ack: true },
  // Approved (approved, scheduled for a later time; not yet moved to Scheduled)
  { status: 'Approved', title: 'Year-end closing: payout freeze 28–31 Dec', msg: 'No payout changes will be accepted between 28 and 31 Dec for year-end closing.', aud: AUD({ allFranchisees: true, departments: ['Finance'] }), by: priya, reviewer: meera, remarks: 'Approved.', created: 2 * DAY, sched: 6 * DAY, channels: ['In-App', 'Email', 'SMS'], ack: true },
  { status: 'Approved', title: 'Project milestones — Q4 rollouts', msg: '42 new sites go live in Q4. Project heads, please share weekly progress in the tracker.', aud: AUD({ departments: ['Projects'] }), by: rohit, reviewer: paras, created: 1 * DAY, sched: 3 * DAY, channels: ['In-App'], ack: false },
  // Scheduled
  { status: 'Scheduled', title: 'Planned maintenance: ERP downtime Sunday 2–4 AM', msg: 'The ERP will be unavailable on Sunday between 2:00 and 4:00 AM IST for database maintenance.', aud: AUD({ allStaff: true, allFranchisees: true }), by: meera, reviewer: paras, created: 1 * DAY, sched: 2 * DAY + 6 * HOUR, channels: ['All Channels'], ack: false },
  { status: 'Scheduled', title: 'Happy New Year 2027', msg: 'Wishing all our partners and colleagues a prosperous 2027!', aud: AUD({ allStaff: true, allFranchisees: true }), by: arjun, reviewer: meera, created: 3 * DAY, sched: 27 * DAY, channels: ['In-App', 'WhatsApp', 'Push'], ack: false, att: true, rescheduled: true },
  { status: 'Scheduled', title: 'Field safety drill — Technical team', msg: 'Electrical safety drill for all engineers on Friday 4 PM at the zonal offices.', aud: AUD({ departments: ['Technical'], roles: ['Engineer'] }), by: vikram, reviewer: meera, remarks: 'OK to go.', created: 2 * DAY, sched: 4 * DAY, channels: ['SMS', 'In-App'], ack: true },
  // Published
  { status: 'Published', title: 'Revised cash loading guidelines', msg: 'Revised cash loading guidelines apply to all Cash Live sites. Confirm cash loading before 11:00 AM and report mismatches in the same-day CBR.', aud: AUD({ allStaff: true, allFranchisees: true }), by: vikram, reviewer: meera, created: 3 * HOUR, channels: ['In-App', 'Email'], ack: true, att: true },
  { status: 'Published', title: 'Diwali greetings from Dexter India', msg: 'Wishing you and your family a very happy and safe Diwali!', aud: AUD({ allStaff: true, allFranchisees: true }), by: meera, reviewer: paras, created: 40 * DAY, channels: ['All Channels'], ack: false, att: true },
  { status: 'Published', title: 'SOP update: EOD reconciliation', msg: 'EOD reconciliation now requires the counter-clear slip photo. Updated SOP attached.', aud: AUD({ departments: ['Operations', 'Finance'] }), by: priya, reviewer: meera, created: 5 * DAY, channels: ['In-App', 'Email'], ack: true, att: true },
  { status: 'Published', title: 'Compliance: KYC refresh for franchisees', msg: 'Franchisees with KYC older than 2 years must re-submit PAN, Aadhaar and bank proof by 31 Dec.', aud: AUD({ allFranchisees: true, states: [frState], franchiseIds: frIds }), by: kavita, reviewer: meera, created: 8 * DAY, channels: ['WhatsApp', 'SMS', 'Email'], ack: true },
  { status: 'Published', title: 'New legal document upload in the app', msg: 'Legal documents (LOI, rent agreement, PVC) can now be uploaded from the Dexter app.', aud: AUD({ departments: ['Legal', 'Administration'], allFranchisees: true }), by: kavita, reviewer: paras, created: 12 * DAY, channels: ['Push', 'In-App'], ack: false },
  { status: 'Published', title: 'Management review: Q3 results', msg: 'Q3 transaction volumes are up 14% QoQ. Thank you all for the effort.', aud: AUD({ departments: ['Management'], roles: ['Admin', 'Sub-Admin', 'Project Head'] }), by: paras, reviewer: meera, created: 18 * DAY, channels: ['Email'], ack: false },
  { status: 'Published', title: 'Training notice: field app v2.4', msg: 'Field officers and engineers: complete the v2.4 app training module by Friday.', aud: AUD({ departments: ['Field Operations', 'Technical'] }), by: rohit, reviewer: meera, created: 24 * DAY, channels: ['In-App', 'Push'], ack: true, viaScheduler: true },
  { status: 'Published', title: 'Project rollout: Jaipur cluster live', msg: '12 new ATMs in the Jaipur cluster are now live. Great work, Projects team!', aud: AUD({ departments: ['Projects'], roles: ['Project Team'] }), by: rohit, reviewer: paras, created: 33 * DAY, channels: ['In-App'], ack: false },
  // Cancelled
  { status: 'Cancelled', title: 'Townhall on 10 Dec (cancelled)', msg: 'All-hands townhall at 5 PM in the BKC office and on Teams.', aud: AUD({ allStaff: true }), by: meera, reviewer: paras, created: 5 * DAY, sched: 6 * DAY, channels: ['Email', 'In-App'], ack: false, cancelReason: 'Townhall postponed to January; a new notice will follow.' },
  { status: 'Cancelled', title: 'Scheme launch — Monsoon bonanza', msg: 'Monsoon bonanza scheme for franchisees: extra ₹2 per transaction.', aud: AUD({ allFranchisees: true }), by: rohit, reviewer: meera, created: 10 * DAY, sched: 2 * DAY, channels: ['WhatsApp'], ack: false, att: true, cancelReason: 'Scheme withdrawn by management.' },
]
const ATT_B = files.length ? files : [{ fileId: undefined as unknown as string, originalName: 'circular.pdf', size: 204_800 }]
const bDocs: Partial<BroadcastDoc>[] = []
const dDocs: Record<string, unknown>[] = []
BS.forEach((s, i) => {
  const broadcastId = `BR-CD-${String(101 + i)}`
  const createdAt = ago(s.created)
  const submitted = new Date(createdAt.getTime() + 20 * MIN)
  const reviewedAt = new Date(submitted.getTime() + Math.min(s.created / 3, 6 * HOUR))
  const reviewer = s.reviewer ?? (s.by.userId === meera.userId ? paras : meera)
  const recipients = resolve(s.aud)
  const scheduled = s.sched !== undefined
  // published-in-the-past broadcasts that were "scheduled" publish at their scheduled time; others right after approval
  const publishedAt = s.status === 'Published' ? (s.viaScheduler ? new Date(reviewedAt.getTime() + 1 * DAY) : new Date(reviewedAt.getTime() + 1 * MIN)) : undefined
  const scheduledFor = scheduled ? ahead(s.sched!) : s.viaScheduler ? publishedAt : undefined
  const h = (at: Date, by: string, action: string, detail?: string) => ({ at, by, action, detail })
  const history: BroadcastDoc['history'] = []
  const isDraft = s.status === 'Draft'
  history.push(h(createdAt, s.by.name, isDraft ? 'Draft created' : 'Created and submitted for approval'))
  if (isDraft) history.push(h(new Date(createdAt.getTime() + 15 * MIN), s.by.name, 'Edited'))
  if (s.status === 'Changes Requested') history.push(h(reviewedAt, reviewer.name, 'Changes requested', s.remarks))
  if (s.status === 'Rejected') history.push(h(reviewedAt, reviewer.name, 'Rejected', s.remarks))
  const approved = ['Approved', 'Scheduled', 'Published', 'Cancelled'].includes(s.status)
  if (approved) history.push(h(reviewedAt, reviewer.name, 'Approved', s.remarks ? `Pending Approval → Approved · ${s.remarks}` : 'Pending Approval → Approved'))
  if ((s.status === 'Scheduled' || s.status === 'Cancelled') && scheduledFor) history.push(h(reviewedAt, reviewer.name, 'Scheduled', `Approved → Scheduled for ${(s.rescheduled ? ahead(s.sched! - 2 * DAY) : scheduledFor).toISOString()}`))
  if (s.rescheduled) history.push(h(ago(1 * DAY), s.by.name, 'Rescheduled', `${ahead(s.sched! - 2 * DAY).toISOString()} → ${scheduledFor!.toISOString()} · Moved to align with the festive campaign · approval by ${reviewer.name} kept (content unchanged)`))
  if (s.viaScheduler) history.push(h(publishedAt!, 'System', 'Scheduled', `Approved → Scheduled for ${publishedAt!.toISOString()}`))
  if (publishedAt) history.push(h(publishedAt, s.viaScheduler ? 'System' : reviewer.name, 'Published', `${recipients.length} recipient(s) via ${s.channels.join(', ')}`))
  const cancelledAt = s.status === 'Cancelled' ? ago(Math.max(s.created / 4, 2 * HOUR)) : undefined
  const canceller = s.status === 'Cancelled' ? (i % 2 ? reviewer : s.by) : undefined
  if (cancelledAt) history.push(h(cancelledAt, canceller!.name, 'Cancelled', `Scheduled → Cancelled · ${s.cancelReason}`))
  const f = pick(ATT_B, i)
  bDocs.push({
    broadcastId, title: s.title, subject: `${s.title}${i % 3 === 0 ? ' — action required' : ''}`, type: pick(B_TYPES, i), audienceLabel: describe(s.aud), audience: s.aud, recipientsCount: recipients.length,
    priority: B_PRIORITIES[i % 4]!, language: pick(LANGUAGES, i), message: s.msg,
    attachment: s.att ? { fileId: f.fileId, name: f.originalName, sizeKb: Math.max(1, Math.round(f.size / 1024)) } : undefined,
    publishType: scheduled || s.viaScheduler ? 'Scheduled' : 'Instant', scheduledFor, status: s.status, channels: s.channels, ackRequired: s.ack, approvalLevel: pick(APPROVAL_LEVELS, i),
    createdBy: s.by.userId, createdByName: s.by.name, submittedAt: isDraft ? undefined : submitted,
    reviewedBy: ['Changes Requested', 'Rejected'].includes(s.status) || approved ? reviewer.name : undefined,
    reviewedByUserId: ['Changes Requested', 'Rejected'].includes(s.status) || approved ? reviewer.userId : undefined,
    reviewedAt: ['Changes Requested', 'Rejected'].includes(s.status) || approved ? reviewedAt : undefined,
    reviewerRemarks: ['Changes Requested', 'Rejected'].includes(s.status) || approved ? (s.remarks ?? 'Approved') : undefined,
    approvedBy: approved ? reviewer.name : undefined, approvedByUserId: approved ? reviewer.userId : undefined, approvedAt: approved ? reviewedAt : undefined,
    publishedAt, cancelledBy: canceller?.name, cancelledByUserId: canceller?.userId, cancelledAt, cancelReason: s.cancelReason,
    history, createdAt, updatedAt: history[history.length - 1]!.at,
  })
  if (publishedAt) {
    recipients.forEach((r, j) => {
      const read = (j + i) % 4 !== 0 && r.userId !== meera.userId ? true : r.userId === meera.userId ? i % 2 === 0 : false
      const readAt = read ? new Date(Math.min(publishedAt.getTime() + (j + 1) * 37 * MIN, NOW - MIN)) : undefined
      const ackAt = s.ack && readAt && (j + i) % 3 !== 0 ? new Date(Math.min(readAt.getTime() + 12 * MIN, NOW - MIN)) : undefined
      dDocs.push({ broadcastId, userId: r.userId, name: r.name, email: r.email, role: r.role, frId: r.franchiseId, deliveredAt: publishedAt, readAt, ackAt })
    })
  }
})
await db.collection('broadcasts').insertMany(asRaw(Broadcast, bDocs))
if (dDocs.length) await db.collection('broadcast_deliveries').insertMany(asRaw(BroadcastDelivery, dDocs as never[]))

// ═══════════════════════════════ 3. PUSH NOTIFICATIONS ═══════════════════════════════
const ORG_UNITS = ['Corporate Headquarters (Mumbai BKC)', 'Delhi Central Hub', 'Agra Zonal Office', 'Jaipur Regional Office', 'Lucknow Operations Hub', 'Patna Regional Office']
const DEPTS = ['ATM Operations & Logistics', 'Cheque Clearing & Vault Desk', 'Legal & Compliance', 'Finance & Accounts', 'Franchise Management', 'IT & Network Operations']
const DESIGS = ['Branch Manager / Head', 'CRA Field Custodian', 'Franchise Partner (SMF / MF / FR)', 'Operations Officer', 'Compliance Auditor', 'First Line Maintenance Engineer']
const AUDS = ['All Active Users (System-wide)', 'Franchisee Operators & Partners', 'Field Support & CRA Custodians', 'Zonal & Regional Management', 'Corporate Compliance & Legal']
type PSpec = { name: string; title: string; desc: string; from: number; to: number; enabled?: boolean; deleted?: boolean; units: string[]; depts: string[]; desigs: string[]; aud: string; prio: 'High' | 'Normal' | 'Critical'; by: U; created: number }
const PS: PSpec[] = [
  // Active (enabled, today within range) — sent at creation
  { name: 'Cash loading cut-off reminder', title: 'Confirm cash loading by 11 AM', desc: 'Daily reminder for Cash Live sites: confirm loading in the ERP before 11:00 AM.', from: -3, to: 25, units: [], depts: ['ATM Operations & Logistics'], desigs: ['Franchise Partner (SMF / MF / FR)'], aud: AUDS[1]!, prio: 'High', by: vikram, created: 3 },
  { name: 'ERP maintenance window', title: 'ERP down Sunday 2–4 AM', desc: 'Plan your EOD submissions; the ERP is unavailable on Sunday 2:00–4:00 AM IST.', from: 0, to: 4, units: [], depts: [], desigs: [], aud: AUDS[0]!, prio: 'Critical', by: meera, created: 0 },
  { name: 'Vault desk cheque clearing', title: 'Cheque clearing cut-off moved to 3 PM', desc: 'Vault desks: cheque clearing cut-off is 3 PM from this week.', from: -1, to: 14, units: ['Delhi Central Hub', 'Agra Zonal Office'], depts: ['Cheque Clearing & Vault Desk'], desigs: ['Operations Officer', 'Branch Manager / Head'], aud: AUDS[3]!, prio: 'High', by: priya, created: 1 },
  { name: 'Field safety advisory', title: 'Fog advisory: plan CRA runs before 8 PM', desc: 'Dense fog expected in North India; CRA custodians should finish runs before 8 PM.', from: -2, to: 10, units: ['Lucknow Operations Hub', 'Patna Regional Office'], depts: ['ATM Operations & Logistics'], desigs: ['CRA Field Custodian', 'First Line Maintenance Engineer'], aud: AUDS[2]!, prio: 'Normal', by: arjun, created: 2 },
  // Scheduled (from in the future)
  { name: 'Year-end compliance audit', title: 'Compliance audit starts 2 Jan', desc: 'Auditors will visit selected sites; keep the site register and cash logs ready.', from: 5, to: 20, units: ['Corporate Headquarters (Mumbai BKC)'], depts: ['Legal & Compliance'], desigs: ['Compliance Auditor'], aud: AUDS[4]!, prio: 'High', by: kavita, created: 1 },
  { name: 'New Year greetings', title: 'Happy New Year 2027!', desc: 'Season greetings from Dexter India to all partners and colleagues.', from: 27, to: 30, units: [], depts: [], desigs: [], aud: AUDS[0]!, prio: 'Normal', by: meera, created: 0 },
  { name: 'Franchise app v2.5 rollout', title: 'Update to Dexter app v2.5', desc: 'v2.5 adds payout statements and legal document tracking. Update from the Play Store.', from: 9, to: 40, units: ['Jaipur Regional Office'], depts: ['Franchise Management', 'IT & Network Operations'], desigs: ['Franchise Partner (SMF / MF / FR)'], aud: AUDS[1]!, prio: 'Critical', by: rohit, created: 2 },
  // Expired by date (sent)
  { name: 'Diwali greetings', title: 'Happy Diwali', desc: 'Season greetings from Dexter India.', from: -45, to: -40, units: [], depts: [], desigs: [], aud: AUDS[0]!, prio: 'Normal', by: meera, created: 46 },
  { name: 'November payout released', title: 'November payout credited', desc: 'November payouts have been credited; statements are available in the app.', from: -12, to: -5, units: [], depts: ['Finance & Accounts', 'Franchise Management'], desigs: ['Franchise Partner (SMF / MF / FR)'], aud: AUDS[1]!, prio: 'High', by: priya, created: 12 },
  { name: 'Network switch migration', title: 'ATMs may restart tonight 1–2 AM', desc: 'Switch migration tonight; ATMs may restart once between 1 and 2 AM.', from: -20, to: -19, units: ['Corporate Headquarters (Mumbai BKC)', 'Delhi Central Hub'], depts: ['IT & Network Operations'], desigs: ['First Line Maintenance Engineer', 'Operations Officer'], aud: AUDS[2]!, prio: 'Critical', by: arjun, created: 21 },
  // Expired because disabled (within range) — one was sent before being switched off, one never sent
  { name: 'Legal document drive', title: 'Upload pending LOIs this week', desc: 'Franchisees with pending LOIs should upload the signed copy from the app.', from: -4, to: 12, enabled: false, units: ['Agra Zonal Office'], depts: ['Legal & Compliance'], desigs: ['Franchise Partner (SMF / MF / FR)'], aud: AUDS[4]!, prio: 'Normal', by: kavita, created: 4 },
  { name: 'Regional review meeting', title: 'Zonal review on Friday 4 PM', desc: 'Zonal and regional managers: quarterly review on Friday at 4 PM on Teams.', from: 2, to: 6, enabled: false, units: ['Jaipur Regional Office', 'Lucknow Operations Hub', 'Patna Regional Office'], depts: ['Franchise Management'], desigs: ['Branch Manager / Head'], aud: AUDS[3]!, prio: 'High', by: paras, created: 1 },
  // Soft-deleted (not listed by the API; shows the deleted flag)
  { name: 'Test campaign (deleted)', title: 'Test push', desc: 'Test notification created by mistake and removed.', from: -6, to: -6, deleted: true, units: [], depts: [], desigs: [], aud: AUDS[0]!, prio: 'Normal', by: meera, created: 6 },
]
const today = utcDay(NOW)
const pDocs = PS.map((s, i) => {
  const fromDate = utcDay(NOW + s.from * DAY)
  const toDate = utcDay(NOW + s.to * DAY)
  const createdAt = ago(s.created * DAY + (i + 1) * 13 * MIN)
  const enabled = s.enabled ?? true
  const wasSent = fromDate <= today && (enabled || s.name === 'Legal document drive' || s.deleted)
  const units = s.units.length ? s.units : ['All Organization Units']
  const depts = s.depts.length ? s.depts : ['All Departments']
  const desigs = s.desigs.length ? s.desigs : ['All Designations']
  const topics = 1 + depts.filter((d) => !d.startsWith('All ')).length + units.filter((d) => !d.startsWith('All ')).length
  const sentAt = wasSent ? new Date(Math.max(createdAt.getTime(), Date.parse(`${fromDate}T03:30:00Z`))) : undefined
  return {
    campaignId: `PN-CD-${String(i + 1).padStart(3, '0')}`, campaignName: s.name, title: s.title, description: s.desc, organizationUnits: units, departments: depts, designations: desigs, audience: s.aud,
    fromDate, toDate, enabled, priority: s.prio, sentAt: sentAt && sentAt.getTime() <= NOW ? sentAt : wasSent ? createdAt : undefined, sentCount: wasSent ? topics : 0, deleted: !!s.deleted,
    createdBy: s.by.userId, createdAt, updatedAt: s.enabled === false ? ago(6 * HOUR) : createdAt,
  }
})
await db.collection('push_campaigns').insertMany(asRaw(PushCampaign, pDocs))

// push device tokens (every platform, active + inactive) for demo users without one
const haveTok = new Set((await db.collection('push_tokens').distinct('userId')) as string[])
const PLAT = ['Android', 'iOS', 'Web'] as const
const tDocs = [...FOCUS, ...active.filter((u) => u.role === 'Franchisee')]
  .flatMap((u, i) => {
    const rows = [{ platform: PLAT[i % 3]!, active: true, n: 0 }]
    if (i % 2 === 0) rows.push({ platform: PLAT[(i + 1) % 3]!, active: false, n: 1 })
    return haveTok.has(u.userId) && i % 2 ? [] : rows.map((r) => ({ u, ...r }))
  })
  .map(({ u, platform, active, n }, i) => ({
    token: `comm-demo-${platform.toLowerCase()}-${u.userId}-${n}-${(0xabcdef12 + i * 7919).toString(16)}${'0'.repeat(16)}`,
    userId: u.userId, platform, deviceId: `comm-demo-${platform.toLowerCase()}-${u.userId.toLowerCase()}-${n}`,
    appVersion: platform === 'Web' ? 'web-2026.12' : platform === 'iOS' ? 'dexter-ios 2.4.1 (412)' : 'dexter-android 2.4.1 (2041)',
    active, registeredAt: ago((20 + i * 3) * DAY), lastSeenAt: active ? ago((i % 5) * HOUR + 10 * MIN) : ago((10 + i) * DAY),
  }))
if (tDocs.length) await db.collection('push_tokens').insertMany(tDocs)

// ── summary ──
const count = (xs: Partial<MailDoc>[], f: (m: Partial<MailDoc>) => boolean) => xs.filter(f).length
const mailFor = (uid: string) => mailDocs.filter((m) => m.ownerUserId === uid)
console.log(`\nInserted: mail_messages ${mailDocs.length}, broadcasts ${bDocs.length}, broadcast_deliveries ${dDocs.length}, push_campaigns ${pDocs.length}, push_tokens ${tDocs.length}`)
for (const u of FOCUS) {
  const m = mailFor(u.userId)
  console.log(`  ${u.userId} ${u.name.padEnd(14)} inbox ${count(m, (x) => x.folder === 'inbox' && !x.archived)} · sent ${count(m, (x) => x.folder === 'sent' && x.sendState === 'Sent' && !x.archived)} · scheduled ${count(m, (x) => x.sendState === 'Scheduled')} · drafts ${count(m, (x) => x.folder === 'drafts')} · starred ${count(m, (x) => !!x.starred)} · archived ${count(m, (x) => !!x.archived)} · unread ${count(m, (x) => x.folder === 'inbox' && !x.read)} · followUp ${count(m, (x) => !!x.followUp)} · mentions ${count(m, (x) => !!x.mentions?.includes(u.userId))} · assigned ${count(m, (x) => x.assignedTo === u.userId)}`)
}
console.log('  broadcasts by status:', Object.fromEntries(['Draft', 'Pending Approval', 'Changes Requested', 'Rejected', 'Approved', 'Scheduled', 'Published', 'Cancelled'].map((s) => [s, bDocs.filter((b) => b.status === s).length])))
await mongoose.disconnect()
