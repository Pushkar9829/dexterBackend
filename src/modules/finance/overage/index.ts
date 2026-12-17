// Overage / Shortage payments (client spec "Final Draft for Web CRM – 14.11.2026", Finance & Accounts): a separate
// register of payments made against an ATM's overage / shortage / ALF / difference / CMT amounts. Finance engine record
// (Draft → Submitted → Approved, maker-checker, audit, versions, correction). Columns as the client's sheet:
//   S.N. | Payment Type | Transaction Date | ATM ID | Transaction ID | Amount (₹) | Sender Name | FR Contact | Paid to Account Number
//   + Payment Date | UTR | Payment Mode | Remarks | Proof.
// Amounts are integer paise and may be negative (a shortage recovered: -2533.33 → -253333). The ATM ID fills the FR name,
// FR contact and the paid-to account from the Site Master + franchise / payout account mapping when those are blank.
// Extra routes (mounted before the engine router, finance/index.ts): /options, /lookup/:atm, /export, /import (Excel).
import { Router } from 'express'
import { z } from 'zod'
import { badRequest } from '../../../lib/errors.js'
import { escapeRegex } from '../../../lib/pagination.js'
import { validate } from '../../../lib/validate.js'
import { requireRight } from '../../../middleware/rbac.js'
import { audit } from '../../audit/service.js'
import { zDate, zSignedPaise } from '../../payout/common.js'
import { normDate, parseTable, tableUpload, type Col } from '../../opsintel/shared.js'
import { siteAccounts } from '../accountMap.js'
import { financeModule, FIN_STATUSES, type FinRecord } from '../engine.js'
import { scopeOfReq } from '../scope.js'
import { masterOptions } from '../../../lib/masters.js'
import { requireFiles, zFileIds, zIfsc, zText, zUtr } from '../shared.js'
import { rupeesOf, sendSheet } from '../sheet.js'

/** Payment Type options of the client's sheet; other types may be typed (kept as entered). */
export const OVERAGE_TYPES = ['ALF', 'Overage', 'Shortage', 'Difference Amount', 'CMT Amount'] as const
export const OVERAGE_PAYMENT_MODES = ['UPI', 'NEFT', 'RTGS', 'IMPS', 'Net Banking', 'Cheque', 'Cash', 'Other'] as const

const body = z.object({
  paymentType: zText(60).min(2, 'Choose or type the payment type'),
  transactionDate: zDate,
  transactionId: zText(60).optional(),
  amount: zSignedPaise.refine((n) => n !== 0, 'Amount cannot be 0'),
  senderName: zText(120).optional(),
  frName: zText(160).optional(),
  frContact: zText(20).optional(),
  paidToAccount: z.string().trim().regex(/^[A-Za-z0-9]{4,30}$/, 'Account number: 4-30 letters / digits').optional(),
  paidToHolder: zText(160).optional(),
  paidToBank: zText(80).optional(),
  paidToIfsc: zIfsc.optional(),
  accountSource: zText(80).optional(), // server: where the paid-to account came from
  paymentDate: zDate.optional(),
  utrNumber: zUtr.optional(),
  paymentMode: z.enum(OVERAGE_PAYMENT_MODES).optional(),
  remarks: zText(500).optional(),
  proofFileIds: zFileIds,
})
type D = z.infer<typeof body>
/**
 * Same spelling for the listed types whatever the case ("overage" → "Overage"). The list is the admin-editable
 * 'overagePaymentTypes' master (OVERAGE_TYPES is its seed); other types may still be typed (kept as entered).
 */
const canonicalType = async (t: string) => {
  const v = t.trim()
  return (await masterOptions('overagePaymentTypes')).find((o) => o.value.toLowerCase() === v.toLowerCase())?.value ?? v
}

export const overagePayments = financeModule({
  key: 'overage-payments',
  label: 'Overage / Shortage payment',
  prefix: 'OSP',
  site: 'required',
  body,
  computed: ['accountSource'],
  searchFields: ['paymentType', 'transactionId', 'senderName', 'frName', 'frContact', 'paidToAccount', 'utrNumber', 'remarks'],
  filterFields: ['paymentType', 'paymentMode'],
  unique: [{ fields: ['paymentType', 'transactionId'], message: 'This transaction ID is already recorded for this payment type' }],
  hooks: {
    async prepare(d0, { site }) {
      await requireFiles(d0.proofFileIds ?? [])
      const a = site ? await siteAccounts({ siteId: site.siteId }) : null
      const acc = a?.payout ?? a?.saving
      const typed = !!d0.paidToAccount && d0.paidToAccount !== acc?.accountNo
      return {
        ...d0,
        paymentType: await canonicalType(d0.paymentType),
        frName: d0.frName || a?.frName,
        frContact: d0.frContact || a?.frMobile,
        paidToAccount: d0.paidToAccount || acc?.accountNo,
        paidToHolder: d0.paidToHolder || (typed ? undefined : acc?.holder ?? a?.frName),
        paidToBank: d0.paidToBank || (typed ? undefined : acc?.bank),
        paidToIfsc: d0.paidToIfsc || (typed ? undefined : acc?.ifsc),
        accountSource: typed ? 'Entered' : acc?.accountNo ? acc.source : undefined,
      } as D
    },
    /** Paid record before approval: payment date, mode and (except cash) the UTR / reference and the paid-to account. */
    beforeSubmit(rec: FinRecord<D>) {
      const d = rec.data
      const miss: string[] = []
      if (!d.paymentDate) miss.push('paymentDate')
      if (!d.paymentMode) miss.push('paymentMode')
      if (d.paymentMode !== 'Cash' && !d.utrNumber) miss.push('utrNumber')
      if (d.paymentMode !== 'Cash' && !d.paidToAccount) miss.push('paidToAccount')
      if (miss.length) throw badRequest(`Enter the payment details before submitting: ${miss.join(', ')}`, { fields: miss }, 'PAYMENT_DETAILS_REQUIRED')
    },
  },
})

