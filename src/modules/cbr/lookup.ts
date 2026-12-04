// Contract (owned by the Operations A build): find the CBR / Cash Loading / EOD source record for a dispute (§11.3).
import { CashLoadingRecord } from '../cashloading/model.js'
import { EodRecord } from '../eod/model.js'
import { CbrRecord } from './model.js'

export type CashSource = { kind: 'CBR' | 'Cash Loading' | 'EOD'; refId: string; atmId: string; date: string; funding: 'Full Funding' | 'Self Funding'; status: string }

const RANK: Record<string, number> = { Approved: 0, 'Pending Approval': 1, 'Pending Verification': 2, 'Returned for Correction': 3 }

/**
 * Source record for an ATM on a business date: the funding model's own master first (CBR for Full Funding,
 * Cash Loading for Self Funding — approved preferred, never Draft / Rejected), else the CRM EOD of that date.
 */
export async function findCashSource(atmId: string, date: string): Promise<CashSource | null> {
  const atm = atmId.trim().toUpperCase()
  const live = { atmId: atm, date, status: { $in: Object.keys(RANK) } }
  const [cbr, cl] = await Promise.all([CbrRecord.find(live).lean(), CashLoadingRecord.find(live).lean()])
  const best = [...cbr, ...cl].sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9) || b.version - a.version)[0]
  if (best) return { kind: best.kind, refId: best.recordId, atmId: best.atmId, date: best.date, funding: best.kind === 'CBR' ? 'Full Funding' : 'Self Funding', status: best.status }
  const eods = await EodRecord.find({ atmId: atm, eodDate: date, stage: { $ne: 'Rejected' } }).lean()
  const eod = eods.sort((a, b) => (a.stage === 'Approved' ? -1 : 0) - (b.stage === 'Approved' ? -1 : 0))[0]
  if (eod) return { kind: 'EOD', refId: eod.eodId, atmId: eod.atmId, date: eod.eodDate, funding: eod.funding, status: eod.status }
  return null
}

/** EOD record of an ATM on a business date (approved preferred, never Rejected). */
export async function findEodSource(atmId: string, date: string): Promise<CashSource | null> {
  const eods = await EodRecord.find({ atmId: atmId.trim().toUpperCase(), eodDate: date, stage: { $ne: 'Rejected' } }).lean()
  const eod = eods.sort((a, b) => (a.stage === 'Approved' ? -1 : 0) - (b.stage === 'Approved' ? -1 : 0))[0]
  return eod ? { kind: 'EOD', refId: eod.eodId, atmId: eod.atmId, date: eod.eodDate, funding: eod.funding, status: eod.status } : null
}

/**
 * Both §11.3 evidence sources for a dispute: the funding model's master record (CBR / Cash Loading) AND the EOD of
 * the same date. `complete` is true only when both exist — the CRM evidence check shows both side by side.
 */
export async function findEvidenceSources(atmId: string, date: string) {
  const atm = atmId.trim().toUpperCase()
  const live = { atmId: atm, date, status: { $in: Object.keys(RANK) } }
  const [cbr, cl, eod] = await Promise.all([CbrRecord.find(live).lean(), CashLoadingRecord.find(live).lean(), findEodSource(atm, date)])
  const best = [...cbr, ...cl].sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9) || b.version - a.version)[0]
  const cash: CashSource | null = best ? { kind: best.kind, refId: best.recordId, atmId: best.atmId, date: best.date, funding: best.kind === 'CBR' ? 'Full Funding' : 'Self Funding', status: best.status } : null
  return { cash, eod, complete: !!cash && !!eod }
}
