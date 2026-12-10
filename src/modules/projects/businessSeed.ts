// Deterministic demo data for the Business modules, derived from the seeded sites / franchises / employees / users.
// Idempotent: each block only runs when its collection is empty. Counters are bumped so new ids continue after the seed.
import { bumpCounter } from '../../db/counter.js'
import { Broadcast, BroadcastDelivery, PushCampaign } from '../broadcast/model.js'
import { Employee } from '../employees/model.js'
import { Franchise } from '../franchises/model.js'
import { HrmsAttendance, HrmsExpenseClaim } from '../hrms/model.js'
import { DOC_META, DOC_SEQUENCE, LegalCheque, LegalDocument, LegalEvent, LegalOtherDoc, LegalPvc, SITE_LEGAL_KEY, type DocKind, type LegalStatus } from '../legal/model.js'
import { MailMessage } from '../mail/model.js'
import { KYC_DOCS, KycCase, OnboardingApplication, OnboardingEmployee } from '../onboarding/model.js'
import {
  DEFAULT_PRIVACY_SETTINGS, PrivacyBreach, PrivacyConsent, PrivacyConsentEvent, PrivacyDeletion, PrivacyGrievance, PrivacyNotice, PrivacyRetention, PrivacyRightsRequest, PrivacySettings, PrivacyVendor,
} from '../privacy/model.js'
import { ReportSavedView, ReportSchedule, ReportSheetRow } from '../reports/model.js'
import { Site, type SiteDoc } from '../sites/model.js'
import { WorkTask } from '../tasks/model.js'
import { User } from '../users/model.js'
import { BizProject, DEFAULT_CHECKLISTS, DOC_FIELDS, firstDoneStatus, InstallChecklistConfig, SiteInstallation } from './model.js'

/** Fixed clock of the demo data set. */
const NOW = new Date('2026-11-20T04:30:00.000Z').getTime() // 20 Nov 2026, 10:00 IST
const H = 3_600_000
const D = 24 * H
const at = (msAgo: number) => new Date(NOW - msAgo)
const day = (msAgo: number) => at(msAgo).toISOString().slice(0, 10)
const pad = (n: number, w = 4) => String(n).padStart(w, '0')
const empty = async (m: { estimatedDocumentCount: () => Promise<number> }) => (await m.estimatedDocumentCount()) === 0

function rng(seed: number) {
  let s = seed
  return () => {
    s = (s * 9301 + 49297) % 233280
    return s / 233280
  }
}

