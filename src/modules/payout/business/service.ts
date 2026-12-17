// Business Model vertical (§6, §7, §12): BM categories, BM site master, received BM payouts, site expenses with bills
// and the BM site P&L (revenue − expenses incl. site expenses). Reads §21-07 / -10 / -13 from the rules document.
import { nextId } from '../../../db/counter.js'
import { sess, withTransaction } from '../../../db/transaction.js'
import { currentActor } from '../../../lib/context.js'
import { badRequest, conflict, notFound } from '../../../lib/errors.js'
import { audit } from '../../audit/service.js'
import { assertMaster } from '../../../lib/masters.js'
import { requireFile } from '../accounts/service.js'
import { assertChecker, fyOf, requireFranchise, requireSite, sumP, trail } from '../common.js'
import { getRules } from '../rules/index.js'
import { BmExpense, BmPayout, BmSite, EXPENSE_HEADS, MANDATORY_HEADS, SiteCategory, type BmExpenseDoc, type BmPayoutDoc, type BmSiteDoc, type CategoryDoc, type ExpenseHead } from './model.js'

// ── categories ───────────────────────────────────────────────────────────
export async function createCategory(input: Omit<CategoryDoc, 'createdBy' | 'status' | 'code'> & { code?: string; status?: CategoryDoc['status'] }) {
  return withTransaction(async () => {
    if (await SiteCategory.exists({ vertical: input.vertical, name: input.name }).session(sess().session ?? null)) throw conflict(`${input.vertical} category "${input.name}" already exists`, 'DUPLICATE')
    const code = input.code ?? (await nextId(input.vertical === 'Business Model' ? 'BMC' : 'FRC', 2))
    const [c] = await SiteCategory.create([{ ...input, code, status: input.status ?? 'Active', createdBy: currentActor().name }], sess())
    await audit({ entity: 'PayoutSiteCategory', ref: code, action: 'Site category created', after: c!.toObject() })
    return c!.toObject()
  })
}
export async function updateCategory(code: string, patch: Partial<Omit<CategoryDoc, 'code' | 'vertical' | 'createdBy'>>) {
  return withTransaction(async () => {
    const c = await SiteCategory.findOne({ code }, null, sess())
    if (!c) throw notFound('Category')
    const before = c.toObject()
    c.set(patch)
    await c.save(sess())
    await audit({ entity: 'PayoutSiteCategory', ref: code, action: 'Site category updated', before, after: c.toObject() })
    return c.toObject()
  })
}

