// Plain demo fields that every seeded record should carry (franchise contacts, employee mobiles, PVC / beneficiary
// documents with real stored files, consistency fields of seeded end states). Runs at the end of seedAll.
//
// Deterministic and idempotent: every value is derived from the record's own id and only written where the field is
// still missing / empty, so `npm run seed -- --keep` also back-fills an existing database without touching anything a
// user (or scripts/seed-demo-flows.ts) already set.
import { createHash } from 'node:crypto'
import { Employee } from '../modules/employees/model.js'
import { Franchise } from '../modules/franchises/model.js'
import { StoredFile } from '../modules/files/model.js'
import { LegalOtherDoc, LegalPvc } from '../modules/legal/model.js'
import { BeneficiaryAccount } from '../modules/payout/accounts/model.js'
import { SecurityAlert } from '../modules/security/model.js'
import { Exit } from '../modules/transfers/model.js'
import { Notification } from '../modules/workflow/model.js'
import { SiteInstallation } from '../modules/projects/model.js'
import { providers } from '../providers/index.js'

const MISSING = { $in: [null, ''] }
const hashNum = (s: string, digits: number) => {
  const h = createHash('sha256').update(s).digest()
  let n = 0n
  for (const b of h.subarray(0, 8)) n = (n << 8n) | BigInt(b)
  return (n % 10n ** BigInt(digits)).toString().padStart(digits, '0')
}
/** Deterministic Indian mobile number (starts 6-9) for a key. */
export const demoMobile = (key: string) => `${'6789'[Number(hashNum(`${key}#p`, 1)) % 4]}${hashNum(key, 9)}`

/** Sign-in mobiles of the persona employees (so the employee record matches the login). */
const PERSONA_MOBILES: Record<string, string> = {
  'EMP-001': '9876543210', 'EMP-002': '9822012345', 'EMP-003': '9719020867', 'EMP-004': '9866677788', 'EMP-007': '9811122233',
  'EMP-009': '9844455566', 'EMP-010': '9855566677', 'EMP-011': '9833344455', 'EMP-013': '9877788899', 'EMP-014': '9888899900',
}
/** The demo franchisee persona's own contact (USR-009 Ranjeet Pal). */
const PERSONA_FRANCHISE: Record<string, { contactEmail: string; contactMobile: string }> = { 'FR-UP-00305': { contactEmail: 'ranjeetpal@gmail.com', contactMobile: '8126817131' } }

