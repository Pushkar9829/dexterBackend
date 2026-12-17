// Franchise self-service for RP (receipt-paper) rolls — client UAT process sheet 14.12.2026 ("RP Rolls — Mobile App +
// CRM Executive"). The franchise asks for paper rolls for one of its own ATMs in the app and follows the status; the
// request is a row in the same rp_rolls register the CRM page (/operations/rp-rolls) shows, with delivery status
// 'Pending' and no courier details yet. The dak desk then fills challan / courier / docket / dispatch date through
// PATCH /ops-intel/rp-rolls/:id as for any dispatch. Mounted at /my/rp-rolls (Franchisee only, own sites only).
import { Router } from 'express'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { conflict } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { requireAppAccess } from '../access/enforce.js'
import { RP_DELIVERY_STATUSES, RpRoll } from './model.js'
import { assertOwnSite, franchiseName, frScope, hist, resolveSite, todayIso } from './shared.js'

export const rpSelfRouter = Router()
const HIDE = { _id: 0, deleted: 0, deletedAt: 0, deletedBy: 0, deleteReason: 0, createdBy: 0 } as const

const listQuery = paginationQuery.extend({ atmId: z.string().trim().toUpperCase().max(40).optional(), deliveryStatus: z.enum(RP_DELIVERY_STATUSES).optional() })
/** Own franchise's RP roll rows: its requests and every dispatch recorded for its ATMs. */
rpSelfRouter.get('/', validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(RpRoll, { deleted: { $ne: true }, ...frScope(req), ...pickFilters(q, ['atmId', 'deliveryStatus']) }, q, { defaultSort: '-createdAt', projection: HIDE as any }))
})

const requestBody = z.object({
  atmId: z.string().trim().min(1).max(40),
  rolls: z.number().int().min(1).max(50).default(1),
  note: z.string().trim().max(500).optional(),
}).strict()
/**
 * RBAC: the request checks the key · action the app shows the button on (ops.rp-rolls · Request) through the flag —
 * legacy / shadow = today's rule (every franchise user; the /my router already admits franchise users only), new = the
 * Super Admin's grant of ops.rp-rolls · Request.
 */
const RP_REQUEST = requireAppAccess('ops.rp-rolls', 'Request', () => true)
rpSelfRouter.post('/', RP_REQUEST, validate({ body: requestBody }), async (req, res) => {
  const b = req.valid.body
  const out = await withTransaction(async () => {
    const s = await resolveSite(b.atmId)
    assertOwnSite(req, s)
    // one open request per ATM: a second tap while the first is still waiting for dispatch is a duplicate
    const open = await RpRoll.findOne({ atmId: s.atmId, source: 'Franchise App', deliveryStatus: 'Pending', docketNo: '', deleted: { $ne: true } }, { rpId: 1 }, sess()).lean()
    if (open) throw conflict(`${s.atmId} already has an open RP roll request (${open.rpId}) waiting for dispatch`, 'RP_REQUEST_OPEN', { rpId: open.rpId })
    const actor = currentActor()
    const rpId = await nextId('RPR', 5)
    const [r] = await RpRoll.create(
      [{
        rpId, atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseeName: await franchiseName(s.frId), hubLocation: '', frAddressWithPin: `${s.address}, ${s.district}, ${s.state} ${s.pin}`, frNumber: '',
        state: s.state, pinCode: s.pin, despatchChallanNo: '', courierName: '', docketNo: '', rolls: b.rolls, dispatchDate: '', deliveryStatus: 'Pending', deliveryStatusDate: '', remarks: '',
        source: 'Franchise App', requestedDate: todayIso(), requestedBy: actor.name, requestNote: b.note ?? '', createdBy: actor.userId, history: [hist(`Requested ${b.rolls} roll(s) from the franchise app`)],
      }],
      sess(),
    )
    await audit({ entity: 'RpRoll', ref: rpId, action: 'RP rolls requested (franchise app)', after: r!.toObject() })
    return RpRoll.findOne({ rpId }, HIDE, sess()).lean()
  })
  res.status(201).json(out)
})
