import { bumpCounter } from '../../db/counter.js'
import { CashLoadingRecord } from '../cashloading/model.js'
import { SEED_ACTORS, at, frUser, rng, sitesOfType } from '../cbr/seed.js'
import { isoAdd, snapshotOf } from '../cbr/shared.js'
import { ALF_PURPOSES, AlfRecord, type AlfDoc, type AlfStatus } from './model.js'

/** Port of the frontend ALF seed (Self Funding sites). */
export async function seedAlf() {
  if (await AlfRecord.exists({})) return { alfRecords: 0 }
  const r = rng(4711)
  const sites = await sitesOfType({ siteType: 'SF' }, 8)
  if (!sites.length) return { alfRecords: 0 }
  const plan: AlfStatus[] = ['Approved', 'Approved', 'Recovered', 'Closed', 'Verified', 'Submitted', 'Draft', 'Approved', 'Rejected', 'Submitted']
  const docs: Partial<AlfDoc>[] = []
  const { crm, admin } = SEED_ACTORS
  for (const [i, status] of plan.entries()) {
    const site = sites[i % sites.length]!
    const snap = await snapshotOf(site)
    const fu = frUser(snap.frId, snap.franchiseName)
    const req = isoAdd('2026-11-20', -i * 3)
    const requested = Math.round(1 + r() * 4) * 100_000 * 100
    const rec: Partial<AlfDoc> & Pick<AlfDoc, 'statusLog' | 'trail' | 'recoveries' | 'clRefs'> = {
      ...snap, alfId: `ALF-2026-${String(101 + i).padStart(4, '0')}`, requestDate: req, requestedAmountPaise: requested, purpose: ALF_PURPOSES[i % ALF_PURPOSES.length]!, remarks: '',
      clRefs: [], recoveries: [], status, channel: 'Franchise App', taskRefs: [],
      trail: { createdBy: fu.userId, createdByName: fu.name, createdAt: at(req, 9) },
      statusLog: [{ at: at(req, 9), by: fu.name, status: 'Draft' }],
    }
    if (status !== 'Draft') {
      Object.assign(rec.trail, { submittedBy: fu.userId, submittedByName: fu.name, submittedAt: at(req, 10) })
      rec.statusLog.push({ at: at(req, 10), by: fu.name, status: 'Submitted' })
    }
    if (['Verified', 'Approved', 'Recovered', 'Closed', 'Rejected'].includes(status)) {
      Object.assign(rec.trail, { verifiedBy: crm.userId, verifiedByName: crm.name, verifiedAt: at(req, 12) })
      rec.emailSubmittedAt = at(req, 12)
      rec.emailRef = `EML-SEED-ALF-${String(i + 1).padStart(2, '0')}` // verification email (ALF_VERIFY) sent before approval
      rec.statusLog.push({ at: at(req, 12), by: crm.name, status: 'Verified', note: 'Submitted for email' })
    }
    if (['Approved', 'Recovered', 'Closed'].includes(status)) {
      rec.approvedAmountPaise = requested - (i % 2 ? 50_000 * 100 : 0)
      rec.disbursementDate = isoAdd(req, 1)
      rec.disbursementRef = `UTR${880000 + i * 137}`
      rec.expectedRecoveryDate = isoAdd(req, 7 + (i % 3) * 7)
      Object.assign(rec.trail, { approvedBy: admin.userId, approvedByName: admin.name, approvedAt: at(isoAdd(req, 1), 11) })
      rec.statusLog.push({ at: at(isoAdd(req, 1), 11), by: admin.name, status: 'Approved', note: `Disbursed ₹${(rec.approvedAmountPaise / 100).toLocaleString('en-IN')}` })
      const cl = await CashLoadingRecord.findOne({ atmId: snap.atmId, locked: true }).lean()
      if (cl) rec.clRefs = [cl.recordId]
    }
    if (status === 'Approved' && i === 1)
      rec.recoveries.push({ recoveryId: `REC-SEED-${i}-1`, date: isoAdd(req, 5), amountPaise: Math.round((rec.approvedAmountPaise ?? 0) / 2), mode: 'Adjustment', clRef: rec.clRefs[0], remarks: 'Adjusted against next loading', by: crm.userId, byName: crm.name, at: at(isoAdd(req, 5), 15) })
    if (status === 'Recovered' || status === 'Closed') {
      rec.recoveries.push({ recoveryId: `REC-SEED-${i}-1`, date: isoAdd(req, 6), amountPaise: rec.approvedAmountPaise ?? 0, mode: 'Recovery', clRef: rec.clRefs[0], remarks: 'Recovered from settlement credit', by: crm.userId, byName: crm.name, at: at(isoAdd(req, 6), 15) })
      rec.actualRecoveryDate = isoAdd(req, 6)
      rec.statusLog.push({ at: at(isoAdd(req, 6), 15), by: crm.name, status: 'Recovered' })
    }
    if (status === 'Closed') {
      rec.closedBy = admin.userId
      rec.closedAt = at(isoAdd(req, 7), 10)
      rec.statusLog.push({ at: rec.closedAt, by: admin.name, status: 'Closed' })
    }
    if (status === 'Rejected') {
      rec.rejectReason = 'Existing ALF still outstanding for this site.'
      Object.assign(rec.trail, { returnedBy: admin.userId, returnReason: rec.rejectReason })
      rec.statusLog.push({ at: at(isoAdd(req, 1), 11), by: admin.name, status: 'Rejected', note: rec.rejectReason })
    }
    docs.push(rec)
  }
  await AlfRecord.insertMany(docs)
  await bumpCounter('ALF-2026', 100 + plan.length)
  return { alfRecords: docs.length }
}
