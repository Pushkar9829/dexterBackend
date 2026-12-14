// Fills Operations fields that the screens show but the phase seeds leave blank (client 13.12.2026: "seed the data into each
// field in operations"). Sets ONLY empty fields, never overwrites. Workflow-state fields (reject / return reasons, verifier,
// closure, escalation) stay blank where the record's state does not have them.
import type { Model } from 'mongoose'
import { CbrCounterClear, CbrDaily, CbrRecord } from '../src/modules/cbr/model.js'
import { CASH_DETAIL_TYPES } from '../src/modules/cbr/schema.js'
import { CashLoadingRecord } from '../src/modules/cashloading/model.js'
import { Chargeback, FailedTxnDispute } from '../src/modules/disputes/model.js'
import { EodRecord } from '../src/modules/eod/model.js'
import { HampRow, RpRoll } from '../src/modules/opsintel/model.js'
import { Site } from '../src/modules/sites/model.js'
import { TdsDoc } from '../src/modules/tds/model.js'
import { TxnRecord } from '../src/modules/txndata/model.js'
import { WlaStatement } from '../src/modules/wla/model.js'

const blank = (v: unknown) => v == null || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !Object.keys(v as object).length)
const CRA = ['CMS Info Systems', 'Writer Safeguard', 'SIS Prosegur', 'Brinks India', 'FR']
const ACTIONS = ['Verified', 'Send Reminder', 'Review', 'Follow Up'] as const
const BRANCHES = ['Hazratganj', 'Gomti Nagar', 'Civil Lines', 'MG Road', 'Station Road']
const IFSC = ['SBIN0001234', 'PUNB0123400', 'BARB0GOMTIN', 'HDFC0000456', 'CNRB0001789']
const pad = (n: number, w: number) => String(n).padStart(w, '0')
const isoAdd = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

/** Rupees → Type 1-4 note counts (₹200, ₹100, ₹500, ₹2,000) that add up exactly (rounded to ₹100). */
function notes(rupees: number): number[] {
  const r = Math.max(0, Math.round(rupees / 100) * 100)
  const n500 = Math.floor((r * 0.7) / 500)
  const n200 = Math.floor((r - n500 * 500) * 0.5 / 200)
  const n100 = Math.round((r - n500 * 500 - n200 * 200) / 100)
  const out = [n200, n100, n500, 0]
  return out.length === CASH_DETAIL_TYPES.length ? out : out.slice(0, CASH_DETAIL_TYPES.length)
}
const sum = (a: number[], b: number[], sign = 1) => a.map((x, i) => Math.max(0, x + sign * (b[i] ?? 0)))

/** Applies `fill(doc)` (only keys that are blank on the doc) to every document of a model. */
async function fillEach(model: Model<any>, fill: (d: any, i: number) => Record<string, unknown>) {
  const docs = await model.find({}).lean()
  const ops = []
  for (const [i, d] of docs.entries()) {
    const set = Object.fromEntries(Object.entries(fill(d, i)).filter(([k, v]) => v !== undefined && blank(k.split('.').reduce((o: any, x) => o?.[x], d))))
    if (Object.keys(set).length) ops.push({ updateOne: { filter: { _id: d._id }, update: { $set: set } } })
  }
  if (ops.length) await model.bulkWrite(ops, { timestamps: false } as any)
  return ops.length
}

