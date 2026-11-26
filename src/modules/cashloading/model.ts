import mongoose from 'mongoose'
import { cashRecordSchema, type CashRecordDoc } from '../cbr/schema.js'

/** Cash Loading Master — Self Funding sites only (separate collection from the CBR Master, §3.2 / §19.1). */
export const CashLoadingRecord = mongoose.model<CashRecordDoc>('CashLoadingRecord', cashRecordSchema(), 'cash_loading_records')

/** PROVISIONAL (spec §3.1, formula to be frozen with Finance / Operations): Balance = Opening + Loading − Withdrawal. */
export const clBalancePaise = (r: Pick<CashRecordDoc, 'openingBalancePaise' | 'amountPaise' | 'cashWithdrawalPaise'>) => r.openingBalancePaise + r.amountPaise - r.cashWithdrawalPaise