export async function seedBusiness(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {}
  const sites = await Site.find({}, { siteId: 1, atmId: 1, frId: 1, state: 1, district: 1, location: 1, siteType: 1, projectId: 1, legal: 1, payout: 1, account: 1, updatedAt: 1 }).sort('siteId').lean<SiteDoc[]>()
  const frIds = [...new Set(sites.map((s) => s.frId))]
  const frs = new Map((await Franchise.find({ frId: { $in: frIds } }, { frId: 1, name: 1, owner: 1, city: 1, state: 1 }).lean()).map((f) => [f.frId, f]))
  const frName = (id: string) => frs.get(id)?.name ?? id
  const employees = await Employee.find({ status: 'Active' }).sort('employeeId').lean()
  const users = await User.find({ status: 'Active' }).sort('userId').lean()
  // the franchisee persona's own sites first, so self-service screens have data
  const mine = sites.filter((s) => s.frId === 'FR-UP-00305')
  const ordered = [...mine, ...sites.filter((s) => s.frId !== 'FR-UP-00305')]

  if (await empty(InstallChecklistConfig)) await InstallChecklistConfig.create({ _id: 'default', ...DEFAULT_CHECKLISTS, version: 1, updatedBy: 'System' })

  // ── Legal: sequence documents (consistent with the site's legal tracker), registers, events ──
  if (sites.length && (await empty(LegalDocument))) {
    const docs: any[] = []
    const events: any[] = []
    let ev = 0
    const event = (ref: string, siteId: string, e: Record<string, unknown>) => events.push({ eventId: `LEV-${pad(++ev, 6)}`, ref, siteId, source: 'Workspace', ...e })
    for (const [i, s] of ordered.slice(0, 30).entries()) {
      for (const [k, kind] of DOC_SEQUENCE.entries()) {
        const t = s.legal?.[SITE_LEGAL_KEY[kind]!]
        const status: LegalStatus = t?.final === 'Complete' ? 'Approved' : t?.verification === 'Re-upload Required' || t?.verification === 'Rejected' ? 'Resubmission Required' : t?.upload === 'Uploaded' ? 'Under Review' : 'Action Required'
        const docId = `LEG-${kind}-${s.siteId}`
        const created = at((60 - k * 7 + (i % 5)) * D)
        const uploaded = new Date(created.getTime() + 2 * D)
        const reviewed = new Date(created.getTime() + 3 * D)
        const m = DOC_META[kind as DocKind]
        const uploads = status === 'Action Required' ? [] : [{ uploadId: `${docId}-S1`, version: 'v1.0', file: `${m.stem}_${s.siteId}_signed.pdf`, sizeKb: 420 + k * 60, uploadedAt: uploaded, by: 'Arjun Sethi', byUserId: 'USR-007', source: 'Workspace', ...(status === 'Approved' || status === 'Resubmission Required' ? { decision: status === 'Approved' ? 'Approved' : 'Rejected', reason: status === 'Approved' ? undefined : 'Signature missing on page 2', reviewer: 'Kavita Rao', reviewerUserId: 'USR-005', reviewedAt: reviewed } : {}) }]
        docs.push({
          docId, siteId: s.siteId, atmId: s.atmId, frId: s.frId, siteLoi: `LOI-${s.siteId}`, kind, status, version: 'v1.0', dueDate: day((50 - k * 7) * D - 10 * D), instructions: `Sign and upload the ${m.title}.`, feedback: status === 'Resubmission Required' ? 'Signature missing on page 2' : undefined,
          versions: [{ version: 'v1.0', file: `${m.stem}_${s.siteId}_v1.pdf`, pages: m.pages, createdAt: created, createdBy: 'Kavita Rao', sharedAt: created }], uploads, couriers: status === 'Approved' && kind === 'AGR' ? [{ courierId: `${docId}-C1`, direction: 'From Franchise', courier: 'Blue Dart', awb: `BD${pad(700000 + i * 13, 8)}`, dispatchedAt: reviewed, status: 'Delivered', deliveredAt: new Date(reviewed.getTime() + 3 * D), receivedBy: 'Neha Sharma', by: 'Neha Sharma' }] : [],
          locked: status === 'Approved', approvedAt: status === 'Approved' ? reviewed : undefined, approvedBy: status === 'Approved' ? 'USR-005' : undefined, createdBy: 'USR-005', createdAt: created, updatedAt: status === 'Action Required' ? created : status === 'Under Review' ? uploaded : reviewed,
        })
        event(docId, s.siteId, { at: created, actor: 'Kavita Rao', actorUserId: 'USR-005', role: 'Legal Team', event: 'Shared', outcome: 'Delivered', context: `Original ${m.short} shared`, version: 'v1.0' })
        if (uploads.length) event(docId, s.siteId, { at: uploaded, actor: 'Arjun Sethi', actorUserId: 'USR-007', role: 'Sub-Admin', event: 'Uploaded', outcome: 'Received', context: `Signed PDF · ${uploads[0]!.file}`, version: 'v1.0' })
        if (status === 'Approved' || status === 'Resubmission Required') event(docId, s.siteId, { at: reviewed, actor: 'Kavita Rao', actorUserId: 'USR-005', role: 'Legal Team', event: status === 'Approved' ? 'Approved' : 'Rejected', outcome: status === 'Approved' ? 'Approved' : 'Rejected', context: 'Signed PDF', version: 'v1.0' })
        if (status !== 'Approved') break // the sequence stops at the first document that is not approved
      }
    }
    await LegalDocument.insertMany(docs)
    const regSites = ordered.slice(0, 12)
    const cheques = regSites.slice(0, 10).map((s, i) => ({
      chequeId: `CHQ-${pad(i + 1, 5)}`, siteId: s.siteId, atmId: s.atmId, frId: s.frId, franchiseeName: frName(s.frId), mobileNumber: `98${pad(10000000 + i * 7919, 8)}`, model: s.siteType, type: (['FR', 'MF', 'SMF', 'Employee', 'Party Vendor'] as const)[i % 5],
      frBankName: ['HDFC Bank', 'ICICI Bank', 'State Bank of India', 'Axis Bank'][i % 4], frPod: `POD-FR-${pad(4100 + i)}`, frPodDate: day((40 - i) * D), hitachiChequeNumber: pad(310200 + i * 3, 6), dexterChequeNumber: pad(520400 + i * 5, 6), podToBank: i % 3 ? `POD-BK-${pad(7200 + i)}` : '', bankPodDate: i % 3 ? day((30 - i) * D) : '',
      acknowledgement: (['Acknowledged', 'Received', 'Pending', 'Acknowledged'] as const)[i % 4], dispatchedBy: 'Neha Sharma', receivedBy: i % 4 === 2 ? '' : 'Kavita Rao', documentType: i % 2 ? 'Email Acknowledgment' : 'Cheque Scan PDF', documents: [{ name: `${s.siteId}_Cheque_Collection.pdf`, sizeKb: 1420, type: 'application/pdf' }],
      handoverStaff: 'Neha Sharma', remark: i % 4 === 2 ? 'Awaiting bank acknowledgement' : 'Verified', chequeEntries: [1, 2, 3].map((sn) => ({ sn, bankName: ['HDFC Bank', 'ICICI Bank', 'State Bank of India', 'Axis Bank'][i % 4], accountNumber: String(50200012340000 + i * 97 + sn), chequeNumber: pad(100100 + i * 10 + sn, 6), allottedTo: (['Hitachi', 'Dexter', 'Bank'] as const)[sn - 1] })),
      deleted: false, createdBy: 'USR-005', createdAt: at((40 - i) * D), updatedAt: at((30 - i) * D),
    }))
    await LegalCheque.insertMany(cheques)
    const pvc = regSites.slice(0, 10).map((s, i) => ({ pvcId: `PVC-${pad(i + 1, 5)}`, siteId: s.siteId, siteLoi: `LOI-${s.siteId}`, atmId: s.atmId, frId: s.frId, franchiseName: frName(s.frId), mobileNumber: `97${pad(20000000 + i * 3571, 8)}`, model: s.siteType, email: `${s.frId.toLowerCase()}@partner.example`, pvcDate: i % 4 === 3 ? '' : day((330 - i * 20) * D), expiryDate: i % 4 === 3 ? '' : day((330 - i * 20 - 365) * D), status: (['Active', 'Active', 'Signature Pending', 'Not Generated', 'Pending'] as const)[i % 5], remark: '', deleted: false, createdBy: 'USR-005', createdAt: at((60 - i) * D), updatedAt: at((20 - i) * D) }))
    await LegalPvc.insertMany(pvc)
    const cats = ['Bank Mandate', 'Power of Attorney', 'NOC Clearance', 'Indemnity Bond', 'Rent Agreement', 'Board Resolution', 'Property Deed', 'Other'] as const
    const other = regSites.slice(0, 8).map((s, i) => ({ otherId: `ODC-${pad(i + 1, 5)}`, siteId: s.siteId, atmId: s.atmId, frId: s.frId, franchiseeName: frName(s.frId), mobileNumber: '', model: s.siteType, category: cats[i], docTitle: `${cats[i]!} — ${s.siteId}`, docRefNumber: `REF/${2026}/${pad(300 + i)}`, issuingAuthority: i % 2 ? 'Sub-Registrar Office' : 'Bank Branch', issueDate: day((200 + i * 15) * D), expiryDate: i % 3 === 0 ? day(-((20 + i * 10) * D)) : '', status: (['Verified', 'Pending Review', 'Action Required', 'Verified'] as const)[i % 4], verifiedBy: i % 4 === 0 || i % 4 === 3 ? 'Kavita Rao' : undefined, verificationDate: i % 4 === 0 || i % 4 === 3 ? day((10 + i) * D) : undefined, documents: [{ name: `${cats[i]!.replace(/\s/g, '_')}_${s.siteId}.pdf`, sizeKb: 380, type: 'application/pdf' }], remark: '', deleted: false, createdBy: 'USR-007', createdAt: at((25 + i) * D), updatedAt: at((10 + i) * D) }))
    await LegalOtherDoc.insertMany(other)
    for (const c of cheques) event(c.chequeId, c.siteId, { at: c.createdAt, actor: 'Kavita Rao', actorUserId: 'USR-005', role: 'Legal Team', event: 'Created', outcome: 'Recorded', context: 'Cheque collection · 3 cheque(s)' })
    await LegalEvent.insertMany(events)
    await Promise.all([bumpCounter('LEGCHQ', cheques.length), bumpCounter('LEGPVC', pvc.length), bumpCounter('LEGOTH', other.length), bumpCounter('LEGEV', ev)])
    Object.assign(counts, { legalDocuments: docs.length, legalCheques: cheques.length, legalPvc: pvc.length, legalOtherDocs: other.length, legalEvents: events.length })
  }

  // ── Projects overlay (one per site) ──
  if (sites.length && (await empty(BizProject))) {
    const r = rng(77)
    // Project Executives are employees (EMP-010 Arjun Sethi, EMP-009 Rohit Verma — see DEFAULT_PROJECT_USER_ROLES)
    const execs: [string, string][] = [['Arjun Sethi', 'EMP-010'], ['Rohit Verma', 'EMP-009']]
    const owners = ['Ramesh Kumar', 'Sunita Devi', 'Mahesh Patel', 'Anil Sharma', 'Kavya Reddy', 'Harish Gupta']
    const docs = sites.map((s, i) => {
      const created = at((40 + Math.floor(r() * 380)) * D)
      const p: any = {
        projectId: s.projectId, siteId: s.siteId, loiNumber: `LOI/${s.siteId.split('-')[1] ?? 'XX'}/${created.getUTCFullYear()}/${pad(i + 1)}`, siteName: `${frName(s.frId).split(' ').slice(0, 2).join(' ')} · ${s.location.split(',')[0]}`,
        siteCategory: ['Metro', 'Urban', 'Semi-Urban', 'Rural'][Math.floor(r() * 4)], siteOwner: owners[Math.floor(r() * owners.length)], ...((e) => ({ executive: e[0], executiveId: e[1] }))(execs[Math.floor(r() * execs.length)]!), createdBy: ['Rohit Verma', 'Arjun Sethi', 'Paras Dubey'][i % 3],
        startDate: r() < 0.6 ? new Date(created.getTime() + 10 * D).toISOString().slice(0, 10) : undefined, targetDate: new Date(created.getTime() + (150 + Math.floor(r() * 240)) * D).toISOString().slice(0, 10), ownership: [], updatedBy: 'Rohit Verma', createdAt: created, updatedAt: created,
      }
      if (r() < 0.03) p.closure = { status: 'Closed', at: at(Math.floor(r() * 90) * D), by: 'Paras Dubey', reason: 'Site dropped — landlord withdrew consent (management decision)' }
      return p
    })
    await BizProject.insertMany(docs)
    counts.projects = docs.length
  }

  // ── Site installations ──
  if (sites.length && (await empty(SiteInstallation))) {
    const picks = [...mine.slice(0, 1), ...sites.slice(40, 52)]
    const statuses = ['In Progress', 'Submitted by Franchise', 'Correction Requested', 'Pending Admin Approval', 'Approved', 'In Progress'] as const
    const docs = picks.map((s, i) => {
      const status = statuses[i % statuses.length]!
      const started = at((50 - i) * D)
      const allDone = status === 'Pending Admin Approval' || status === 'Approved'
      const entry = (done: boolean, okStatus: string) => ({ status: done ? okStatus : 'Pending', crmReview: done && allDone ? 'Verified' : 'Not Reviewed', updatedBy: 'Franchise', updatedAt: started })
      const readiness = Object.fromEntries(DEFAULT_CHECKLISTS.readiness.map((it, k) => [it.key, entry(allDone || k < 3 + (i % 4), firstDoneStatus(it.statuses))]))
      const equipment = Object.fromEntries(DEFAULT_CHECKLISTS.equipment.map((it, k) => [it.key, it.mandatory ? entry(allDone || k < 2 + (i % 3), firstDoneStatus(it.statuses)) : { status: 'N/A', crmReview: 'Not Reviewed' }]))
      const documentation = Object.fromEntries(DOC_FIELDS.map((d) => [d.key, { status: allDone ? 'Complete' : 'Pending', crmReview: allDone ? 'Verified' : 'Not Reviewed' }]))
      const photo = (stage: string, itemKey: string, n: number) => ({ photoId: `INS-${pad(i + 1)}-PH${n}`, stage, itemKey, name: `${itemKey}_${s.siteId}.jpg`, source: 'GPS Camera', gps: `${(18 + (i % 9)).toFixed(5)}, ${(73 + (i % 7)).toFixed(5)}`, uploadedBy: 'Franchise', uploadedByUserId: 'USR-009', uploadedByRole: 'Franchise', uploadedAt: new Date(started.getTime() + 2 * D), review: allDone ? 'Accepted' : status === 'Correction Requested' && n === 1 ? 'Rejected' : 'Pending Review', reviewedBy: allDone ? 'Kiran Rao' : undefined, rejectReason: status === 'Correction Requested' && n === 1 ? 'Photo is blurred — retake in daylight' : undefined })
      const photos = allDone
        ? [...DEFAULT_CHECKLISTS.readiness.map((it, k) => photo('readiness', it.key, k + 1)), ...DEFAULT_CHECKLISTS.equipment.filter((it) => it.mandatory).map((it, k) => photo('equipment', it.key, 20 + k)), photo('activation', 'proof', 40)]
        : [photo('readiness', DEFAULT_CHECKLISTS.readiness[0]!.key, 1), photo('readiness', DEFAULT_CHECKLISTS.readiness[1]!.key, 2)]
      const installId = `INS-${pad(i + 1)}`
      const base: any = {
        installId, siteId: s.siteId, atmId: s.atmId, frId: s.frId, executive: ['Arjun Sethi', 'Rohit Verma'][i % 2], crmExecutive: ['Kiran Rao', 'Sunil Yadav'][i % 2], executiveId: ['EMP-010', 'EMP-009'][i % 2], crmExecutiveId: ['EMP-005', 'EMP-006'][i % 2], startedAt: started, startedBy: 'Rohit Verma', targetDate: day(-(30 + i) * D),
        readiness, equipment, documentation, activation: allDone ? { techLive: 'Live', techLiveDate: day(10 * D), cashLive: 'Live', cashLiveDate: day(8 * D), projectionDate: day(5 * D), remarks: '', crmReview: 'Verified' } : { techLive: 'Pending', techLiveDate: '', cashLive: 'Pending', cashLiveDate: '', projectionDate: day(-(30 + i) * D), remarks: '', crmReview: 'Not Reviewed' },
        photos, finalRemarks: '', status, approval: status === 'Approved' ? 'Approved' : status === 'Pending Admin Approval' ? 'Pending' : 'Not Submitted', locked: status === 'Approved', versions: [],
        history: [{ at: started, by: 'Rohit Verma', role: 'CRM', action: 'Installation started', detail: `Linked to Site Master ${s.siteId}` }], createdAt: started, updatedAt: at((10 - (i % 5)) * D),
      }
      if (allDone) Object.assign(base, { submittedBy: 'Kiran Rao', submittedByUserId: 'USR-006', submittedAt: at(6 * D) })
      if (status === 'Approved') {
        Object.assign(base, { approvedBy: 'Meera Iyer', approvedAt: at(4 * D) })
        base.versions = [{ version: 1, approvedAt: at(4 * D), approvedBy: 'Meera Iyer', remarks: 'All checks complete', snapshot: { readiness, equipment, documentation, activation: base.activation } }]
      }
      return base
    })
    await SiteInstallation.insertMany(docs)
    await bumpCounter('INSTALL', docs.length)
    counts.installations = docs.length
  }

  // ── Onboarding: applications, KYC cases, employee onboarding ──
  if (await empty(OnboardingApplication)) {
    const people = [['Rajesh Agarwal', 'Shree Ganesh Enterprises', 'Maharashtra', 'Pune'], ['Sunita Deshpande', 'Deshpande Cash Point', 'Maharashtra', 'Nagpur'], ['Imran Shaikh', 'Shaikh Finserve', 'Gujarat', 'Surat'], ['Kavya Menon', 'Menon ATM Services', 'Kerala', 'Kochi'], ['Harpreet Singh', 'Punjab Cash Hub', 'Punjab', 'Ludhiana'], ['Anil Joshi', 'Joshi Money Point', 'Rajasthan', 'Jaipur'], ['Deepa Pillai', 'Pillai Payments', 'Tamil Nadu', 'Chennai'], ['Manoj Tiwari', 'Tiwari Traders', 'Uttar Pradesh', 'Varanasi']]
    const statuses = ['Under review', 'KYC pending', 'Approved', 'Rejected', 'Draft', 'Under review', 'KYC pending', 'Under review'] as const
    const apps: any[] = []
    const cases: any[] = []
    for (let i = 0; i < 16; i++) {
      const [name, firm, state, city] = people[i % people.length]! as [string, string, string, string]
      const status = statuses[i % statuses.length]!
      const appId = `APP-2026-${pad(i + 1)}`
      const created = at((60 - i * 3) * D)
      const pan = `${firm.replace(/[^A-Z]/gi, '').toUpperCase().padEnd(5, 'X').slice(0, 5)}${pad(1000 + i * 7)}F`
      const form = { siteName: `${firm} - ${city}`, state, city, district: city, pinCode: '411001', siteAddress: `101, City Plaza, MG Road, ${city}`, siteType: 'Full Shop', tisType: 'Full TIS', businessType: 'Proprietorship', plan: ['Sapphire', 'Topaz', 'Emerald'][i % 3], franchiseName: firm, contactNumber: `98765${pad(43210 + i, 5)}`, email: `${name.split(' ')[0]!.toLowerCase()}${i}@example.com`, bankName: 'HDFC Bank', branchName: `MG Road, ${city}`, accountNumber: String(50200012347000 + i), ifsc: 'HDFC0001234', shopOwnerName: name, panNumber: pan, aadhaarLast4: pad(1000 + ((i * 373) % 9000)), corrAddress: `101, City Plaza, MG Road, ${city}` }
      const kycCaseId = status === 'KYC pending' || status === 'Approved' ? `FR-APP-${2418 + cases.length}` : undefined
      const history = [{ at: created, by: 'Arjun Sethi', byUserId: 'USR-007', to: 'Draft', note: 'Created' }]
      if (status !== 'Draft') history.push({ at: new Date(created.getTime() + D), by: 'Arjun Sethi', byUserId: 'USR-007', from: 'Draft', to: 'Under review', note: 'Submitted' } as any)
      apps.push({ appId, applicantName: firm, applicantEmail: form.email, type: i % 5 === 4 ? 'Master Franchise' : 'Franchise', status, form, state, city, source: ['Direct', 'Employee', 'Referral', 'Vendor'][i % 4], kycCaseId, decision: status === 'Approved' || status === 'Rejected' ? { by: 'Rohit Verma', byUserId: 'USR-006', at: new Date(created.getTime() + 6 * D), reason: status === 'Rejected' ? 'Site frontage below the minimum requirement' : undefined } : undefined, history, createdBy: 'USR-007', submittedAt: status === 'Draft' ? undefined : new Date(created.getTime() + D), createdAt: created, updatedAt: new Date(created.getTime() + 6 * D) })
      if (kycCaseId) cases.push({ caseId: kycCaseId, applicationId: appId, applicant: firm, loi: `LOI-W-${4821 - i}`, region: `${city}, ${state}`, status: status === 'Approved' ? 'Approved' : 'Under Verification', docs: KYC_DOCS.map((type) => ({ type, checked: status === 'Approved', versions: [{ v: 1, file: `${type.replace(/\s/g, '_')}_${name.split(' ')[0]}.pdf`, at: new Date(created.getTime() + 2 * D), by: name }] })), fields: { pan, entityType: 'Proprietorship', nameOnPan: name, dob: `198${i % 10}-0${(i % 9) + 1}-1${i % 9}`, aadhaarLast4: form.aadhaarLast4, address: form.corrAddress }, note: '', checklist: { panActive: status === 'Approved', aadhaarConsent: status === 'Approved', addressLegible: status === 'Approved', rentValid: status === 'Approved' }, api: status === 'Approved' ? { at: new Date(created.getTime() + 3 * D), nameMatch: 94, panStatus: 'Active', providerRef: `kyc-dev-seed-${i}`, provider: 'dev' } : undefined, decision: status === 'Approved' ? { by: 'Kavita Rao', byUserId: 'USR-005', at: new Date(created.getTime() + 5 * D) } : undefined, submittedBy: 'USR-007', submittedAt: new Date(created.getTime() + 2 * D), history: [{ at: new Date(created.getTime() + 2 * D), by: 'Arjun Sethi', action: 'KYC case opened', detail: `From application ${appId}` }] })
    }
    // franchises still awaiting KYC (frontend kyc.ts: one case per franchise not verified)
    const awaiting = await Franchise.find({ tier: 'Franchise', kyc: { $ne: 'Verified' } }, { frId: 1, name: 1, city: 1, state: 1, owner: 1 }).sort('frId').limit(8).lean()
    for (const [j, f] of awaiting.entries()) {
      const caseId = `FR-APP-${2418 + cases.length}`
      cases.push({ caseId, franchiseId: f.frId, applicant: f.name, loi: `LOI-${f.frId}`, region: `${f.city}, ${f.state}`, status: 'Under Verification', docs: KYC_DOCS.map((type) => ({ type, checked: false, versions: type === 'Rent Agreement' && j % 2 ? [] : [{ v: 1, file: `${type.replace(/\s/g, '_')}_${f.frId}.pdf`, at: at((5 + j) * D), by: f.owner }] })), fields: { pan: `ABCPK${pad(2000 + j * 13)}L`, entityType: 'Proprietorship', nameOnPan: f.owner, dob: '1984-04-12', aadhaarLast4: pad(4000 + j * 111), address: `12 Station Road, ${f.city}` }, note: '', checklist: { panActive: false, aadhaarConsent: false, addressLegible: false, rentValid: false }, submittedBy: 'USR-007', submittedAt: at((5 + j) * D), history: [{ at: at((5 + j) * D), by: 'Arjun Sethi', action: 'KYC case opened' }] })
    }
    await OnboardingApplication.insertMany(apps)
    await KycCase.insertMany(cases)
    await Promise.all([bumpCounter('ONBAPP', apps.length), bumpCounter('KYCCASE', 2417 + cases.length)])
    const emps = [['Harsh Pratap Singh', 'Operations', 'Executive', 'Active'], ['Amitabh Sharma', 'Finance', 'Senior Accounts Officer', 'Active'], ['Pooja Nair', 'Legal', 'Legal Associate', 'Probation'], ['Rakesh Yadav', 'Field Operations', 'Field Officer', 'Pending'], ['Sneha Patil', 'Projects', 'Project Executive', 'Active'], ['Imran Khan', 'Projects', 'Project Executive', 'Pending']] as const
    await OnboardingEmployee.insertMany(emps.map(([name, dept, desig, status], i) => ({ onboardingId: `ONB-${pad(i + 1)}`, employeeCode: `DITMP${252616 + i}`, tpCode: `TP${33695 + i}`, onboardAs: i % 3 === 2 ? 'Contractual' : 'Permanent', fullName: name, mobile: `9${pad(812345670 + i, 9)}`, email: `${name.toLowerCase().replace(/\s+/g, '.')}@dexterindia.in`, dateOfJoining: day((120 - i * 15) * D), status, department: dept, designation: desig, reportingManager: ['Vikram Mehta', 'Priya Nair', 'Kavita Rao', 'Manoj Kumar', 'Rohit Verma', 'Rohit Verma'][i], profile: { gender: i % 2 ? 'Female' : 'Male', bankName: 'HDFC Bank', accountNumber: String(50100012340000 + i), ifscCode: 'HDFC0001234', skills: ['Excel', 'Field operations'] }, history: [{ at: at((120 - i * 15) * D), by: 'Arjun Sethi', action: 'Created' }], createdBy: 'USR-007', createdAt: at((120 - i * 15) * D), updatedAt: at((100 - i * 15) * D) })))
    await Promise.all([bumpCounter('ONBEMP', emps.length), bumpCounter('ONBEMPCODE', 252615 + emps.length), bumpCounter('ONBTPCODE', 33694 + emps.length)])
    Object.assign(counts, { applications: apps.length, kycCases: cases.length, onboardingEmployees: emps.length })
  }

  // ── HRMS: attendance (5 working days) + expense claims ──
  if (employees.length && (await empty(HrmsAttendance))) {
    const rows: any[] = []
    const r = rng(11)
    for (let d = 1; d <= 7; d++) {
      const date = day(d * D)
      const dow = new Date(`${date}T00:00:00Z`).getUTCDay()
      if (dow === 0 || dow === 6) continue
      for (const e of employees) {
        const x = r()
        const status = x < 0.08 ? 'On Leave' : x < 0.2 ? 'Late' : x < 0.26 ? 'Half Day' : 'Present'
        const inMin = status === 'Late' ? 9 * 60 + 50 + Math.floor(r() * 40) : 9 * 60 + 10 + Math.floor(r() * 30)
        const work = status === 'Half Day' ? 4 * 60 : 8 * 60 + 30 + Math.floor(r() * 60)
        const punchIn = status === 'On Leave' ? undefined : new Date(Date.parse(`${date}T00:00:00Z`) + (inMin - 330) * 60_000)
        rows.push({ attId: `ATT-${date.replace(/-/g, '')}-${e.employeeId}`, employeeId: e.employeeId, empName: e.name, department: e.department, designation: e.designation, shift: 'General (09:30 - 18:30)', date, punchIn, punchOut: punchIn ? new Date(punchIn.getTime() + work * 60_000) : undefined, workMinutes: punchIn ? work : 0, status, source: e.department === 'Field Operations' ? 'Mobile' : 'Web', markedBy: e.name, history: [] })
      }
    }
    await HrmsAttendance.insertMany(rows)
    counts.attendance = rows.length
  }
  if (employees.length && (await empty(HrmsExpenseClaim))) {
    const heads = [['Travel & Conveyance', 'Field'], ['Courier & Postage', 'Office'], ['Stationery', 'Office'], ['Food & Refreshment', 'Field'], ['Mobile & Internet', 'Office'], ['Pantry & Tea', 'Other']] as const
    const claimants = users.filter((u) => u.employeeId && u.role !== 'Super Admin').slice(0, 8)
    const stages = ['Senior', 'HR', 'Admin', 'Finance'] as const
    const claims: any[] = claimants.flatMap((u, i) => [0, 1].map((k) => {
      const n = i * 2 + k
      const [head, seg] = heads[n % heads.length]!
      const e = employees.find((x) => x.employeeId === u.employeeId)
      const status = (['Pending', 'Approved', 'Rejected', 'Pending', 'Draft'] as const)[n % 5]
      const amountPaise = (450 + n * 137) * 100
      const created = at((20 - n) * D)
      return { claimNo: `CLM-NOV-${pad(1001 + n, 5)}`, segment: seg, source: 'Self', empName: e?.name ?? u.name, empCode: u.employeeId, employeeId: u.employeeId, claimantUserId: u.userId, department: e?.department ?? 'General', month: created.toISOString().slice(0, 7), items: [{ itemId: `CLM-NOV-${pad(1001 + n, 5)}-1`, date: created.toISOString().slice(0, 10), category: head, purpose: `${head} — ${['site visit', 'document dispatch', 'branch office', 'audit trip'][n % 4]}`, vendorRef: `INV-${pad(500 + n)}`, amountPaise, paymentMode: (['UPI', 'Cash', 'Card', 'Net Banking'] as const)[n % 4], receiptName: `Receipt_${n + 1}.pdf`, remarks: '-', ...(seg === 'Field' ? { route: 'Lucknow → Barabanki', travelMode: 'Bike', km: 34 + n } : {}) }], amountPaise, stage: status === 'Pending' ? stages[n % 3]! : 'Finance', status, approvals: status === 'Approved' ? stages.map((st, j) => ({ stage: st, decision: 'Approved', by: ['Rohit Verma', 'Arjun Sethi', 'Meera Iyer', 'Priya Nair'][j], byUserId: ['USR-006', 'USR-007', 'USR-002', 'USR-004'][j], at: new Date(created.getTime() + (j + 1) * D) })) : status === 'Rejected' ? [{ stage: 'Senior', decision: 'Rejected', by: 'Rohit Verma', byUserId: 'USR-006', at: new Date(created.getTime() + D), remark: 'Receipt not legible' }] : [], submittedAt: status === 'Draft' ? undefined : created, decidedBy: status === 'Approved' ? 'Priya Nair' : status === 'Rejected' ? 'Rohit Verma' : undefined, decidedAt: status === 'Approved' || status === 'Rejected' ? new Date(created.getTime() + 4 * D) : undefined, createdBy: u.userId, createdAt: created, updatedAt: created }
    }))
    claims.push({ claimNo: `CLM-NOV-${pad(1001 + claims.length, 5)}`, segment: 'Office', source: 'Courier', refId: 'DSP-SEED-0001', empName: 'Neha Sharma', empCode: 'EMP-012', employeeId: 'EMP-012', claimantUserId: undefined as any, department: 'Administration', month: day(3 * D).slice(0, 7), items: [{ itemId: `CLM-NOV-${pad(1001 + claims.length, 5)}-1`, date: day(3 * D), category: 'Courier & Postage', purpose: 'Outward dispatch of signed agreements (Blue Dart)', vendorRef: 'DSP-SEED-0001', amountPaise: 18_500, paymentMode: 'UPI', receiptName: 'Receipt_voucher.pdf', remarks: 'Courier ref DSP-SEED-0001' }], amountPaise: 18_500, stage: 'Senior', status: 'Pending', approvals: [], submittedAt: at(3 * D), decidedBy: undefined, decidedAt: undefined, createdBy: 'SYSTEM', createdAt: at(3 * D), updatedAt: at(3 * D) })
    await HrmsExpenseClaim.insertMany(claims)
    await bumpCounter('HRMSCLAIM', 1000 + claims.length)
    counts.expenseClaims = claims.length
  }

  // ── Work Management tasks ──
  if (employees.length && (await empty(WorkTask))) {
    const P = (id: string) => { const e = employees.find((x) => x.employeeId === id); return e ? { employeeId: e.employeeId, name: e.name } : undefined }
    const defs = [
      ['Verify KYC documents for Shree Ganesh Enterprises', 'Verification', 'High', 'EMP-005', 'In Progress', 22, 24],
      ['Collect signed agreement originals — Lucknow cluster', 'Legal', 'Medium', 'EMP-012', 'Assigned', 10, 48],
      ['Reconcile October cash loading exceptions', 'Finance', 'Critical', 'EMP-008', 'Pending Approval', 30, 24],
      ['Site survey for new FFM location', 'Projects', 'Medium', 'EMP-010', 'New', 2, 72],
      ['Follow up franchise payout disputes', 'Operations', 'High', 'EMP-006', 'Waiting/Blocked', 40, 36],
      ['Monthly EOD audit — UP region', 'Operations', 'Medium', 'EMP-004', 'Closed', 80, 72],
      ['Update franchise contact register', 'Franchise', 'Low', 'EMP-010', 'In Progress', 5, 96],
      ['Prepare Q3 legal compliance pack', 'Legal', 'High', 'EMP-011', 'Assigned', 12, 120],
      ['Engineer visit — ATM not dispensing', 'Support', 'Critical', 'EMP-014', 'In Progress', 6, 8],
      ['Close pending onboarding applications', 'Sales', 'Medium', 'EMP-010', 'Closed', 60, 48],
    ] as const
    const docs = defs.map(([title, dept, priority, who, status, ageH, tat], i) => {
      const created = at(ageH * H)
      const site = ordered[i % Math.max(1, ordered.length)]
      const t: any = {
        taskId: `WT-${1001 + i}`, title, description: title, expectedOutcome: 'Completed with evidence', priority, status, department: dept, region: 'North', kind: i === 5 ? 'Monthly' : 'Ad-hoc', source: i % 3 === 0 ? 'Manual' : 'Workflow', entityId: site?.siteId, entityLabel: site ? `${frName(site.frId)} · ${site.siteId}` : dept,
        assignee: status === 'New' ? undefined : P(who), owner: { employeeId: 'EMP-002', name: 'Meera Iyer', userId: 'USR-002' }, reviewer: P('EMP-004'), approver: i === 5 ? undefined : P('EMP-002'), tatHours: tat, dueAt: new Date(created.getTime() + tat * H),
        closedAt: status === 'Closed' ? new Date(created.getTime() + (tat - 4) * H) : undefined, subtask: false, blockedBy: status === 'Waiting/Blocked' ? ['WT-1003'] : [], approved: status === 'Closed',
        evidence: ['Pending Approval', 'Closed'].includes(status) ? [{ evId: `WT-${1001 + i}-E1`, name: 'evidence.pdf', type: 'PDF', size: 182_000, label: 'Document', by: P(who)?.name ?? 'System', at: new Date(created.getTime() + 2 * H), verified: status === 'Closed' }] : [],
        comments: [], audit: [{ at: created, kind: 'create', title: 'Task created', detail: `Meera Iyer created WT-${1001 + i}. SLA started: ${tat} hours.`, by: 'Meera Iyer' }], createdAt: created, updatedAt: created,
      }
      return t
    })
    await WorkTask.insertMany(docs)
    await bumpCounter('WORKTASK', 1000 + docs.length)
    counts.workTasks = docs.length
  }

  // ── Broadcasts + push campaigns ──
  if (users.length && (await empty(Broadcast))) {
    const defs = [
      { title: 'Cash Loading Policy - Revised Guidelines', type: 'Policy Circular', priority: 'Critical', status: 'Published', aud: { allStaff: true, allFranchisees: true }, label: 'All staff and franchisees', ack: true, msg: 'Revised cash loading guidelines apply to all Cash Live sites from 10 Nov 2026. Confirm cash loading in the ERP before 11:00 AM and report every mismatch in the same-day CBR.' },
      { title: 'EOD Submission Deadline Reminder', type: 'SOP Update', priority: 'Urgent', status: 'Scheduled', aud: { roles: ['Operations Team', 'Field Officer / Team Leader'] }, label: 'Operations', ack: true, msg: 'EOD dockets must be uploaded before 6:00 PM daily.' },
      { title: 'Diwali Wishes & Office Closure', type: 'Festival Greeting', priority: 'Important', status: 'Published', aud: { allFranchisees: true }, label: 'All Franchisees', ack: false, msg: 'Regional offices observe holidays on 12-14 Nov 2026. ATM cash operations remain 24/7.' },
      { title: 'New Legal Document Upload Flow', type: 'Announcement', priority: 'Normal', status: 'Pending Approval', aud: { roles: ['Legal Team', 'Sub-Admin'] }, label: 'Legal', ack: false, msg: 'Signed documents are now uploaded through the Legal workspace with maker-checker verification.' },
      { title: 'Quarterly KYC Refresh', type: 'Compliance', priority: 'Important', status: 'Draft', aud: { allFranchisees: true }, label: 'All Franchisees', ack: true, msg: 'Please refresh your KYC documents before 31 Dec 2026.' },
    ] as const
    const deliveries: any[] = []
    const docs = defs.map((d, i) => {
      const a = { allStaff: false, allFranchisees: false, roles: [] as string[], departments: [] as string[], franchiseIds: [] as string[], states: [] as string[], ...(d.aud as Partial<{ allStaff: boolean; allFranchisees: boolean; roles: string[] }>) }
      const rcpts = users.filter((u) => (a.allStaff && u.role !== 'Franchisee') || (a.allFranchisees && u.role === 'Franchisee') || a.roles.includes(u.role))
      const created = at((12 - i * 2) * D)
      const published = d.status === 'Published' ? new Date(created.getTime() + D) : undefined
      if (published) for (const [k, u] of rcpts.entries()) deliveries.push({ broadcastId: `BR-${1041 + i}`, userId: u.userId, name: u.name, email: u.email, role: u.role, frId: u.franchiseId, deliveredAt: published, readAt: k % 3 ? new Date(published.getTime() + 2 * H) : undefined, ackAt: d.ack && k % 3 === 1 ? new Date(published.getTime() + 3 * H) : undefined })
      return { broadcastId: `BR-${1041 + i}`, title: d.title, subject: d.title, type: d.type, audienceLabel: d.label, audience: a, recipientsCount: rcpts.length, priority: d.priority, language: 'English', message: d.msg, publishType: d.status === 'Scheduled' ? 'Scheduled' : 'Instant', scheduledFor: d.status === 'Scheduled' ? new Date(NOW + 30 * D) : undefined, status: d.status, channels: ['In-App', 'Email'], ackRequired: d.ack, approvalLevel: 'Admin Approval', createdBy: 'USR-003', createdByName: 'Vikram Mehta', submittedAt: d.status === 'Draft' ? undefined : created, reviewedBy: published || d.status === 'Scheduled' ? 'Rohit Verma' : undefined, reviewedByUserId: published || d.status === 'Scheduled' ? 'USR-006' : undefined, reviewedAt: published, publishedAt: published, history: [{ at: created, by: 'Vikram Mehta', action: 'Created' }], createdAt: created, updatedAt: created }
    })
    await Broadcast.insertMany(docs)
    if (deliveries.length) await BroadcastDelivery.insertMany(deliveries)
    await PushCampaign.insertMany([
      { campaignId: 'PN-2026-001', campaignName: 'Cash loading cut-off', title: 'Confirm cash loading by 11 AM', description: 'Daily reminder for Cash Live sites.', organizationUnits: ['All Organization Units'], departments: ['ATM Operations & Logistics'], designations: ['All Designations'], audience: 'Franchisee Operators & Partners', fromDate: day(10 * D), toDate: day(-20 * D), enabled: true, priority: 'High', sentAt: at(10 * D), sentCount: 2, deleted: false, createdBy: 'USR-003', createdAt: at(10 * D), updatedAt: at(10 * D) },
      { campaignId: 'PN-2026-002', campaignName: 'App update', title: 'Update the Dexter app', description: 'Version 2.4 adds legal document upload.', organizationUnits: ['All Organization Units'], departments: ['All Departments'], designations: ['All Designations'], audience: 'All Active Users (System-wide)', fromDate: day(-5 * D), toDate: day(-15 * D), enabled: true, priority: 'Normal', sentCount: 0, deleted: false, createdBy: 'USR-003', createdAt: at(2 * D), updatedAt: at(2 * D) },
      { campaignId: 'PN-2026-003', campaignName: 'Diwali greetings', title: 'Happy Diwali', description: 'Season greetings from Dexter India.', organizationUnits: ['All Organization Units'], departments: ['All Departments'], designations: ['All Designations'], audience: 'All Active Users (System-wide)', fromDate: day(30 * D), toDate: day(25 * D), enabled: true, priority: 'Normal', sentAt: at(30 * D), sentCount: 1, deleted: false, createdBy: 'USR-003', createdAt: at(31 * D), updatedAt: at(31 * D) },
    ])
    await Promise.all([bumpCounter('BROADCAST', 1040 + docs.length), bumpCounter('PUSHCAMP', 3)])
    Object.assign(counts, { broadcasts: docs.length, broadcastDeliveries: deliveries.length, pushCampaigns: 3 })
  }

  // ── Mail: a few internal threads + a case email ──
  if (users.length && (await empty(MailMessage))) {
    const u = (id: string) => users.find((x) => x.userId === id)!
    const docs: any[] = []
    let n = 0
    const thread = (from: string, to: string[], subject: string, body: string, ago: number, link?: { module: string; refId: string }, threadId?: string) => {
      const sender = u(from)
      const tid = threadId ?? `ML-${pad(n + 1, 6)}`
      const base = { threadId: tid, fromName: sender.name, fromEmail: sender.email, to: to.map((x) => u(x).email), cc: [], bcc: [], subject, body, at: at(ago), starred: false, archived: false, deleted: false, priority: 'Normal', department: '', status: 'Open', attachments: [], link, externalRecipients: [] }
      docs.push({ ...base, mailId: `ML-${pad(++n, 6)}`, ownerUserId: from, folder: 'sent', read: true, sendState: 'Sent' })
      for (const t of to) docs.push({ ...base, mailId: `ML-${pad(++n, 6)}`, ownerUserId: t, folder: 'inbox', read: ago > 3 * D })
      return tid
    }
    const legalRef = ordered[0] ? `LEG-LOI-${ordered[0].siteId}` : 'LEG-DEMO'
    const t1 = thread('USR-005', ['USR-007'], `LOI verification — ${ordered[0]?.siteId ?? 'site'}`, 'Please re-share the signed LOI; page 2 stamp is missing.', 5 * D, { module: 'Legal', refId: legalRef })
    thread('USR-007', ['USR-005'], `Re: LOI verification — ${ordered[0]?.siteId ?? 'site'}`, 'Re-uploaded with the firm stamp. Kindly verify.', 4 * D, { module: 'Legal', refId: legalRef }, t1)
    thread('USR-004', ['USR-002', 'USR-006'], 'October expense claims summary', 'Summary of October claims attached. 3 claims await Admin approval.', 2 * D)
    thread('USR-003', ['USR-008'], 'EOD MIS for week 46', 'Please share the EOD MIS by Friday.', 1 * D)
    await MailMessage.insertMany(docs)
    await bumpCounter('MAIL', n)
    counts.mailMessages = docs.length
  }

  // ── Financial report sheets (from Site Master sites) ──
  if (sites.length && (await empty(ReportSheetRow))) {
    const r = rng(41)
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!
    const base = ordered.slice(0, 12)
    const rows: any[] = []
    const add = (sheet: string, i: number, s: SiteDoc, data: Record<string, string>) => rows.push({ sheet, rowId: `${sheet.toUpperCase()}-${pad(i + 1, 5)}`, atmId: s.atmId, siteId: s.siteId, frId: s.frId, data: { atmId: s.atmId, franchise: frName(s.frId), location: s.location, ...data }, version: 1, history: [], createdBy: 'SYSTEM' })
    base.forEach((s, i) => {
      const upload = pick(['Uploaded', 'Uploaded', 'Pending', 'Not uploaded'])
      add('bs', i, s, { fy: '26-27', month: ['Apr-26', 'May-26', 'Jun-26', 'Jul-26', 'Aug-26', 'Sep-26'][i % 6]!, state: s.state, acStatus: 'Current Account', upload, action: upload === 'Uploaded' ? 'No action required' : 'Upload monthly statement in Apna App', remark: upload === 'Uploaded' ? 'Verified by Finance' : '' })
      add('axis-icd', i, s, { mobile: `98${pad(10000000 + i * 7919, 8)}`, email: `${s.frId.toLowerCase()}@partner.example`, altEmail: '' })
      add('clf', i, s, { clfStatus: ['1st', '2nd', '3rd', '4th'][i % 4]!, amount: String((25000 + i * 1500) * 100), paymentType: pick(['NEFT', 'RTGS', 'IMPS']), date: day((30 + i) * D) })
      add('sd', i, s, { sdAmountPaise: String(500000 * 100), receivedOn: day((200 + i) * D), settlementBank: pick(['Axis Indent', 'WLA Account', 'ICICI SR']), status: i % 5 ? 'Received' : 'Pending' })
      add('ffm-eod', i, s, { month: '2026-09', eodDate: day((60 - i) * D), switchCounterPaise: String((300000 + i * 1000) * 100), physicalPaise: String((300000 + i * 1000 - (i % 3) * 500) * 100), remark: i % 3 ? '' : 'Shortage under review' })
      add('overage-deposit', i, s, { depositDate: day((15 + i) * D), amountPaise: String((1500 + i * 200) * 100), mode: pick(['Cash deposit', 'NEFT', 'IMPS', 'UPI']), reference: `UTR${pad(900000 + i * 31, 9)}` })
      add('dlr2', i, s, { cbrDate: day((7 + i) * D), uploaded: i % 4 ? 'Uploaded' : 'Pending', d100: String(120 + i), d200: String(80 + i), d500: String(200 + i) })
      add('dlr3', i, s, { cbrDate: day((7 + i) * D), uploaded: i % 3 ? 'Uploaded' : 'Pending', openingPaise: String((400000 + i * 5000) * 100), closingPaise: String((150000 + i * 3000) * 100) })
    })
    await ReportSheetRow.insertMany(rows)
    await Promise.all(['bs', 'axis-icd', 'clf', 'sd', 'ffm-eod', 'overage-deposit', 'dlr2', 'dlr3'].map((sh) => bumpCounter(`SHEET-${sh}`, base.length)))
    await ReportSavedView.insertMany([{ viewId: 'SV-0001', name: 'Network register — this month', reportId: 'franchise-register', category: 'all', range: 'month', query: '', ownerUserId: 'USR-001', by: 'Paras Dubey' }, { viewId: 'SV-0002', name: 'Open compliance exceptions', reportId: 'compliance-exceptions', category: 'kyc', range: 'all', query: '', ownerUserId: 'USR-001', by: 'Paras Dubey' }])
    await ReportSchedule.insertMany([{ scheduleId: 'SCH-0001', reportId: 'kyc-status', frequency: 'Daily', time: '08:00', recipients: ['priya.nair@dexterindia.in'], format: '.csv', active: true, createdBy: 'USR-004', createdByName: 'Priya Nair' }, { scheduleId: 'SCH-0002', reportId: 'franchise-register', frequency: 'Weekly', time: '09:00', recipients: ['admin@dexterindia.com', 'meera.iyer@dexterindia.in'], format: '.csv', active: true, createdBy: 'USR-001', createdByName: 'Paras Dubey' }])
    await Promise.all([bumpCounter('RPTVIEW', 2), bumpCounter('RPTSCH', 2)])
    Object.assign(counts, { reportSheetRows: rows.length })
  }

  // ── Privacy (DPDP) ──
  if (await empty(PrivacySettings)) {
    await PrivacySettings.create({ _id: 'default', ...DEFAULT_PRIVACY_SETTINGS })
    await PrivacyNotice.insertMany([{ noticeId: 'PN-001', version: 'v1.0', title: 'Privacy Notice — Dexter India ERP', language: 'English', publishedOn: at(200 * D), status: 'Superseded', summary: 'Initial notice.', updatedBy: 'Kavita Rao' }, { noticeId: 'PN-002', version: 'v2.0', title: 'Privacy Notice — Dexter India ERP (DPDP Rules 2025)', language: 'English', publishedOn: at(60 * D), status: 'Published', summary: 'What we collect, why, how long we keep it, your rights and how to contact the DPO.', updatedBy: 'Kavita Rao' }, { noticeId: 'PN-003', version: 'v2.0', title: 'गोपनीयता सूचना', language: 'Hindi', publishedOn: at(60 * D), status: 'Published', summary: 'हिंदी में गोपनीयता सूचना।', updatedBy: 'Kavita Rao' }])
    const consents: any[] = []
    const events: any[] = []
    let c = 0
    for (const u of users) {
      const ref = u.franchiseId ?? u.employeeId ?? u.userId
      const type = u.role === 'Franchisee' ? 'Franchisee' : 'Employee'
      const purposes = type === 'Franchisee' ? [['KYC verification & onboarding', 'Consent'], ['Marketing communication (WhatsApp)', 'Consent'], ['Settlement & payouts', 'Legitimate use — legal obligation']] : [['Employment records & payroll', 'Legitimate use — employment'], ['Location tracking during field duty', 'Consent']]
      for (const [purpose, basis] of purposes) {
        const id = `CNS-${pad(++c, 5)}`
        const withdrawn = c % 7 === 0 && basis === 'Consent'
        consents.push({ consentId: id, principal: u.name, principalRef: ref, contact: u.email, principalType: type, purpose, legalBasis: basis, givenOn: at((150 - c) * D), channel: type === 'Franchisee' ? 'Mobile App' : 'Web Portal', noticeVersion: 'v2.0', status: withdrawn ? 'Withdrawn' : 'Active', withdrawnOn: withdrawn ? at(10 * D) : undefined })
        events.push({ eventId: `CEV-${pad(events.length + 1, 6)}`, consentId: id, principal: u.name, principalRef: ref, at: at((150 - c) * D), action: 'Given', purpose, channel: type === 'Franchisee' ? 'Mobile App' : 'Web Portal', by: u.name })
        if (withdrawn) events.push({ eventId: `CEV-${pad(events.length + 1, 6)}`, consentId: id, principal: u.name, principalRef: ref, at: at(10 * D), action: 'Withdrawn', purpose, channel: 'Self-service', by: u.name })
      }
    }
    await PrivacyConsent.insertMany(consents)
    await PrivacyConsentEvent.insertMany(events)
    const s = DEFAULT_PRIVACY_SETTINGS
    const g = (i: number, name: string, email: string, ref: string | undefined, category: string, subject: string, priority: 'High' | 'Medium' | 'Low', status: string, ageDays: number, source: string) => ({ grievanceId: `GRV-${pad(i, 5)}`, draft: false, complainant: { name, mobile: '', email, ref }, verification: { method: ref ? 'Registered account' : 'Email OTP', verified: !!ref, verifiedAt: ref ? at(ageDays * D) : undefined }, category, subject, description: `${subject}. Please look into this and respond.`, evidence: [], acknowledgedAt: at(ageDays * D), department: 'Legal Department', officer: s.dpo.name, priority, status, slaDays: s.grievanceSlaDays[priority], dueAt: new Date(NOW - ageDays * D + s.grievanceSlaDays[priority] * D), escalated: false, reopenCount: 0, communications: [{ at: at(ageDays * D), channel: 'Email', message: `Your privacy complaint GRV-${pad(i, 5)} has been registered.`, by: 'System' }], history: [{ at: at(ageDays * D), actor: 'System', action: 'Registered' }], source, createdBy: 'SYSTEM', closure: status === 'Closed' ? { details: 'Marketing preference updated and confirmed with the complainant.', at: at(2 * D), by: s.dpo.name, userInformed: true } : undefined, resolutionRemarks: status === 'Closed' || status === 'Resolved' ? 'Resolved' : undefined })
    await PrivacyGrievance.insertMany([
      g(1, 'Ranjeet Pal', 'ranjeetpal@gmail.com', 'FR-UP-00305', 'Consent', 'Still receiving WhatsApp promotions after opting out', 'Medium', 'Closed', 25, 'Self-service'),
      g(2, 'Sunita Deshpande', 'sunita0@example.com', undefined, 'Data Correction', 'Wrong address on my KYC record', 'Low', 'In Progress', 9, 'Admin portal'),
      g(3, 'Imran Shaikh', 'imran2@example.com', undefined, 'Unauthorized Access', 'Someone accessed my application details', 'High', 'Under Review', 12, 'Admin portal'),
      g(4, 'Kavya Menon', 'kavya3@example.com', undefined, 'Data Deletion', 'Delete my rejected application data', 'Medium', 'Open', 3, 'Mobile App'),
    ])
    const detected = at(30 * H)
    await PrivacyBreach.insertMany([
      { breachId: 'INC-00001', draft: false, title: 'Misdirected email with franchise bank details', detectedAt: at(40 * D), reportedAt: at(40 * D - H), source: 'Employee report', description: 'A settlement summary containing 14 franchise bank account numbers was emailed to a wrong external address.', severity: 'High', dataTypes: ['Bank account', 'Name & contact'], systems: 'Email (finance mailbox)', status: 'Closed', alert: { at: at(40 * D - H), recipients: s.breachAlertRecipients, by: 'System' }, accessBlocks: [], evidence: [{ at: at(40 * D - 2 * H), item: 'Mail server log extract', location: 'Evidence vault /INC-00001', by: 'Kavita Rao' }], rootCause: 'Autocomplete picked a similar external address', securityGap: 'No external-recipient warning', affectedUsers: [{ name: 'Franchise partners (14)', contact: 'Registered emails', dataTypes: 'Bank account' }], userNotification: { at: at(39 * D), channel: 'Email', count: 1, message: 'Your bank details were exposed in a misdirected email; no misuse detected.', by: 'Kavita Rao' }, boardInitial: { at: at(40 * D - 3 * H), ref: 'DPB/INT/2026/0142', by: 'Kavita Rao' }, boardDetailed: { at: at(38 * D), ref: 'DPB/DET/2026/0142', by: 'Kavita Rao' }, correctiveActions: [{ actionId: 'INC-00001-CA1', action: 'Enable external recipient warning on mail gateway', owner: 'IT Department', due: day(30 * D), done: true }], closure: { at: at(25 * D), by: 'Kavita Rao', summary: 'Recipient confirmed deletion in writing; controls added.' }, history: [{ at: at(40 * D), actor: 'Kavita Rao', action: 'Incident registered' }], createdBy: 'USR-005' },
      { breachId: 'INC-00002', draft: false, title: 'Unusual bulk export of KYC records', detectedAt: detected, reportedAt: new Date(detected.getTime() + H), source: 'Security alert', description: 'Security monitoring flagged an export of 1,200 KYC records outside office hours from an unregistered device.', severity: 'Critical', dataTypes: ['Aadhaar / PAN', 'Documents (KYC)'], systems: 'ERP — Onboarding / KYC', status: 'Contained', alert: { at: new Date(detected.getTime() + H), recipients: s.breachAlertRecipients, by: 'System' }, accessBlocks: [{ at: new Date(detected.getTime() + 2 * H), kind: 'Account', target: 'USR-007 sessions revoked', by: 'Meera Iyer' }], evidence: [], affectedUsers: [], boardInitial: { at: new Date(detected.getTime() + 5 * H), ref: 'DPB/INT/2026/0201', by: 'Kavita Rao' }, correctiveActions: [{ actionId: 'INC-00002-CA1', action: 'Restrict KYC export to Legal Team', owner: 'Security Admin', due: day(-5 * D), done: false }], history: [{ at: detected, actor: 'System', action: 'Incident registered' }], createdBy: 'USR-005' },
    ])
    await PrivacyRightsRequest.insertMany([
      { requestId: 'DPR-00001', principal: 'Ranjeet Pal', principalRef: 'FR-UP-00305', userId: 'USR-009', contact: 'ranjeetpal@gmail.com', type: 'Access', details: 'Share a copy of the personal data held about me.', status: 'Completed', dueAt: at(-10 * D), response: 'Data summary shared through the mobile app.', closedAt: at(15 * D), history: [{ at: at(20 * D), actor: 'Ranjeet Pal', action: 'Submitted' }], source: 'Mobile App' },
      { requestId: 'DPR-00002', principal: 'Sunita Deshpande', principalRef: 'APP-2026-0002', contact: 'sunita1@example.com', type: 'Correction', details: 'Correct my address to 22 Civil Lines, Nagpur.', status: 'In Progress', dueAt: at(-20 * D), history: [{ at: at(10 * D), actor: 'Kavita Rao', action: 'Submitted' }], source: 'Admin portal' },
      { requestId: 'DPR-00003', principal: 'Harpreet Singh', principalRef: 'APP-2026-0005', contact: 'harpreet4@example.com', type: 'Erasure', details: 'Erase my application; I am no longer interested.', status: 'Identity Verification', dueAt: at(-25 * D), history: [{ at: at(5 * D), actor: 'Kavita Rao', action: 'Submitted' }], source: 'Admin portal' },
    ])
    await PrivacyRetention.insertMany([
      { policyId: 'RET-01', category: 'KYC documents', purpose: 'Franchise verification', legalBasis: 'Legal obligation (PMLA)', periodMonths: 60, afterExpiry: 'Secure delete', owner: 'Legal Team' },
      { policyId: 'RET-02', category: 'Rejected applications', purpose: 'Onboarding', legalBasis: 'Consent', periodMonths: 6, afterExpiry: 'Secure delete', owner: 'Project Head' },
      { policyId: 'RET-03', category: 'Employee records', purpose: 'Employment', legalBasis: 'Legitimate use — employment', periodMonths: 96, afterExpiry: 'Archive (encrypted)', owner: 'HR' },
      { policyId: 'RET-04', category: 'Transaction data', purpose: 'Settlement & reconciliation', legalBasis: 'Legal obligation', periodMonths: 120, afterExpiry: 'Archive (encrypted)', owner: 'Finance Team' },
      { policyId: 'RET-05', category: 'Audit logs', purpose: 'Security & accountability', legalBasis: 'Legal obligation', periodMonths: 84, afterExpiry: 'Review', owner: 'Security Admin' },
      { policyId: 'RET-06', category: 'Marketing preferences', purpose: 'Communication', legalBasis: 'Consent', periodMonths: 24, afterExpiry: 'Anonymise', owner: 'Operations Team' },
    ])
    await PrivacyDeletion.insertMany([
      { itemId: 'DEL-00001', category: 'Rejected applications', recordRef: 'APP-2026-0004', principal: 'Harpreet Singh', collectedOn: day(220 * D), expiresOn: day(40 * D), status: 'Due' },
      { itemId: 'DEL-00002', category: 'Rejected applications', recordRef: 'APP-2026-0012', principal: 'Harpreet Singh', collectedOn: day(210 * D), expiresOn: day(30 * D), status: 'Approved', approvedBy: 'Kavita Rao', approvedAt: at(5 * D) },
      { itemId: 'DEL-00003', category: 'Marketing preferences', recordRef: 'CNS-00007', principal: 'Ranjeet Pal', collectedOn: day(800 * D), expiresOn: day(70 * D), status: 'Deleted', approvedBy: 'Kavita Rao', approvedAt: at(20 * D), deletedAt: at(18 * D), deletedBy: 'Meera Iyer', certificate: 'CERT-DEL-00003-20261102' },
      { itemId: 'DEL-00004', category: 'KYC documents', recordRef: 'FR-APP-2410', principal: 'Anil Joshi', collectedOn: day(1900 * D), expiresOn: day(60 * D), status: 'Legal Hold', hold: { reason: 'Pending police verification dispute', by: 'Kavita Rao', at: at(30 * D) } },
    ])
    await PrivacyVendor.insertMany([
      { vendorId: 'VND-01', name: 'Amazon Web Services', service: 'Cloud', dataShared: 'All ERP data (encrypted)', location: 'India (Mumbai region)', dpaStatus: 'Signed', dpaSignedOn: '2025-04-01', dpaExpiry: '2028-03-31', lastReview: '2026-09-15', contact: 'aws-account-manager@example.com' },
      { vendorId: 'VND-02', name: 'SMS Gateway Partner', service: 'SMS Gateway', dataShared: 'Mobile numbers, OTP text', location: 'India', dpaStatus: 'Pending', contact: 'support@sms.example' },
      { vendorId: 'VND-03', name: 'Email Delivery Partner', service: 'Email', dataShared: 'Email addresses, message content', location: 'India', dpaStatus: 'Signed', dpaSignedOn: '2025-06-10', dpaExpiry: '2027-06-09', contact: 'dpa@mail.example' },
      { vendorId: 'VND-04', name: 'Backup Provider', service: 'Backup / DR', dataShared: 'Encrypted database snapshots', location: 'India (Hyderabad)', dpaStatus: 'Expired', dpaSignedOn: '2023-01-01', dpaExpiry: '2025-12-31', contact: 'contracts@backup.example' },
      { vendorId: 'VND-05', name: 'KYC Verification API', service: 'Other', dataShared: 'PAN, name, date of birth', location: 'India', dpaStatus: 'Pending', contact: 'legal@kycapi.example', notes: 'Phase 5 integration' },
    ])
    await Promise.all([bumpCounter('PRVCONSENT', consents.length), bumpCounter('PRVCEV', events.length), bumpCounter('PRVGRV', 4), bumpCounter('PRVBRCH', 2), bumpCounter('PRVDPR', 3), bumpCounter('PRVDEL', 4), bumpCounter('PRVNOTICE', 3)])
    Object.assign(counts, { privacyConsents: consents.length, privacyGrievances: 4, privacyBreaches: 2, privacyRights: 3 })
  }
  return counts
}