// ── BM sites ─────────────────────────────────────────────────────────────
export type BmSiteInput = { atmId: string; category: string; mfId?: string; superMfId?: string; effectiveFrom: string; effectiveTo?: string | null; agreementFileId?: string }
export async function createBmSite(input: BmSiteInput) {
  return withTransaction(async () => {
    const site = await requireSite(input.atmId)
    if (site.siteType !== 'BM') throw badRequest(`${site.atmId} is a ${site.siteType} site — only BM sites join the Business Model master`, undefined, 'NOT_BM_SITE')
    const cat = await SiteCategory.findOne({ code: input.category, vertical: 'Business Model', status: 'Active' }, null, sess()).lean()
    if (!cat) throw badRequest(`${input.category} is not an active Business Model category`, undefined, 'UNKNOWN_CATEGORY')
    if (!input.mfId && !input.superMfId) throw badRequest('A BM site is owned by an MF or a Super MF (never a Franchisee, §2.3)', undefined, 'OWNER_REQUIRED')
    const mf = input.mfId ? await requireFranchise(input.mfId, ['Master']) : null
    const smf = input.superMfId ? await requireFranchise(input.superMfId, ['Super Master']) : null
    if (await BmSite.exists({ atmId: site.atmId, status: 'Active', approval: { $ne: 'Rejected' } }).session(sess().session ?? null)) throw conflict(`${site.atmId} is already in the BM site master`, 'DUPLICATE')
    await requireFile(input.agreementFileId)
    const a = currentActor()
    const [b] = await BmSite.create(
      [{ code: await nextId('BMS', 3, 200), atmId: site.atmId, siteId: site.siteId, category: cat.code, mfId: mf?.frId, mfName: mf?.name ?? '—', superMfId: smf?.frId, superMfName: smf?.name ?? '—', businessModel: cat.businessModel ?? '', effectiveFrom: input.effectiveFrom, effectiveTo: input.effectiveTo ?? null, agreementFileId: input.agreementFileId, approval: 'Pending', status: 'Active', city: site.district, state: site.state, maker: a.userId, history: [trail('BM site added')] }],
      sess(),
    )
    await audit({ entity: 'PayoutBmSite', ref: b!.code, action: 'BM site added', after: b!.toObject() })
    return b!.toObject()
  })
}
export async function decideBmSite(code: string, approve: boolean, note?: string) {
  return withTransaction(async () => {
    const b = await BmSite.findOne({ code }, null, sess())
    if (!b) throw notFound('BM site')
    if (b.approval !== 'Pending') throw conflict(`BM site is ${b.approval}`, 'INVALID_STATE')
    assertChecker(b.maker, 'a BM site')
    b.approval = approve ? 'Approved' : 'Rejected'
    b.checker = currentActor().userId
    b.history.push(trail(approve ? 'Approved' : 'Rejected', note))
    await b.save(sess())
    await audit({ entity: 'PayoutBmSite', ref: code, action: approve ? 'BM site approved' : 'BM site rejected', detail: note })
    return b.toObject()
  })
}
export async function setBmSiteStatus(code: string, status: BmSiteDoc['status'], reason: string) {
  return withTransaction(async () => {
    const b = await BmSite.findOne({ code }, null, sess())
    if (!b) throw notFound('BM site')
    b.status = status
    if (status === 'Inactive' && !b.effectiveTo) b.effectiveTo = new Date().toISOString().slice(0, 10)
    b.history.push(trail(`Status → ${status}`, reason))
    await b.save(sess())
    await audit({ entity: 'PayoutBmSite', ref: code, action: `BM site ${status.toLowerCase()}`, detail: reason })
    return b.toObject()
  })
}
// ── BM site mapping edit (versioned, maker-checker) ──
export type BmSiteChange = { category?: string; mfId?: string | null; superMfId?: string | null; effectiveFrom?: string; effectiveTo?: string | null; agreementFileId?: string }
const MAPPING_FIELDS = ['category', 'mfId', 'mfName', 'superMfId', 'superMfName', 'businessModel', 'effectiveFrom', 'effectiveTo', 'agreementFileId'] as const
/** Validate and resolve a proposed change into concrete mapping fields (owner names, business model). */
async function resolveBmChange(b: BmSiteDoc, input: BmSiteChange) {
  const out: Record<string, unknown> = {}
  if (input.category !== undefined) {
    const cat = await SiteCategory.findOne({ code: input.category, vertical: 'Business Model', status: 'Active' }, null, sess()).lean()
    if (!cat) throw badRequest(`${input.category} is not an active Business Model category`, undefined, 'UNKNOWN_CATEGORY')
    Object.assign(out, { category: cat.code, businessModel: cat.businessModel ?? '' })
  }
  if (input.mfId !== undefined) {
    const mf = input.mfId ? await requireFranchise(input.mfId, ['Master']) : null
    Object.assign(out, { mfId: mf?.frId ?? null, mfName: mf?.name ?? '—' })
  }
  if (input.superMfId !== undefined) {
    const smf = input.superMfId ? await requireFranchise(input.superMfId, ['Super Master']) : null
    Object.assign(out, { superMfId: smf?.frId ?? null, superMfName: smf?.name ?? '—' })
  }
  const mfId = 'mfId' in out ? out.mfId : b.mfId
  const smfId = 'superMfId' in out ? out.superMfId : b.superMfId
  if (!mfId && !smfId) throw badRequest('A BM site is owned by an MF or a Super MF (never a Franchisee, §2.3)', undefined, 'OWNER_REQUIRED')
  if (input.effectiveFrom !== undefined) out.effectiveFrom = input.effectiveFrom
  if (input.effectiveTo !== undefined) out.effectiveTo = input.effectiveTo
  const from = (out.effectiveFrom ?? b.effectiveFrom) as string
  const to = (('effectiveTo' in out ? out.effectiveTo : b.effectiveTo) ?? null) as string | null
  if (to && to < from) throw badRequest('Effective To must be on or after Effective From')
  if (input.agreementFileId !== undefined) {
    await requireFile(input.agreementFileId)
    out.agreementFileId = input.agreementFileId
  }
  const changed = Object.fromEntries(Object.entries(out).filter(([k, v]) => (b as any)[k] !== v && !((b as any)[k] == null && v == null)))
  if (!Object.keys(changed).length) throw badRequest('Nothing changes', undefined, 'NO_CHANGE')
  return changed
}
export async function proposeBmSiteChange(code: string, input: BmSiteChange, reason: string) {
  return withTransaction(async () => {
    const b = await BmSite.findOne({ code }, null, sess())
    if (!b) throw notFound('BM site')
    if (b.approval !== 'Approved') throw conflict('Only an approved BM site mapping is edited (reject and re-add a pending one)', 'INVALID_STATE')
    if (b.pendingChange) throw conflict('A mapping change is already awaiting approval', 'PENDING_EXISTS')
    const changes = await resolveBmChange(b.toObject(), input)
    const a = currentActor()
    b.pendingChange = { changes, reason, requestedBy: a.userId, requestedByName: a.name, requestedAt: new Date() }
    b.history.push(trail('Mapping change proposed', reason))
    await b.save(sess())
    await audit({ entity: 'PayoutBmSite', ref: code, action: 'BM site mapping change proposed', detail: reason, after: { changes } })
    return b.toObject()
  })
}
export async function decideBmSiteChange(code: string, approve: boolean, note?: string) {
  return withTransaction(async () => {
    const b = await BmSite.findOne({ code }, null, sess())
    if (!b) throw notFound('BM site')
    const pc = b.pendingChange
    if (!pc) throw conflict('No mapping change is awaiting approval', 'INVALID_STATE')
    assertChecker(pc.requestedBy, 'a BM site mapping change')
    const before = Object.fromEntries(MAPPING_FIELDS.map((k) => [k, (b as any)[k] ?? null]))
    if (approve) {
      b.versions.push({ version: b.version ?? 1, snapshot: before, replacedAt: new Date(), replacedBy: currentActor().userId, reason: pc.reason })
      b.version = (b.version ?? 1) + 1
      b.set(pc.changes)
      b.checker = currentActor().userId
    }
    b.pendingChange = null
    b.history.push(trail(approve ? `Mapping change approved (v${b.version})` : 'Mapping change rejected', note))
    await b.save(sess())
    await audit({ entity: 'PayoutBmSite', ref: code, action: approve ? 'BM site mapping change approved' : 'BM site mapping change rejected', detail: note ?? pc.reason, before, after: approve ? Object.fromEntries(MAPPING_FIELDS.map((k) => [k, (b as any)[k] ?? null])) : undefined })
    return b.toObject()
  })
}

