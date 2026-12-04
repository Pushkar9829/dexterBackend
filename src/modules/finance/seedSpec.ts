// Additive, idempotent demo data for the Finance spec features (two-stage approval, required SD, PAN groups, CLF
// funding type / limits). Safe on an existing database: only fills fields that are missing.
import { Franchise } from '../franchises/model.js'
import { Site } from '../sites/model.js'
import { fundingOf } from '../cbr/shared.js'
import { financeModel } from './engine.js'
import { FranchiseGroup, rebuildGroups } from './groups.js'

const AT = new Date('2026-11-28T10:00:00Z')

export async function seedFinanceSpec(): Promise<Record<string, number>> {
  const sd = financeModel<any>('security-deposits')
  const clf = financeModel<any>('clf')
  let n = 0
  // required SD per site: ₹1,00,000 (so a ₹50,000 deposit leaves a pending balance)
  n += (await sd.updateMany({ 'data.requiredSd': { $exists: false } }, { $set: { 'data.requiredSd': 10_000_000 } })).modifiedCount
  // CLF: site funding type from the Site Master
  for (const r of await clf.find({ 'data.siteFundingType': { $exists: false } }, { recordId: 1, siteId: 1 }).lean()) {
    const s = await Site.findOne({ siteId: r.siteId }, { siteType: 1 }).lean()
    await clf.updateOne({ recordId: r.recordId }, { $set: { 'data.siteFundingType': fundingOf(s?.siteType) } })
    n++
  }
  // one record per two-stage register already verified by Finance (pending at Admin)
  for (const m of [sd, clf, financeModel<any>('gst-invoices')]) {
    if (await m.exists({ status: 'Verified' })) continue
    const one = await m.findOne({ status: 'Submitted' }).sort({ recordId: 1 }).lean()
    if (!one) continue
    await m.updateOne(
      { recordId: one.recordId },
      { $set: { status: 'Verified', verifiedBy: 'USR-004', verifiedByName: 'Priya Nair', verifiedAt: AT }, $push: { trail: { at: AT, by: 'USR-004', byName: 'Priya Nair', action: 'Verified by Finance (seed)' } } },
    )
    n++
  }
  // PAN groups: give two demo franchises the same PAN, then propose groups from PANs
  if (!(await FranchiseGroup.exists({}))) {
    const frs = await Franchise.find({}, { frId: 1, pan: 1 }).sort({ frId: 1 }).limit(4).lean()
    if (frs.length >= 2 && !frs[0]!.pan) {
      await Franchise.updateMany({ frId: { $in: [frs[0]!.frId, frs[1]!.frId] } }, { $set: { pan: 'ABCPD1234K' } })
      if (frs[2]) await Franchise.updateOne({ frId: frs[2].frId, pan: { $in: [null, ''] } }, { $set: { pan: 'ABCPE5678L' } })
    }
    const r = await rebuildGroups()
    n += r.created
  }
  return { financeSpec: n }
}
