// Pure calculation / parsing unit tests for Payout + Finance (no database).
import { describe, expect, it } from 'vitest'
import { pctOf, fyOf, monthBounds } from '../src/modules/payout/common.js'
import { ZERO_DED, calcFranchise, slabFor } from '../src/modules/payout/plans/calc.js'
import { validateRanges } from '../src/modules/payout/plans/service.js'
import { parseCsv, rupeesToPaise } from '../src/modules/payout/monthly/csv.js'
import { gstMaths } from '../src/modules/finance/gst/index.js'
import { salaryMaths } from '../src/modules/finance/salary/index.js'
import { buildNeftCsv } from '../src/providers/bankpayout.js'
import { DevGsp } from '../src/providers/gsp.js'

const plan = {
  txnSlabs: [
    { from: 1, to: 1000, fr: { cash: 200, nonCash: 50 }, mf: { cash: 100, nonCash: 10 }, tl: { cash: 20, nonCash: 5 } },
    { from: 1001, to: null, fr: { cash: 500, nonCash: 50 }, mf: { cash: 150, nonCash: 10 }, tl: { cash: 30, nonCash: 5 } },
  ],
  depositSlabs: [{ from: 1, to: null, fr: 1300, mf: 100, tl: 50 }],
}

describe('money helpers', () => {
  it('pctOf rounds half-up (away from zero) with exact integer maths', () => {
    expect(pctOf(12345, 2)).toBe(247) // 246.9
    expect(pctOf(125, 2)).toBe(3) // 2.5 → 3
    expect(pctOf(-125, 2)).toBe(-3)
    expect(pctOf(100000, 9)).toBe(9000)
    expect(pctOf(33333, 0.5)).toBe(167) // 166.665
    expect(pctOf(9_007_199_254_740, 18)).toBe(1_621_295_865_853) // no float overflow
  })
  it('month helpers', () => {
    expect(monthBounds('2026-02')).toEqual({ start: '2026-02-01', end: '2026-02-28' })
    expect(fyOf('2026-03')).toBe('2025-26')
    expect(fyOf('2026-04')).toBe('2026-27')
  })
  it('rupee strings → paise without floats', () => {
    expect(rupeesToPaise('1,23,456.7')).toBe(12345670)
    expect(rupeesToPaise('₹ 0.05')).toBe(5)
    expect(rupeesToPaise('')).toBe(0)
    expect(rupeesToPaise('12.345')).toBeNull()
    expect(rupeesToPaise('abc')).toBeNull()
    expect(rupeesToPaise('-10')).toBe(-1000)
  })
  it('csv parser handles quotes, CRLF and blank lines', () => {
    expect(parseCsv('a,b\r\n"x, y","he said ""hi"""\n\n1,2')).toEqual([['a', 'b'], ['x, y', 'he said "hi"'], ['1', '2']])
  })
})