/** Table / export / import columns (client sheet order, then the payment details). */
export const OVERAGE_COLS: Col[] = [
  { key: 'sn', label: 'S.N.' }, { key: 'paymentType', label: 'Payment Type' }, { key: 'transactionDate', label: 'Transaction Date' }, { key: 'atmId', label: 'ATM ID' },
  { key: 'transactionId', label: 'Transaction ID' }, { key: 'amount', label: 'Amount (₹)' }, { key: 'senderName', label: 'Sender Name' }, { key: 'frContact', label: 'FR Contact' },
  { key: 'paidToAccount', label: 'Paid to Account Number' }, { key: 'paymentDate', label: 'Payment Date' }, { key: 'utrNumber', label: 'UTR Number' }, { key: 'paymentMode', label: 'Payment Mode' },
  { key: 'remarks', label: 'Remarks' }, { key: 'frName', label: 'FR Name' }, { key: 'recordId', label: 'Record' }, { key: 'status', label: 'Approval' },
]

/** "₹ -2,533.33" / "(2533.33)" / "5266.67" → paise (NaN when not a number with at most 2 decimals). */
export function signedRupeesToPaise(v: unknown): number {
  let s = String(v ?? '').replace(/[₹,\s]|Rs\.?|INR/gi, '')
  if (/^\(.*\)$/.test(s)) s = `-${s.slice(1, -1)}`
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(s)
  if (!m) return Number.NaN
  const p = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'))
  return m[1] ? -p : p
}
const pick = (row: Record<string, string>, ...keys: string[]) => {
  for (const k of keys) if (row[k] !== undefined && row[k] !== '') return row[k]!.trim()
  return ''
}
const modeOf = (v: string) => {
  const k = v.replace(/[\s_-]/g, '').toLowerCase()
  return OVERAGE_PAYMENT_MODES.find((m) => m.replace(/\s/g, '').toLowerCase() === k) ?? (k ? 'Other' : undefined)
}

const exportQuery = z.object({
  format: z.enum(['csv', 'xlsx']).default('xlsx'),
  q: z.string().trim().max(100).optional(),
  status: z.enum(FIN_STATUSES).optional(),
  paymentType: z.string().trim().max(60).optional(),
  paymentMode: z.string().trim().max(30).optional(),
  atmId: z.string().trim().max(40).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
})