async function requireBmSite(atmId: string) {
  const b = await BmSite.findOne({ atmId: atmId.trim().toUpperCase(), status: 'Active', approval: 'Approved' }, null, sess()).lean()
  if (!b) throw badRequest(`${atmId} is not an approved active BM site`, undefined, 'NOT_BM_SITE')
  return b
}

// ── received payouts ─────────────────────────────────────────────────────
export type BmPayoutInput = Pick<BmPayoutDoc, 'month' | 'atmId' | 'gross' | 'rentDeductedAtSource' | 'otherSourceDeductions' | 'reference' | 'date'> & { documentFileId?: string }
export async function recordBmPayout(input: BmPayoutInput) {
  return withTransaction(async () => {
    const b = await requireBmSite(input.atmId)
    await requireFile(input.documentFileId)
    const received = input.gross - input.rentDeductedAtSource - input.otherSourceDeductions
    if (received < 0) throw badRequest('Deductions at source exceed the gross payout')
    const existing = await BmPayout.findOne({ atmId: b.atmId, month: input.month }, null, sess())
    const data = { ...input, atmId: b.atmId, fy: fyOf(input.month), received, createdBy: currentActor().userId }
    const before = existing?.toObject()
    let doc
    if (existing) {
      existing.set(data)
      doc = await existing.save(sess())
    } else [doc] = await BmPayout.create([{ ...data, payoutId: await nextId('BMP', 5) }], sess())
    await audit({ entity: 'PayoutBmPayout', ref: `${b.atmId}/${input.month}`, action: existing ? 'BM payout corrected' : 'BM payout recorded', before, after: doc!.toObject() })
    return doc!.toObject()
  })
}

