// Monthly payout (§9): batch per month; inputs from file upload, manual entry or auto-reconciliation (txnForMonth);
// per-site calculation in paise; reconciliation across sources; maker-checker approval (locks the batch); controlled
// post-approval adjustments; release through the bank-payout provider; bank status callback → paid; history.
import { allowed } from '../../access/enforce.js'
import { createHash } from 'node:crypto'
import { nextId } from '../../../db/counter.js'
import { sess, withTransaction } from '../../../db/transaction.js'
import { currentActor } from '../../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../../lib/errors.js'
import { env } from '../../../config/env.js'
import { logger } from '../../../lib/logger.js'
import { bankPayout } from '../../../providers/bankpayout.js'
import { audit } from '../../audit/service.js'
import { accountLabel, getCompanySettings } from '../../settings/service.js'
import { txnForMonth } from '../../txndata/lookup.js'
import { emitWorkflow } from '../../workflow/service.js'
import { BeneficiaryAccount } from '../accounts/model.js'
import { registeredAccount } from '../accounts/service.js'
import { BmSite } from '../business/model.js'
import { bmPnl } from '../business/service.js'
import { assertChecker, fyOf, parentsResolver, sitesByAtm, sumP, today, trail, type SiteLite } from '../common.js'
import { DEDUCTION_LABELS, ZERO_DED, ZERO_TXN, calcFranchise, type Deductions, type TxnData } from '../plans/calc.js'
import { resolvePlan } from '../plans/service.js'
import { getRules } from '../rules/index.js'
import { parseCount, parseCsv, parseXlsx, rupeesToPaise } from './csv.js'
import { PRE_APPROVAL, PayoutBatch, PayoutLine, effNet, type BatchStatus, type BatchType, type FileIssue, type PayoutBatchDoc, type PayoutLineDoc, type ReconStatus, type ReleaseRec } from './model.js'

type Vertical = PayoutBatchDoc['vertical']

async function loadBatch(batchId: string) {
  const b = await PayoutBatch.findOne({ batchId }, null, sess())
  if (!b) throw notFound('Payout batch')
  return b
}
export const isLocked = (b: Pick<PayoutBatchDoc, 'status' | 'holdFrom'>) => !PRE_APPROVAL.includes(b.status) && b.status !== 'Rejected' && !(b.status === 'On Hold' && PRE_APPROVAL.includes(b.holdFrom ?? 'Draft'))
function assertEditable(b: PayoutBatchDoc) {
  if (b.status === 'Rejected') throw conflict('Rejected batches cannot be changed — create a new batch', 'BATCH_REJECTED')
  if (isLocked(b)) throw conflict('Approved batches are locked — record an adjustment instead', 'BATCH_LOCKED')
  if (b.status === 'On Hold') throw conflict('Batch is on hold — release the hold first', 'BATCH_ON_HOLD')
}
const wf = (b: Pick<PayoutBatchDoc, 'batchId' | 'name'>, event: 'Submit' | 'Approve' | 'Reject', status: string) =>
  emitWorkflow({ module: 'Finance', event, refId: b.batchId, vars: { Record_ID: b.batchId, Current_Status: status, Pending_Action: event === 'Submit' ? `Approve payout batch ${b.name}` : undefined }, nextAction: event === 'Submit' ? { title: `Approve payout batch ${b.name}`, dueHours: 24 } : undefined })

// ── calculation per line ─────────────────────────────────────────────────
type Ctx = { month: string; vertical: Vertical; parents: ReturnType<typeof parentsResolver>; planCache: { candidates?: any; all?: any }; tdsRates: number[] }
async function ctxFor(month: string, vertical: Vertical): Promise<Ctx> {
  const rules = await getRules()
  return { month, vertical, parents: parentsResolver(), planCache: {}, tdsRates: rules.tdsRates }
}
function assertTax(ctx: Ctx, taxPct: number) {
  if (!ctx.tdsRates.includes(taxPct)) throw badRequest(`TDS / GST ${taxPct}% is not one of the approved rates (${ctx.tdsRates.join(', ')}%)`, undefined, 'INVALID_TAX_RATE')
}
/** Franchise engine with the resolved plan; BM engine = received payout − expenses (BM P&L). */
async function computeLine(ctx: Ctx, site: SiteLite, txn: TxnData, ded: Deductions, taxPct: number) {
  const pr = await ctx.parents(site.frId)
  const base = { atmId: site.atmId, siteId: site.siteId, frId: site.frId, frName: pr.frName, mfName: pr.mfName, smfName: pr.smfName, city: site.district, state: site.state, model: site.machineType, month: ctx.month, vertical: ctx.vertical, txn, ded, taxPct }
  if (ctx.vertical === 'Business Model') {
    const p = await bmPnl(site.atmId, ctx.month)
    const bm = await BmSite.findOne({ atmId: site.atmId, status: 'Active', approval: 'Approved' }, null, sess()).lean()
    return { ...base, mfName: bm?.mfName ?? '—', smfName: bm?.superMfName ?? '—', planCode: undefined, planVersion: undefined, planSource: `BM P&L (${p.status})`, gross: p.received, mfRevenue: 0, tlBase: 0, netFranchisee: p.net, withoutTds: p.net, taxAmt: 0, net: p.net, taxPct: 0 }
  }
  const r = await resolvePlan(site.atmId, ctx.month, ctx.planCache)
  const c = calcFranchise(r.plan, txn, ded, taxPct)
  return { ...base, planCode: r.plan?.code, planVersion: r.plan?.version, planSource: r.detail, gross: c.gross, mfRevenue: c.mfRevenue, tlBase: c.tlBase, netFranchisee: c.netFranchisee, withoutTds: c.withoutTds, taxAmt: c.taxAmt, net: c.net }
}
async function isMapped(site: SiteLite | undefined, vertical: Vertical) {
  if (!site) return false
  if (vertical === 'Business Model') return !!(await BmSite.exists({ atmId: site.atmId, status: 'Active', approval: 'Approved' }).session(sess().session ?? null))
  return site.siteType !== 'BM'
}
async function refreshTotals(batchId: string) {
  const lines = await PayoutLine.find({ batchId }, { gross: 1, taxAmt: 1, net: 1, adjTotal: 1 }, sess()).lean()
  const t = { records: lines.length, gross: sumP(lines.map((l) => l.gross)), tds: sumP(lines.map((l) => l.taxAmt)), net: sumP(lines.map((l) => l.net)), adjustments: sumP(lines.map((l) => l.adjTotal ?? 0)) }
  await PayoutBatch.updateOne({ batchId }, t, sess())
  return t
}

// ── batches ──────────────────────────────────────────────────────────────
export type CreateBatchInput = { name: string; month: string; type: BatchType; vertical: Vertical; siteCategory?: string }
export async function createBatch(input: CreateBatchInput) {
  const b = await withTransaction(async () => {
    const name = input.name.trim().toUpperCase()
    if (await PayoutBatch.exists({ name }).session(sess().session ?? null)) throw conflict(`Batch name ${name} is already used`, 'DUPLICATE_NAME')
    const a = currentActor()
    const [b] = await PayoutBatch.create([{ ...input, name, batchId: await nextId('BAT', 5), fy: fyOf(input.month), status: 'Draft', maker: a.userId, makerName: a.name, resolutions: [], releases: [], trail: [trail('Created', input.type)] }], sess())
    await audit({ entity: 'PayoutBatch', ref: b!.batchId, action: 'Batch created', after: b!.toObject() })
    return b!.toObject()
  })
  if (b.type === 'Auto Reconciliation') await recalculate(b.batchId)
  return (await PayoutBatch.findOne({ batchId: b.batchId }).lean())!
}

