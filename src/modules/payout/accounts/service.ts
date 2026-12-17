// Beneficiary accounts (§8) and Team Leader profit sharing (§5.4–5.6).
import { nextId } from '../../../db/counter.js'
import { sess, withTransaction } from '../../../db/transaction.js'
import { currentActor } from '../../../lib/context.js'
import { badRequest, conflict, notFound } from '../../../lib/errors.js'
import { audit } from '../../audit/service.js'
import { assertMaster } from '../../../lib/masters.js'
import { setPayout } from '../../sites/service.js'
import { bindFiles } from '../../files/access.js'
import { StoredFile } from '../../files/model.js'
import { TEAM_LEADERS } from '../../../seed/frontendData.js'
import { assertChecker, monthBounds, overlapsPeriod, pctOf, requireFranchise, requireSiteRef, sitesByAtm, sumP, trail } from '../common.js'
import { getRules } from '../rules/index.js'
import { PayoutBatch, PayoutLine } from '../monthly/model.js'
import { BeneficiaryAccount, TlRule, TlShare, type BeneficiaryDoc, type BeneficiaryType, type TlRuleDoc } from './model.js'

export const PAN_RE = /^[A-Z]{5}\d{4}[A-Z]$/
export const IFSC_RE = /^[A-Z]{4}[A-Z0-9]{7}$/
export const ACC_RE = /^\d{9,18}$/
const TIER_OF: Partial<Record<BeneficiaryType, 'Franchise' | 'Master' | 'Super Master'>> = { Franchisee: 'Franchise', MF: 'Master', 'Super MF': 'Super Master' }
export const teamLeader = (id: string) => TEAM_LEADERS.find((t) => t.id === id)

export async function requireFile(fileId?: string) {
  if (!fileId) return
  if (!(await StoredFile.exists({ fileId }).session(sess().session ?? null))) throw badRequest(`File ${fileId} not found — upload it via /files first`, { fileId }, 'UNKNOWN_FILE')
  await bindFiles([fileId], 'PayoutRecord')
}

// ── beneficiaries ────────────────────────────────────────────────────────
export type BeneficiaryInput = Pick<BeneficiaryDoc, 'beneficiaryType' | 'beneficiaryId' | 'pan' | 'bank' | 'holder' | 'accountNo' | 'ifsc' | 'accountType' | 'effectiveFrom'> & { atmId?: string; siteId?: string; documentFileId?: string; name?: string; vertical?: BeneficiaryDoc['vertical'] }

async function beneficiaryName(type: BeneficiaryType, id: string, given?: string) {
  const tier = TIER_OF[type]
  if (tier) return (await requireFranchise(id, [tier])).name
  if (type === 'Team Leader') {
    const t = teamLeader(id)
    if (!t) throw badRequest(`Team Leader ${id} not found`, undefined, 'UNKNOWN_TL')
    return t.name
  }
  if (!given) throw badRequest('Name is required for an "Other" beneficiary')
  return given
}

export async function createBeneficiary(input: BeneficiaryInput & { draft?: boolean }) {
  return withTransaction(async () => {
    const { draft, ...rest } = input
    input = rest
    const name = await beneficiaryName(input.beneficiaryType, input.beneficiaryId, input.name)
    let site
    // The ATM ID is entered at Tech live, so a site without one yet is referenced by its Site ID (UAT 08.12 flow).
    if (input.atmId || input.siteId) site = await requireSiteRef({ atmId: input.atmId, siteId: input.siteId })
    await requireFile(input.documentFileId)
    input.accountType = (await assertMaster('bankAccountTypes', input.accountType, { field: 'accountType' }))!
    const dup = await BeneficiaryAccount.findOne({ accountNo: input.accountNo, ifsc: input.ifsc, beneficiaryId: { $ne: input.beneficiaryId }, status: { $in: ['Pending', 'Active'] } }, null, sess()).lean()
    if (dup) throw conflict(`Account ${input.accountNo} / ${input.ifsc} is already registered for ${dup.name} (${dup.accountId})`, 'DUPLICATE_ACCOUNT')
    if (!draft) await assertNoPendingBeneficiary(input.beneficiaryType, input.beneficiaryId, site?.atmId)
    const a = currentActor()
    const [doc] = await BeneficiaryAccount.create(
      [{ ...input, atmId: site?.atmId, siteId: site?.siteId, name, vertical: site ? (site.siteType === 'BM' ? 'Business Model' : 'Franchise Model') : (input.vertical ?? 'Franchise Model'), accountId: await nextId('BEN', 4, 1000), status: draft ? 'Draft' : 'Pending', kycVerified: false, maker: a.userId, makerName: a.name, submittedBy: draft ? undefined : a.userId, history: [trail(draft ? 'Draft saved' : 'Account added')] }],
      sess(),
    )
    await audit({ entity: 'PayoutBeneficiary', ref: doc!.accountId, action: draft ? 'Beneficiary account draft saved' : 'Beneficiary account added', after: doc!.toObject() })
    return doc!.toObject()
  })
}

