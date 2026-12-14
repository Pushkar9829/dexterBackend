// Legal demo data for the client 13-14.12.2026 changes, on a database that already has data. Additive only, never wipes:
//   1. other documents: Email filled from the franchise contact where empty
//   2. cheque records: collection / dispatch postal service names and "Dispatched to" (Hitachi / BOI / BOB) where empty
//   3. one MF Agreement, one SMF Agreement and one Notice (other-documents register) for demo sites, when none exist yet
//
//   npx tsx --env-file-if-exists=.env scripts/seed-legal-1412.ts      (server: node --env-file=.env dist/scripts/seed-legal-1412.js)
import mongoose from 'mongoose'
import { env, isProd } from '../src/config/env.js'
import { connectDb, disconnectDb } from '../src/db/connection.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { LegalCheque, LegalOtherDoc } from '../src/modules/legal/model.js'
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

console.log(`other-doc emails filled ${emails} · cheques filled ${cheques} · added ${added.length ? added.join(', ') : 'none'}`)
await disconnectDb()