// ── file upload ──────────────────────────────────────────────────────────
const COUNT_COLS: Record<keyof TxnData, string> = { cash: 'Cash', nonCash: 'Non Cash', postCash: 'Post Cash', postNonCash: 'Post Non Cash', deposit: 'Deposit' }
export type UploadInput = { fileName: string; fileType?: string; csv?: string; rows?: Record<string, string | number>[]; /** XLSX workbook bytes (base64 in the JSON body, or the multipart file). */ xlsx?: Buffer }
const norm = (h: string) => h.trim().toLowerCase().replace(/[^a-z0-9%]/g, '')
const gridToTable = (rows: string[][]) => {
  if (rows.length < 2) throw badRequest('The file has no data rows', undefined, 'EMPTY_FILE')
  const headers = rows[0]!.map(norm)
  return rows.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? '').trim()])))
}

/**
 * Validates every row: ATM ID missing / not in the Site Master or of the wrong vertical → 'Unmapped Site' (row rejected);
 * an ATM appearing again → 'Duplicate' (later rows rejected, the first kept and flagged); missing transaction counts →
 * 'Data Pending' (line kept, flagged); invalid numbers → 'Invalid Value' (row rejected). Re-upload replaces the lines.
 */
export async function uploadFile(batchId: string, input: UploadInput) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (b.type !== 'File-Based Payout') throw badRequest('Files can only be uploaded to a File-Based Payout batch', undefined, 'WRONG_BATCH_TYPE')
    assertEditable(b)
    let table: Record<string, string>[] = []
    if (input.xlsx) {
      const grid = await parseXlsx(input.xlsx)
      if (!grid) throw badRequest('The file is not a readable XLSX workbook', undefined, 'FILE_UNREADABLE')
      table = gridToTable(grid)
    } else if (input.csv) table = gridToTable(parseCsv(input.csv))
    else if (input.rows?.length) table = input.rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [norm(k), String(v ?? '').trim()])))
    else throw badRequest('Provide csv text, an xlsx workbook or rows', undefined, 'EMPTY_FILE')
    if (!table.length || !('atmid' in table[0]!)) throw badRequest('Missing "ATM ID" column', undefined, 'BAD_HEADERS')
    const content: Buffer | string = input.xlsx ?? input.csv ?? JSON.stringify(input.rows)
    const sha256 = createHash('sha256').update(content).digest('hex')
    const dupFile = await PayoutBatch.findOne({ batchId: { $ne: batchId }, 'file.sha256': sha256, status: { $ne: 'Rejected' } }, { batchId: 1, name: 1 }, sess()).lean()
    if (dupFile) throw conflict(`This exact file was already uploaded to batch ${dupFile.name}`, 'DUPLICATE_FILE')
    const ctx = await ctxFor(b.month, b.vertical)
    const sites = await sitesByAtm(table.map((r) => r.atmid ?? ''))
    const issues: FileIssue[] = []
    const seen = new Map<string, string>() // atm → lineId
    await PayoutLine.deleteMany({ batchId }, sess())
    let accepted = 0
    for (let i = 0; i < table.length; i++) {
      const r = table[i]!
      const row = i + 2
      const atmId = (r.atmid ?? '').toUpperCase()
      if (!atmId) {
        issues.push({ row, atmId: '', kind: 'Invalid Value', detail: 'ATM ID is blank' })
        continue
      }
      const site = sites.get(atmId)
      if (!(await isMapped(site, b.vertical))) {
        issues.push({ row, atmId, kind: 'Unmapped Site', detail: site ? `${atmId} is not a ${b.vertical} site` : `${atmId} is not in the Site Master` })
        continue
      }
      if (seen.has(atmId)) {
        issues.push({ row, atmId, kind: 'Duplicate', detail: `${atmId} appears more than once — only the first row is used` })
        await PayoutLine.updateOne({ lineId: seen.get(atmId) }, { $addToSet: { flags: 'Duplicate' } }, sess())
        continue
      }
      const txn = { ...ZERO_TXN }
      let missing = 0
      let bad = ''
      for (const [k, col] of Object.entries(COUNT_COLS) as [keyof TxnData, string][]) {
        const v = parseCount(r[norm(col)])
        if (v === null) bad = `${col} must be a whole number`
        else if (v === undefined) missing += k === 'cash' || k === 'nonCash' ? 1 : 0
        else txn[k] = v
      }
      const ded = { ...ZERO_DED }
      for (const [k, label] of Object.entries(DEDUCTION_LABELS) as [keyof Deductions, string][]) {
        const v = rupeesToPaise(r[norm(label)])
        if (v === null || v < 0) bad = `${label} must be a non-negative amount with at most 2 decimals`
        else ded[k] = v
      }
      const taxRaw = r[norm('TDS/GST %')] ?? r[norm('TDS %')]
      const taxPct = taxRaw ? Number(taxRaw.replace('%', '')) : 2
      if (!Number.isFinite(taxPct) || !ctx.tdsRates.includes(taxPct)) bad = `TDS/GST % must be one of ${ctx.tdsRates.join(', ')}`
      if (bad) {
        issues.push({ row, atmId, kind: 'Invalid Value', detail: bad })
        continue
      }
      const flags: ReconStatus[] = []
      if (missing) {
        flags.push('Data Pending')
        issues.push({ row, atmId, kind: 'Data Pending', detail: 'Cash / Non Cash counts missing' })
      }
      const calc = await computeLine(ctx, site!, txn, ded, taxPct)
      const lineId = await nextId('PL', 7)
      await PayoutLine.create([{ ...calc, lineId, batchId, source: 'File-Based', row, pan: r.pan || undefined, fileAccountNo: r.accno || r.accountno || undefined, remarks: r.remarks || undefined, flags, adjustments: [], adjTotal: 0, pay: 'Ready', utrStatus: 'Pending' }], sess())
      seen.set(atmId, lineId)
      accepted++
    }
    const blocking = issues.some((x) => x.kind !== 'Data Pending')
    b.file = { fileName: input.fileName, fileType: input.fileType ?? (input.xlsx ? 'XLSX' : input.csv ? 'CSV' : 'JSON rows'), sizeBytes: Buffer.byteLength(content), sha256, rows: table.length, accepted, issues, uploadedAt: new Date(), uploadedBy: currentActor().userId }
    b.status = blocking ? 'Uploaded' : 'Validated'
    b.trail.push(trail('File uploaded', `${input.fileName}: ${accepted}/${table.length} rows accepted, ${issues.length} issue(s)`))
    await b.save(sess())
    const totals = await refreshTotals(batchId)
    await audit({ entity: 'PayoutBatch', ref: batchId, action: 'Payout file uploaded', detail: `${input.fileName} · ${accepted} accepted · ${issues.length} issues`, after: { status: b.status, ...totals } })
    return { batchId, status: b.status, rows: table.length, accepted, issues, totals }
  })
}