const pdf = (title: string, lines: string[]) =>
  Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% Dexter India ERP demo document\n% ${title}\n${lines.map((l) => `% ${l}`).join('\n')}\n%%EOF\n`)

/** Store a demo PDF under a fixed file id (storage put + files row), skipping both when the row already exists. */
async function demoFile(fileId: string, name: string, content: Buffer, meta: { purpose: string; entity: string; ref: string; frId?: string; at: Date }) {
  if (await StoredFile.exists({ fileId })) return
  const storageKey = `seed/${fileId}.pdf`
  await providers.storage.put(storageKey, content, 'application/pdf')
  await StoredFile.create({
    fileId, originalName: name, mimeType: 'application/pdf', size: content.length, sha256: createHash('sha256').update(content).digest('hex'), storageKey, provider: providers.storage.name,
    purpose: meta.purpose, entity: meta.entity, ref: meta.ref, frId: meta.frId, uploadedBy: 'SYSTEM', uploadedByName: 'System (demo seed)', createdAt: meta.at,
  })
}

export async function seedDemoFields(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {}

  // ── franchise contacts ──
  const frs = await Franchise.find({ $or: [{ contactEmail: { $exists: false } }, { contactEmail: MISSING }, { contactMobile: { $exists: false } }, { contactMobile: MISSING }] }, { frId: 1, contactEmail: 1, contactMobile: 1 }).lean()
  if (frs.length) {
    const ops = frs.map((f) => {
      const p = PERSONA_FRANCHISE[f.frId]
      const set: Record<string, string> = {}
      if (!f.contactEmail) set.contactEmail = p?.contactEmail ?? `${f.frId.toLowerCase()}@partner.example`
      if (!f.contactMobile) set.contactMobile = p?.contactMobile ?? demoMobile(f.frId)
      return { updateOne: { filter: { frId: f.frId }, update: { $set: set } } }
    })
    await Franchise.bulkWrite(ops, { ordered: false, timestamps: false } as any)
    counts.franchiseContacts = ops.length
  }

  // ── employee mobiles ──
  const emps = await Employee.find({ $or: [{ mobile: { $exists: false } }, { mobile: MISSING }] }, { employeeId: 1 }).lean()
  for (const e of emps) await Employee.updateOne({ employeeId: e.employeeId }, { $set: { mobile: PERSONA_MOBILES[e.employeeId] ?? demoMobile(e.employeeId) } }, { timestamps: false })
  if (emps.length) counts.employeeMobiles = emps.length

  const contact = new Map((await Franchise.find({}, { frId: 1, contactMobile: 1 }).lean()).map((f) => [f.frId, f.contactMobile]))

  // ── PVC register: certificate file on every generated PVC, remark everywhere ──
  const pvcs = await LegalPvc.find({ deleted: { $ne: true } }).lean()
  let pvcFiles = 0
  for (const p of pvcs) {
    const set: Record<string, unknown> = {}
    const generated = p.status === 'Active' || p.status === 'Signature Pending'
    if (generated && !p.fileId) {
      const fileId = `FIL-SEED-${p.pvcId}`
      const fileName = `PVC_${p.siteId}_${p.pvcDate || 'pending'}.pdf`
      await demoFile(fileId, fileName, pdf(`Police Verification Certificate ${p.pvcId}`, [`Site ${p.siteId} / ATM ${p.atmId}`, `Franchise ${p.frId} ${p.franchiseName}`, `Issued ${p.pvcDate} valid till ${p.expiryDate}`]), { purpose: 'legal', entity: 'LegalPvc', ref: p.pvcId, frId: p.frId, at: p.createdAt })
      Object.assign(set, { fileId, fileName, fileSizeKb: 212 + (Number(hashNum(p.pvcId, 3)) % 300) })
      pvcFiles++
    }
    if (!p.remark) set.remark = { Active: 'Certificate verified with the issuing police station', 'Signature Pending': 'Certificate received — franchisee signature pending', 'Not Generated': 'Application not yet filed by the franchisee', Pending: 'Applied at the local police station; awaiting issue' , Expired: 'Certificate expired — renewal required'}[p.status] ?? 'Recorded'
    if (Object.keys(set).length) await LegalPvc.updateOne({ pvcId: p.pvcId }, { $set: set }, { timestamps: false })
  }
  if (pvcFiles) counts.pvcFiles = pvcFiles

  // ── other legal documents: contact mobile + remark ──
  const others = await LegalOtherDoc.find({ deleted: { $ne: true }, $or: [{ mobileNumber: MISSING }, { mobileNumber: { $exists: false } }, { remark: MISSING }, { remark: { $exists: false } }] }).lean()
  for (const o of others) {
    const set: Record<string, string> = {}
    if (!o.mobileNumber) set.mobileNumber = contact.get(o.frId) ?? demoMobile(o.frId)
    if (!o.remark) set.remark = { Verified: 'Original sighted and verified', 'Pending Review': 'Scanned copy received; review pending', 'Action Required': 'Attested copy requested from the franchisee' }[o.status as string] ?? 'Recorded'
    await LegalOtherDoc.updateOne({ otherId: o.otherId }, { $set: set }, { timestamps: false })
  }

  // ── payout beneficiaries: cancelled cheque / bank letter on every account ──
  const bens = await BeneficiaryAccount.find({ $or: [{ documentFileId: { $exists: false } }, { documentFileId: MISSING }], status: { $ne: 'Draft' } }).lean()
  for (const b of bens) {
    const fileId = `FIL-SEED-${b.accountId}`
    await demoFile(fileId, `cancelled-cheque-${b.accountId}.pdf`, pdf(`Cancelled cheque ${b.accountId}`, [`${b.beneficiaryType} ${b.beneficiaryId} ${b.name}`, `${b.bank} A/C ${b.accountNo} IFSC ${b.ifsc}`]), { purpose: 'payout-account', entity: 'PayoutBeneficiary', ref: b.accountId, frId: b.beneficiaryType === 'Franchisee' ? b.beneficiaryId : undefined, at: new Date('2026-04-01T05:30:00.000Z') })
    await BeneficiaryAccount.updateOne({ accountId: b.accountId }, { $set: { documentFileId: fileId } }, { timestamps: false })
  }
  if (bens.length) counts.beneficiaryDocuments = bens.length

  // ── consistency of seeded end states ──
  const read = await Notification.find({ read: true, readAt: { $exists: false } }, { notificationId: 1, at: 1 }).lean()
  for (const n of read) await Notification.updateOne({ notificationId: n.notificationId }, { $set: { readAt: new Date(new Date(n.at).getTime() + 2 * 3_600_000) } })
  const alerts = await SecurityAlert.find({ status: { $ne: 'Open' }, handledBy: { $exists: false } }, { alertId: 1, at: 1 }).lean()
  for (const a of alerts) await SecurityAlert.updateOne({ alertId: a.alertId }, { $set: { handledBy: 'Paras Dubey', handledAt: new Date(new Date(a.at).getTime() + 3_600_000) } }, { timestamps: false })
  const exits = await Exit.find({ status: { $in: ['Exited', 'Rejected'] }, decidedAt: { $exists: false } }).lean()
  for (const e of exits) {
    const last = (e.log ?? []).at(-1) as { at?: Date } | undefined
    await Exit.updateOne({ exitId: e.exitId }, { $set: { approvedBy: 'Paras Dubey', approvedByUserId: 'USR-001', decidedAt: last?.at ?? e.requestedOn } }, { timestamps: false })
  }
  const frSubmitted = await SiteInstallation.find({ status: 'Submitted by Franchise', franchiseSubmittedAt: { $exists: false } }, { installId: 1, updatedAt: 1 }).lean()
  for (const r of frSubmitted) await SiteInstallation.updateOne({ installId: r.installId }, { $set: { franchiseSubmittedAt: r.updatedAt } }, { timestamps: false })
  return counts
}
