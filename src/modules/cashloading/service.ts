import { makeCashEngine } from '../cbr/engine.js'
import { CashLoadingRecord } from './model.js'

/** Cash Loading Master engine (Self Funding only) — same workflow engine as CBR, its own collection / ids (CL-…). */
export const clEngine = makeCashEngine('Cash Loading', CashLoadingRecord)