export async function fillOps() {
  const sites = await Site.find({ atmId: { $nin: [null, ''] } }, { siteId: 1, atmId: 1, frId: 1, operational: 1 }).lean()
  const siteOfFr = new Map<string, (typeof sites)[number]>()
  for (const s of sites) if (!siteOfFr.has(s.frId)) siteOfFr.set(s.frId, s)
  const hitachi = (atmId?: string, i = 0) => `HTC${(atmId ?? '').replace(/\D/g, '').slice(-5) || pad(10000 + i, 5)}`
  const clDateOf = (siteId?: string) => {
    const s = sites.find((x) => x.siteId === siteId) as any
    return (s?.operational?.cashLiveDate ?? s?.operational?.liveDate ?? '2026-04-15').toString().slice(0, 10)
  }
  const out: Record<string, number> = {}

  // Transaction data: the 13.12.2026 fields (deposit, indents, withdrawal, loaded)
  out.txnRecords = await fillEach(TxnRecord, (d, i) => {
    const wd = d.amountPaise ?? 0
    const issued = Math.round((wd * 1.1) / 10_000) * 10_000 || 200_000_00
    return {
      depositAmountPaise: d.depositCount ? d.depositCount * (1_500_00 + (i % 7) * 250_00) : 0,
      issuedIndentPaise: issued,
      revisedIndentPaise: i % 4 === 0 ? issued - 20_000_00 : issued,
      withdrawalAmountPaise: wd,
      loadedAmountPaise: i % 4 === 0 ? issued - 20_000_00 : issued,
    }
  })

  // CBR + cash loading: time, CRA, last day TXN, withdrawal indent, Type 1-4 cash grid, remarks
  for (const [key, model, loadKey] of [['cbrRecords', CbrRecord, 'replenishment'], ['cashLoadingRecords', CashLoadingRecord, 'loading']] as const) {
    out[key] = await fillEach(model, (d, i) => {
      const load = (d.amountPaise ?? 0) / 100
      const opening = (d.openingBalancePaise ?? 0) / 100 || Math.round(load * 0.35)
      const open = notes(opening)
      const dispensed = notes(opening * 0.55)
      const purge = [2, 3, 1, 0]
      const physical = sum(open, dispensed, -1)
      const cassettes = sum(physical, purge, -1)
      const shortage = i % 5 === 2 ? [0, 1, 0, 0] : [0, 0, 0, 0]
      const overage = i % 5 === 3 ? [1, 0, 0, 0] : [0, 0, 0, 0]
      const loaded = notes(load)
      const closing = sum(physical, loaded)
      return {
        eodTime: `${pad(20 + (i % 3), 2)}:${pad((i * 7) % 60, 2)}`,
        craName: CRA[i % CRA.length],
        lastDayTxnCount: 80 + ((i * 13) % 120),
        lastDayTxnAmountPaise: (1_20_000 + ((i * 7_350) % 90_000)) * 100,
        withdrawalIndent: `IND-${(d.atmId ?? '').slice(-4)}-${pad(100 + i, 3)}`,
        cashDetails: { opening: open, dispensed, purge, cassettes, physical, overage, shortage, [loadKey]: loaded, closing, switch: sum(closing, shortage, 1) },
        remarks: i % 3 === 0 ? 'Loaded as per indent; counter slip attached' : i % 3 === 1 ? 'Cassettes balanced, purge bin cleared' : 'Loading done after EOD; switch counter matched',
      }
    })
  }
  out.cbrDaily = await fillEach(CbrDaily, (d, i) => ({ indentNo: `IND-${(d.atmId ?? '').slice(-5)}-${pad(100 + (i % 900), 3)}`, remarks: i % 4 === 0 ? 'Shortage of ₹500 reported by CRA' : 'Balanced' }))
  out.cbrCounterClears = await fillEach(CbrCounterClear, (_d, i) => ({ remarks: i % 2 ? 'Counters cleared after EOD' : 'Cleared with CRA present' }))

  // EOD: mobile, remark, purpose (category / cash audit reason where the type has one)
  out.eodRecords = await fillEach(EodRecord, (d, i) => ({
    mobileNo: `98${pad(10_000_000 + ((i * 7_919_313) % 89_999_999), 8)}`,
    remark: d.type === 'Routine' ? 'Routine EOD, counters cleared' : 'Cash audit requested after variance in switch balance',
    ...(d.type !== 'Routine' && blank(d.auditReason) && blank(d.category) ? { auditReason: 'Variance between switch and physical cash' } : {}),
  }))

  // Disputes
  out.ftd = await fillEach(FailedTxnDispute, (_d, i) => ({ utr: `UTR${pad(612_340_000 + i * 1_137, 12)}`, ifscCode: IFSC[i % IFSC.length], branch: BRANCHES[i % BRANCHES.length] }))
  out.chargebacks = await fillEach(Chargeback, (d, i) => ({
    txnId: d.txnId || `TX${pad(990_100 + i, 6)}`,
    utr: `UTR${pad(712_450_000 + i * 2_311, 12)}`,
    natureOfIncident: ['Cash not dispensed, account debited', 'Partial cash dispensed', 'Duplicate debit', 'Card retained, amount debited'][i % 4],
    hitachiEmailDate: d.txnDate ? isoAdd(String(d.txnDate).slice(0, 10), 2) : undefined,
    emailResponseDate: d.txnDate ? isoAdd(String(d.txnDate).slice(0, 10), 4) : undefined,
    frRemark: 'EJ and counter slip shared with the desk',
    wlaoRemark: 'Switch log checked; reversal under review',
  }))

  // RP rolls + HAMP
  out.rpRolls = await fillEach(RpRoll, (d, i) => ({
    frNumber: `98${pad(20_000_000 + i * 4_411_317, 8)}`,
    remarks: d.deliveryStatus === 'Delivered' ? 'Received by franchise, signed POD' : 'In courier network',
    deliveryStatusDate: d.deliveryStatus === 'Delivered' && d.dispatchDate ? isoAdd(String(d.dispatchDate).slice(0, 10), 3) : undefined,
  }))
  out.hamp = await fillEach(HampRow, (_d, i) => ({ remarks: ['CBR shared on mail', 'Counter report awaited from CRA', 'HAMP updated on portal', 'Follow up with franchise'][i % 4] }))

  // WLA statements + TDS letters: Hitachi code, CL date, action taken, remark (+ ATM for TDS)
  out.wla = await fillEach(WlaStatement, (d, i) => ({
    hitachiCode: hitachi(d.atmId, i), clDate: clDateOf(d.siteId), actionTaken: ACTIONS[i % ACTIONS.length],
    remarks: ['Statement matches the bank', 'Password shared separately', 'Awaiting signed copy', 'Re-upload requested'][i % 4],
  }))
  out.tds = await fillEach(TdsDoc, (d, i) => {
    const s = d.atmId ? sites.find((x) => x.atmId === d.atmId) : siteOfFr.get(d.frId)
    return {
      atmId: s?.atmId, siteId: s?.siteId, hitachiCode: hitachi(s?.atmId, i), clDate: clDateOf(s?.siteId), actionTaken: ACTIONS[i % ACTIONS.length],
      remarks: ['Form 16A received', 'TDS certificate verified with 26AS', 'Reminder sent to franchise', 'Under review'][i % 4],
    }
  })
  return out
}
