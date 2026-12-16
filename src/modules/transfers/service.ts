// Transfers & portability (§6) and franchise exit (§27) — approval chain with final Super Admin approval,
// remap on completion, mapping history preserved.
import { assertAccess } from '../access/enforce.js'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { COMPANY, Franchise, type FranchiseDoc, type ParentRef, type Tier } from '../franchises/model.js'
import { ALLOWED_PARENT, remapParent, resolveParent } from '../franchises/service.js'
import { Site } from '../sites/model.js'
import { assertNotOwnRecord, emitWorkflow } from '../workflow/service.js'
import { Exit, NETWORK_TYPES, TRANSFER_STAGES, Transfer, type TransferDoc, type TransferType } from './model.js'
import { TEAM_LEADERS } from '../../seed/frontendData.js'

const actorTrail = () => {
  const a = currentActor()
  return { by: a.name, userId: a.userId }
}
const log = (text: string) => ({ at: new Date(), by: currentActor().name, text })

async function loadTransfer(transferId: string) {
  const t = await Transfer.findOne({ transferId }, null, sess())
  if (!t) throw notFound('Transfer')
  return t
}
function assertOpen(t: { status: string }) {
  if (t.status === 'Completed' || t.status === 'Rejected') throw conflict(`Transfer is already ${t.status.toLowerCase()}`, 'INVALID_STATE')
}
function assertStage(t: { stage: number }, stage: number) {
  if (t.stage !== stage) throw conflict(`Transfer is at stage "${TRANSFER_STAGES[t.stage]}", expected "${TRANSFER_STAGES[stage]}"`, 'INVALID_STAGE', { stage: t.stage, expected: stage })
}

/** Expected tier of the subject for each transfer type. */
const SUBJECT_TIER: Record<TransferType, Tier | 'Team Leader'> = {
  'MF to MF': 'Master', 'SMF to SMF': 'Super Master', 'SMF to Team Leader': 'Super Master', 'SMF to Company': 'Super Master', 'MF to Company': 'Master', 'FR to FR/MF': 'Franchise', 'Team Leader to Company': 'Team Leader',
}

export type CreateTransferInput = {
  type: TransferType
  subjectIds: string[]
  scope: TransferDoc['scope']
  next: { kind: ParentRef['kind']; id?: string }
  siteIds?: string[]
  memberIds?: string[]
  targetFrId?: string
  reason: string
  effectiveDate: string
  documents?: { requestLetter?: string; supporting?: string[] }
  emailRef?: string
  correspondence?: string
}