// ── manual entry ─────────────────────────────────────────────────────────
export type ManualLineInput = { atmId: string; txn: Partial<TxnData>; ded?: Partial<Deductions>; taxPct: number; remarks?: string }
export async function upsertManualLine(batchId: string, input: ManualLineInput) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (b.type !== 'Manual Payout') throw badRequest('Manual entry is only for a Manual Payout batch', undefined, 'WRONG_BATCH_TYPE')
    assertEditable(b)
    const site = (await sitesByAtm([input.atmId])).get(input.atmId.toUpperCase())
    if (!(await isMapped(site, b.vertical))) throw badRequest(`${input.atmId} is not a mapped ${b.vertical} site`, undefined, 'UNMAPPED_SITE')
    const ctx = await ctxFor(b.month, b.vertical)
    assertTax(ctx, input.taxPct)
    const calc = await computeLine(ctx, site!, { ...ZERO_TXN, ...input.txn }, { ...ZERO_DED, ...input.ded }, input.taxPct)
    const existing = await PayoutLine.findOne({ batchId, atmId: site!.atmId }, null, sess())
    let line
    if (existing) {
      const before = existing.toObject()
      existing.set({ ...calc, remarks: input.remarks })
      line = await existing.save(sess())
      await audit({ entity: 'PayoutLine', ref: existing.lineId, action: 'Manual line updated', before, after: line.toObject() })
    } else {
      ;[line] = await PayoutLine.create([{ ...calc, lineId: await nextId('PL', 7), batchId, source: 'Manual', remarks: input.remarks, flags: [], adjustments: [], adjTotal: 0, pay: 'Ready', utrStatus: 'Pending' }], sess())
      await audit({ entity: 'PayoutLine', ref: line!.lineId, action: 'Manual line added', after: line!.toObject() })
    }
    if (b.status === 'Draft') b.status = 'Validated'
    b.trail.push(trail(existing ? 'Line updated' : 'Line added', site!.atmId))
    await b.save(sess())
    await refreshTotals(batchId)
    return line!.toObject()
  })
}
export async function deleteLine(batchId: string, lineId: string) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    assertEditable(b)
    const l = await PayoutLine.findOneAndDelete({ batchId, lineId }, sess())
    if (!l) throw notFound('Payout line')
    b.trail.push(trail('Line removed', l.atmId))
    await b.save(sess())
    await refreshTotals(batchId)
    await audit({ entity: 'PayoutLine', ref: lineId, action: 'Payout line removed', before: l.toObject() })
  })
}

// ── auto reconciliation ──────────────────────────────────────────────────
async function sourceBatches(b: Pick<PayoutBatchDoc, 'month' | 'vertical' | 'batchId'>) {
  const list = await PayoutBatch.find({ month: b.month, vertical: b.vertical, status: { $ne: 'Rejected' }, batchId: { $ne: b.batchId }, type: { $in: ['Manual Payout', 'File-Based Payout'] } }, null, sess()).lean()
  const isPdf = (x: PayoutBatchDoc) => /pdf/i.test(x.file?.fileType ?? '') || /\.pdf$/i.test(x.file?.fileName ?? '')
  const files = list.filter((x) => x.type === 'File-Based Payout')
  return { manual: list.filter((x) => x.type === 'Manual Payout'), files, pdf: files.filter(isPdf), excel: files.filter((x) => !isPdf(x)) }
}
async function safeTxnForMonth(month: string, atmIds?: string[]) {
  try {
    return (await txnForMonth(month, atmIds)) ?? []
  } catch (err) {
    logger.warn({ err, month }, 'txnForMonth failed — continuing without transaction data')
    return []
  }
}

/**
 * Re-runs the engine on an unapproved auto batch. Franchise vertical: transaction counts come from txnForMonth
 * (financial → cash, non-financial → non-cash); deductions / TDS % from the month's file batch, else manual batch, for the
 * same ATM; ATMs that are only in the file / manual sources are added with their own counts. BM vertical: one line per
 * approved BM site from the BM P&L.
 */
export async function recalculate(batchId: string) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (b.type !== 'Auto Reconciliation') throw badRequest('Only Auto Reconciliation batches are recalculated', undefined, 'WRONG_BATCH_TYPE')
    assertEditable(b)
    const ctx = await ctxFor(b.month, b.vertical)
    const src = await sourceBatches(b)
    const srcLines = await PayoutLine.find({ batchId: { $in: [...src.files, ...src.manual].map((x) => x.batchId) } }, null, sess()).lean()
    const fileIds = new Set(src.files.map((x) => x.batchId))
    const srcByAtm = new Map<string, PayoutLineDoc>()
    for (const l of [...srcLines.filter((l) => fileIds.has(l.batchId)), ...srcLines.filter((l) => !fileIds.has(l.batchId))]) if (!srcByAtm.has(l.atmId)) srcByAtm.set(l.atmId, l)
    const want = new Map<string, { txn: TxnData; ded: Deductions; taxPct: number }>()
    if (b.vertical === 'Business Model') {
      for (const s of await BmSite.find({ status: 'Active', approval: 'Approved' }, null, sess()).lean()) want.set(s.atmId, { txn: { ...ZERO_TXN }, ded: { ...ZERO_DED }, taxPct: 0 })
    } else {
      for (const t of await safeTxnForMonth(b.month)) {
        const atm = t.atmId.toUpperCase()
        const s = srcByAtm.get(atm)
        want.set(atm, { txn: { ...ZERO_TXN, ...(s?.txn ? { postCash: s.txn.postCash, postNonCash: s.txn.postNonCash, deposit: s.txn.deposit } : {}), cash: t.financial, nonCash: t.nonFinancial }, ded: { ...ZERO_DED, ...(s?.ded ?? {}) }, taxPct: s?.taxPct ?? 2 })
      }
      for (const [atm, s] of srcByAtm) if (!want.has(atm)) want.set(atm, { txn: { ...ZERO_TXN, ...s.txn }, ded: { ...ZERO_DED, ...s.ded }, taxPct: s.taxPct })
    }
    const sites = await sitesByAtm([...want.keys()])
    const own = await PayoutLine.find({ batchId }, null, sess())
    const have = new Map(own.map((l) => [l.atmId, l]))
    let changed = 0
    let added = 0
    let skipped = 0
    for (const [atm, w] of want) {
      const site = sites.get(atm)
      if (!(await isMapped(site, b.vertical))) {
        skipped++
        continue
      }
      const taxPct = ctx.tdsRates.includes(w.taxPct) ? w.taxPct : 2
      const calc = await computeLine(ctx, site!, w.txn, w.ded, taxPct)
      const cur = have.get(atm)
      if (cur) {
        if (cur.net !== calc.net || cur.gross !== calc.gross || cur.taxAmt !== calc.taxAmt || JSON.stringify(cur.toObject().txn) !== JSON.stringify(calc.txn)) {
          cur.set(calc)
          await cur.save(sess())
          changed++
        }
      } else {
        await PayoutLine.create([{ ...calc, lineId: await nextId('PL', 7), batchId, source: 'Auto', flags: [], adjustments: [], adjTotal: 0, pay: 'Ready', utrStatus: 'Pending' }], sess())
        added++
      }
    }
    if (b.status === 'Draft') b.status = 'Validated'
    b.trail.push(trail('Recalculated', `${changed} changed, ${added} added, ${skipped} unmapped skipped`))
    await b.save(sess())
    const totals = await refreshTotals(batchId)
    await audit({ entity: 'PayoutBatch', ref: batchId, action: 'Batch recalculated', detail: `${changed} changed, ${added} added, ${skipped} skipped`, after: totals })
    return { changed, added, skipped, totals }
  })
}

