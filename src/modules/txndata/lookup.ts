// Contract (owned by the Operations B build): monthly transaction counts per ATM for payout calculation / auto-reconciliation.
// Only VERIFIED transaction data counts (unverified / returned rows are excluded so payouts never use unchecked figures).
// financial = withdrawals + deposits; nonFinancial = balance enquiries etc.; amount = cash withdrawal amount (paise).
import { TxnRecord } from './model.js'

export type TxnMonth = { atmId: string; month: string; financial: number; nonFinancial: number; cashWithdrawalAmountPaise: number }

export async function txnForMonth(month: string, atmIds?: string[]): Promise<TxnMonth[]> {
  if (!/^\d{4}-\d{2}$/.test(month)) return []
  const match: Record<string, unknown> = { month, verification: 'Verified' }
  if (atmIds?.length) match.atmId = { $in: atmIds.map((a) => a.toUpperCase()) }
  const rows = await TxnRecord.aggregate<{ _id: string; financial: number; nonFinancial: number; amount: number }>([
    { $match: match },
    { $group: { _id: '$atmId', financial: { $sum: { $add: ['$withdrawalCount', '$depositCount'] } }, nonFinancial: { $sum: '$nonFinancialCount' }, amount: { $sum: '$amountPaise' } } },
    { $sort: { _id: 1 } },
  ])
  return rows.map((r) => ({ atmId: r._id, month, financial: r.financial, nonFinancial: r.nonFinancial, cashWithdrawalAmountPaise: r.amount }))
}