async function assertNoPendingBeneficiary(type: BeneficiaryType, id: string, atmId?: string, except?: string) {
  const open = await BeneficiaryAccount.findOne({ beneficiaryType: type, beneficiaryId: id, atmId: atmId ?? null, status: 'Pending', ...(except ? { accountId: { $ne: except } } : {}) }, null, sess()).lean()
  if (open) throw conflict(`${open.accountId} is already pending approval for this beneficiary`, 'PENDING_EXISTS')
}

/** Edit a Draft beneficiary account (same validation as on create). */
export async function updateBeneficiaryDraft(accountId: string, patch: Partial<BeneficiaryInput>) {
  return withTransaction(async () => {
    const acc = await BeneficiaryAccount.findOne({ accountId }, null, sess())
    if (!acc) throw notFound('Beneficiary account')
    if (acc.status !== 'Draft') throw conflict(`Only Draft accounts are edited (this one is ${acc.status})`, 'INVALID_STATE')
    const before = acc.toObject()
    const merged = { ...before, ...patch }
    const name = await beneficiaryName(merged.beneficiaryType, merged.beneficiaryId, patch.name ?? before.name)
    let site
    if (patch.atmId || patch.siteId) site = await requireSiteRef({ atmId: patch.atmId, siteId: patch.siteId })
    await requireFile(patch.documentFileId)
    if (patch.accountType !== undefined) patch.accountType = (await assertMaster('bankAccountTypes', patch.accountType, { allowStored: before.accountType, field: 'accountType' }))!
    if (patch.accountNo || patch.ifsc) {
      const dup = await BeneficiaryAccount.findOne({ accountNo: merged.accountNo, ifsc: merged.ifsc, beneficiaryId: { $ne: merged.beneficiaryId }, status: { $in: ['Pending', 'Active'] } }, null, sess()).lean()
      if (dup) throw conflict(`Account ${merged.accountNo} / ${merged.ifsc} is already registered for ${dup.name} (${dup.accountId})`, 'DUPLICATE_ACCOUNT')
    }
    acc.set({ ...patch, name, ...(site ? { atmId: site.atmId, siteId: site.siteId, vertical: site.siteType === 'BM' ? 'Business Model' : 'Franchise Model' } : {}) })
    acc.history.push(trail('Draft edited'))
    await acc.save(sess())
    await audit({ entity: 'PayoutBeneficiary', ref: accountId, action: 'Beneficiary account draft edited', before, after: acc.toObject() })
    return acc.toObject()
  })
}
/** Draft → Pending (goes to the checker). Duplicate / open-request checks are repeated at submission. */
export async function submitBeneficiary(accountId: string) {
  return withTransaction(async () => {
    const acc = await BeneficiaryAccount.findOne({ accountId }, null, sess())
    if (!acc) throw notFound('Beneficiary account')
    if (acc.status !== 'Draft') throw conflict(`Account is ${acc.status}`, 'INVALID_STATE')
    const dup = await BeneficiaryAccount.findOne({ accountNo: acc.accountNo, ifsc: acc.ifsc, beneficiaryId: { $ne: acc.beneficiaryId }, status: { $in: ['Pending', 'Active'] } }, null, sess()).lean()
    if (dup) throw conflict(`Account ${acc.accountNo} / ${acc.ifsc} is already registered for ${dup.name} (${dup.accountId})`, 'DUPLICATE_ACCOUNT')
    await assertNoPendingBeneficiary(acc.beneficiaryType, acc.beneficiaryId, acc.atmId, accountId)
    acc.status = 'Pending'
    acc.submittedBy = currentActor().userId
    acc.history.push(trail('Submitted for approval'))
    await acc.save(sess())
    await audit({ entity: 'PayoutBeneficiary', ref: accountId, action: 'Beneficiary account submitted', after: { status: 'Pending' } })
    return acc.toObject()
  })
}