// ── reconciliation (§9.4–9.6) ────────────────────────────────────────────
const PRIORITY: ReconStatus[] = ['Duplicate', 'Unmapped Site', 'Account Mismatch', 'Account Pending', 'Data Pending', 'PDF Only', 'Excel Only', 'Variance Found', 'Matched']
export type ReconRow = { atmId: string; siteId: string; frId: string; frName: string; manual?: number; file?: number; auto?: number; mVsA?: number; fVsA?: number; mVsF?: number; status: ReconStatus; issues: ReconStatus[]; remarks: string; resolution?: PayoutBatchDoc['resolutions'][number]; critical: boolean }
function diffRemark(a?: PayoutLineDoc, b?: PayoutLineDoc) {
  if (!a || !b) return 'Amount difference'
  const d = (Object.keys(DEDUCTION_LABELS) as (keyof Deductions)[]).filter((k) => (a.ded[k] ?? 0) !== (b.ded[k] ?? 0)).map((k) => DEDUCTION_LABELS[k])
  if (d.length) return `${d.join(', ')} difference`
  if ((Object.keys(a.txn) as (keyof TxnData)[]).some((k) => a.txn[k] !== b.txn[k])) return 'Transaction count difference'
  if (a.taxPct !== b.taxPct) return 'TDS / GST % difference'
  return 'Amount difference'
}
/** Compares manual, file and auto amounts per ATM; tolerance = §21-14 varianceTolerance (pending → 0 paise). */
export async function reconciliation(batchId: string) {
  const b = await loadBatch(batchId)
  if (b.type !== 'Auto Reconciliation') throw badRequest('Reconciliation runs on an Auto Reconciliation batch', undefined, 'WRONG_BATCH_TYPE')
  const rules = await getRules()
  const tol = rules.varianceTolerance ?? 0
  const src = await sourceBatches(b)
  const all = await PayoutLine.find({ batchId: { $in: [b.batchId, ...src.manual.map((x) => x.batchId), ...src.files.map((x) => x.batchId)] } }, null, sess()).lean()
  const group = (ids: Set<string>) => {
    const m = new Map<string, PayoutLineDoc[]>()
    for (const l of all) if (ids.has(l.batchId)) m.set(l.atmId, [...(m.get(l.atmId) ?? []), l])
    return m
  }
  const ids = (xs: PayoutBatchDoc[]) => new Set(xs.map((x) => x.batchId))
  const mMap = group(ids(src.manual))
  const fMap = group(ids(src.files))
  const pMap = group(ids(src.pdf))
  const eMap = group(ids(src.excel))
  const aMap = group(new Set([b.batchId]))
  const sites = await sitesByAtm([...new Set(all.map((l) => l.atmId))])
  const atms = [...new Set([...aMap.keys(), ...mMap.keys(), ...fMap.keys()])].sort()
  const rows: ReconRow[] = []
  for (const k of atms) {
    const ml = mMap.get(k)
    const fl = fMap.get(k)
    const al = aMap.get(k)
    const manualLine = ml?.[0]
    const fileLine = eMap.get(k)?.[0] ?? fl?.[0]
    const autoLine = al?.[0]
    const any = (autoLine ?? fileLine ?? manualLine)!
    const mv = manualLine && effNet(manualLine)
    const fv = fileLine && effNet(fileLine)
    const av = autoLine && effNet(autoLine)
    const issues = new Set<ReconStatus>()
    if ((ml?.length ?? 0) > 1 || (al?.length ?? 0) > 1 || (eMap.get(k)?.length ?? 0) > 1 || (pMap.get(k)?.length ?? 0) > 1) issues.add('Duplicate')
    for (const l of [...(ml ?? []), ...(fl ?? []), ...(al ?? [])]) for (const f of l.flags ?? []) issues.add(f)
    if (!(await isMapped(sites.get(k), b.vertical))) issues.add('Unmapped Site')
    if (b.vertical === 'Franchise Model') {
      const acc = await registeredAccount(any.frId, k)
      const fileAcc = fl?.map((l) => l.fileAccountNo).find(Boolean)
      if (fileAcc && acc.accountNo && fileAcc.replace(/\D/g, '') !== acc.accountNo.replace(/\D/g, '')) issues.add('Account Mismatch')
      if (acc.state !== 'Verified') issues.add('Account Pending')
    }
    if (!autoLine || (src.manual.length && !ml) || (src.files.length && !fl)) issues.add('Data Pending')
    if (src.pdf.length && src.excel.length) {
      if (pMap.has(k) && !eMap.has(k)) issues.add('PDF Only')
      if (eMap.has(k) && !pMap.has(k)) issues.add('Excel Only')
    }
    const mVsA = mv !== undefined && av !== undefined ? mv - av : undefined
    const fVsA = fv !== undefined && av !== undefined ? fv - av : undefined
    const mVsF = mv !== undefined && fv !== undefined ? mv - fv : undefined
    if ([mVsA, fVsA, mVsF].some((d) => d !== undefined && Math.abs(d) > tol)) issues.add('Variance Found')
    const status = PRIORITY.find((s) => issues.has(s)) ?? 'Matched'
    const resolution = b.resolutions.find((r) => r.atmId === k)
    let remarks = '—'
    if (status === 'Variance Found') remarks = diffRemark(mVsA ? manualLine : fileLine, autoLine)
    else if (status === 'Data Pending') remarks = !autoLine ? 'Not in auto batch — Recalculate' : src.manual.length && !ml ? 'Manual entry missing' : src.files.length && !fl ? 'Not in payout file' : 'Source numbers missing'
    else if (status === 'Unmapped Site') remarks = 'ATM not in site master'
    else if (status === 'Account Pending') remarks = 'Beneficiary account not verified'
    else if (status === 'Account Mismatch') remarks = 'Bank account differs from Account Mapping'
    else if (status === 'Duplicate') remarks = 'ATM appears more than once'
    else if (status !== 'Matched') remarks = `Record only in ${status === 'PDF Only' ? 'PDF' : 'Excel'}`
    if (resolution) remarks = resolution.reason
    rows.push({ atmId: k, siteId: any.siteId, frId: any.frId, frName: any.frName, manual: mv, file: fv, auto: av, mVsA, fVsA, mVsF, status, issues: PRIORITY.filter((s) => issues.has(s)), remarks, resolution, critical: status !== 'Matched' && !resolution })
  }
  const summary = Object.fromEntries(PRIORITY.map((s) => [s, rows.filter((r) => r.status === s).length]))
  return { batchId, month: b.month, tolerancePaise: tol, tolerancePending: rules.varianceTolerance === null, sources: { manual: src.manual.map((x) => x.batchId), files: src.files.map((x) => x.batchId) }, summary, unresolved: rows.filter((r) => r.critical).length, rows }
}

/** Records how a mismatch is settled. Manual / File-Based copy that source's inputs onto the auto line; Custom sets the net. */
export async function resolveMismatch(batchId: string, input: { atmId: string; accepted: 'Auto' | 'Manual' | 'File-Based' | 'Custom'; amount?: number; reason: string }) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (b.type !== 'Auto Reconciliation') throw badRequest('Resolutions apply to Auto Reconciliation batches', undefined, 'WRONG_BATCH_TYPE')
    assertEditable(b)
    const atmId = input.atmId.toUpperCase()
    const line = await PayoutLine.findOne({ batchId, atmId }, null, sess())
    if (input.accepted !== 'Auto' && !line) throw badRequest(`${atmId} has no line in this batch — recalculate first`, undefined, 'NO_LINE')
    if (line && (input.accepted === 'Manual' || input.accepted === 'File-Based')) {
      const src = await sourceBatches(b)
      const pool = input.accepted === 'Manual' ? src.manual : src.files
      const s = await PayoutLine.findOne({ batchId: { $in: pool.map((x) => x.batchId) }, atmId }, null, sess()).lean()
      if (!s) throw badRequest(`No ${input.accepted} line for ${atmId} this month`, undefined, 'NO_SOURCE_LINE')
      const ctx = await ctxFor(b.month, b.vertical)
      const site = (await sitesByAtm([atmId])).get(atmId)!
      line.set({ ...(await computeLine(ctx, site, { ...ZERO_TXN, ...s.txn }, { ...ZERO_DED, ...s.ded }, s.taxPct)), remarks: `Accepted ${input.accepted}: ${input.reason}` })
      await line.save(sess())
    } else if (line && input.accepted === 'Custom') {
      if (input.amount === undefined) throw badRequest('Custom resolution needs an amount (paise)')
      line.net = input.amount
      line.remarks = `Custom amount accepted: ${input.reason}`
      await line.save(sess())
    }
    b.resolutions = [...b.resolutions.filter((r) => r.atmId !== atmId), { atmId, accepted: input.accepted, amount: input.accepted === 'Custom' ? (input.amount ?? null) : null, reason: input.reason, by: currentActor().userId, at: new Date() }]
    b.trail.push(trail('Mismatch resolved', `${atmId}: ${input.accepted} — ${input.reason}`))
    await b.save(sess())
    await refreshTotals(batchId)
    await audit({ entity: 'PayoutBatch', ref: batchId, action: 'Reconciliation mismatch resolved', detail: `${atmId}: ${input.accepted}`, after: input })
    return (await PayoutBatch.findOne({ batchId }, null, sess()).lean())!
  })
}

