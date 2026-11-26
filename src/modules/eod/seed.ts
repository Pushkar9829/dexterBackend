import { bumpCounter } from '../../db/counter.js'
import { CbrDaily, qtyPaise } from '../cbr/model.js'
import { SEED_ACTORS, frUser, seedDaily, sitesOfType } from '../cbr/seed.js'
import { ACK_TEXT, ACK_VERSION, franchiseNameOf, isoAdd } from '../cbr/shared.js'
import { AUDIT_REASONS, EOD_STAGES, EodHistory, EodRecord, ledgerOf, type EodRecordDoc, type EodStage, type EodType, type HistoryDoc } from './model.js'
import { categoryRequired, checkCounterSlip, eodFundingOf } from './service.js'

const TODAY = '2026-11-25'
const at = (date: string, hm: string) => new Date(`${date}T${hm}:00+05:30`)

/** Port of the frontend EOD seed (CRM sites on Full / Self Funding) + NCR / Perto marks. */
export async function seedEod() {
  if (await EodRecord.exists({})) return { eodRecords: 0, eodHistory: 0 }
  const sites = await sitesOfType({ machineType: 'CRM', siteType: { $in: ['FFM', 'SF'] } }, 40)
  if (!sites.length) return { eodRecords: 0, eodHistory: 0 }
  const plan: [EodType, EodStage, number][] = [
    ['Routine', 'Pending Verification', 49000], ['Routine', 'Exception Review', 32000], ['Routine', 'Docket Generated', 52000], ['Cash Audit', 'Pending Verification', 61000],
    ['Routine', 'OTC Generated', 45000], ['Cash Audit', 'Vault Opened', 78000], ['Routine', 'Cash Acknowledged', 40000], ['Cash Audit', 'Approved', 66000],
    ['Routine', 'Approved', 48500], ['Routine', 'Returned for Correction', 41000], ['Cash Audit', 'Docket Generated', 39000], ['Routine', 'Pending Verification', 57000],
  ]
  const records: Partial<EodRecordDoc>[] = []
  const history: Partial<HistoryDoc>[] = []
  let rt = 0
  let ca = 0
  let dkt = 1100
  let his = 0
  const { admin, ops } = SEED_ACTORS
  for (const [i, [type, stage, rupees]] of plan.entries()) {
    const s = sites[(i * 7) % sites.length]!
    const funding = eodFundingOf(s.siteType)!
    const date = isoAdd(TODAY, -(i % 9) - 1)
    const frName = await franchiseNameOf(s.frId)
    const fu = frUser(s.frId, frName)
    const eodId = type === 'Routine' ? `EOD-RT-${String(++rt).padStart(4, '0')}` : `EOD-CA-${String(++ca).padStart(4, '0')}`
    const amountPaise = rupees * 100
    const rule = checkCounterSlip(amountPaise)
    const ack = { text: ACK_TEXT.English, version: ACK_VERSION, lang: 'English' as const, at: at(date, '21:05'), by: fu.userId, byName: fu.name }
    const reached = (st: EodStage) => EOD_STAGES.indexOf(stage) >= EOD_STAGES.indexOf(st) && stage !== 'Returned for Correction' && stage !== 'Rejected'
    const reason = AUDIT_REASONS[i % AUDIT_REASONS.length]!
    const rec: Partial<EodRecordDoc> & Pick<EodRecordDoc, 'log' | 'events' | 'trail'> = {
      eodId, type, siteId: s.siteId, atmId: s.atmId, frId: s.frId, franchiseName: frName, siteType: s.siteType, funding, machineType: 'CRM', eodDate: date,
      category: categoryRequired(s) ? (type === 'Cash Audit' ? 'Cash Jam' : i % 3 === 0 ? 'Reconciliation' : 'Routine Clearance') : undefined,
      auditReason: type === 'Cash Audit' ? reason : undefined, auditReasonOther: type === 'Cash Audit' && reason.startsWith('Other') ? 'Bank raised a dispute on 3 deposit transactions' : undefined,
      channel: 'Mobile App', counterSlip: { fileId: `FIL-SEED-EOD${i}`, name: `counter-slip-${s.atmId}-${date}.jpg`, size: 284_000, slipNo: `CS-${s.atmId.slice(-5)}-${date.replace(/-/g, '').slice(2)}`, slipDate: date, amountPaise },
      declaredCashPaise: amountPaise, rule: { ...rule, checkedAt: at(date, '21:05') }, events: [], stage, status: 'Pending Verification', modifications: [], taskRefs: [],
      trail: { createdBy: fu.userId, createdByName: fu.name, createdAt: at(date, '21:05'), submittedBy: fu.userId, submittedByName: fu.name, submittedAt: at(date, '21:05'), acknowledgement: ack },
      log: [{ at: at(date, '21:05'), by: fu.name, text: `${type} EOD request submitted from the mobile app with counter slip` }],
    }
    if (stage === 'Exception Review') {
      rec.status = 'In Progress'
      rec.log.push({ at: at(date, '21:05'), by: 'System', text: 'Counter-slip rule failed → sent to Operations exception review' })
    }
    if (stage === 'Returned for Correction') {
      rec.status = 'Returned for Correction'
      Object.assign(rec.trail, { returnedBy: ops.userId, returnedByName: ops.name, returnReason: 'Counter slip image is blurred — slip number not readable. Please re-upload.' })
      rec.log.push({ at: at(date, '22:10'), by: ops.name, text: 'Returned for correction: counter slip not readable' })
    }
    if (reached('Docket Generated')) {
      const no = `DKT/${date.replace(/-/g, '')}/${++dkt}`
      rec.docket = { no, at: at(date, '22:00'), by: ops.userId, byName: ops.name }
      rec.otcLinkToken = `seed-link-${eodId.toLowerCase()}`
      rec.otcLinkIssuedAt = at(date, '22:00')
      Object.assign(rec.trail, { verifiedBy: ops.userId, verifiedByName: ops.name, verifiedAt: at(date, '22:00') })
      rec.status = 'Verified'
      rec.log.push({ at: at(date, '22:00'), by: ops.name, text: `Verified. Docket ${no} generated and emailed; OTC link issued` })
    }
    if (reached('OTC Generated')) {
      rec.otc = { code: `OTC-${400000 + i * 7331}`, generatedAt: at(date, '22:20'), generatedBy: `${frName.split(' ')[0]} Authorized User`, generatedByUserId: fu.userId, designation: 'Proprietor', mobile: '9800000021', purpose: 'Vault opening for EOD', linkToken: rec.otcLinkToken! }
      rec.status = 'In Progress'
      rec.log.push({ at: at(date, '22:20'), by: rec.otc.generatedBy, text: `OTC ${rec.otc.code} generated via link` })
    }
    if (reached('Vault Opened')) {
      const n = type === 'Cash Audit' ? 2 : 1
      const done = reached('Cash Acknowledged')
      for (let k = 0; k < n; k++) {
        const exp = (180000 + i * 5000) * 100
        const diff = k === 0 && type === 'Cash Audit' ? -500 * 100 : 0
        rec.events.push({
          eventId: `${eodId}-EV${k + 1}`, seq: k + 1, at: at(date, k === 0 ? '22:35' : '23:10'), boltOpenedAt: k === 0 ? '22:35' : '23:10', boltClosedAt: k === 0 ? '22:55' : '23:25',
          authorizedBy: 'Deepak Joshi', countedBy: `${frName.split(' ')[0]} staff`, expectedCashPaise: exp, actualCashPaise: exp + diff, differencePaise: diff, diffType: diff > 0 ? 'Overage' : diff < 0 ? 'Shortage' : 'Nil',
          fileIds: [`FIL-SEED-VAULT${i}${k}`], recordedBy: fu.userId, recordedByName: fu.name, recordedAt: at(date, k === 0 ? '22:56' : '23:26'),
          ...(done ? { verifiedBy: ops.userId, verifiedByName: ops.name, verifiedAt: at(date, '23:40') } : {}),
        })
      }
      rec.status = 'In Progress'
      rec.log.push({ at: at(date, '22:56'), by: fu.name, text: `${n} vault / bolt opening event(s) recorded` })
    }
    if (reached('Cash Acknowledged')) {
      const amt = 200000 * 100
      const mode = funding === 'Full Funding' ? 'Cash Replacement' : 'Cash Loading'
      const entryId = `HIS-${String(++his).padStart(6, '0')}`
      rec.cash = { mode, amountPaise: amt, ack: { ...ack, at: at(date, '23:45') }, at: at(date, '23:45'), by: fu.userId, byName: fu.name }
      history.push({ entryId, ledger: ledgerOf(funding), siteId: s.siteId, atmId: s.atmId, frId: s.frId, machineType: 'CRM', date, source: type === 'Routine' ? 'CRM Routine EOD' : 'CRM Cash Audit EOD', refId: eodId, docketNo: rec.docket?.no, otc: rec.otc?.code, amountPaise: amt, text: `${mode} ₹2,00,000 acknowledged`, at: at(date, '23:45'), by: fu.userId, byName: fu.name })
      rec.historyRef = { ledger: ledgerOf(funding), entryId, at: at(date, '23:45') }
      rec.status = 'Pending Approval'
      rec.log.push({ at: at(date, '23:45'), by: fu.name, text: `${mode} acknowledged → ${ledgerOf(funding)} updated` })
    }
    if (stage === 'Approved') {
      const ap = at(isoAdd(TODAY, -(i % 9)), '10:30')
      rec.status = 'Locked'
      Object.assign(rec.trail, { approvedBy: admin.userId, approvedByName: admin.name, approvedAt: ap })
      rec.events = rec.events.map((e) => ({ ...e, approvedBy: admin.name, approvedAt: ap }))
      rec.log.push({ at: ap, by: admin.name, text: 'Approved and locked' })
    }
    records.push(rec)
  }
  // NCR / Perto "EOD done" marks for the last few days
  const disp = await sitesOfType({ machineType: { $in: ['NCR', 'Perto'] }, siteType: { $in: ['FFM', 'SF'] } }, 10)
  for (const [i, s] of disp.entries()) {
    const frName = await franchiseNameOf(s.frId)
    for (let d = 1; d <= 3; d++) {
      if ((i + d) % 4 === 0) continue
      const date = isoAdd(TODAY, -d)
      const fu = frUser(s.frId, frName)
      history.push({ entryId: `HIS-${String(++his).padStart(6, '0')}`, ledger: ledgerOf(eodFundingOf(s.siteType)!), siteId: s.siteId, atmId: s.atmId, frId: s.frId, machineType: s.machineType, date, source: 'NCR / Perto EOD mark', refId: `${s.atmId}|${date}`, text: `EOD done on machine (${s.machineType}) — no docket required`, at: at(date, '21:40'), by: fu.userId, byName: fu.name })
    }
  }
  await EodRecord.insertMany(records)
  if (history.length) await EodHistory.insertMany(history)
  await bumpCounter('EOD-RT', rt)
  await bumpCounter('EOD-CA', ca)
  await bumpCounter('DKT', dkt)
  await bumpCounter('HIS', his)
  return { eodRecords: records.length, eodHistory: history.length }
}