/** Checker approval: KYC flag recorded; the previous Active account for the same beneficiary (+ATM) is superseded. */
export async function decideBeneficiary(accountId: string, approve: boolean, opts: { kycVerified?: boolean; note?: string }) {
  return withTransaction(async () => {
    const acc = await BeneficiaryAccount.findOne({ accountId }, null, sess())
    if (!acc) throw notFound('Beneficiary account')
    if (acc.status !== 'Pending') throw conflict(`Account is ${acc.status}`, 'INVALID_STATE')
    assertChecker(acc.maker, 'a beneficiary account')
    assertChecker(acc.submittedBy, 'a beneficiary account')
    const a = currentActor()
    if (approve) {
      const olds = await BeneficiaryAccount.find({ beneficiaryType: acc.beneficiaryType, beneficiaryId: acc.beneficiaryId, atmId: acc.atmId ?? null, status: 'Active' }, null, sess())
      for (const o of olds) {
        o.status = 'Superseded'
        o.supersededBy = acc.accountId
        o.history.push(trail(`Superseded by ${acc.accountId}`))
        await o.save(sess())
      }
      acc.status = 'Active'
      acc.kycVerified = opts.kycVerified ?? true
    } else acc.status = 'Rejected'
    acc.checker = a.userId
    acc.checkerName = a.name
    acc.history.push(trail(approve ? 'Approved' : 'Rejected', opts.note))
    await acc.save(sess())
    await audit({ entity: 'PayoutBeneficiary', ref: accountId, action: approve ? 'Beneficiary account approved' : 'Beneficiary account rejected', detail: opts.note, after: { status: acc.status, kycVerified: acc.kycVerified } })
    // An approved franchisee account for an ATM is that site's payout account: map it on the Site Master so SD / CLF
    // (account-mapping gate), the franchise site master and the lifecycle all see the same account.
    if (approve && acc.beneficiaryType === 'Franchisee' && acc.siteId)
      await setPayout(acc.siteId, { bank: acc.bank, accountNo: acc.accountNo, ifsc: acc.ifsc }, { approvedVia: `Beneficiary account ${acc.accountId}`, maker: acc.maker })
    return acc.toObject()
  })
}

export type RegisteredAccount = { state: 'Verified' | 'Pending' | 'Missing'; holder?: string; bank?: string; accountNo?: string; ifsc?: string; source: string }
/** Registered payout account for a franchise site: ATM-specific then general Active account; else the Site Master payout mapping. */
export async function registeredAccount(frId: string, atmId: string): Promise<RegisteredAccount> {
  const accs = await BeneficiaryAccount.find({ beneficiaryType: 'Franchisee', beneficiaryId: frId, status: { $in: ['Active', 'Pending'] } }, null, sess()).lean()
  const pick = accs.find((x) => x.atmId === atmId && x.status === 'Active') ?? accs.find((x) => !x.atmId && x.status === 'Active') ?? accs.find((x) => x.atmId === atmId || !x.atmId)
  if (pick) return { state: pick.status === 'Active' && pick.kycVerified ? 'Verified' : 'Pending', holder: pick.holder, bank: pick.bank, accountNo: pick.accountNo, ifsc: pick.ifsc, source: `Beneficiary ${pick.accountId}` }
  const sites = await sitesByAtm([atmId])
  const s = sites.get(atmId.toUpperCase())
  if (s?.payout?.status === 'Mapped' && s.payout.accountNo) return { state: 'Verified', holder: s.account?.holder ?? frId, bank: s.payout.bank, accountNo: s.payout.accountNo, ifsc: s.payout.ifsc, source: 'Site Master payout mapping' }
  return { state: 'Missing', source: 'No registered account' }
}

// ── TL rules ─────────────────────────────────────────────────────────────
export type TlRuleInput = Pick<TlRuleDoc, 'tlId' | 'siteAtmIds' | 'type' | 'value' | 'effectiveFrom'> & { effectiveTo?: string | null; reportingMf?: string }