/**
 * Reopen a recorded resolution (before approval): the resolution moves to `reopenedResolutions`, and a line that the
 * resolution had changed (Manual / File-Based / Custom) is recomputed from the auto inputs, so the mismatch shows again.
 */
export async function reopenResolution(batchId: string, atmIdIn: string, reason: string) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (b.type !== 'Auto Reconciliation') throw badRequest('Resolutions apply to Auto Reconciliation batches', undefined, 'WRONG_BATCH_TYPE')
    assertEditable(b)
    const atmId = atmIdIn.toUpperCase()
    const res = b.resolutions.find((r) => r.atmId === atmId)
    if (!res) throw notFound('Resolution')
    const a = currentActor()
    const r = { atmId: res.atmId, accepted: res.accepted, amount: res.amount ?? null, reason: res.reason, by: res.by, at: res.at }
    b.reopenedResolutions.push({ ...r, reopenedBy: a.userId, reopenedAt: new Date(), reopenReason: reason })
    b.resolutions = b.resolutions.filter((x) => x.atmId !== atmId)
    let recomputed = false
    if (res.accepted !== 'Auto') {
      const line = await PayoutLine.findOne({ batchId, atmId }, null, sess())
      const site = (await sitesByAtm([atmId])).get(atmId)
      if (line && site) {
        const ctx = await ctxFor(b.month, b.vertical)
        let txn: TxnData = { ...ZERO_TXN }
        let ded: Deductions = { ...ZERO_DED }
        let taxPct = 2
        if (b.vertical === 'Franchise Model') {
          const src = await sourceBatches(b)
          const fileIds = new Set(src.files.map((x) => x.batchId))
          const srcLines = await PayoutLine.find({ batchId: { $in: [...src.files, ...src.manual].map((x) => x.batchId) }, atmId }, null, sess()).lean()
          const s = srcLines.find((l) => fileIds.has(l.batchId)) ?? srcLines[0]
          const t = (await safeTxnForMonth(b.month, [atmId])).find((x) => x.atmId.toUpperCase() === atmId)
          txn = t ? { ...ZERO_TXN, ...(s?.txn ? { postCash: s.txn.postCash, postNonCash: s.txn.postNonCash, deposit: s.txn.deposit } : {}), cash: t.financial, nonCash: t.nonFinancial } : { ...ZERO_TXN, ...(s?.txn ?? {}) }
          ded = { ...ZERO_DED, ...(s?.ded ?? {}) }
          taxPct = ctx.tdsRates.includes(s?.taxPct ?? 2) ? (s?.taxPct ?? 2) : 2
        }
        line.set({ ...(await computeLine(ctx, site, txn, ded, taxPct)), remarks: `Resolution reopened: ${reason}` })
        await line.save(sess())
        recomputed = true
      }
    }
    b.trail.push(trail('Resolution reopened', `${atmId}: ${res.accepted} — ${reason}`))
    await b.save(sess())
    await refreshTotals(batchId)
    await audit({ entity: 'PayoutBatch', ref: batchId, action: 'Reconciliation resolution reopened', detail: `${atmId}: ${reason}`, before: r, after: { recomputed } })
    return { ...(await PayoutBatch.findOne({ batchId }, null, sess()).lean())!, recomputed }
  })
}

// ── approval flow ────────────────────────────────────────────────────────
async function setStatus(b: InstanceType<typeof PayoutBatch>, status: BatchStatus, action: string, note?: string) {
  const before = b.status
  b.status = status
  b.trail.push(trail(action, note))
  await b.save(sess())
  await audit({ entity: 'PayoutBatch', ref: b.batchId, action: `Batch ${action.toLowerCase()}`, detail: note, before: { status: before }, after: { status } })
}
export async function submitBatch(batchId: string) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    assertEditable(b)
    if (b.status === 'Pending Approval') throw conflict('Batch is already pending approval', 'INVALID_STATE')
    if (!b.records) throw badRequest('No payout lines yet', undefined, 'EMPTY_BATCH')
    b.submittedBy = currentActor().userId
    await setStatus(b, 'Pending Approval', 'Submitted for approval')
    await wf(b, 'Submit', 'Pending Approval')
    return b.toObject()
  })
}
export async function approveBatch(batchId: string, note?: string) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (b.status === 'On Hold') throw conflict('Batch is on hold — release the hold first', 'BATCH_ON_HOLD')
    if (!PRE_APPROVAL.includes(b.status)) throw conflict(`Batch is already ${b.status}`, 'INVALID_STATE')
    if (b.makerName && b.maker === currentActor().userId) throw forbidden('Maker-checker: the user who created this batch cannot approve it.', 'MAKER_CHECKER')
    assertChecker(b.submittedBy, 'a payout batch')
    if (!b.records) throw badRequest('No payout lines yet (extraction pending or empty batch)', undefined, 'EMPTY_BATCH')
    if (b.file?.issues.some((i) => i.kind !== 'Data Pending')) throw conflict('The uploaded file still has rejected rows — fix and re-upload, or approve the batch without them by re-uploading a clean file', 'FILE_ISSUES')
    if (b.type === 'Auto Reconciliation') {
      const r = await reconciliation(batchId)
      if (r.unresolved) throw conflict(`${r.unresolved} critical mismatch(es) unresolved — resolve or hold before approval`, 'UNRESOLVED_MISMATCH', { unresolved: r.rows.filter((x) => x.critical).map((x) => ({ atmId: x.atmId, status: x.status })) })
    }
    const a = currentActor()
    b.checker = a.userId
    b.checkerName = a.name
    b.approvedAt = new Date()
    await setStatus(b, 'Approved', 'Approved', note)
    await wf(b, 'Approve', 'Approved')
    return b.toObject()
  })
}
export async function rejectBatch(batchId: string, reason: string) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (!PRE_APPROVAL.includes(b.status) && b.status !== 'On Hold') throw conflict(`Batch is ${b.status}`, 'INVALID_STATE')
    if (isLocked(b)) throw conflict('Approved batches cannot be rejected — use adjustments / reversals', 'BATCH_LOCKED')
    assertChecker(b.submittedBy ?? b.maker, 'a payout batch')
    b.rejectReason = reason
    await setStatus(b, 'Rejected', 'Rejected', reason)
    await wf(b, 'Reject', 'Rejected')
    return b.toObject()
  })
}
export async function holdBatch(batchId: string, reason: string) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (['On Hold', 'Rejected', 'Completed', 'Released'].includes(b.status)) throw conflict(`Batch is ${b.status}`, 'INVALID_STATE')
    b.holdFrom = b.status
    await setStatus(b, 'On Hold', 'Put on hold', reason)
    return b.toObject()
  })
}
export async function unholdBatch(batchId: string) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (b.status !== 'On Hold') throw conflict('Batch is not on hold', 'INVALID_STATE')
    const back = (b.holdFrom ?? 'Pending Approval') as BatchStatus
    b.holdFrom = undefined
    await setStatus(b, back, 'Hold released', `Back to ${back}`)
    return b.toObject()
  })
}