/**
 * Monthly EOD demo month (2026-10, additive + idempotent): daily denomination CBR for every day of October for three CRM
 * full-funding sites, plus the matching CRM Routine EOD acknowledgements in the CBR History ledger. One day per site is
 * acknowledged with a different amount so the Monthly EOD screen has a mismatch day to review / correct.
 */
export async function seedMonthlyEodOct() {
  const month = '2026-10'
  const sites = await sitesOfType({ machineType: 'CRM', siteType: 'FFM' }, 3)
  const todo = []
  for (const s of sites) if (!(await CbrDaily.exists({ atmId: s.atmId, date: { $regex: `^${month}-` } }))) todo.push(s)
  if (!todo.length) return { monthlyEodDays: 0, monthlyEodAcks: 0 }
  const { docs } = await seedDaily(`${month}-31`, 31, { sites: todo, counters: false })
  const { ops } = SEED_ACTORS
  const acks: Partial<HistoryDoc>[] = []
  for (const [idx, site] of todo.entries()) {
    const days = docs.filter((d) => d.atmId === site.atmId && qtyPaise(d.groups.replenishment) > 0)
    for (const [k, d] of days.entries()) {
      const loaded = qtyPaise(d.groups.replenishment)
      const amountPaise = k === idx + 1 ? loaded - 50_000 : loaded // one deliberate ₹500 difference per site
      acks.push({ entryId: `HIS-OCT-${d.dailyId}`, ledger: 'CBR History', siteId: site.siteId, atmId: site.atmId, frId: site.frId, machineType: 'CRM', date: d.date, source: 'CRM Routine EOD', refId: `EOD-OCT-${d.dailyId}`, amountPaise, text: `Routine EOD acknowledged (seed) · ₹${(amountPaise / 100).toFixed(2)} loaded`, at: at(d.date, '21:30'), by: ops.userId, byName: ops.name })
    }
  }
  if (acks.length) await EodHistory.insertMany(acks, { ordered: false }).catch(() => undefined)
  return { monthlyEodDays: docs.length, monthlyEodAcks: acks.length }
}
