import { nextSeq } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { assertMaster } from '../../lib/masters.js'
import { audit } from '../audit/service.js'
import { COMPANY, DOSSIER_KEYS, DOSSIER_STRUCT_KEYS, Franchise, TIER_CODE, type EntityType, type FranchiseDoc, type NetworkStatus, type ParentRef, type Tier } from './model.js'
import { STATE_CODE, TEAM_LEADERS } from '../../seed/frontendData.js'
import { applyProfile, auditView, type ProfilePatch } from './profile.js'

export const ALLOWED_PARENT: Record<Tier, ParentRef['kind'][]> = {
  'Super Master': ['Company'],
  Master: ['SMF', 'Company'],
  Franchise: ['MF', 'Team Leader', 'Company', 'SMF'],
}

/** Resolve and validate a parent reference (kind must fit the tier; SMF / MF must exist and be usable). */
export async function resolveParent(tier: Tier, ref: { kind: ParentRef['kind']; id?: string }): Promise<ParentRef> {
  if (!ALLOWED_PARENT[tier].includes(ref.kind)) throw badRequest(`A ${tier} cannot be mapped under ${ref.kind}`, undefined, 'INVALID_PARENT')
  if (ref.kind === 'Company') return COMPANY
  if (!ref.id) throw badRequest('Parent id is required', undefined, 'INVALID_PARENT')
  if (ref.kind === 'Team Leader') {
    const tl = TEAM_LEADERS.find((t) => t.id === ref.id)
    if (!tl) throw badRequest(`Team Leader ${ref.id} not found`, undefined, 'INVALID_PARENT')
    return { kind: 'Team Leader', id: tl.id, name: tl.name }
  }
  const p = await Franchise.findOne({ frId: ref.id }, { frId: 1, name: 1, tier: 1, status: 1 }, sess()).lean()
  const wantTier: Tier = ref.kind === 'SMF' ? 'Super Master' : 'Master'
  if (!p || p.tier !== wantTier) throw badRequest(`${ref.kind} ${ref.id} not found`, undefined, 'INVALID_PARENT')
  if (p.status === 'Exited' || p.status === 'Suspended') throw badRequest(`${ref.kind} ${ref.id} is ${p.status}`, undefined, 'INVALID_PARENT')
  return { kind: ref.kind, id: p.frId, name: p.name }
}

export type CreateFranchiseInput = Pick<FranchiseDoc, 'name' | 'tier' | 'state' | 'city'> & {
  atms?: number; entity?: EntityType; parent: { kind: ParentRef['kind']; id?: string }; agreementNo?: string; agreementDate?: string; agreementValidTill?: string;
  reportingManager?: string; assignedTeam?: string; contactEmail?: string; contactMobile?: string
  /** From an application: the franchisee as owner and the application's maker as creator (not the approving admin). */
  owner?: string; createdBy?: string
  /** Approval copy of the application form (onboarding provisionNetwork); callers validate these. */
  dossier?: FranchiseDoc['dossier']; bank?: FranchiseDoc['bank']; pan?: string; gstin?: string; registeredAddress?: string; pin?: string
}

/** Sumit 8d8afe2 "146 Dexter ERP User ID" — system provisioned, DXT-<state code>-<SMF|MF|FR><4-digit no.>. */
async function newErpUserId(tier: Tier, state: string) {
  const prefix = `${TIER_CODE[tier]}`
  const sc = STATE_CODE[state] ?? 'IN'
  let id = ''
  do id = `DXT-${sc}-${prefix}${String(await nextSeq(`ERPID-${prefix}`, 100)).padStart(4, '0')}`
  while (await Franchise.exists({ 'dossier.dexterErpUserId': id }).session(sess().session ?? null))
  return id
}

/** Give every franchise without one its ERP User ID (API startup; idempotent). Returns how many were set. */
export async function provisionMissingErpIds(): Promise<number> {
  let n = 0
  try {
    const missing = await Franchise.find({ $or: [{ 'dossier.dexterErpUserId': { $exists: false } }, { 'dossier.dexterErpUserId': '' }] }, { frId: 1, tier: 1, state: 1 }).lean()
    for (const f of missing) {
      const id = await newErpUserId(f.tier, f.state)
      const r = await Franchise.updateOne({ frId: f.frId, $or: [{ 'dossier.dexterErpUserId': { $exists: false } }, { 'dossier.dexterErpUserId': '' }] }, { $set: { 'dossier.dexterErpUserId': id } })
      n += r.modifiedCount
    }
    if (n) logger.info({ count: n }, 'franchises: provisioned Dexter ERP User IDs')
  } catch (err) {
    logger.error({ err }, 'franchises: ERP User ID provisioning failed')
  }
  return n
}