/**
 * Controlled correction after approval: an adjustment / reversal entry per line (the calculated amounts stay).
 * Maker-checker: the entry is created **Pending** and only counts once a different checker approves it
 * (`decideAdjustment`). Bounds: the resulting net can never be negative; one pending entry per line; entries whose
 * |delta| exceeds PAYOUT_ADJ_ADMIN_THRESHOLD_PAISE need a Super Admin / Admin approver. Lines with a pending entry
 * are not released.
 */
export async function addAdjustment(batchId: string, lineId: string, input: { after: number; reason: string; kind?: 'Adjustment' | 'Reversal' }) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (!isLocked(b)) throw conflict('Unapproved batches are edited directly — adjustments are for approved batches', 'NOT_APPROVED')
    if (b.status === 'Completed') throw conflict('Completed batches are closed', 'BATCH_COMPLETED')
    const l = await PayoutLine.findOne({ batchId, lineId }, null, sess())
    if (!l) throw notFound('Payout line')
    assertAdjustable(l)
    if (l.adjustments.some((x) => x.status === 'Pending')) throw conflict('This line already has an adjustment awaiting approval', 'PENDING_EXISTS')
    if (input.after < 0) throw badRequest('An adjustment cannot make the net payout negative', undefined, 'NEGATIVE_NET')
    const before = effNet(l)
    const delta = input.after - before
    if (!delta) throw badRequest('The new amount equals the current amount')
    const kind = input.kind ?? 'Adjustment'
    const a = currentActor()
    const adjId = await nextId('ADJ', 5)
    l.adjustments.push({ adjId, kind, before, after: input.after, delta, reason: input.reason, by: a.userId, byName: a.name, at: new Date(), status: 'Pending' })
    await l.save(sess())
    b.trail.push(trail(`${kind} requested`, `${l.atmId}: ${before} → ${input.after} paise — ${input.reason} (${adjId}, pending approval)`))
    await b.save(sess())
    await audit({ entity: 'PayoutLine', ref: lineId, action: `${kind} requested`, detail: input.reason, before: { net: before }, after: { net: input.after, adjId, status: 'Pending' } })
    await emitWorkflow({ module: 'Finance', event: 'Submit', refId: `${batchId}/${adjId}`, vars: { Record_ID: adjId, Current_Status: `${kind} pending approval`, Pending_Action: `Approve ${kind.toLowerCase()} on ${l.atmId}` }, nextAction: { title: `Approve ${kind.toLowerCase()} ${adjId} (${l.atmId})`, dueHours: 24 } })
    return { ...l.toObject(), adjustment: l.toObject().adjustments.at(-1) }
  })
}

function assertAdjustable(l: Pick<PayoutLineDoc, 'pay' | 'utrStatus'>) {
  if (l.pay === 'Released' && l.utrStatus !== 'Pending') throw conflict('This line is already paid — record the correction in next month’s batch', 'LINE_PAID')
  if (l.pay === 'Released') throw conflict('This line is with the bank — wait for its status before adjusting', 'LINE_IN_FLIGHT')
}

/** Checker decision on a pending adjustment (not the requester; above the threshold: Super Admin / Admin only). */
export async function decideAdjustment(batchId: string, lineId: string, adjId: string, decision: 'Approved' | 'Rejected', remark?: string) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (b.status === 'Completed') throw conflict('Completed batches are closed', 'BATCH_COMPLETED')
    const l = await PayoutLine.findOne({ batchId, lineId }, null, sess())
    if (!l) throw notFound('Payout line')
    const adj = l.adjustments.find((x) => x.adjId === adjId)
    if (!adj) throw notFound('Adjustment')
    if (adj.status !== 'Pending') throw conflict(`Adjustment is ${adj.status ?? 'Approved'}`, 'INVALID_STATE')
    const a = currentActor()
    assertChecker(adj.by, 'an adjustment')
    if (decision === 'Rejected' && !remark?.trim()) throw badRequest('A rejection remark is required', undefined, 'REASON_REQUIRED')
    if (decision === 'Approved') {
      assertAdjustable(l)
      if (Math.abs(adj.delta) > env.PAYOUT_ADJ_ADMIN_THRESHOLD_PAISE && !(await allowed(a, 'finance.payout-large-adjustment', 'Approve'))) throw forbidden(`Adjustments above ${env.PAYOUT_ADJ_ADMIN_THRESHOLD_PAISE} paise need a Super Admin / Admin approver`, 'ADMIN_APPROVAL_REQUIRED', { thresholdPaise: env.PAYOUT_ADJ_ADMIN_THRESHOLD_PAISE })
      // the request is valid only against the line as it was when requested
      if (effNet(l) !== adj.before) throw conflict('The line changed since this adjustment was requested — reject it and request a new one', 'STALE_ADJUSTMENT')
      if (adj.after < 0) throw badRequest('An adjustment cannot make the net payout negative', undefined, 'NEGATIVE_NET')
      l.adjTotal = (l.adjTotal ?? 0) + adj.delta
    }
    Object.assign(adj, { status: decision, decidedBy: a.userId, decidedByName: a.name, decidedAt: new Date(), decisionRemark: remark })
    l.markModified('adjustments')
    await l.save(sess())
    b.trail.push(trail(`${adj.kind} ${decision.toLowerCase()}`, `${l.atmId}: ${adjId}${remark ? ` — ${remark}` : ''}`))
    await b.save(sess())
    await refreshTotals(batchId)
    await audit({ entity: 'PayoutLine', ref: lineId, action: `${adj.kind} ${decision.toLowerCase()}`, detail: remark ?? adj.reason, before: { net: adj.before }, after: { net: effNet(l), adjId, status: decision } })
    await emitWorkflow({ module: 'Finance', event: decision === 'Approved' ? 'Approve' : 'Reject', refId: `${batchId}/${adjId}`, vars: { Record_ID: adjId, Current_Status: `${adj.kind} ${decision.toLowerCase()}` } })
    return l.toObject()
  })
}