export async function createTransfer(input: CreateTransferInput) {
  return withTransaction(async () => {
    const want = SUBJECT_TIER[input.type]
    let current: ParentRef = COMPANY
    const subjects: FranchiseDoc[] = []
    if (want === 'Team Leader') {
      const tl = TEAM_LEADERS.find((t) => t.id === input.subjectIds[0])
      if (!tl || input.subjectIds.length !== 1) throw badRequest('Team Leader transfer needs exactly one Team Leader id', undefined, 'INVALID_SUBJECT')
      current = { kind: 'Team Leader', id: tl.id, name: tl.name }
    } else {
      for (const id of input.subjectIds) {
        const f = await Franchise.findOne({ frId: id }, null, sess()).lean()
        if (!f) throw badRequest(`Franchise ${id} not found`, undefined, 'INVALID_SUBJECT')
        if (f.tier !== want) throw badRequest(`${input.type} needs a ${want} subject; ${id} is ${f.tier}`, undefined, 'INVALID_SUBJECT')
        if (f.status === 'Exited') throw badRequest(`Franchise ${id} has exited`, undefined, 'INVALID_SUBJECT')
        const open = await Transfer.findOne({ subjectIds: id, status: { $in: ['Pending', 'Under Review', 'Approved'] } }, { transferId: 1 }, sess()).lean()
        if (open) throw conflict(`Franchise ${id} already has an open transfer (${open.transferId})`, 'TRANSFER_OPEN')
        subjects.push(f)
      }
      current = subjects[0]!.parent
    }
    // SMF + scope "MF": the MFs that move must be live MFs mapped to that SMF.
    const memberIds = [...new Set(input.memberIds ?? [])]
    if (memberIds.length) {
      if (want !== 'Super Master' || input.scope !== 'MF' || input.subjectIds.length !== 1) throw badRequest('memberIds apply only to an SMF transfer with scope "MF" (one SMF)', undefined, 'INVALID_MEMBERS')
      const ok = await Franchise.countDocuments({ frId: { $in: memberIds }, tier: 'Master', 'parent.id': input.subjectIds[0], status: { $ne: 'Exited' } }).session(sess().session ?? null)
      if (ok !== memberIds.length) throw badRequest(`Every MF to move must be an active MF of ${input.subjectIds[0]}`, undefined, 'INVALID_MEMBERS')
    }
    // validate the target parent against the tier that will actually be re-parented
    const network = NETWORK_TYPES.includes(input.type) || input.scope === 'Entire Network'
    let next: ParentRef
    if (input.scope === 'Selected Sites') {
      if (!input.siteIds?.length || !input.targetFrId) throw badRequest('Selected Sites transfers need siteIds and targetFrId', undefined, 'INVALID_SCOPE')
      const target = await Franchise.findOne({ frId: input.targetFrId, tier: 'Franchise' }, null, sess()).lean()
      if (!target || target.status === 'Exited') throw badRequest('Target franchise not found', undefined, 'INVALID_TARGET')
      const sites = await Site.countDocuments({ siteId: { $in: input.siteIds }, frId: { $in: input.subjectIds } }).session(sess().session ?? null)
      if (sites !== input.siteIds.length) throw badRequest('All sites must belong to the subject franchise(s)', undefined, 'INVALID_SITES')
      next = { kind: 'Company', id: target.frId, name: target.name }
    } else if (network) {
      next = input.next.kind === 'Company' ? COMPANY : await resolveParent(input.next.kind === 'SMF' ? 'Master' : 'Franchise', input.next)
    } else {
      next = await resolveParent(want as Tier, input.next)
    }
    const a = actorTrail()
    const [t] = await Transfer.create(
      [{
        transferId: await nextId('TRF', 4, 1046), type: input.type, requestedOn: new Date(), requestedBy: a.by, requestedByUserId: a.userId, subjectIds: input.subjectIds, siteIds: input.siteIds ?? [], memberIds,
        targetFrId: input.targetFrId, scope: input.scope, current, next, reason: input.reason, effectiveDate: input.effectiveDate,
        documents: { requestLetter: input.documents?.requestLetter, supporting: input.documents?.supporting ?? [] }, emailRef: input.emailRef, correspondence: input.correspondence,
        crmVerified: false, newParentAccepted: false, nocOverride: false, stage: 1, status: 'Pending', log: [log('Transfer request raised')],
      }],
      sess(),
    )
    await audit({ entity: 'Transfer', ref: t!.transferId, action: 'Transfer requested', after: t!.toObject() })
    await emitWorkflow({ module: 'Franchise', event: 'Submit', refId: t!.transferId, frId: input.subjectIds[0], vars: { Franchise_Name: subjects[0]?.name ?? current.name, Current_Status: 'NOC pending' }, nextAction: { title: `Collect NOC for transfer ${t!.transferId}`, dueHours: 72 } })
    return t!.toObject()
  })
}

export async function submitNoc(transferId: string, noc: string) {
  return withTransaction(async () => {
    const t = await loadTransfer(transferId)
    assertOpen(t)
    assertStage(t, 1)
    const before = t.toObject()
    t.documents.noc = noc
    t.stage = 2
    t.log.push(log(`NOC submitted (${noc})`))
    await t.save(sess())
    await audit({ entity: 'Transfer', ref: transferId, action: 'NOC submitted', before, after: t.toObject() })
    await emitWorkflow({ module: 'Franchise', event: 'Submit', refId: transferId, vars: { Current_Status: 'NOC submitted' }, nextAction: { title: `New parent acceptance for ${transferId}`, dueHours: 72 } })
    return t.toObject()
  })
}

/** Super Admin / Director may transfer without an NOC (§3.4). */
export async function overrideNoc(transferId: string, reason: string) {
  return withTransaction(async () => {
    const t = await loadTransfer(transferId)
    assertOpen(t)
    if (t.stage > 1) throw conflict('NOC stage already passed', 'INVALID_STAGE')
    const before = t.toObject()
    t.nocOverride = true
    t.stage = 2
    t.log.push(log(`NOC requirement overridden: ${reason}`))
    await t.save(sess())
    await audit({ entity: 'Transfer', ref: transferId, action: 'NOC overridden', detail: reason, before, after: t.toObject() })
    return t.toObject()
  })
}

