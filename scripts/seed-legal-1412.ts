// Legal demo data for the client 13-14.12.2026 changes, on a database that already has data. Additive only, never wipes:
//   1. other documents: Email filled from the franchise contact where empty
//   2. cheque records: collection / dispatch postal service names and "Dispatched to" (Hitachi / BOI / BOB) where empty
//   3. one MF Agreement, one SMF Agreement and one Notice (other-documents register) for demo sites, when none exist yet
//   4. Legal demo registers when a database has (almost) none: sequence documents (per demo site without any), cheques, PVC, other documents.
//      Ids come from the app's own counters (no clash with records made in the app); existing records are never touched.
//
//   npx tsx --env-file-if-exists=.env scripts/seed-legal-1412.ts      (server: node --env-file=.env dist/scripts/seed-legal-1412.js)
import mongoose from 'mongoose'
import { env, isProd } from '../src/config/env.js'
import { connectDb, disconnectDb } from '../src/db/connection.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { DOC_META, DOC_SEQUENCE, LegalCheque, LegalDocument, LegalOtherDoc, LegalPvc } from '../src/modules/legal/model.js'
import { PvcPerson } from '../src/modules/legal/pvcModel.js'
import { bizId } from '../src/modules/projects/common.js'
import { Site } from '../src/modules/sites/model.js'

if (isProd && !process.argv.includes('--force')) {
  console.error('Refusing to run with NODE_ENV=production (pass --force if you really mean it).')
  process.exit(1)
}
await connectDb(env.MONGO_URI)
console.log(`Legal 14.12 seed on ${mongoose.connection.name} (additive)`)

const frs = new Map((await Franchise.find({}, { frId: 1, name: 1, contactEmail: 1, contactMobile: 1 }).lean()).map((f) => [f.frId, f]))
const emailOf = (frId?: string) => (frId ? frs.get(frId)?.contactEmail || `${frId.toLowerCase()}@franchise.example` : '')

// 1. other documents: email
let emails = 0
for (const d of await LegalOtherDoc.find({ deleted: false, $or: [{ email: { $exists: false } }, { email: '' }] }, { otherId: 1, frId: 1 }).lean()) {
  const e = emailOf(d.frId)
  if (!e) continue
  await LegalOtherDoc.updateOne({ otherId: d.otherId, $or: [{ email: { $exists: false } }, { email: '' }] }, { $set: { email: e } })
  emails++
}

// 2. cheques: postal services and dispatched to
const COLLECT = ['India Post', 'Blue Dart', 'DTDC Courier', 'Speed Post']
const DISPATCH = ['DTDC Courier', 'Blue Dart', 'India Post']
const TO = ['Hitachi', 'BOI', 'BOB'] as const
let cheques = 0
const chq = await LegalCheque.find({ deleted: false }, { chequeId: 1, courierName: 1, dispatchCourier: 1, dispatchedTo: 1 }).sort('chequeId').lean()
for (const [i, c] of chq.entries()) {
  const set: Record<string, string> = {}
  if (!c.courierName) set.courierName = COLLECT[i % COLLECT.length]!
  if (!c.dispatchCourier) set.dispatchCourier = DISPATCH[i % DISPATCH.length]!
  if (!c.dispatchedTo) set.dispatchedTo = TO[i % TO.length]!
  if (!Object.keys(set).length) continue
  await LegalCheque.updateOne({ chequeId: c.chequeId }, { $set: set })
  cheques++
}