// ── line-level hold before release ───────────────────────────────────────
/** Manual hold of one line (maker): the release skips it until a checker lifts the hold. Not for released / paid lines. */
export async function holdLine(batchId: string, lineId: string, reason: string) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (['Rejected', 'Completed'].includes(b.status)) throw conflict(`Batch is ${b.status}`, 'INVALID_STATE')
    const l = await PayoutLine.findOne({ batchId, lineId }, null, sess())
    if (!l) throw notFound('Payout line')
    if (l.manualHold) throw conflict('Line is already on hold', 'INVALID_STATE')
    if (l.pay === 'Released') throw conflict('This line is already with the bank / paid', 'LINE_IN_FLIGHT')
    const before = { pay: l.pay, holdReason: l.holdReason }
    const a = currentActor()
    l.manualHold = { reason, by: a.userId, byName: a.name, at: new Date() }
    l.pay = 'On Hold'
    l.holdReason = `Manual hold: ${reason}`
    await l.save(sess())
    b.trail.push(trail('Line put on hold', `${l.atmId}: ${reason}`))
    await b.save(sess())
    await audit({ entity: 'PayoutLine', ref: lineId, action: 'Line put on hold', detail: reason, before, after: { pay: l.pay, holdReason: l.holdReason } })
    return l.toObject()
  })
}
/** Lift a manual line hold (checker — not the user who held it). The line becomes releasable again. */
export async function unholdLine(batchId: string, lineId: string, note?: string) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (['Rejected', 'Completed'].includes(b.status)) throw conflict(`Batch is ${b.status}`, 'INVALID_STATE')
    const l = await PayoutLine.findOne({ batchId, lineId }, null, sess())
    if (!l) throw notFound('Payout line')
    if (!l.manualHold) throw conflict('Line has no manual hold', 'INVALID_STATE')
    if (l.manualHold.by === currentActor().userId) throw forbidden('Maker-checker: the user who held the line cannot release the hold.', 'MAKER_CHECKER')
    const before = { pay: l.pay, holdReason: l.holdReason, manualHold: l.manualHold }
    l.manualHold = null
    l.pay = 'Ready'
    l.holdReason = undefined
    await l.save(sess())
    b.trail.push(trail('Line hold released', `${l.atmId}${note ? `: ${note}` : ''}`))
    await b.save(sess())
    await audit({ entity: 'PayoutLine', ref: lineId, action: 'Line hold released', detail: note, before, after: { pay: 'Ready' } })
    return l.toObject()
  })
}

// ── release + bank status ────────────────────────────────────────────────
async function payAccountFor(l: PayoutLineDoc) {
  if (l.vertical === 'Business Model') {
    const bm = await BmSite.findOne({ atmId: l.atmId }, null, sess()).lean()
    const owner = bm?.mfId ?? bm?.superMfId
    const acc = owner ? await BeneficiaryAccount.findOne({ beneficiaryId: owner, beneficiaryType: { $in: ['MF', 'Super MF'] }, status: 'Active', kycVerified: true }, null, sess()).lean() : null
    return acc ? { state: 'Verified' as const, holder: acc.holder, bank: acc.bank, accountNo: acc.accountNo, ifsc: acc.ifsc, source: `Beneficiary ${acc.accountId}` } : { state: 'Missing' as const, source: 'No verified MF / Super MF account' }
  }
  return registeredAccount(l.frId, l.atmId)
}
/**
 * Sends every releasable line (Ready / Failed / On Hold) with a positive net and a verified account to the bank provider
 * as one NEFT/RTGS/IMPS file. Lines without a verified account, or with net ≤ 0 (§21-12 pending → hold), go On Hold.
 */
export async function releaseBatch(batchId: string, input: { paymentMode: 'NEFT' | 'RTGS' | 'IMPS'; debitAccount: string; valueDate?: string }) {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (!['Approved', 'Released'].includes(b.status)) throw conflict(`Only approved batches are released (this one is ${b.status})`, 'NOT_APPROVED')
    const me = currentActor().userId
    // segregation of duties: the releaser is never the batch maker / submitter
    if ([b.maker, b.submittedBy].includes(me)) throw forbidden('Maker-checker: the user who created or submitted this batch cannot release it.', 'MAKER_CHECKER')
    // the debit account must be one of the company's own bank accounts (Company settings) — matched on its release
    // label ("Name - number") or the bare account number, and always recorded as the label
    const want = input.debitAccount.trim()
    const company = await getCompanySettings()
    const debit = company.bankAccounts.find((x) => x.accountNo && (accountLabel(x) === want || x.accountNo === want))
    if (!debit) throw badRequest(`Debit account "${want}" is not one of the company bank accounts in Company settings`, { allowed: company.bankAccounts.map(accountLabel) }, 'UNKNOWN_DEBIT_ACCOUNT')
    input = { ...input, debitAccount: accountLabel(debit) }
    const rules = await getRules()
    // Failed lines are re-sent only when the failure came from the bank (provider sync / signed webhook) or a manual
    // failure was confirmed by a second user — a manual "Failed" alone never triggers a second payment.
    const lines = await PayoutLine.find({ batchId, pay: { $in: ['Ready', 'Failed', 'On Hold'] }, manualHold: null, $or: [{ pay: { $ne: 'Failed' } }, { failSource: { $in: ['Provider', 'Confirmed'] } }] }, null, sess())
    const adjusters = new Set(lines.flatMap((l) => (l.adjustments ?? []).filter((x) => x.status !== 'Rejected').map((x) => x.by)))
    if (adjusters.has(me)) throw forbidden('Maker-checker: you requested an adjustment on a line of this batch — another checker must release it.', 'MAKER_CHECKER')
    const manuallyHeld = await PayoutLine.countDocuments({ batchId, manualHold: { $ne: null }, pay: 'On Hold' }).session(sess().session ?? null)
    const items = []
    let held = 0
    for (const l of lines) {
      const net = effNet(l)
      const acc = await payAccountFor(l.toObject())
      const pendingAdj = (l.adjustments ?? []).some((x) => x.status === 'Pending')
      const hold = pendingAdj ? 'Adjustment awaiting approval' : net <= 0 ? `Net ${net} paise ≤ 0 — ${rules.negativeProfitTreatment ? `§21-12: ${rules.negativeProfitTreatment}` : '§21-12 pending: held'}` : acc.state !== 'Verified' ? `Beneficiary account ${acc.state === 'Missing' ? 'missing' : 'not verified'}` : null
      if (hold) {
        l.pay = 'On Hold'
        l.holdReason = hold
        await l.save(sess())
        held++
        continue
      }
      l.payAccount = { holder: acc.holder!, bank: acc.bank, accountNo: acc.accountNo!, ifsc: acc.ifsc!, source: acc.source }
      const attempt = (b.releases ?? []).filter((r) => r.lineIds.includes(l.lineId)).length + 1 // part of the bank idempotency key
      items.push({ ref: l.lineId, beneficiaryName: acc.holder!, accountNo: acc.accountNo!, ifsc: acc.ifsc!, amountPaise: net, narration: `${b.name} ${l.atmId}`, attempt })
      l.attempt = attempt
    }
    held += manuallyHeld
    if (!items.length) throw conflict(`Nothing to release — ${held} line(s) on hold (account / negative net / manual hold)`, 'NOTHING_TO_RELEASE')
    const provider = bankPayout()
    const valueDate = input.valueDate ?? today()
    const file = await provider.submit({ batchRef: b.name, debitAccount: input.debitAccount, paymentMode: input.paymentMode, valueDate, items })
    const ids = new Set(items.map((i) => i.ref))
    for (const l of lines) {
      if (!ids.has(l.lineId)) continue
      l.pay = 'Released'
      l.utrStatus = 'Pending'
      l.holdReason = undefined
      l.failReason = undefined
      l.failSource = undefined
      l.failMarkedBy = undefined
      const pid = file.providerIds?.[l.lineId]
      l.providerPayoutId = pid
      l.attempts = [...(l.attempts ?? []), { attempt: l.attempt ?? 1, releaseRef: file.providerRef, providerPayoutId: pid, at: new Date() }]
      await l.save(sess())
    }
    const a = currentActor()
    const rec: ReleaseRec = { releaseId: await nextId('REL', 5), paymentMode: input.paymentMode, debitAccount: input.debitAccount, valueDate, provider: provider.name, providerRef: file.providerRef, fileName: file.fileName, sha256: file.sha256, content: file.content, count: file.count, totalPaise: file.totalPaise, lineIds: [...ids], heldLines: held, releasedAt: new Date(), releasedBy: a.userId, releasedByName: a.name }
    b.releases.push(rec)
    await setStatus(b, 'Released', 'Payment released', `${file.count} line(s), ${file.totalPaise} paise via ${provider.name} (${file.providerRef}); ${held} held`)
    return { batchId, releaseId: rec.releaseId, providerRef: file.providerRef, fileName: file.fileName, count: file.count, totalPaise: file.totalPaise, held }
  })
}