export async function createFranchise(input: CreateFranchiseInput) {
  return withTransaction(async () => {
    const parent = await resolveParent(input.tier, input.parent)
    const sc = STATE_CODE[input.state] ?? 'XX'
    let frId = ''
    do frId = `FR-${sc}-${String(await nextSeq(`FRID-${sc}`, 99_000)).padStart(5, '0')}`
    while (await Franchise.exists({ frId }).session(sess().session ?? null))
    const n = await nextSeq(`CODE-${TIER_CODE[input.tier]}`, input.tier === 'Franchise' ? 11_074 : input.tier === 'Master' ? 186 : 24)
    const code = input.tier === 'Franchise' ? `FR-${n}` : `${TIER_CODE[input.tier]}-${String(n).padStart(4, '0')}`
    const dexterErpUserId = await newErpUserId(input.tier, input.state)
    const actor = currentActor()
    const [f] = await Franchise.create(
      [{
        ...input, dossier: { ...(input.dossier ?? {}), dexterErpUserId }, frId, code, partnerCode: `PC-${sc}-NEW`, parent, atms: input.atms ?? 0, kyc: 'Pending', status: 'Pending Approval', owner: input.owner || actor.name, entity: input.entity ?? 'Individual', nocPending: false,
        mappingHistory: [{ id: `MAP-${frId}-0`, to: parent, at: new Date(), by: actor.name, reason: 'Created' }], entityHistory: [], statusHistory: [], createdBy: input.createdBy || actor.userId,
      }],
      sess(),
    )
    await audit({ entity: 'Franchise', ref: frId, action: 'Franchise created', after: f!.toObject() })
    return f!.toObject()
  })
}

const EDITABLE = ['name', 'city', 'state', 'atms', 'entity', 'agreementNo', 'agreementDate', 'agreementValidTill', 'nocPending', 'reportingManager', 'assignedTeam', 'contactEmail', 'contactMobile', 'kyc'] as const
export type UpdateFranchiseInput = Partial<Pick<FranchiseDoc, (typeof EDITABLE)[number]>> & ProfilePatch & { dossier?: FranchiseDoc['dossier'] }

type AtmRowLike = { siteType?: string }
/** ATM table "Site type" comes from the admin-editable 'atmLocationTypes' master; values already on the record stay valid. */
async function checkDossierMasters(f: any, p?: FranchiseDoc['dossier']) {
  if (!p) return
  const cur = (f.dossier?.toObject?.() ?? f.dossier ?? {}) as Record<string, AtmRowLike[] | undefined>
  for (const k of ['nearestAtms', 'hitachiAtms'] as const) {
    const rows = (p as Record<string, AtmRowLike[] | null | undefined>)[k]
    if (!rows) continue
    const stored = (cur[k] ?? []).map((r) => r?.siteType ?? '').filter(Boolean)
    for (const r of rows) if (r?.siteType) r.siteType = await assertMaster('atmLocationTypes', r.siteType, { allowStored: stored, field: `dossier.${k}.siteType` })
  }
}

/** Merge a dossier patch ('' clears a text field, null a structured one). Returns the changed keys. */
function applyDossier(f: any, p?: FranchiseDoc['dossier']): string[] {
  if (!p) return []
  const cur: Record<string, unknown> = { ...(f.dossier?.toObject?.() ?? f.dossier ?? {}) }
  const changed: string[] = []
  for (const k of DOSSIER_KEYS) {
    if (p[k] === undefined || k === 'dexterErpUserId') continue // 146 is system provisioned
    const v = p[k] || undefined
    if ((cur[k] ?? undefined) !== v) {
      cur[k] = v
      changed.push(k)
    }
  }
  for (const k of DOSSIER_STRUCT_KEYS) {
    if (p[k] === undefined) continue
    const v = p[k] ?? undefined
    if (JSON.stringify(cur[k] ?? null) !== JSON.stringify(v ?? null)) {
      cur[k] = v
      changed.push(k)
    }
  }
  if (changed.length) {
    for (const k of Object.keys(cur)) if (cur[k] === undefined) delete cur[k]
    f.dossier = cur
  }
  return changed
}