export async function acceptByNewParent(transferId: string, remark?: string) {
  return withTransaction(async () => {
    const t = await loadTransfer(transferId)
    assertOpen(t)
    assertStage(t, 2)
    const before = t.toObject()
    t.newParentAccepted = true
    t.stage = 3
    t.log.push(log(`New parent acceptance recorded${remark ? `: ${remark}` : ''}`))
    await t.save(sess())
    await audit({ entity: 'Transfer', ref: transferId, action: 'New parent accepted', before, after: t.toObject() })
    await emitWorkflow({ module: 'Franchise', event: 'Verify', refId: transferId, vars: { Current_Status: 'Awaiting CRM / Admin verification' }, nextAction: { title: `Verify transfer ${transferId}`, dueHours: 48 } })
    return t.toObject()
  })
}

/** CRM / Admin verification — maker-checker: the requester cannot verify. */
export async function verifyTransfer(transferId: string, remark?: string) {
  return withTransaction(async () => {
    const t = await loadTransfer(transferId)
    assertOpen(t)
    assertStage(t, 3)
    assertNotOwnRecord({ requestedBy: t.requestedByUserId }, 'a transfer')
    const before = t.toObject()
    const a = actorTrail()
    t.crmVerified = true
    t.crmVerifiedBy = a.by
    t.crmVerifiedByUserId = a.userId
    t.stage = 4
    t.status = 'Under Review'
    t.log.push(log(`CRM / Admin verified${remark ? `: ${remark}` : ''}`))
    await t.save(sess())
    await audit({ entity: 'Transfer', ref: transferId, action: 'Transfer verified', before, after: t.toObject() })
    await emitWorkflow({ module: 'Franchise', event: 'Verify', refId: transferId, vars: { Current_Status: 'Final approval pending (Super Admin)' }, nextAction: { title: `Final approval for transfer ${transferId}`, ownerId: 'EMP-001', dueHours: 48, priority: 'High' } })
    return t.toObject()
  })
}

/** Re-parent `targets` (or, when a target's tier cannot sit under `next`, its children) and return the ids moved. */
async function remapNetwork(parentIds: string[], next: ParentRef, reason: string, opts: { approvedBy: string; transferId?: string }) {
  const moved: string[] = []
  for (const pid of parentIds) {
    const children = await Franchise.find({ 'parent.id': pid, status: { $ne: 'Exited' } }, null, sess()).lean()
    for (const c of children) {
      if (ALLOWED_PARENT[c.tier].includes(next.kind)) {
        if (c.parent.id === next.id && c.parent.kind === next.kind) continue
        await remapParent(c.frId, next, reason, opts)
        moved.push(c.frId)
      } else moved.push(...(await remapNetwork([c.frId], next, reason, opts)))
    }
  }
  return moved
}

