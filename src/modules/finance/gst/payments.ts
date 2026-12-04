// GST invoice payments (Finance spec §5.12): several partial payments per approved invoice, each with UTR, date,
// amount and proof. Outstanding, payment status (Unpaid / Partially paid / Paid) and reconciliation are DERIVED from
// the payments — nobody sets them by hand. Payments live in `ext.payments` (system data next to the locked invoice);
// the list-facing mirrors data.paidAmount / paymentStatus / paymentDate / utrNumber are kept in step so the register
// filters and old screens keep working.
//
// Old records carried one paid amount (data.paidAmount + paymentDate + utrNumber). They are read as ONE payment
// entry (`legacy: true`) and that entry is written into ext.payments the first time a new payment is recorded.
import { nextId } from '../../../db/counter.js'
import { sess, withTransaction } from '../../../db/transaction.js'
import { currentActor } from '../../../lib/context.js'
import { badRequest, conflict, notFound } from '../../../lib/errors.js'
import { audit } from '../../audit/service.js'
import { trail } from '../../payout/common.js'
import { financeModel, type FinRecord } from '../engine.js'
import { requireFiles } from '../shared.js'

export const PAYMENT_STATUSES = ['Unpaid', 'Partially paid', 'Paid'] as const
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number]
export type GstPayment = { paymentId: string; amount: number; date: string; utr: string; proofFileId?: string; note?: string; by?: string; byName?: string; at?: Date; legacy?: boolean; voided?: { reason: string; by: string; byName: string; at: Date } }
export type PaySummary = { net: number; paid: number; outstanding: number; status: PaymentStatus; count: number; reconciled: boolean; reconciledAt?: Date; reconciledBy?: string }

const model = () => financeModel<Record<string, any>>('gst-invoices')

/** Payments of a record, with the single legacy paid amount read as one entry. */
export function paymentsOf(rec: Pick<FinRecord<Record<string, any>>, 'data' | 'ext'>): GstPayment[] {
  const list = rec.ext?.payments as GstPayment[] | undefined
  if (list) return list
  const d = rec.data ?? {}
  if ((d.paidAmount ?? 0) > 0) return [{ paymentId: 'PAY-LEGACY', amount: d.paidAmount, date: d.paymentDate ?? '', utr: d.utrNumber ?? '', legacy: true }]
  return []
}
export function statusFor(paid: number, net: number): PaymentStatus {
  if (paid <= 0) return 'Unpaid'
  return paid >= net ? 'Paid' : 'Partially paid'
}
export function summarize(rec: Pick<FinRecord<Record<string, any>>, 'data' | 'ext'>): PaySummary {
  const live = paymentsOf(rec).filter((p) => !p.voided)
  const net = rec.data?.netAmount ?? 0
  const paid = live.reduce((a, p) => a + p.amount, 0)
  const status = statusFor(paid, net)
  return { net, paid, outstanding: Math.max(0, net - paid), status, count: live.length, reconciled: rec.data?.invoiceStatus === 'Reconciled', reconciledAt: rec.ext?.reconciledAt, reconciledBy: rec.ext?.reconciledByName }
}

/**
 * Re-derive the mirrors and reconciliation after a payment change: fully paid with a UTR on every live payment →
 * invoice status Reconciled (by / at recorded); otherwise back to Approved.
 */
function applyDerived(doc: any, payments: GstPayment[]) {
  const live = payments.filter((p) => !p.voided)
  const net = doc.data.netAmount ?? 0
  const paid = live.reduce((a, p) => a + p.amount, 0)
  const last = [...live].sort((a, b) => (a.date < b.date ? 1 : -1))[0]
  const status = statusFor(paid, net)
  const reconciled = status === 'Paid' && live.every((p) => !!p.utr)
  const a = currentActor()
  doc.data = { ...doc.data, paidAmount: paid, paymentStatus: status, paymentDate: last?.date || undefined, utrNumber: last?.utr || undefined, invoiceStatus: reconciled ? 'Reconciled' : doc.data.invoiceStatus === 'Reconciled' ? 'Approved' : doc.data.invoiceStatus }
  doc.markModified('data')
  const wasReconciled = !!doc.ext?.reconciledAt
  doc.ext = { ...(doc.ext ?? {}), payments, ...(reconciled ? (wasReconciled ? {} : { reconciledAt: new Date(), reconciledBy: a.userId, reconciledByName: a.name }) : { reconciledAt: undefined, reconciledBy: undefined, reconciledByName: undefined }) }
  doc.markModified('ext')
  return { paid, status, reconciled, reconciledNow: reconciled && !wasReconciled }
}

export type PaymentInput = { amount: number; date: string; utr: string; proofFileId?: string; note?: string }
export async function addPayment(id: string, input: PaymentInput) {
  return withTransaction(async () => {
    const doc = await model().findOne({ recordId: id }, null, sess())
    if (!doc) throw notFound('GST invoice')
    if (doc.status !== 'Approved') throw conflict('Payments are recorded against approved GST invoices only', 'INVALID_STATE')
    if (input.amount <= 0) throw badRequest('Payment amount must be greater than 0', undefined, 'INVALID_AMOUNT')
    const rec = doc.toObject()
    const payments = [...paymentsOf(rec)]
    const sum = summarize(rec)
    if (input.amount > sum.outstanding) throw badRequest(`Payment exceeds the outstanding amount (${sum.outstanding} paise)`, { outstanding: sum.outstanding }, 'OVERPAID')
    if (payments.some((p) => !p.voided && p.utr && p.utr === input.utr)) throw conflict(`UTR ${input.utr} is already recorded on this invoice`, 'DUPLICATE_UTR')
    await requireFiles([input.proofFileId])
    const a = currentActor()
    const p: GstPayment = { paymentId: await nextId('GSTPAY', 5), amount: input.amount, date: input.date, utr: input.utr, proofFileId: input.proofFileId, note: input.note, by: a.userId, byName: a.name, at: new Date() }
    payments.push(p)
    const r = applyDerived(doc, payments)
    doc.trail.push(trail(`Payment recorded: ${(input.amount / 100).toFixed(2)} (UTR ${input.utr})`, input.note))
    if (r.reconciledNow) doc.trail.push(trail('Reconciled: fully paid'))
    await doc.save(sess())
    await audit({ entity: 'Finance:gst-invoices', ref: id, action: 'GST invoice payment recorded', detail: `${p.paymentId} ${input.amount} paise UTR ${input.utr}`, after: { payment: p, paymentStatus: r.status, paid: r.paid } })
    return { payment: p, summary: summarize(doc.toObject()), payments }
  })
}

export async function voidPayment(id: string, paymentId: string, reason: string) {
  return withTransaction(async () => {
    const doc = await model().findOne({ recordId: id }, null, sess())
    if (!doc) throw notFound('GST invoice')
    const payments = paymentsOf(doc.toObject()).map((p) => ({ ...p }))
    const p = payments.find((x) => x.paymentId === paymentId)
    if (!p) throw notFound('Payment')
    if (p.voided) throw conflict('Payment is already reversed', 'INVALID_STATE')
    const a = currentActor()
    p.voided = { reason, by: a.userId, byName: a.name, at: new Date() }
    const r = applyDerived(doc, payments)
    doc.trail.push(trail(`Payment reversed: ${paymentId}`, reason))
    await doc.save(sess())
    await audit({ entity: 'Finance:gst-invoices', ref: id, action: 'GST invoice payment reversed', detail: reason, after: { paymentId, paymentStatus: r.status, paid: r.paid } })
    return { summary: summarize(doc.toObject()), payments }
  })
}
