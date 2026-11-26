import { makeCashEngine } from './engine.js'
import { CbrRecord } from './model.js'

/** CBR Master engine (Full Funding only). */
export const cbrEngine = makeCashEngine('CBR', CbrRecord)
