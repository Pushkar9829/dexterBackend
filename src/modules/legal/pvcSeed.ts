// Demo data for person-level PVC compliance (only fills empty collections; dates relative to today in IST).
import { bumpCounter } from '../../db/counter.js'
import { DAY } from '../../lib/misc.js'
import { Franchise } from '../franchises/model.js'
import { User } from '../users/model.js'
import { LegalEvent, LegalPvc } from './model.js'
import { PvcCertificate, PvcNotification, PvcOverride, PvcPerson, type PersonType, type PvcCertDoc, type Stamp } from './pvcModel.js'
import { addDays, istToday } from './pvcService.js'

const ARJUN = { userId: 'USR-007', name: 'Arjun Sethi', role: 'Sub-Admin' }
const KAVITA = { userId: 'USR-005', name: 'Kavita Rao', role: 'Legal Team' }
const MEERA = { userId: 'USR-002', name: 'Meera Iyer', role: 'Admin' }
const PARAS = { userId: 'USR-001', name: 'Paras Dubey', role: 'Super Admin' }

export async function seedPvcCompliance(): Promise<Record<string, number>> {
  if (await PvcPerson.estimatedDocumentCount()) return {}
  const T = istToday()
  const at = (offsetDays: number, hour = 10) => new Date(Date.parse(addDays(T, offsetDays)) + (hour - 5.5) * 3_600_000)
  const st = (who: typeof ARJUN, offsetDays: number): Stamp => ({ ...who, at: at(offsetDays) })
  const persons: Record<string, unknown>[] = []
  const certs: Partial<PvcCertDoc>[] = []
  const events: Record<string, unknown>[] = []
  let pn = 0
  let cn = 0
  let en = 0
  const ev = (ref: string, offsetDays: number, who: { userId: string; name: string; role: string }, event: string, outcome: string, context: string, version?: string, note?: string) =>
    events.push({ eventId: `LEV-P${String(++en).padStart(5, '0')}`, ref, at: at(offsetDays, 11), actor: who.name, actorUserId: who.userId, role: who.role, event, outcome, context, version, note, source: 'Workspace' })

  const person = (x: { personType: PersonType; name: string; employeeId?: string; userId?: string; frId?: string; franchiseName?: string; masterFrId?: string; mobile?: string; email?: string; managerEmployeeId?: string; mandatory?: boolean; exited?: { on: number; reason: string } }) => {
    const personId = `PER-${String(++pn).padStart(4, '0')}`
    const mandatory = x.mandatory ?? true
    persons.push({ personId, personType: x.personType, name: x.name, employeeId: x.employeeId, userId: x.userId, frId: x.frId, franchiseName: x.franchiseName, masterFrId: x.masterFrId, mobile: x.mobile, email: x.email, managerEmployeeId: x.managerEmployeeId, status: x.exited ? 'Exited' : 'Active', exitedAt: x.exited ? addDays(T, x.exited.on) : undefined, exitReason: x.exited?.reason, pvcMandatory: mandatory, complianceStatus: 'NOT_REQUIRED', reuploadAllowed: false, joinedAt: addDays(T, -800), createdBy: ARJUN.userId, createdAt: at(-800), updatedAt: at(-1) })
    ev(personId, -800, ARJUN, mandatory ? 'PVC_REQUIREMENT_ENABLED' : 'PVC_PERSON_ADDED', mandatory ? 'Mandatory' : 'Not mandatory', `${x.name} (${x.personType}) added to PVC compliance`)
    if (x.exited) ev(personId, x.exited.on, ARJUN, 'PVC_MONITORING_STOPPED', 'Person exited', `${x.name} exited; monitoring and reminders stopped`, undefined, x.exited.reason)
    return personId
  }
  /** One certificate; `stage` decides how far it went (dates are offsets from today). */
  const cert = (personId: string, issue: number, expiry: number, stage: 'Draft' | 'Submitted' | 'Verified' | 'Approved' | 'Rejected' | 'Superseded' | 'Modification required' | 'Expired', extra: Partial<PvcCertDoc> = {}) => {
    const certId = `PVCC-${String(++cn).padStart(5, '0')}`
    const versionNo = certs.filter((c) => c.personId === personId).length + 1
    const sub = issue + 3
    const ver = sub + 2
    const appr = ver + 1
    const approvedLike = ['Approved', 'Superseded', 'Modification required', 'Expired'].includes(stage)
    const c: Partial<PvcCertDoc> = {
      certId, personId, versionNo, isCurrent: stage === 'Approved' || stage === 'Expired' || stage === 'Modification required', certificateNumber: `UPPV/${new Date(Date.parse(addDays(T, issue))).getFullYear()}/${String(40000 + cn * 137).slice(-5)}`,
      issuingAuthority: 'Office of the Senior Superintendent of Police', policeStation: ['Hazratganj', 'Gomti Nagar', 'Aliganj', 'Sector 20 Noida', 'Civil Lines'][cn % 5]!, issueDate: addDays(T, issue), expiryDate: addDays(T, expiry),
      fileName: `PVC_${personId}_v${versionNo}.pdf`, fileSizeKb: 380 + cn * 7, status: stage, verificationStatus: stage === 'Submitted' || stage === 'Draft' ? 'Pending' : stage === 'Rejected' ? 'Rejected' : 'Verified', approvalStatus: approvedLike ? 'Approved' : 'Pending', locked: approvedLike,
      source: 'Workspace', submitted: stage === 'Draft' ? undefined : st(ARJUN, sub), verified: ['Draft', 'Submitted'].includes(stage) ? undefined : st(KAVITA, ver), approved: approvedLike ? st(MEERA, appr) : undefined, deleted: false, createdBy: ARJUN.userId, createdAt: at(sub), updatedAt: at(appr), ...extra,
    }
    certs.push(c)
    if (stage !== 'Draft') ev(personId, sub, ARJUN, 'PVC_UPLOADED', 'Submitted', `v${versionNo} · ${c.fileName} · cert. ${c.certificateNumber}`, certId)
    if (stage === 'Rejected') ev(personId, ver, KAVITA, 'PVC_REJECTED', 'Rejected', `v${versionNo}: Submitted → Rejected`, certId, c.rejectionReason)
    else if (!['Draft', 'Submitted'].includes(stage)) ev(personId, ver, KAVITA, 'PVC_VERIFIED', 'Verified', `v${versionNo}: Submitted → Verified`, certId)
    if (approvedLike) {
      ev(personId, appr, MEERA, 'PVC_APPROVED', 'Approved', `v${versionNo} approved · valid ${c.issueDate} → ${c.expiryDate}`, certId)
      ev(personId, appr, MEERA, 'PVC_LOCKED', 'Locked', `v${versionNo} locked`, certId)
    }
    if (stage === 'Expired') ev(personId, expiry + 1, { userId: 'SYSTEM', name: 'System', role: 'System' }, 'PVC_EXPIRED', 'Expired', `v${versionNo} expired on ${c.expiryDate}`, certId)
    return certId
  }

  // ── employees / field staff ──
  const manoj = person({ personType: 'Field Executive', name: 'Manoj Kumar', employeeId: 'EMP-013', userId: 'USR-010', email: 'manoj.kumar@dexterindia.in', mobile: '9877788899', managerEmployeeId: 'EMP-003' })
  const m1 = cert(manoj, -530, -165, 'Superseded')
  const m2 = cert(manoj, -170, 195, 'Approved', { replaces: m1 })
  certs.find((c) => c.certId === m1)!.supersededBy = m2
  const ajay = person({ personType: 'Service Personnel', name: 'Ajay Chauhan', employeeId: 'EMP-014', userId: 'USR-011', email: 'ajay.chauhan@dexterindia.in', mobile: '9888899900', managerEmployeeId: 'EMP-013' })
  const a1 = cert(ajay, -353, 12, 'Approved')
  const kiran = person({ personType: 'Team Member', name: 'Kiran Rao', employeeId: 'EMP-005', email: 'kiran.rao@dexterindia.in', managerEmployeeId: 'EMP-004' })
  cert(kiran, -6, 359, 'Submitted')
  const sunil = person({ personType: 'Team Member', name: 'Sunil Yadav', employeeId: 'EMP-006', email: 'sunil.yadav@dexterindia.in', managerEmployeeId: 'EMP-004' })
  cert(sunil, -9, 356, 'Verified')
  const neha = person({ personType: 'Employee', name: 'Neha Sharma', employeeId: 'EMP-012', email: 'neha.sharma@dexterindia.in', managerEmployeeId: 'EMP-002' })
  const n1 = cert(neha, -370, -5, 'Expired')
  person({ personType: 'Consultant', name: 'Anil Kapoor', email: 'anil.kapoor@consult.example', mobile: '9811000456', mandatory: false })
  const vijay = person({ personType: 'Field Executive', name: 'Vijay Singh', mobile: '9811000789', managerEmployeeId: 'EMP-013', exited: { on: -30, reason: 'Resigned' } })
  cert(vijay, -400, -35, 'Expired')

  // ── franchise network ──
  const home = await Franchise.findOne({ frId: 'FR-UP-00305' }).lean()
  const others = await Franchise.find({ tier: 'Franchise', frId: { $ne: 'FR-UP-00305' } }).sort('frId').limit(6).lean()
  const masters = await Franchise.find({ tier: 'Master' }).sort('frId').limit(2).lean()
  const mf = (f: { parent?: { kind: string; id: string } }) => (f.parent && ['MF', 'SMF'].includes(f.parent.kind) ? f.parent.id : undefined)
  let ranjeet: string | undefined
  let sonu: string | undefined
  if (home) {
    const fr = await User.findOne({ franchiseId: home.frId, role: 'Franchisee' }, { userId: 1, name: 1, email: 1 }).lean()
    ranjeet = person({ personType: 'Franchisee', name: fr?.name ?? home.owner, userId: fr?.userId, email: fr?.email, frId: home.frId, franchiseName: home.name, masterFrId: mf(home), mobile: home.contactMobile })
    cert(ranjeet, -340, 25, 'Approved')
    sonu = person({ personType: 'Franchise Staff', name: 'Sonu Verma', frId: home.frId, franchiseName: home.name, masterFrId: mf(home), mobile: '9721004455' })
    const rakesh = person({ personType: 'Franchise Staff', name: 'Rakesh Yadav', frId: home.frId, franchiseName: home.name, masterFrId: mf(home), mobile: '9721004466' })
    cert(rakesh, -20, 345, 'Rejected', { rejectionReason: 'Certificate is not readable; the police station seal is cut off.' })
    await LegalPvc.updateMany({ frId: home.frId, deleted: false }, { personId: ranjeet })
  }
  const plans: [number, number, Parameters<typeof cert>[3] | null][] = [
    [-200, 165, 'Approved'], [-310, 50, 'Approved'], [-360, 5, 'Approved'], [-377, -12, 'Expired'], [-100, 265, 'Modification required'], [0, 0, null],
  ]
  others.forEach((f, i) => {
    const pid = person({ personType: 'Franchisee', name: f.owner || `${f.name} (owner)`, frId: f.frId, franchiseName: f.name, masterFrId: mf(f), mobile: f.contactMobile, email: f.contactEmail })
    const [iss, exp, stage] = plans[i % plans.length]!
    if (stage) cert(pid, iss, exp, stage, stage === 'Modification required' ? { modificationCode: 'INCORRECT_DETAILS', modificationReason: 'Name on the certificate does not match the KYC record.', modificationRequested: st(MEERA, -4) } : {})
    if (i < 2) {
      const staff = person({ personType: 'Franchise Staff', name: ['Pooja Mishra', 'Imran Khan'][i]!, frId: f.frId, franchiseName: f.name, masterFrId: mf(f), mobile: `97210050${10 + i}` })
      cert(staff, -150 - i * 40, 215 - i * 40, 'Approved')
    }
  })
  masters.forEach((m, i) => {
    const pid = person({ personType: 'Master Franchisee', name: m.owner || `${m.name} (owner)`, frId: m.frId, franchiseName: m.name, mobile: m.contactMobile, email: m.contactEmail })
    cert(pid, -300 + i * 20, 65 - i * 50, 'Approved')
  })

  await PvcPerson.insertMany(persons)
  await PvcCertificate.insertMany(certs)

  // ── reminders with acknowledgement / escalation ──
  const notes = [
    { personId: ajay, certId: a1, type: '30_DAY', priority: 'Medium', daysRemaining: 30, dedupeKey: `cert:${a1}`, text: `PVC renewal reminder: Ajay Chauhan's PVC expires on ${addDays(T, 12)} (30 days).`, recipients: [{ userId: 'USR-011', email: 'ajay.chauhan@dexterindia.in', name: 'Ajay Chauhan' }], scheduledAt: at(-18, 1), sentAt: at(-18, 1), deliveredAt: at(-18, 1), viewedAt: at(-18, 9), acknowledgedAt: at(-18, 9), acknowledgedBy: 'Ajay Chauhan', status: 'Acknowledged', escalationLevel: 0, escalations: [] },
    { personId: ajay, certId: a1, type: '15_DAY', priority: 'High', daysRemaining: 15, dedupeKey: `cert:${a1}`, text: `PVC renewal required: Ajay Chauhan's PVC expires in 15 days (${addDays(T, 12)}).`, recipients: [{ userId: 'USR-011', email: 'ajay.chauhan@dexterindia.in', name: 'Ajay Chauhan' }], scheduledAt: at(-3, 1), sentAt: at(-3, 1), deliveredAt: at(-3, 1), viewedAt: at(-2, 9), status: 'Viewed', escalationLevel: 1, escalations: [{ level: 1, at: at(-1, 1), to: ['Manoj Kumar'] }] },
    { personId: neha, certId: n1, type: 'EXPIRY_DAY', priority: 'Critical', daysRemaining: 0, dedupeKey: addDays(T, -5), text: `PVC of Neha Sharma expires today (${addDays(T, -5)}). Immediate renewal is required.`, recipients: [{ email: 'neha.sharma@dexterindia.in', name: 'Neha Sharma' }], scheduledAt: at(-5, 1), sentAt: at(-5, 1), deliveredAt: at(-5, 1), status: 'Delivered', escalationLevel: 2, escalations: [{ level: 1, at: at(-5, 1), to: ['Meera Iyer'] }, { level: 2, at: at(-1, 1), to: ['Kavita Rao'] }] },
    { personId: neha, certId: n1, type: 'EXPIRED_DAILY', priority: 'Critical', daysRemaining: -4, dedupeKey: addDays(T, -1), text: `PVC of Neha Sharma expired on ${addDays(T, -5)} (4 days ago). Immediate renewal is required.`, recipients: [{ email: 'neha.sharma@dexterindia.in', name: 'Neha Sharma' }], scheduledAt: at(-1, 1), sentAt: at(-1, 1), deliveredAt: at(-1, 1), status: 'Delivered', escalationLevel: 0, escalations: [] },
    ...(ranjeet ? [{ personId: ranjeet, type: '30_DAY', priority: 'Medium', daysRemaining: 30, dedupeKey: `cert:${certs.find((c) => c.personId === ranjeet)!.certId}`, certId: certs.find((c) => c.personId === ranjeet)!.certId, text: `PVC renewal reminder: your PVC expires on ${addDays(T, 25)} (30 days).`, recipients: [{ userId: 'USR-009', email: 'ranjeetpal@gmail.com', name: 'Ranjeet Pal' }], scheduledAt: at(-5, 1), sentAt: at(-5, 1), deliveredAt: at(-5, 1), status: 'Delivered', escalationLevel: 1, escalations: [{ level: 1, at: at(-3, 1), to: ['Rohit Verma'] }] }] : []),
    ...(sonu ? [{ personId: sonu, type: 'NOT_SUBMITTED', priority: 'High', dedupeKey: `wk:${Math.floor(Date.parse(T) / (7 * DAY)) - 1}`, text: 'Police Verification Certificate is mandatory. Please upload a valid PVC. (Sonu Verma: not submitted)', recipients: [{ userId: 'USR-009', email: 'ranjeetpal@gmail.com', name: 'Ranjeet Pal' }], scheduledAt: at(-7, 1), sentAt: at(-7, 1), deliveredAt: at(-7, 1), viewedAt: at(-6, 10), acknowledgedAt: at(-6, 10), acknowledgedBy: 'Ranjeet Pal', status: 'Acknowledged', escalationLevel: 0, escalations: [] }] : []),
  ].map((n, i) => ({ ...n, notificationId: `PVN-${String(i + 1).padStart(6, '0')}`, inAppIds: [], createdAt: n.scheduledAt }))
  await PvcNotification.insertMany(notes)
  for (const n of notes) ev(n.personId, Math.round((n.scheduledAt.getTime() - Date.parse(T)) / DAY), { userId: 'SYSTEM', name: 'System', role: 'System' }, n.type === '30_DAY' ? 'PVC_30_DAY_NOTIFICATION' : n.type === '15_DAY' ? 'PVC_15_DAY_NOTIFICATION' : n.type === 'NOT_SUBMITTED' ? 'PVC_PENDING_NOTIFICATION' : 'PVC_DAILY_NOTIFICATION', 'Delivered', `${n.priority}: ${n.text}`, n.certId)

  // ── overrides ──
  const overrides = [
    ...(sonu ? [{ overrideId: 'PVO-0001', personId: sonu, kind: 'Override', reason: 'Police verification application submitted at Hazratganj police station; certificate awaiting issuance.', startDate: addDays(T, -10), endDate: addDays(T, 20), approvedBy: st(PARAS, -10), status: 'Active', createdAt: at(-10) }] : []),
    { overrideId: 'PVO-0002', personId: neha, kind: 'Override', reason: 'Renewal application filed; temporary permission for dak desk duties.', startDate: addDays(T, -60), endDate: addDays(T, -30), approvedBy: st(MEERA, -60), status: 'Expired', createdAt: at(-60) },
  ]
  await PvcOverride.insertMany(overrides)
  for (const o of overrides) ev(o.personId, Math.round((Date.parse(o.startDate) - Date.parse(T)) / DAY), o.approvedBy, 'PVC_COMPLIANCE_OVERRIDE', 'Override', `Override ${o.startDate} → ${o.endDate}`, undefined, o.reason)
  await LegalEvent.insertMany(events)
  await Promise.all([bumpCounter('PVCPER', pn), bumpCounter('PVCCERT', cn), bumpCounter('PVCNTF', notes.length), bumpCounter('PVCOVR', overrides.length)])

  // cache the evaluated compliance on each person (no events: this is the seed)
  const { personRows } = await import('./pvcService.js')
  for (const r of await personRows({})) await PvcPerson.updateOne({ personId: r.personId }, { complianceStatus: r.compliance.complianceStatus, complianceReason: r.compliance.reason ?? undefined, complianceUpdatedAt: new Date() })
  return { pvcPersons: pn, pvcCertificates: cn, pvcNotifications: notes.length, pvcOverrides: overrides.length }
}