async function validateTlSites(atmIds: string[]) {
  const sites = await sitesByAtm(atmIds)
  const ids = [...new Set(atmIds.map((a) => a.trim().toUpperCase()))]
  const missing = ids.filter((a) => !sites.has(a))
  if (missing.length) throw badRequest(`Not in the Site Master: ${missing.join(', ')}`, { missing }, 'UNMAPPED_SITE')
  const bm = ids.filter((a) => sites.get(a)!.siteType === 'BM')
  if (bm.length) throw badRequest(`Business Model sites are never part of TL sharing: ${bm.join(', ')}`, { bm }, 'BM_SITE')
  return ids
}

export async function createTlRule(input: TlRuleInput & { draft?: boolean }) {
  return withTransaction(async () => {
    const tl = teamLeader(input.tlId)
    if (!tl) throw badRequest(`Team Leader ${input.tlId} not found`, undefined, 'UNKNOWN_TL')
    if (input.type === 'Percentage' && input.value > 100) throw badRequest('A percentage share cannot exceed 100%')
    if (input.type === 'Fixed' && !Number.isInteger(input.value)) throw badRequest('A fixed share is integer paise per month')
    if (input.effectiveTo && input.effectiveTo < input.effectiveFrom) throw badRequest('Effective To must be on or after Effective From')
    const siteAtmIds = await validateTlSites(input.siteAtmIds)
    const a = currentActor()
    const { draft, ...data } = input
    const [r] = await TlRule.create([{ ...data, siteAtmIds, effectiveTo: input.effectiveTo ?? null, tlName: tl.name, reportingMf: input.reportingMf ?? '—', ruleId: await nextId('TLR', 3, 100), status: draft ? 'Draft' : 'Pending', maker: a.userId, makerName: a.name, submittedBy: draft ? undefined : a.userId, history: [trail(draft ? 'Draft saved' : 'Rule created')] }], sess())
    await audit({ entity: 'PayoutTlRule', ref: r!.ruleId, action: draft ? 'TL rule draft saved' : 'TL rule created', after: r!.toObject() })
    return r!.toObject()
  })
}

export async function updateTlRule(ruleId: string, patch: Partial<TlRuleInput>) {
  return withTransaction(async () => {
    const r = await TlRule.findOne({ ruleId }, null, sess())
    if (!r) throw notFound('TL rule')
    if (r.status === 'Approved') throw conflict('Approved rules are locked — create a new rule (with a later effective date) instead', 'LOCKED')
    const before = r.toObject()
    if (patch.siteAtmIds) patch.siteAtmIds = await validateTlSites(patch.siteAtmIds)
    if (patch.tlId && patch.tlId !== r.tlId) throw badRequest('The Team Leader of a rule cannot change')
    if (patch.type === 'Percentage' || (patch.value !== undefined && r.type === 'Percentage' && !patch.type)) if ((patch.value ?? r.value) > 100) throw badRequest('A percentage share cannot exceed 100%')
    r.set({ ...patch, status: r.status === 'Draft' ? 'Draft' : 'Pending' })
    r.history.push(trail('Rule edited'))
    await r.save(sess())
    await audit({ entity: 'PayoutTlRule', ref: ruleId, action: 'TL rule edited', before, after: r.toObject() })
    return r.toObject()
  })
}

/** Draft → Pending (goes to the checker). */
export async function submitTlRule(ruleId: string) {
  return withTransaction(async () => {
    const r = await TlRule.findOne({ ruleId }, null, sess())
    if (!r) throw notFound('TL rule')
    if (r.status !== 'Draft') throw conflict(`Rule is ${r.status}`, 'INVALID_STATE')
    r.status = 'Pending'
    r.submittedBy = currentActor().userId
    r.history.push(trail('Submitted for approval'))
    await r.save(sess())
    await audit({ entity: 'PayoutTlRule', ref: ruleId, action: 'TL rule submitted', after: { status: 'Pending' } })
    return r.toObject()
  })
}