/** Edit a franchise (plus the profile extras PAN / GSTIN / address / PIN / bank). The result includes the full account
 * number — routes pass it through viewFranchise(); the audit snapshot is always masked. */
export async function updateFranchise(frId: string, patch: UpdateFranchiseInput) {
  return withTransaction(async () => {
    const f = await Franchise.findOne({ frId }, null, sess()).select('+bank.accountNo')
    if (!f) throw notFound('Franchise')
    if (f.status === 'Exited') throw conflict('An exited franchise cannot be edited', 'FRANCHISE_EXITED')
    const before = f.toObject()
    if (patch.entity && patch.entity !== f.entity) f.entityHistory.push({ at: new Date(), from: f.entity, to: patch.entity, by: currentActor().name })
    for (const k of EDITABLE) if (patch[k] !== undefined) (f as any)[k] = patch[k]
    const profileChanged = applyProfile(f, patch)
    await checkDossierMasters(f, patch.dossier)
    const dossierChanged = applyDossier(f, patch.dossier)
    await f.save(sess())
    const detail = [profileChanged.length ? `Profile: ${profileChanged.join(', ')}` : '', dossierChanged.length ? `Dossier: ${dossierChanged.join(', ')}` : ''].filter(Boolean).join(' · ')
    await audit({ entity: 'Franchise', ref: frId, action: 'Franchise updated', detail: detail || undefined, before: auditView(before), after: auditView(f.toObject()) })
    return f.toObject()
  })
}

const STATUS_FLOW: Record<NetworkStatus, NetworkStatus[]> = {
  Draft: ['Pending Approval', 'Inactive'],
  'Pending Approval': ['Active', 'Draft', 'Inactive'],
  Active: ['Inactive', 'Hold', 'Suspended'],
  Inactive: ['Active', 'Hold'],
  Hold: ['Active', 'Inactive', 'Suspended'],
  Suspended: ['Active', 'Inactive'],
  Exited: [],
}

/** Status changes (Exited only through the exit workflow). */
export async function changeStatus(frId: string, to: NetworkStatus, reason: string) {
  return withTransaction(async () => {
    const f = await Franchise.findOne({ frId }, null, sess())
    if (!f) throw notFound('Franchise')
    if (to === 'Exited') throw badRequest('Use the exit workflow to exit a franchise', undefined, 'USE_EXIT_WORKFLOW')
    if (!STATUS_FLOW[f.status].includes(to)) throw conflict(`Cannot change status from ${f.status} to ${to}`, 'INVALID_TRANSITION', { allowed: STATUS_FLOW[f.status] })
    const from = f.status
    f.status = to
    f.statusHistory.push({ at: new Date(), from, to, by: currentActor().name, reason })
    await f.save(sess())
    await audit({ entity: 'Franchise', ref: frId, action: `Status changed ${from} → ${to}`, detail: reason, before: { status: from }, after: { status: to } })
    return f.toObject()
  })
}

/** Change the current parent; the old mapping is never deleted — it is kept in mappingHistory (§6.3, §24.2). */
export async function remapParent(frId: string, to: ParentRef, reason: string, opts: { approvedBy?: string; transferId?: string } = {}) {
  return withTransaction(async () => {
    const f = await Franchise.findOne({ frId }, null, sess())
    if (!f) throw notFound('Franchise')
    if (f.status === 'Exited') throw conflict('An exited franchise cannot be remapped', 'FRANCHISE_EXITED')
    const parent = await resolveParent(f.tier, to)
    if (parent.id === f.frId) throw badRequest('A franchise cannot be its own parent', undefined, 'INVALID_PARENT')
    if (parent.id === f.parent.id && parent.kind === f.parent.kind) throw conflict('Franchise is already mapped to this parent', 'NO_CHANGE')
    const before = f.parent
    f.mappingHistory.unshift({ id: `MAP-${frId}-${f.mappingHistory.length}`, from: before, to: parent, at: new Date(), by: currentActor().name, reason, ...opts })
    f.parent = parent
    await f.save(sess())
    await audit({ entity: 'Hierarchy', ref: frId, action: 'Parent mapping changed', detail: reason, before: { parent: before }, after: { parent } })
    return f.toObject()
  })
}

export async function childrenOf(parentId: string) {
  return Franchise.find({ 'parent.id': parentId }, { frId: 1, name: 1, tier: 1, code: 1, status: 1, city: 1, state: 1, atms: 1, parent: 1 }, sess()).lean()
}