export type BankResult = { ref: string; status: 'Credited' | 'Failed' | 'Pending'; utr?: string; reason?: string; at?: string; attempt?: number; providerPayoutId?: string }
/**
 * Applies bank statuses: Credited → UTR recorded (Reconciled); Failed → line can be re-released. All credited → Completed.
 * `source`:
 *  - 'provider' (provider sync / signed webhook): statuses for an older attempt / another provider payout id than the
 *    line's current one are ignored (replays); a failure is marked `failSource: Provider` and is re-releasable;
 *  - 'manual' (a payout checker): Credited needs a UTR; a reconciled (credited) line can never be marked Failed; a
 *    manual failure needs a reason and is only re-released after a second user confirms it (`confirmLineFailure`)
 *    or the provider reports it.
 */
export async function applyBankStatus(batchId: string, results: BankResult[], source: 'provider' | 'manual' = 'provider') {
  return withTransaction(async () => {
    const b = await loadBatch(batchId)
    if (b.status !== 'Released') throw conflict(`Batch is ${b.status}, not Released`, 'INVALID_STATE')
    const me = currentActor()
    let credited = 0
    let failed = 0
    let ignored = 0
    for (const r of results) {
      if (r.status === 'Pending') continue
      const l = await PayoutLine.findOne({ batchId, lineId: r.ref }, null, sess())
      if (source === 'manual' && l?.utrStatus === 'Reconciled' && r.status === 'Failed') throw conflict(`${r.ref} is already credited (UTR ${l.utr}) — a credited line cannot be marked Failed manually`, 'LINE_CREDITED')
      if (!l || l.pay !== 'Released' || l.utrStatus === 'Reconciled') continue
      if (source === 'provider') {
        const stale = (r.attempt !== undefined && l.attempt !== undefined && r.attempt !== l.attempt) || (!!r.providerPayoutId && !!l.providerPayoutId && r.providerPayoutId !== l.providerPayoutId)
        if (stale) {
          ignored++
          logger.warn({ lineId: l.lineId, attempt: r.attempt, current: l.attempt, providerPayoutId: r.providerPayoutId }, 'bank status for a superseded payout attempt ignored')
          continue
        }
      }
      if (r.status === 'Credited') {
        if (!r.utr || !/^[A-Z0-9]{8,22}$/.test(r.utr)) throw badRequest(`Invalid UTR for ${r.ref}`, undefined, 'INVALID_UTR')
        l.utr = r.utr
        l.utrStatus = 'Reconciled'
        l.paidDate = (r.at ?? new Date().toISOString()).slice(0, 10)
        credited++
      } else {
        if (source === 'manual' && !r.reason?.trim()) throw badRequest(`A reason is required to mark ${r.ref} Failed manually`, undefined, 'REASON_REQUIRED')
        l.pay = 'Failed'
        l.failReason = r.reason ?? 'Rejected by bank'
        l.failSource = source === 'manual' ? 'Manual' : 'Provider'
        l.failMarkedBy = source === 'manual' ? me.userId : undefined
        failed++
      }
      await l.save(sess())
    }
    const lines = await PayoutLine.find({ batchId }, { pay: 1, utrStatus: 1 }, sess()).lean()
    const done = lines.length > 0 && lines.every((l) => l.pay === 'Released' && l.utrStatus === 'Reconciled')
    const note = `${credited} credited, ${failed} failed${ignored ? `, ${ignored} stale ignored` : ''}`
    b.trail.push(trail(source === 'manual' ? 'Bank status entered manually' : 'Bank status received', note))
    if (done) await setStatus(b, 'Completed', 'All UTRs reconciled')
    else await b.save(sess())
    await audit({ entity: 'PayoutBatch', ref: batchId, action: source === 'manual' ? 'Bank status entered manually' : 'Bank status applied', detail: `${note}${done ? ' · Completed' : ''}` })
    return { batchId, credited, failed, ignored, status: done ? 'Completed' : b.status }
  })
}

/** A second user confirms a manually entered failure (dual control) — only then is the line re-released. */
export async function confirmLineFailure(batchId: string, lineId: string, reason: string) {
  return withTransaction(async () => {
    await loadBatch(batchId)
    const l = await PayoutLine.findOne({ batchId, lineId }, null, sess())
    if (!l) throw notFound('Payout line')
    if (l.pay !== 'Failed' || l.failSource !== 'Manual') throw conflict('Only a manually entered failure needs confirmation', 'INVALID_STATE')
    if (l.failMarkedBy === currentActor().userId) throw forbidden('Maker-checker: another user must confirm a failure you entered.', 'MAKER_CHECKER')
    l.failSource = 'Confirmed'
    await l.save(sess())
    await audit({ entity: 'PayoutLine', ref: lineId, action: 'Manual bank failure confirmed', detail: reason, after: { pay: 'Failed', failSource: 'Confirmed' } })
    return l.toObject()
  })
}

/** Poll the provider for the latest release's items (dev bank answers immediately). */
export async function syncBankStatus(batchId: string) {
  const b = await PayoutBatch.findOne({ batchId }).lean()
  if (!b) throw notFound('Payout batch')
  const rel = b.releases?.[b.releases.length - 1]
  if (!rel) throw conflict('Batch has not been released', 'NOT_RELEASED')
  const attempts = Object.fromEntries((await PayoutLine.find({ batchId, lineId: { $in: rel.lineIds } }, { lineId: 1, attempt: 1 }).lean()).map((l) => [l.lineId, l.attempt ?? 1]))
  const statuses = await bankPayout().status(rel.providerRef, rel.lineIds, attempts)
  return applyBankStatus(batchId, statuses, 'provider')
}

// ── history ──────────────────────────────────────────────────────────────
export async function history(filter: { atmId?: string; frId?: string; fromMonth?: string; toMonth?: string; paidOnly?: boolean }) {
  const q: Record<string, unknown> = {}
  if (filter.atmId) q.atmId = filter.atmId.toUpperCase()
  if (filter.frId) q.frId = filter.frId
  if (filter.fromMonth || filter.toMonth) q.month = { ...(filter.fromMonth ? { $gte: filter.fromMonth } : {}), ...(filter.toMonth ? { $lte: filter.toMonth } : {}) }
  const lines = await PayoutLine.find(q).sort({ month: -1 }).limit(500).lean()
  const batches = new Map((await PayoutBatch.find({ batchId: { $in: [...new Set(lines.map((l) => l.batchId))] } }, { batchId: 1, name: 1, type: 1, status: 1 }).lean()).map((x) => [x.batchId, x]))
  const rows = lines
    .map((l) => ({ ...l, _id: undefined, batch: batches.get(l.batchId) }))
    .filter((l) => l.batch && l.batch.status !== 'Rejected' && (!filter.paidOnly || ['Released', 'Completed'].includes(l.batch.status)))
  return { items: rows, totals: { lines: rows.length, net: sumP(rows.map((r) => effNet(r))), paid: sumP(rows.filter((r) => r.utrStatus === 'Reconciled').map((r) => effNet(r))) } }
}