export async function decideTlRule(ruleId: string, approve: boolean, note?: string) {
  return withTransaction(async () => {
    const r = await TlRule.findOne({ ruleId }, null, sess())
    if (!r) throw notFound('TL rule')
    if (r.status !== 'Pending') throw conflict(`Rule is ${r.status}`, 'INVALID_STATE')
    assertChecker(r.maker, 'a TL rule')
    assertChecker(r.submittedBy, 'a TL rule')
    if (approve) {
      const others = await TlRule.find({ ruleId: { $ne: ruleId }, status: 'Approved', siteAtmIds: { $in: r.siteAtmIds } }, null, sess()).lean()
      const clash = others.find((o) => overlapsPeriod(o.effectiveFrom, o.effectiveTo, r.effectiveFrom, r.effectiveTo))
      if (clash) throw conflict(`Sites ${clash.siteAtmIds.filter((s) => r.siteAtmIds.includes(s)).join(', ')} already belong to approved rule ${clash.ruleId} (${clash.tlName}) in this period`, 'DUPLICATE_SITE_MAPPING')
    }
    r.status = approve ? 'Approved' : 'Rejected'
    r.checker = currentActor().userId
    r.history.push(trail(approve ? 'Approved' : 'Rejected', note))
    await r.save(sess())
    await audit({ entity: 'PayoutTlRule', ref: ruleId, action: approve ? 'TL rule approved' : 'TL rule rejected', detail: note })
    return r.toObject()
  })
}

// ── TL monthly shares ────────────────────────────────────────────────────
const APPROVED_LIKE = ['Approved', 'Released', 'Completed']
/** Source batch for a month: the given one, else an approved Franchise batch (Auto preferred, then File, then Manual). */
async function sourceBatch(month: string, batchId?: string) {
  if (batchId) {
    const b = await PayoutBatch.findOne({ batchId }, null, sess()).lean()
    if (!b) throw notFound('Payout batch')
    if (b.month !== month || b.vertical !== 'Franchise Model') throw badRequest('Batch must be a Franchise Model batch of the same month')
    return b
  }
  const list = await PayoutBatch.find({ month, vertical: 'Franchise Model', status: { $in: APPROVED_LIKE } }, null, sess()).lean()
  const rank = (t: string) => (t === 'Auto Reconciliation' ? 0 : t === 'File-Based Payout' ? 1 : 2)
  const b = list.sort((x, y) => rank(x.type) - rank(y.type))[0]
  if (!b) throw badRequest(`No approved Franchise Model payout batch for ${month} — approve the month's batch first`, undefined, 'NO_APPROVED_BATCH')
  return b
}

export type TlCalcRow = { ruleId: string; tlId: string; tlName: string; state: 'Computed' | 'Rule pending Finance approval' | 'Duplicate site mapping'; eligible: number; share: number; remaining: number; sites: { atmId: string; eligible: number }[]; dupSites: string[]; valueSource: string }

/**
 * Eligible profit = Σ MF revenue of the rule's sites on the source batch lines (PROVISIONAL until §21-01 is decided).
 * Share = rule value (Percentage → pctOf, Fixed → paise); a rule with value 0 uses the §21-02 default share when it is
 * decided, otherwise the row is "Rule pending Finance approval" (never an assumed default).
 */
export async function previewTl(month: string, batchId?: string) {
  const batch = await sourceBatch(month, batchId)
  const rules = await getRules()
  const { start, end } = monthBounds(month)
  const tlRules = await TlRule.find({ status: 'Approved', effectiveFrom: { $lte: end }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: start } }] }, null, sess()).lean()
  const lines = await PayoutLine.find({ batchId: batch.batchId }, { atmId: 1, mfRevenue: 1 }, sess()).lean()
  const byAtm = new Map<string, number>()
  for (const l of lines) byAtm.set(l.atmId, (byAtm.get(l.atmId) ?? 0) + l.mfRevenue)
  const owner = new Map<string, string[]>()
  for (const r of tlRules) for (const s of r.siteAtmIds) owner.set(s, [...(owner.get(s) ?? []), r.ruleId])
  const provisional = !rules.tlEligibleProfitBasis
  const rows: TlCalcRow[] = tlRules.map((r) => {
    const sites = r.siteAtmIds.map((a) => ({ atmId: a, eligible: byAtm.get(a) ?? 0 }))
    const eligible = sumP(sites.map((s) => s.eligible))
    const dupSites = r.siteAtmIds.filter((s) => (owner.get(s)?.length ?? 0) > 1)
    let type = r.type
    let value = r.value
    let valueSource = `Rule ${r.ruleId}`
    if (!value) {
      if (rules.tlShareType === 'Percentage' && rules.tlSharePct) [type, value, valueSource] = ['Percentage', rules.tlSharePct, '§21-02 default %']
      else if (rules.tlShareType === 'Fixed' && rules.tlShareFixed) [type, value, valueSource] = ['Fixed', rules.tlShareFixed, '§21-02 default fixed']
    }
    const state: TlCalcRow['state'] = dupSites.length ? 'Duplicate site mapping' : !value ? 'Rule pending Finance approval' : 'Computed'
    const share = state === 'Computed' ? (type === 'Percentage' ? pctOf(eligible, value) : value) : 0
    return { ruleId: r.ruleId, tlId: r.tlId, tlName: r.tlName, state, eligible, share, remaining: eligible - share, sites, dupSites, valueSource }
  })
  const basis = provisional ? 'PROVISIONAL — Σ MF revenue on the site payout lines (§21-01 pending)' : `Approved basis: ${rules.tlEligibleProfitBasis} (computed from Σ MF revenue on the site lines)`
  return { month, batchId: batch.batchId, batchName: batch.name, provisional, basis, rows }
}

