// Franchise payout calculation engine (spec §5.2) — PROVISIONAL formula from the frontend (calcFranchise); Finance
// sign-off pending. Everything is integer paise; see common.ts for the rounding rules.
import { pctOf, type Paise } from '../common.js'
import type { DepositSlab, PlanDoc, TxnSlab } from './model.js'

export type TxnData = { cash: number; nonCash: number; postCash: number; postNonCash: number; deposit: number }
export const ZERO_TXN: TxnData = { cash: 0, nonCash: 0, postCash: 0, postNonCash: 0, deposit: 0 }
export type Deductions = { fixedFee: Paise; negativeFixedFee: Paise; iciciSr: Paise; ntPenalty: Paise; alf: Paise; recovery: Paise; waiver: Paise; additionalRecovery: Paise; credit: Paise }
export const ZERO_DED: Deductions = { fixedFee: 0, negativeFixedFee: 0, iciciSr: 0, ntPenalty: 0, alf: 0, recovery: 0, waiver: 0, additionalRecovery: 0, credit: 0 }
export const DEDUCTION_LABELS: Record<keyof Deductions, string> = {
  fixedFee: 'Fixed Fee / CRA Cost', negativeFixedFee: 'Negative Fixed Fee', iciciSr: 'ICICI SR Recovery', ntPenalty: 'NT Penalty', alf: 'ALF Charges',
  recovery: 'Recovery', waiver: 'Waiver', additionalRecovery: 'Additional Recovery', credit: 'Credit Amount',
}

export function slabFor<T extends { from: number; to: number | null }>(list: T[], n: number): T | undefined {
  return list.find((s) => n >= s.from && (s.to === null || n <= s.to)) ?? (n > 0 ? list[list.length - 1] : list[0])
}

export type FrCalc = { gross: Paise; netFranchisee: Paise; withoutTds: Paise; taxPct: number; taxAmt: Paise; net: Paise; mfRevenue: Paise; tlBase: Paise; slab?: { from: number; to: number | null }; lines: { label: string; amount: Paise }[] }

/**
 * Gross = (cash + postCash) × FR cash rate + (nonCash + postNonCash) × FR non-cash rate (slab chosen on cash + postCash)
 *       + deposit × FR deposit rate (deposit slab chosen on the deposit count).
 * Net Franchisee = Gross − Fixed Fee − ICICI SR − NT Penalty − ALF − Recovery + Negative Fixed Fee + Waiver.
 * Without TDS = Net Franchisee − Additional Recovery + Credit.  TDS = pctOf(withoutTds, taxPct) when withoutTds > 0.
 * Net = Without TDS − TDS.  MF revenue / TL base use the MF / TL rates of the same slabs.
 */
export function calcFranchise(plan: Pick<PlanDoc, 'txnSlabs' | 'depositSlabs'> | undefined | null, t: TxnData, d: Deductions, taxPct: number): FrCalc {
  const cashN = t.cash + t.postCash
  const nonCashN = t.nonCash + t.postNonCash
  const s: TxnSlab | undefined = plan ? slabFor(plan.txnSlabs, cashN) : undefined
  const ds: DepositSlab | undefined = plan ? slabFor(plan.depositSlabs, t.deposit) : undefined
  const cashP = s ? cashN * s.fr.cash : 0
  const nonCashP = s ? nonCashN * s.fr.nonCash : 0
  const depP = ds ? t.deposit * ds.fr : 0
  const gross = cashP + nonCashP + depP
  const netFranchisee = gross - d.fixedFee - d.iciciSr - d.ntPenalty - d.alf - d.recovery + d.negativeFixedFee + d.waiver
  const withoutTds = netFranchisee - d.additionalRecovery + d.credit
  const taxAmt = withoutTds > 0 ? pctOf(withoutTds, taxPct) : 0
  const mfRevenue = s ? cashN * s.mf.cash + nonCashN * s.mf.nonCash + (ds ? t.deposit * ds.mf : 0) : 0
  const tlBase = s ? cashN * s.tl.cash + nonCashN * s.tl.nonCash + (ds ? t.deposit * ds.tl : 0) : 0
  return {
    gross, netFranchisee, withoutTds, taxPct, taxAmt, net: withoutTds - taxAmt, mfRevenue, tlBase, slab: s ? { from: s.from, to: s.to } : undefined,
    lines: [
      { label: 'Cash + Post Cash', amount: cashP }, { label: 'Non Cash + Post Non Cash', amount: nonCashP }, { label: 'Deposit', amount: depP }, { label: 'Franchisee Gross Revenue', amount: gross },
    ],
  }
}