// 3. MF / SMF agreement and a notice, once each
const added: string[] = []
const sites = await Site.find({ frId: { $exists: true, $ne: '' } }, { siteId: 1, atmId: 1, frId: 1, siteType: 1 }).sort('siteId').limit(3).lean()
const PLAN = [
  { category: 'MF Agreement', docTitle: 'MF Agreement', issuingAuthority: 'Dexter India Pvt. Ltd.', remark: 'Master franchise agreement (demo).' },
  { category: 'SMF Agreement', docTitle: 'SMF Agreement', issuingAuthority: 'Dexter India Pvt. Ltd.', remark: 'Sub-master franchise agreement (demo).' },
  { category: 'Legal Notice', docTitle: 'Notice – pending compliance documents', issuingAuthority: 'Dexter India Legal', remark: 'Please submit the pending documents within 15 days (demo).' },
] as const
for (const [i, p] of PLAN.entries()) {
  if (await LegalOtherDoc.exists({ category: p.category, deleted: false })) continue
  const s = sites[i % Math.max(1, sites.length)]
  if (!s) break
  const fr = frs.get(s.frId)
  const otherId = await bizId('LEGOTH', 'ODC', 5) // same counter as the app
  await LegalOtherDoc.create({
    otherId, siteId: s.siteId, atmId: s.atmId ?? '', frId: s.frId, franchiseeName: fr?.name ?? '', mobileNumber: fr?.contactMobile ?? '', model: s.siteType ?? '', email: emailOf(s.frId),
    category: p.category, docTitle: p.docTitle, docRefNumber: `DX/${p.category.split(' ')[0]}/2026/${otherId.slice(-3)}`, issuingAuthority: p.issuingAuthority,
    issueDate: '2026-12-10', expiryDate: p.category === 'Legal Notice' ? '' : '2029-12-09', status: 'Pending Review', documents: [], remark: p.remark, deleted: false, createdBy: 'SYSTEM',
  })
  added.push(`${p.category} (${s.siteId})`)
}