/** Saves one share per TL (rules consolidated) as Pending approval; already-approved shares stay locked. */
export async function calculateTl(month: string, batchId?: string) {
  return withTransaction(async () => {
    const pv = await previewTl(month, batchId)
    const byTl = new Map<string, TlCalcRow[]>()
    for (const r of pv.rows.filter((x) => x.state === 'Computed')) byTl.set(r.tlId, [...(byTl.get(r.tlId) ?? []), r])
    const a = currentActor()
    let saved = 0
    let locked = 0
    for (const [tlId, rs] of byTl) {
      const existing = await TlShare.findOne({ month, tlId }, null, sess())
      if (existing && existing.approval === 'Approved') {
        locked++
        continue
      }
      const data = { month, tlId, tlName: rs[0]!.tlName, ruleIds: rs.map((r) => r.ruleId), batchId: pv.batchId, sites: rs.flatMap((r) => r.sites), eligibleProfit: sumP(rs.map((r) => r.eligible)), share: sumP(rs.map((r) => r.share)), basis: pv.basis, provisional: pv.provisional, approval: 'Pending' as const, maker: a.userId }
      if (existing) {
        existing.set(data)
        existing.history.push(trail('Recalculated', `${pv.batchName}`))
        await existing.save(sess())
      } else await TlShare.create([{ ...data, shareId: await nextId('TLS', 5), payment: 'Pending', history: [trail('Calculated', pv.batchName)] }], sess())
      saved++
    }
    await audit({ entity: 'PayoutTlShare', ref: `TL-${month}`, action: 'TL shares calculated', detail: `${saved} saved, ${locked} locked · ${pv.batchName}` })
    return { ...pv, saved, locked }
  })
}

export async function decideTlShare(shareId: string, approve: boolean, note?: string) {
  return withTransaction(async () => {
    const s = await TlShare.findOne({ shareId }, null, sess())
    if (!s) throw notFound('TL share')
    if (s.approval !== 'Pending') throw conflict(`Share is ${s.approval}`, 'INVALID_STATE')
    assertChecker(s.maker, 'a TL share')
    s.approval = approve ? 'Approved' : 'Rejected'
    s.checker = currentActor().userId
    s.history.push(trail(approve ? 'Approved' : 'Rejected', note))
    await s.save(sess())
    await audit({ entity: 'PayoutTlShare', ref: shareId, action: approve ? 'TL share approved' : 'TL share rejected', detail: note })
    return s.toObject()
  })
}

export async function setTlPayment(shareId: string, payment: 'Pending' | 'Paid' | 'Hold', utr?: string, note?: string) {
  return withTransaction(async () => {
    const s = await TlShare.findOne({ shareId }, null, sess())
    if (!s) throw notFound('TL share')
    if (s.approval !== 'Approved') throw conflict('Only approved shares can be paid', 'NOT_APPROVED')
    if (payment === 'Paid' && !utr) throw badRequest('UTR is required to mark a share Paid', undefined, 'UTR_REQUIRED')
    const before = { payment: s.payment, utr: s.utr }
    s.payment = payment
    s.utr = utr ?? s.utr
    s.history.push(trail(`Payment ${payment}`, note))
    await s.save(sess())
    await audit({ entity: 'PayoutTlShare', ref: shareId, action: 'TL share payment updated', before, after: { payment, utr: s.utr } })
    return s.toObject()
  })
}