export function overageExtras() {
  const r = Router()
  const model = overagePayments.model
  r.get('/options', requireRight('Finance', 'View'), async (_req, res) => {
    // active master values, then values typed on records that are not in the master at all (deactivated ones stay hidden)
    const all = await masterOptions('overagePaymentTypes')
    const types = all.filter((o) => o.active).map((o) => o.value)
    const used = ((await model.distinct('data.paymentType')) as string[]).filter((t) => t && !all.some((o) => o.value === t))
    res.json({ paymentTypes: [...types, ...used.sort()], paymentModes: OVERAGE_PAYMENT_MODES, columns: OVERAGE_COLS })
  })
  /** ATM ID → FR name / contact and the paid-to account (payout account, else the franchise saving account). */
  r.get('/lookup/:atm', requireRight('Finance', 'View'), async (req, res) => {
    const a = await siteAccounts({ atmId: String(req.params.atm) })
    if (!a) throw badRequest(`${req.params.atm} is not in the Site Master`, undefined, 'UNMAPPED_SITE')
    const acc = a.payout ?? a.saving
    res.json({ atmId: a.atmId, siteId: a.siteId, frId: a.frId, frName: a.frName, frContact: a.frMobile, paidToAccount: acc?.accountNo, paidToHolder: acc?.holder ?? a.frName, paidToBank: acc?.bank, paidToIfsc: acc?.ifsc, accountSource: acc?.source })
  })
  r.get('/export', requireRight('Finance', 'Export'), validate({ query: exportQuery }), async (req, res) => {
    const q = req.valid.query
    const scope = await scopeOfReq(req)
    const f: Record<string, unknown> = {}
    const and: Record<string, unknown>[] = []
    if (q.q) and.push({ $or: ['recordId', 'atmId', 'siteId', 'data.paymentType', 'data.transactionId', 'data.senderName', 'data.frName', 'data.frContact', 'data.paidToAccount', 'data.utrNumber', 'data.remarks'].map((k) => ({ [k]: new RegExp(escapeRegex(q.q!), 'i') })) })
    if (Object.keys(scope).length) and.push(scope)
    if (q.status) f.status = q.status
    if (q.paymentType) f['data.paymentType'] = q.paymentType
    if (q.paymentMode) f['data.paymentMode'] = q.paymentMode
    if (q.atmId) f.atmId = q.atmId.toUpperCase()
    if (q.from || q.to) f['data.transactionDate'] = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) }
    if (and.length) f.$and = and
    const items = await model.find(f, { _id: 0, trail: 0, versions: 0 }).sort({ 'data.transactionDate': -1, recordId: 1 }).limit(50_000).lean()
    const rows = items.map((x, i) => ({ ...x.data, sn: i + 1, atmId: x.atmId, recordId: x.recordId, status: x.status, amount: rupeesOf(x.data.amount) }))
    await audit({ entity: 'Finance:overage-payments', ref: 'export', action: `Overage / Shortage payments exported (${q.format.toUpperCase()})`, detail: JSON.stringify({ rows: rows.length }) })
    await sendSheet(res, q.format, 'overage-shortage-payments', 'Overage Shortage', OVERAGE_COLS, rows, [`Overage / Shortage payments`, `Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`])
  })
  /**
   * Bulk upload from Excel / CSV with the sheet's columns (Payment Type, Transaction Date, ATM ID, Transaction ID,
   * Overage Amount / Amount, Sender Name, FR Contact, Paid to Account Number, Payment Date, UTR Number, Payment Mode,
   * Remarks). Every valid row becomes a Draft (same checks as the form); invalid rows are listed with the reason.
   * ?dryRun=true checks the rows without saving.
   */
  r.post('/import', requireRight('Finance', 'Import'), tableUpload.single('file'), validate({ query: z.object({ dryRun: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
    if (!req.file) throw badRequest('Attach the Excel / CSV file (field "file")', undefined, 'FILE_REQUIRED')
    const dry = req.valid.query.dryRun === 'true'
    const rows = await parseTable(req.file.buffer, req.file.originalname)
    if (!rows.length) throw badRequest('The file has no rows', undefined, 'EMPTY_FILE')
    if (rows.length > 2000) throw badRequest('At most 2,000 rows per upload', { rows: rows.length }, 'TOO_MANY_ROWS')
    const errors: { row: number; atmId?: string; message: string }[] = []
    const created: string[] = []
    let valid = 0
    for (const [i, row] of rows.entries()) {
      const n = i + 2 // sheet row (row 1 = headers)
      const atmId = pick(row, 'atm_id', 'atm', 'atmid').toUpperCase()
      const amount = signedRupeesToPaise(pick(row, 'overage_amount', 'amount', 'amount_rs', 'amount_inr', 'payment_amount'))
      const input = {
        atmId,
        paymentType: pick(row, 'payment_type', 'type'),
        transactionDate: normDate(pick(row, 'transaction_date', 'txn_date', 'date')),
        transactionId: pick(row, 'transaction_id', 'txn_id') || undefined,
        amount,
        senderName: pick(row, 'sender_name', 'sender') || undefined,
        frContact: pick(row, 'fr_contact', 'contact', 'fr_mobile') || undefined,
        paidToAccount: pick(row, 'paid_to_account_number', 'paid_to_account', 'account_number', 'beneficiary_account') || undefined,
        paymentDate: normDate(pick(row, 'payment_date')) || undefined,
        utrNumber: pick(row, 'utr_number', 'utr', 'utr_no').toUpperCase() || undefined,
        paymentMode: modeOf(pick(row, 'payment_mode', 'mode')),
        remarks: pick(row, 'remarks', 'remark') || undefined,
      }
      if (!atmId) {
        errors.push({ row: n, message: 'ATM ID is empty' })
        continue
      }
      if (Number.isNaN(amount)) {
        errors.push({ row: n, atmId, message: 'Amount is not a number (e.g. 5266.67 or -2533.33)' })
        continue
      }
      const parsed = body.extend({ atmId: z.string().min(3) }).safeParse(input)
      if (!parsed.success) {
        errors.push({ row: n, atmId, message: parsed.error.issues.map((x) => `${x.path.join('.') || 'row'}: ${x.message}`).join('; ') })
        continue
      }
      if (dry) {
        if (!(await siteAccounts({ atmId }))) errors.push({ row: n, atmId, message: `${atmId} is not in the Site Master` })
        else valid++
        continue
      }
      try {
        const rec = await overagePayments.create(parsed.data as Parameters<typeof overagePayments.create>[0])
        created.push(rec.recordId)
        valid++
      } catch (e) {
        errors.push({ row: n, atmId, message: (e as Error).message })
      }
    }
    if (!dry) await audit({ entity: 'Finance:overage-payments', ref: 'import', action: 'Overage / Shortage payments uploaded', detail: JSON.stringify({ file: req.file.originalname, rows: rows.length, created: created.length, errors: errors.length }) })
    res.status(dry ? 200 : 201).json({ dryRun: dry, total: rows.length, valid, created, errors })
  })
  return r
}