describe('franchise payout engine (provisional formula)', () => {
  it('picks the slab on cash + post-cash and computes gross / net / TDS in paise', () => {
    const c = calcFranchise(plan, { cash: 900, nonCash: 100, postCash: 200, postNonCash: 0, deposit: 10 }, { ...ZERO_DED, alf: 10000, credit: 500 }, 2)
    // slab 2 (1100 cash): 1100×500 + 100×50 + 10×1300
    expect(c.gross).toBe(550000 + 5000 + 13000)
    expect(c.netFranchisee).toBe(c.gross - 10000)
    expect(c.withoutTds).toBe(c.netFranchisee + 500)
    expect(c.taxAmt).toBe(pctOf(c.withoutTds, 2))
    expect(c.net).toBe(c.withoutTds - c.taxAmt)
    expect(c.mfRevenue).toBe(1100 * 150 + 100 * 10 + 10 * 100)
  })
  it('no TDS on a negative amount; no plan → zero gross', () => {
    const c = calcFranchise(plan, { cash: 10, nonCash: 0, postCash: 0, postNonCash: 0, deposit: 0 }, { ...ZERO_DED, recovery: 100000 }, 2)
    expect(c.taxAmt).toBe(0)
    expect(c.net).toBe(2000 - 100000)
    expect(calcFranchise(null, { cash: 10, nonCash: 1, postCash: 0, postNonCash: 0, deposit: 0 }, ZERO_DED, 2).gross).toBe(0)
  })
  it('slabFor uses the last slab above the range and the first below it', () => {
    const s = [{ from: 1, to: 10 }, { from: 11, to: 20 }]
    expect(slabFor(s, 50)).toBe(s[1])
    expect(slabFor(s, 0)).toBe(s[0])
  })
  it('range validation: gaps, overlaps, open-ended only last', () => {
    expect(validateRanges([{ from: 1, to: 10 }, { from: 11, to: null }], 'x', 2, 'p')).toEqual([])
    expect(validateRanges([{ from: 1, to: 10 }, { from: 15, to: 20 }], 'x', 2, 'p')[0]!.message).toMatch(/gap/)
    expect(validateRanges([{ from: 1, to: 10 }, { from: 8, to: 20 }], 'x', 2, 'p')[0]!.message).toMatch(/overlaps/)
    expect(validateRanges([{ from: 1, to: null }, { from: 8, to: 20 }], 'x', 2, 'p')[0]!.message).toMatch(/open-ended/)
    expect(validateRanges([{ from: 10, to: 5 }], 'x', 2, 'p')[0]!.message).toMatch(/greater/)
  })
})

describe('finance maths', () => {
  it('GST: intra-state CGST+SGST, inter-state IGST, deductions → net (never negative)', () => {
    const base = { basicAmount: 1000001, gstRatePct: 18 as const, interState: false, roundOff: -1, tds: 20000, cashShortageDeduction: 0, disputeDeduction: 0, chargebackDeduction: 0, gstRelatedDeduction: 0 }
    const g = gstMaths(base)
    expect(g.cgst).toBe(90000) // 90000.09 → 90000
    expect(g.sgst).toBe(90000)
    expect(g.invoiceAmount).toBe(1000001 + 180000 - 1)
    expect(g.netAmount).toBe(g.invoiceAmount - 20000)
    const i = gstMaths({ ...base, interState: true })
    expect(i.igst).toBe(180000)
    expect(i.cgst).toBe(0)
    expect(gstMaths({ ...base, tds: 99_999_999 }).netAmount).toBe(0)
  })
  it('salary gross / deductions / net', () => {
    expect(salaryMaths({ basicSalary: 3000000, hra: 1200000, specialAllowance: 800000, conveyance: 160000, pfDeduction: 360000, esiDeduction: 0, profTax: 20000, tdsDeduction: 150000, otherDeductions: 0 })).toEqual({ grossSalary: 5160000, totalDeductions: 530000, netSalary: 4630000 })
  })
})

describe('providers (dev)', () => {
  it('NEFT CSV renders paise as rupees with two decimals', () => {
    const csv = buildNeftCsv({ batchRef: 'B1', debitAccount: 'ACC', paymentMode: 'NEFT', valueDate: '2026-10-05', items: [{ ref: 'PL-1', beneficiaryName: 'A, B', accountNo: '123456789', ifsc: 'HDFC0001234', amountPaise: 1234505, narration: 'x' }] })
    expect(csv.split('\n')[1]).toBe('NEFT,123456789,"A, B",HDFC0001234,12345.05,2026-10-05,ACC,PL-1,x')
  })
  it('dev GSP returns a deterministic IRN and refuses duplicates / bad GSTINs', async () => {
    const g = new DevGsp()
    const req = { supplierGstin: '09ABCDE1234F1Z5', buyerGstin: '09AAACD4321H1ZQ', invoiceNo: 'INV-1', invoiceDate: '2026-10-01', taxablePaise: 100000, cgstPaise: 9000, sgstPaise: 9000, igstPaise: 0, totalPaise: 118000 }
    const r = await g.generateIrn(req)
    expect(r.ok && r.irn).toHaveLength(64)
    expect((await g.generateIrn(req)).ok).toBe(false)
    expect((await g.generateIrn({ ...req, invoiceNo: 'INV-2', supplierGstin: 'BAD' })).ok).toBe(false)
  })
})
