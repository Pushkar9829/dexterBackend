// Courier → Site Closure sync: when a cheque-return outward dak changes delivery status, the closure's cheque returns,
// the original cheque record (Legal › Cheque Records) and the closure status update in the same transaction.
// Imported by courier/routes.ts — keep this file free of courier imports (no cycle).
import { sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { audit } from '../audit/service.js'
import { LegalCheque } from '../legal/model.js'
import { istDay, refreshDerived, SiteClosure, type ReturnStatus } from './model.js'

type DakLite = { dakId: string; deliveryStatus: string; deliveredAt?: Date; returnReason?: string }

const RETURN_OF: Record<string, ReturnStatus | undefined> = { Dispatched: 'Return Dispatched', 'In Transit': 'In Transit', Delivered: 'Returned to FR', Returned: 'Dak Returned' }

/** Write a cheque entry's return state on its LegalCheque record (+ a legal event on the record's history). */
export async function setChequeReturnState(
  chequeRecordId: string,
  sn: number,
  state: { status: ReturnStatus; closureId: string; dakId: string; awb: string; courier: string; dispatchDate: string; sentBy: string; deliveredOn?: string },
  note: string,
) {
  const rec = await LegalCheque.findOne({ chequeId: chequeRecordId }, null, sess())
  if (!rec) return
  const e = rec.chequeEntries.find((x) => x.sn === sn)
  if (!e) return
  e.return = { ...state, updatedAt: new Date() }
  rec.markModified('chequeEntries')
  rec.updatedBy = currentActor().userId
  await rec.save(sess())
  // lazy: legal/service pulls the sites graph; courier routes import this file at start-up
  const { logEvent } = await import('../legal/service.js')
  await logEvent({ ref: rec.chequeId, siteId: rec.siteId, event: 'Cheque return', outcome: state.status, context: `Cheque ${e.chequeNumber} · ${note}`, source: 'Workspace' })
}

export async function syncClosureFromDak(dak: DakLite) {
  const c = await SiteClosure.findOne({ 'chequeReturns.dakId': dak.dakId }, null, sess())
  if (!c) return null
  const status = RETURN_OF[dak.deliveryStatus]
  if (!status) return null
  const deliveredOn = dak.deliveryStatus === 'Delivered' && dak.deliveredAt ? istDay(new Date(dak.deliveredAt)) : undefined
  const before = { status: c.status, returns: c.chequeReturns.filter((r) => r.dakId === dak.dakId).map((r) => ({ chequeNumber: r.chequeNumber, status: r.status })) }
  const by = currentActor().name || 'System'
  let n = 0
  for (const r of c.chequeReturns) {
    if (r.dakId !== dak.dakId || r.status === status) continue
    r.status = status
    if (deliveredOn) r.deliveredOn = deliveredOn
    if (status === 'Dak Returned') r.returnReason = dak.returnReason
    n++
    await setChequeReturnState(r.chequeRecordId, r.sn, { status, closureId: c.closureId, dakId: r.dakId, awb: r.awb, courier: r.courier, dispatchDate: r.dispatchDate, sentBy: r.sentBy, deliveredOn: r.deliveredOn }, `${c.closureId} · dak ${dak.dakId} ${dak.deliveryStatus}`)
  }
  if (!n) return c.toObject()
  c.markModified('chequeReturns')
  c.timeline.push({ at: new Date(), by, action: `Dak ${dak.dakId} ${dak.deliveryStatus}`, note: `${n} cheque(s) → ${status}${deliveredOn ? ` on ${deliveredOn}` : ''}${dak.returnReason ? ` · ${dak.returnReason}` : ''}` })
  refreshDerived(c, by)
  await c.save(sess())
  await audit({ entity: 'SiteClosure', ref: c.closureId, action: `Cheque return synced from postal (${dak.deliveryStatus})`, before, after: { status: c.status, returns: c.chequeReturns.filter((r) => r.dakId === dak.dakId).map((r) => ({ chequeNumber: r.chequeNumber, status: r.status, deliveredOn: r.deliveredOn })) } })
  return c.toObject()
}