// ── site expenses with bills ─────────────────────────────────────────────
export type ExpenseInput = Pick<BmExpenseDoc, 'month' | 'atmId' | 'head' | 'amount' | 'billDate'> & Partial<Pick<BmExpenseDoc, 'dueDate' | 'vendor' | 'invoiceNo' | 'billFileId' | 'remarks'>>
export async function createExpense(input: ExpenseInput) {
  return withTransaction(async () => {
    const b = await requireBmSite(input.atmId)
    const cat = await SiteCategory.findOne({ code: b.category }, null, sess()).lean()
    if (cat && cat.expenseRules.length && !cat.expenseRules.includes(input.head)) throw badRequest(`${input.head} is not an applicable expense head for category ${cat.name}`, undefined, 'HEAD_NOT_APPLICABLE')
    if (input.amount <= 0) throw badRequest('Expense amount must be greater than 0')
    await requireFile(input.billFileId)
    if (input.invoiceNo && (await BmExpense.exists({ atmId: b.atmId, invoiceNo: input.invoiceNo, status: { $ne: 'Rejected' } }).session(sess().session ?? null))) throw conflict(`Invoice ${input.invoiceNo} is already recorded for ${b.atmId}`, 'DUPLICATE_BILL')
    const rules = await getRules()
    const auto = rules.expenseApprovalLimit !== null && rules.expenseApprovalLimit !== undefined && input.amount <= rules.expenseApprovalLimit
    const a = currentActor()
    const [e] = await BmExpense.create(
      [{ ...input, atmId: b.atmId, fy: fyOf(input.month), expenseId: await nextId('BMX', 5), paid: 0, status: auto ? 'Approved' : 'Recorded', maker: a.userId, checker: auto ? 'AUTO-LIMIT' : undefined, history: [trail('Expense recorded'), ...(auto ? [trail('Auto-approved', `Within §21-13 approval limit ${rules.expenseApprovalLimit} paise`)] : [])] }],
      sess(),
    )
    await audit({ entity: 'PayoutBmExpense', ref: e!.expenseId, action: 'BM expense recorded', after: e!.toObject() })
    return e!.toObject()
  })
}
export async function decideExpense(expenseId: string, approve: boolean, note?: string) {
  return withTransaction(async () => {
    const e = await BmExpense.findOne({ expenseId }, null, sess())
    if (!e) throw notFound('Expense')
    if (e.status !== 'Recorded') throw conflict(`Expense is ${e.status}`, 'INVALID_STATE')
    assertChecker(e.maker, 'an expense')
    e.status = approve ? 'Approved' : 'Rejected'
    e.checker = currentActor().userId
    e.history.push(trail(approve ? 'Approved' : 'Rejected', note))
    await e.save(sess())
    await audit({ entity: 'PayoutBmExpense', ref: expenseId, action: approve ? 'BM expense approved' : 'BM expense rejected', detail: note })
    return e.toObject()
  })
}
export async function payExpense(expenseId: string, p: { amount: number; paymentDate: string; paymentMode: string; note?: string }) {
  return withTransaction(async () => {
    const e = await BmExpense.findOne({ expenseId }, null, sess())
    if (!e) throw notFound('Expense')
    if (!['Approved', 'Partially Paid'].includes(e.status)) throw conflict('Only approved expenses can be paid', 'NOT_APPROVED')
    if (p.amount <= 0 || e.paid + p.amount > e.amount) throw badRequest(`Payment must be between 1 and ${e.amount - e.paid} paise (outstanding)`, undefined, 'OVERPAYMENT')
    // Masters: 'paymentModes' (admin-editable); a new payment takes an active value
    const mode = (await assertMaster('paymentModes', p.paymentMode, { field: 'paymentMode' }))!
    const before = { paid: e.paid, status: e.status }
    e.paid += p.amount
    e.status = e.paid === e.amount ? 'Paid' : 'Partially Paid'
    e.paymentDate = p.paymentDate
    e.paymentMode = mode
    e.history.push(trail(`Payment ${p.amount} paise`, p.note))
    await e.save(sess())
    await audit({ entity: 'PayoutBmExpense', ref: expenseId, action: 'BM expense payment', before, after: { paid: e.paid, status: e.status } })
    return e.toObject()
  })
}