// 4. Legal demo registers on a database that has (almost) none
const D = 86_400_000
const day = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().slice(0, 10)
const at = (msAgo: number) => new Date(Date.now() - msAgo)
const demoSites = await Site.find({ frId: { $exists: true, $ne: '' }, atmId: { $exists: true, $ne: '' } }, { siteId: 1, atmId: 1, frId: 1, siteType: 1 }).sort('siteId').limit(12).lean()
const frName = (id: string) => frs.get(id)?.name ?? id
const counts: Record<string, number> = {}
{
  // sequence documents for demo sites that have none yet (sites that already have documents are left alone)
  const withDocs = new Set((await LegalDocument.find({ siteId: { $in: demoSites.map((x) => x.siteId) } }, { siteId: 1 }).lean()).map((x) => x.siteId))
  const docs: Record<string, unknown>[] = []
  for (const [i, s] of demoSites.entries()) {
    if (withDocs.has(s.siteId)) continue
    const approvedUpTo = i % 4 // 0–3 documents approved, then the next one waits
    for (const [k, kind] of DOC_SEQUENCE.entries()) {
      const status = k < approvedUpTo ? 'Approved' : i % 2 ? 'Under Review' : 'Action Required'
      const m = DOC_META[kind]
      const created = at((60 - k * 7 + (i % 5)) * D)
      const uploaded = new Date(created.getTime() + 2 * D)
      const reviewed = new Date(created.getTime() + 3 * D)
      const docId = `LEG-${kind}-${s.siteId}`
      const uploads = status === 'Action Required' ? [] : [{ uploadId: `${docId}-S1`, version: 'v1.0', file: `${m.stem}_${s.siteId}_signed.pdf`, sizeKb: 420 + k * 60, uploadedAt: uploaded, by: 'Arjun Sethi', byUserId: 'USR-007', source: 'Workspace', ...(status === 'Approved' ? { decision: 'Approved', reviewer: 'Kavita Rao', reviewerUserId: 'USR-005', reviewedAt: reviewed } : {}) }]
      docs.push({
        docId, siteId: s.siteId, atmId: s.atmId, frId: s.frId, kind, status, version: 'v1.0', dueDate: day((50 - k * 7) * D - 10 * D), instructions: `Sign and upload the ${m.title}.`,
        versions: [{ version: 'v1.0', file: `${m.stem}_${s.siteId}_v1.pdf`, pages: m.pages, createdAt: created, createdBy: 'Kavita Rao', sharedAt: created }], uploads, couriers: [],
        locked: status === 'Approved', approvedAt: status === 'Approved' ? reviewed : undefined, approvedBy: status === 'Approved' ? 'USR-005' : undefined, createdBy: 'USR-005', createdAt: created, updatedAt: status === 'Approved' ? reviewed : status === 'Under Review' ? uploaded : created,
      })
      if (status !== 'Approved') break // the sequence stops at the first document that is not approved
    }
  }
  if (docs.length) await LegalDocument.insertMany(docs)
  if (docs.length) counts.documents = docs.length
}
if (demoSites.length && (await LegalCheque.countDocuments({ deleted: false })) === 0) {
  const TYPES = ['FR', 'SMF', 'MF', 'Employee', 'Vendor'] as const
  const ACK = ['Acknowledged', 'Received', 'Pending', 'Acknowledged'] as const
  for (const [i, s] of demoSites.slice(0, 8).entries()) {
    const fr = frs.get(s.frId)
    await LegalCheque.create({
      chequeId: await bizId('LEGCHQ', 'CHQ', 5), siteId: s.siteId, atmId: s.atmId, frId: s.frId, franchiseeName: frName(s.frId), mobileNumber: (fr?.contactMobile ?? '').replace(/\D/g, '').slice(-10) || `98${String(10000000 + i * 7919).padStart(8, '0')}`, model: s.siteType ?? '', type: TYPES[i % 5],
      frBankName: ['HDFC Bank', 'ICICI Bank', 'State Bank of India', 'Axis Bank'][i % 4], frPod: `EU${858585 + i * 7}IN`, frPodDate: day((30 - i) * D), courierName: COLLECT[i % COLLECT.length], receivedBy: 'Harsh Pratap',
      podToBank: i % 3 ? `ZU${12000 + i * 37}` : '', bankPodDate: i % 3 ? day((25 - i) * D) : '', dispatchCourier: i % 3 ? DISPATCH[i % DISPATCH.length] : '', dispatchedBy: 'Mukesh Singh', dispatchedTo: TO[i % 3],
      hitachiChequeNumber: String(310200 + i * 5), dexterChequeNumber: String(520400 + i * 5), acknowledgement: ACK[i % 4], documentType: i % 2 ? 'Email Acknowledgment' : 'Cheque Scan PDF', documents: [], handoverStaff: 'Neha Sharma', remark: i % 4 === 2 ? 'Awaiting acknowledgement' : 'Verified',
      chequeEntries: [1, 2, 3, 4, 5].map((sn) => ({ sn, bankName: ['HDFC Bank', 'ICICI Bank', 'State Bank of India', 'Axis Bank'][i % 4]!, accountNumber: String(50200012340000 + i * 97 + sn), chequeNumber: String(100100 + i * 10 + sn), allottedTo: (['Hitachi', 'Dexter', 'Bank', 'Both', 'Hitachi'] as const)[sn - 1]! })),
      deleted: false, createdBy: 'USR-005', createdAt: at((30 - i) * D), updatedAt: at((20 - i) * D),
    })
    counts.cheques = (counts.cheques ?? 0) + 1
  }
}
if (demoSites.length && (await LegalPvc.countDocuments({ deleted: false })) < 3) {
  const have = new Set((await LegalPvc.find({ deleted: false }, { siteId: 1 }).lean()).map((x) => x.siteId))
  const ST = ['Active', 'Active', 'Signature Pending', 'Pending', 'Not Generated'] as const
  const PT = ['FR', 'MF', 'SMF', 'Employee', 'Vendor']
  for (const [i, s] of demoSites.slice(0, 8).entries()) {
    if (have.has(s.siteId)) continue
    const st = ST[i % 5]
    await LegalPvc.create({
      pvcId: await bizId('LEGPVC', 'PVC', 5), siteId: s.siteId, siteLoi: '', atmId: s.atmId, frId: s.frId, franchiseName: frName(s.frId), mobileNumber: (frs.get(s.frId)?.contactMobile ?? '').replace(/\D/g, '').slice(-10), model: s.siteType ?? '', type: PT[i % 5], email: emailOf(s.frId),
      pvcDate: st === 'Not Generated' ? '' : day((300 - i * 25) * D), expiryDate: st === 'Not Generated' ? '' : day((300 - i * 25 - 730) * D), status: st, remark: st === 'Active' ? 'Verified' : '', deleted: false, createdBy: 'USR-005',
    })
    counts.pvc = (counts.pvc ?? 0) + 1
  }
}
if (demoSites.length && (await LegalOtherDoc.countDocuments({ deleted: false, category: { $in: ['NOC Clearance', 'Indemnity Bond', 'Rent Agreement', 'Property Deed', 'Other'] } })) === 0) {
  const CATS = ['NOC Clearance', 'Indemnity Bond', 'Rent Agreement', 'Property Deed', 'Other'] as const
  const ST = ['Verified', 'Pending Review', 'Action Required', 'Verified', 'Pending Review'] as const
  for (const [i, s] of demoSites.slice(3, 8).entries()) {
    const fr = frs.get(s.frId)
    const id = await bizId('LEGOTH', 'ODC', 5)
    await LegalOtherDoc.create({
      otherId: id, siteId: s.siteId, atmId: s.atmId, frId: s.frId, franchiseeName: frName(s.frId), mobileNumber: fr?.contactMobile ?? '', model: s.siteType ?? '', email: emailOf(s.frId), category: CATS[i], docTitle: `${CATS[i]} — ${s.siteId}`,
      docRefNumber: `REF/2026/${id.slice(-3)}`, issuingAuthority: i % 2 ? 'Sub-Registrar Office' : 'Municipal Corporation', issueDate: day((200 + i * 15) * D), expiryDate: i % 2 ? '' : day(-((300 + i * 30) * D)), status: ST[i],
      verifiedBy: ST[i] === 'Verified' ? 'Kavita Rao' : undefined, verificationDate: ST[i] === 'Verified' ? day((10 + i) * D) : undefined, documents: [], remark: '', deleted: false, createdBy: 'USR-007',
    })
    counts.otherDocs = (counts.otherDocs ?? 0) + 1
  }
}
// 5. client 14.12.2026 (3:39–3:56 pm): MF / SMF agreements as agreement documents, notice fields, person PVCs
for (const [kind, sites5] of [['MFA', demoSites.slice(0, 2)], ['SMFA', demoSites.slice(2, 4)]] as const) {
  if (await LegalDocument.exists({ kind })) continue
  const m = DOC_META[kind]
  for (const [i, s] of sites5.entries()) {
    const docId = `LEG-${kind}-${s.siteId}`
    const created = at((12 + i * 3) * D)
    const uploaded = new Date(created.getTime() + D)
    const approved = i === 0
    await LegalDocument.create({
      docId, siteId: s.siteId, atmId: s.atmId, frId: s.frId, kind, status: approved ? 'Approved' : 'Under Review', version: 'v1.0', dueDate: day(3 * D), instructions: `${m.title} uploaded from workspace.`,
      versions: [{ version: 'v1.0', file: `${m.stem}_${s.siteId}_v1.pdf`, pages: m.pages, createdAt: created, createdBy: 'Kavita Rao', sharedAt: created }],
      uploads: [{ uploadId: `${docId}-S1`, version: 'v1.0', file: `${m.stem}_${s.siteId}_signed.pdf`, sizeKb: 1650, uploadedAt: uploaded, by: 'Arjun Sethi', byUserId: 'USR-007', source: 'Workspace', ...(approved ? { decision: 'Approved', reviewer: 'Kavita Rao', reviewerUserId: 'USR-005', reviewedAt: new Date(uploaded.getTime() + D) } : {}) }],
      couriers: [], locked: approved, approvedAt: approved ? new Date(uploaded.getTime() + D) : undefined, approvedBy: approved ? 'USR-005' : undefined, createdBy: 'USR-005', createdAt: created, updatedAt: uploaded,
    })
    counts[kind] = (counts[kind] ?? 0) + 1
  }
}
{
  const plusDays = (iso: string, n: number) => (iso ? new Date(new Date(`${iso}T00:00:00Z`).getTime() + n * D).toISOString().slice(0, 10) : '')
  const notices = await LegalOtherDoc.find({ category: 'Legal Notice', deleted: false }).sort('otherId')
  for (const [i, n] of notices.entries()) {
    if (n.noticeType) continue
    n.noticeType = ['Legal Notice', 'Demand Notice', 'Show Cause Notice'][i % 3]
    n.receivedDate = plusDays(n.issueDate ?? '', 2)
    n.replyDueDate = plusDays(n.issueDate ?? '', 15)
    await n.save()
    counts.noticeFields = (counts.noticeFields ?? 0) + 1
  }
  // Notice tab (client 14.12.2026, 4:07 pm): at least 6 notices of different types and states
  const NOTICES = [
    { docTitle: 'Show cause – cash shortage at ATM', auth: 'Dexter India Legal', type: 'Show Cause Notice', issued: 6, recv: 4, reply: -9, status: 'Pending Review' },
    { docTitle: 'Demand – outstanding ALF recovery', auth: 'Dexter India Accounts', type: 'Demand Notice', issued: 20, recv: 18, reply: 5, status: 'Action Required' },
    { docTitle: 'Termination – repeated SLA breach', auth: 'Dexter India Operations', type: 'Termination Notice', issued: 25, recv: 23, reply: 10, status: 'Pending Review' },
    { docTitle: 'Legal notice – rent dispute with landlord', auth: 'Advocate Deepak Upadhyay', type: 'Legal Notice', issued: 40, recv: 37, reply: 26, status: 'Verified' },
    { docTitle: 'Demand – unpaid electricity dues', auth: 'Bank Compliance Cell', type: 'Demand Notice', issued: 45, recv: 43, reply: 30, status: 'Verified' },
  ] as const
  for (const [i, nt] of NOTICES.slice(0, Math.max(0, 6 - notices.length)).entries()) {
    const s = demoSites[(4 + i) % Math.max(1, demoSites.length)]
    if (!s) break
    const fr = frs.get(s.frId)
    const otherId = await bizId('LEGOTH', 'ODC', 5)
    await LegalOtherDoc.create({
      otherId, siteId: s.siteId, atmId: s.atmId, frId: s.frId, franchiseeName: frName(s.frId), mobileNumber: fr?.contactMobile ?? '', model: s.siteType ?? '', email: emailOf(s.frId), category: 'Legal Notice',
      docTitle: nt.docTitle, docRefNumber: `DX/NOT/2026/${otherId.slice(-3)}`, issuingAuthority: nt.auth, noticeType: nt.type, issueDate: day(nt.issued * D), receivedDate: day(nt.recv * D), replyDueDate: day(nt.reply * D), expiryDate: '',
      status: nt.status, verifiedBy: nt.status === 'Verified' ? 'Kavita Rao' : undefined, verificationDate: nt.status === 'Verified' ? day((nt.reply + 2) * D) : undefined,
      documents: [], remark: 'Demo notice.', deleted: false, createdBy: 'USR-007',
    })
    counts.notices = (counts.notices ?? 0) + 1
  }
}
if (!(await LegalPvc.exists({ deleted: false, personId: { $exists: true, $ne: '' }, siteId: '' }))) {
  const DEMO: Record<string, { name: string; mobile: string }> = {
    MF: { name: 'Rakesh Agarwal', mobile: '9811200341' },
    SMF: { name: 'Sunita Verma', mobile: '9826411907' },
    Employee: { name: 'Vikas Yadav', mobile: '9799012233' },
    Vendor: { name: 'Shree Ganesh Security Services', mobile: '9414055120' },
  }
  for (const [i, type] of (['MF', 'SMF', 'Employee', 'Vendor'] as const).entries()) {
    let p = await PvcPerson.findOne({ personType: type, status: 'Active' }).sort('personId').lean()
    if (!p) {
      const personId = await bizId('PVCPER', 'PER', 4)
      const d = DEMO[type]!
      await PvcPerson.create({ personId, personType: type, name: d.name, mobile: d.mobile, email: `${d.name.split(' ')[0]!.toLowerCase()}@example.com`, status: 'Active', pvcMandatory: true, complianceStatus: 'NON_COMPLIANT', reuploadAllowed: false, joinedAt: day(400 * D), createdBy: 'USR-005' })
      p = await PvcPerson.findOne({ personId }).lean()
      counts.pvcPersons = (counts.pvcPersons ?? 0) + 1
    }
    if (!p) continue
    const st = (['Active', 'Active', 'Pending', 'Signature Pending'] as const)[i]
    await LegalPvc.create({
      pvcId: await bizId('LEGPVC', 'PVC', 5), siteId: '', siteLoi: '', atmId: '', frId: p.frId ?? '', franchiseName: p.name, mobileNumber: p.mobile ?? '', model: '', type, email: p.email ?? '', personId: p.personId,
      pvcDate: st === 'Active' ? day((120 + i * 40) * D) : '', expiryDate: st === 'Active' ? day((120 + i * 40 - 730) * D) : '', status: st, remark: st === 'Active' ? 'Verified' : '', deleted: false, createdBy: 'USR-005',
    })
    counts.personPvc = (counts.personPvc ?? 0) + 1
  }
}
console.log(`legal registers added: ${JSON.stringify(counts)}`)

console.log(`other-doc emails filled ${emails} · cheques filled ${cheques} · added ${added.length ? added.join(', ') : 'none'}`)
await disconnectDb()