/** Final approval — Super Admin only (routeBlock), maker-checker, applies the new mapping atomically. */
export async function approveTransfer(transferId: string, remark: string) {
  return withTransaction(async () => {
    const t = await loadTransfer(transferId)
    assertOpen(t)
    assertStage(t, 4)
    if (!t.crmVerified) throw conflict('Transfer must be verified first', 'NOT_VERIFIED')
    if (!t.documents.noc && !t.nocOverride) throw conflict('NOC missing (or Super Admin override required)', 'NOC_REQUIRED')
    assertNotOwnRecord({ requestedBy: t.requestedByUserId }, 'a transfer')
    const before = t.toObject()
    const a = actorTrail()
    const opts = { approvedBy: a.by, transferId }
    const reason = `Transfer ${transferId} (${t.type}): ${t.reason}`
    const remapped: string[] = []
    const sitesMoved: string[] = []
    if (t.scope === 'Selected Sites') {
      for (const siteId of t.siteIds) {
        const s = await Site.findOne({ siteId }, null, sess())
        if (!s) continue
        s.franchiseHistory.push({ from: s.frId, to: t.targetFrId!, at: new Date(), by: a.by, transferId, reason: t.reason })
        s.frId = t.targetFrId!
        await s.save(sess())
        sitesMoved.push(siteId)
      }
    } else if (t.memberIds?.length) {
      // Only the selected MFs move: each MF itself when it may sit under the new parent, else its own network.
      for (const id of t.memberIds) {
        const m = await Franchise.findOne({ frId: id }, { tier: 1, status: 1, parent: 1 }, sess()).lean()
        if (!m || m.status === 'Exited') continue
        if (ALLOWED_PARENT[m.tier].includes(t.next.kind)) {
          if (m.parent.id === t.next.id && m.parent.kind === t.next.kind) continue
          await remapParent(id, t.next, reason, opts)
          remapped.push(id)
        } else remapped.push(...(await remapNetwork([id], t.next, reason, opts)))
      }
    } else if (NETWORK_TYPES.includes(t.type) || t.scope === 'Entire Network') {
      const parents = t.type === 'Team Leader to Company' ? [t.current.id] : t.subjectIds
      remapped.push(...(await remapNetwork(parents, t.next, reason, opts)))
    } else {
      for (const id of t.subjectIds) {
        await remapParent(id, t.next, reason, opts)
        remapped.push(id)
      }
    }
    t.adminApproval = { by: a.by, userId: a.userId, at: new Date(), decision: 'Approved', remark }
    t.stage = 6
    t.status = 'Completed'
    t.result = { remapped, sitesMoved }
    t.log.push(log(`Final approval by ${a.by}; new mapping applied to ${remapped.length} franchise(s)${sitesMoved.length ? ` and ${sitesMoved.length} site(s)` : ''}; history preserved`))
    await t.save(sess())
    await audit({ entity: 'Transfer', ref: transferId, action: 'Transfer approved & completed', detail: remark, before, after: t.toObject() })
    await emitWorkflow({ module: 'Franchise', event: 'Approve', refId: transferId, vars: { Current_Status: 'Completed', Approver_Name: a.by } })
    return t.toObject()
  })
}

export async function rejectTransfer(transferId: string, remark: string) {
  return withTransaction(async () => {
    const t = await loadTransfer(transferId)
    assertOpen(t)
    assertNotOwnRecord({ requestedBy: t.requestedByUserId }, 'a transfer')
    const before = t.toObject()
    const a = actorTrail()
    t.adminApproval = { by: a.by, userId: a.userId, at: new Date(), decision: 'Rejected', remark }
    t.status = 'Rejected'
    t.log.push(log(`Rejected: ${remark}`))
    await t.save(sess())
    await audit({ entity: 'Transfer', ref: transferId, action: 'Transfer rejected', detail: remark, before, after: t.toObject() })
    await emitWorkflow({ module: 'Franchise', event: 'Reject', refId: transferId, vars: { Current_Status: 'Rejected' } })
    return t.toObject()
  })
}

// ── Exits ───────────────────────────────────────────────────────────────
export async function requestExit(input: { frId: string; reason: string; networkTo?: { kind: ParentRef['kind']; id?: string }; effectiveDate?: string; remark?: string }) {
  return withTransaction(async () => {
    const f = await Franchise.findOne({ frId: input.frId }, null, sess()).lean()
    if (!f) throw notFound('Franchise')
    if (f.status === 'Exited') throw conflict('Franchise already exited', 'FRANCHISE_EXITED')
    if (await Exit.findOne({ frId: input.frId, status: { $in: ['Requested', 'Under Review', 'Approved'] } }, null, sess())) throw conflict('An exit request is already open', 'EXIT_OPEN')
    const childTier: Tier | undefined = f.tier === 'Super Master' ? 'Master' : f.tier === 'Master' ? 'Franchise' : undefined
    const networkTo = childTier && input.networkTo ? await resolveParent(childTier, input.networkTo) : childTier ? COMPANY : undefined
    const a = actorTrail()
    const [e] = await Exit.create(
      [{ exitId: await nextId('EXT', 4, 202), frId: f.frId, tier: f.tier, requestedOn: new Date(), requestedBy: a.by, requestedByUserId: a.userId, reason: input.reason, effectiveDate: input.effectiveDate, remark: input.remark || undefined, networkTo, settlementCleared: false, documentsReturned: false, nocIssued: false, status: 'Requested', log: [log('Exit requested')] }],
      sess(),
    )
    await audit({ entity: 'Exit', ref: e!.exitId, action: 'Exit requested', after: e!.toObject() })
    await emitWorkflow({ module: 'Franchise', event: 'Submit', refId: e!.exitId, frId: f.frId, vars: { Franchise_Name: f.name, Current_Status: 'Exit requested' }, nextAction: { title: `Exit checklist for ${f.name}`, dueHours: 120 } })
    return e!.toObject()
  })
}