// ── P&L ──────────────────────────────────────────────────────────────────
export type Pnl = { atmId: string; month: string; received: number; heads: Record<ExpenseHead, number>; total: number; net: number; marginBps: number; missing: ExpenseHead[]; status: 'Profitable' | 'Loss Making' | 'Break-even' | 'Incomplete' | 'Reconciliation Pending'; outstanding: number; notes: string[] }
/**
 * Net = received payout − Σ expense heads (Rejected excluded). Rent: §21-07 true → never deducted again; false → always
 * deducted; pending → not deducted when the payout records rentDeductedAtSource > 0. Expense basis: §21-10 'Cash' uses
 * paid amounts, otherwise (Accrual / Both / pending) billed amounts. Margin in basis points (net / received × 10 000, half-up).
 */
export async function bmPnl(atmId: string, month: string): Promise<Pnl> {
  const rules = await getRules()
  const pay = await BmPayout.findOne({ atmId, month }, null, sess()).lean()
  const ex = await BmExpense.find({ atmId, month, status: { $ne: 'Rejected' } }, null, sess()).lean()
  const cash = rules.expenseAccounting === 'Cash'
  const by = (h: ExpenseHead) => sumP(ex.filter((e) => e.head === h).map((e) => (cash ? e.paid : e.amount)))
  const rentAtSource = !!pay && pay.rentDeductedAtSource > 0
  const skipRent = rules.rentAlreadyDeducted === true || (rules.rentAlreadyDeducted === null && rentAtSource)
  const heads = Object.fromEntries(EXPENSE_HEADS.map((h) => [h, h === 'Rent' && skipRent ? 0 : by(h)])) as Record<ExpenseHead, number>
  const total = sumP(Object.values(heads))
  const received = pay?.received ?? 0
  const net = received - total
  const missing = MANDATORY_HEADS.filter((h) => !ex.some((e) => e.head === h) && !(h === 'Rent' && skipRent))
  const status: Pnl['status'] = !pay ? 'Reconciliation Pending' : missing.length ? 'Incomplete' : net > 0 ? 'Profitable' : net < 0 ? 'Loss Making' : 'Break-even'
  const marginBps = received ? Number((BigInt(net) * 10000n + (net >= 0 ? BigInt(received) / 2n : -BigInt(received) / 2n)) / BigInt(received)) : 0
  const notes: string[] = []
  if (rules.rentAlreadyDeducted === null) notes.push('§21-07 pending: rent skipped only when deducted at source')
  if (rules.expenseAccounting === null) notes.push('§21-10 pending: billed (accrual) amounts used')
  if (net < 0 && rules.negativeProfitTreatment === null) notes.push('§21-12 pending: negative profit not carried forward')
  return { atmId, month, received, heads, total, net, marginBps, missing, status, outstanding: sumP(ex.map((e) => e.amount - e.paid)), notes }
}
export async function pnlForMonth(month: string, atmId?: string) {
  const sites = await BmSite.find({ status: 'Active', approval: 'Approved', ...(atmId ? { atmId: atmId.toUpperCase() } : {}) }, null, sess()).lean()
  const rows = []
  for (const s of sites) rows.push({ code: s.code, category: s.category, mfName: s.mfName, superMfName: s.superMfName, ...(await bmPnl(s.atmId, month)) })
  const totals = { received: sumP(rows.map((r) => r.received)), expenses: sumP(rows.map((r) => r.total)), net: sumP(rows.map((r) => r.net)) }
  return { month, totals, rows }
}