export async function updateExitChecklist(exitId: string, patch: { settlementCleared?: boolean; documentsReturned?: boolean; nocIssued?: boolean }) {
  return withTransaction(async () => {
    const e = await Exit.findOne({ exitId }, null, sess())
    if (!e) throw notFound('Exit request')
    if (!['Requested', 'Under Review'].includes(e.status)) throw conflict(`Exit is ${e.status}`, 'INVALID_STATE')
    const before = e.toObject()
    Object.assign(e, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)))
    e.status = 'Under Review'
    e.log.push(log(`Checklist updated: ${Object.entries(patch).map(([k, v]) => `${k}=${v}`).join(', ')}`))
    await e.save(sess())
    await audit({ entity: 'Exit', ref: exitId, action: 'Exit checklist updated', before, after: e.toObject() })
    return e.toObject()
  })
}

/** Final exit approval — Super Admin only, maker-checker; remaps the network, franchise → Exited, history kept. */
export async function approveExit(exitId: string, remark: string) {
  return withTransaction(async () => {
    const e = await Exit.findOne({ exitId }, null, sess())
    if (!e) throw notFound('Exit request')
    if (!['Requested', 'Under Review'].includes(e.status)) throw conflict(`Exit is ${e.status}`, 'INVALID_STATE')
    if (!e.settlementCleared || !e.documentsReturned || !e.nocIssued) throw conflict('Settlement, document return and NOC must all be completed first', 'EXIT_CHECKLIST_INCOMPLETE')
    assertNotOwnRecord({ requestedBy: e.requestedByUserId }, 'an exit request')
    const before = e.toObject()
    const a = actorTrail()
    const remapped = e.networkTo ? await remapNetwork([e.frId], e.networkTo, `Exit ${exitId}: ${e.reason}`, { approvedBy: a.by }) : []
    const f = await Franchise.findOne({ frId: e.frId }, null, sess())
    if (!f) throw notFound('Franchise')
    f.statusHistory.push({ at: new Date(), from: f.status, to: 'Exited', by: a.by, reason: `Exit ${exitId}: ${e.reason}` })
    f.status = 'Exited'
    await f.save(sess())
    e.status = 'Exited'
    e.approvedBy = a.by
    e.approvedByUserId = a.userId
    e.decidedAt = new Date()
    e.result = { remapped }
    e.log.push(log(`Exit approved: ${remark}; ${remapped.length} franchise(s) remapped`))
    await e.save(sess())
    await audit({ entity: 'Exit', ref: exitId, action: 'Exit approved – franchise exited', detail: remark, before, after: e.toObject() })
    await emitWorkflow({ module: 'Franchise', event: 'Approve', refId: exitId, frId: e.frId, vars: { Franchise_Name: f.name, Current_Status: 'Exited' } })
    return e.toObject()
  })
}

export async function rejectExit(exitId: string, remark: string) {
  return withTransaction(async () => {
    const e = await Exit.findOne({ exitId }, null, sess())
    if (!e) throw notFound('Exit request')
    if (!['Requested', 'Under Review'].includes(e.status)) throw conflict(`Exit is ${e.status}`, 'INVALID_STATE')
    assertNotOwnRecord({ requestedBy: e.requestedByUserId }, 'an exit request')
    const before = e.toObject()
    e.status = 'Rejected'
    e.decidedAt = new Date()
    e.approvedBy = currentActor().name
    e.log.push(log(`Rejected: ${remark}`))
    await e.save(sess())
    await audit({ entity: 'Exit', ref: exitId, action: 'Exit rejected', detail: remark, before, after: e.toObject() })
    await emitWorkflow({ module: 'Franchise', event: 'Reject', refId: exitId, frId: e.frId, vars: { Current_Status: 'Rejected' } })
    return e.toObject()
  })
}

/** Final approval right (catalogue key franchise.transfer-final-approval · Approve; legacy: Super Admin). */
export const assertSuperAdmin = () => assertAccess(currentActor(), 'franchise.transfer-final-approval', 'Approve', { message: 'Only Super Admin can give the final approval.', code: 'SUPER_ADMIN_ONLY' })
