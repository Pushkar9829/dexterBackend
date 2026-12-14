import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { Site } from '../sites/model.js'
import { assertNotOwnRecord, emitWorkflow } from '../workflow/service.js'
import { franchiseName, fundingOf, hist, isValidIsoDate, normDate, resolveSite, rupeesToPaise, todayIso } from '../opsintel/shared.js'
import { TxnImportBatch, TxnRecord, type TxnRecordDoc } from './model.js'

/** client 13.12.2026: Sumit's extra particulars (paise). */
export const TXN_EXTRA = ['depositAmountPaise', 'issuedIndentPaise', 'revisedIndentPaise', 'withdrawalAmountPaise', 'loadedAmountPaise'] as const
export type TxnExtra = Partial<Record<(typeof TXN_EXTRA)[number], number>>
const extrasOf = (i: TxnExtra) => Object.fromEntries(TXN_EXTRA.filter((k) => i[k] !== undefined).map((k) => [k, i[k]]))

export type TxnInput = TxnExtra & { atmOrSite: string; txnDate: string; txnCount: number; withdrawalCount?: number; depositCount?: number; nonFinancialCount?: number; amountPaise: number; sourceRef?: string }

/** Field-level checks shared by manual entry and import (returns messages; empty = valid). */
export function checkTxnValues(i: { txnDate: string; txnCount: number; withdrawalCount: number; depositCount: number; nonFinancialCount: number; amountPaise: number }): string[] {
  const e: string[] = []
  if (!isValidIsoDate(i.txnDate)) e.push('Transaction date must be a valid date (YYYY-MM-DD)')
  else if (i.txnDate > todayIso()) e.push('Transaction date cannot be in the future')
  for (const [k, v] of Object.entries({ txnCount: i.txnCount, withdrawalCount: i.withdrawalCount, depositCount: i.depositCount, nonFinancialCount: i.nonFinancialCount, amountPaise: i.amountPaise }))
    if (!Number.isInteger(v) || v < 0) e.push(`${k} must be a whole number ≥ 0`)
  if (i.withdrawalCount + i.depositCount + i.nonFinancialCount > i.txnCount) e.push('Withdrawals + deposits + non-financial cannot exceed the transaction count')
  if (i.amountPaise > 0 && i.withdrawalCount === 0) e.push('An amount was given but no withdrawals')
  return e
}

const nonFin = (i: { txnCount: number; withdrawalCount?: number; depositCount?: number; nonFinancialCount?: number }) => i.nonFinancialCount ?? Math.max(0, i.txnCount - (i.withdrawalCount ?? 0) - (i.depositCount ?? 0))

export async function createTxn(input: TxnInput) {
  return withTransaction(async () => {
    const site = await resolveSite(input.atmOrSite)
    const vals = { txnDate: input.txnDate, txnCount: input.txnCount, withdrawalCount: input.withdrawalCount ?? 0, depositCount: input.depositCount ?? 0, nonFinancialCount: nonFin(input), amountPaise: input.amountPaise }
    const errs = checkTxnValues(vals)
    if (errs.length) throw badRequest(errs[0]!, errs, 'INVALID_TXN')
    if (await TxnRecord.exists({ atmId: site.atmId, txnDate: input.txnDate }).session(sess().session ?? null)) throw conflict(`Transaction data for ${site.atmId} on ${input.txnDate} already exists — edit that record instead`, 'DUPLICATE_TXN')
    const actor = currentActor()
    const [rec] = await TxnRecord.create(
      [{
        txnId: await nextId('TXN', 6), siteId: site.siteId, atmId: site.atmId, frId: site.frId, franchiseName: await franchiseName(site.frId), funding: fundingOf(site.siteType),
        ...vals, ...extrasOf(input), month: input.txnDate.slice(0, 7), sourceRef: input.sourceRef?.trim() || 'Manual entry', entryMode: 'Manual', verification: 'Pending Verification',
        createdBy: actor.userId, createdByName: actor.name, version: 1, versions: [], history: [hist('Created (manual entry)')],
      }],
      sess(),
    )
    await audit({ entity: 'TxnRecord', ref: rec!.txnId, action: 'Transaction data created', after: rec!.toObject() })
    await emitWorkflow({ module: 'Transaction Data', event: 'Submit', refId: rec!.txnId, frId: site.frId, vars: { Site_ID: site.siteId, ATM_ID: site.atmId, Current_Status: 'Pending Verification' }, nextAction: { title: `Verify transaction data ${rec!.txnId} (${site.atmId}, ${input.txnDate})`, dueHours: 24 } })
    return rec!.toObject()
  })
}

const EDITABLE = ['txnCount', 'withdrawalCount', 'depositCount', 'nonFinancialCount', 'amountPaise', 'sourceRef', 'txnDate', ...TXN_EXTRA] as const

/** Edit with a mandatory reason. Verified records are locked: the edit is a controlled correction (version history) and needs re-verification. */
export async function editTxn(txnId: string, patch: Partial<Pick<TxnRecordDoc, (typeof EDITABLE)[number]>>, reason: string) {
  return withTransaction(async () => {
    const r = await TxnRecord.findOne({ txnId }, null, sess())
    if (!r) throw notFound('Transaction record')
    if (!reason?.trim()) throw badRequest('Modification reason is mandatory', undefined, 'REASON_REQUIRED')
    const keys = EDITABLE.filter((k) => patch[k] !== undefined && patch[k] !== r[k])
    if (!keys.length) throw badRequest('Nothing changed', undefined, 'NO_CHANGE')
    const before = Object.fromEntries(keys.map((k) => [k, r[k]]))
    const next = { ...r.toObject(), ...patch }
    if (patch.nonFinancialCount === undefined && (patch.txnCount !== undefined || patch.withdrawalCount !== undefined || patch.depositCount !== undefined)) next.nonFinancialCount = nonFin({ txnCount: next.txnCount, withdrawalCount: next.withdrawalCount, depositCount: next.depositCount })
    const errs = checkTxnValues(next)
    if (errs.length) throw badRequest(errs[0]!, errs, 'INVALID_TXN')
    if (patch.txnDate && patch.txnDate !== r.txnDate && (await TxnRecord.exists({ atmId: r.atmId, txnDate: patch.txnDate }).session(sess().session ?? null))) throw conflict(`Transaction data for ${r.atmId} on ${patch.txnDate} already exists`, 'DUPLICATE_TXN')
    const wasVerified = r.verification === 'Verified'
    const actor = currentActor()
    r.versions.push({ version: r.version, at: new Date(), by: actor.name, reason: reason.trim(), before })
    r.version += 1
    for (const k of [...EDITABLE, 'nonFinancialCount'] as const) (r as any)[k] = (next as any)[k]
    r.month = r.txnDate.slice(0, 7)
    r.verification = 'Pending Verification'
    r.verifiedBy = r.verifiedByName = r.verifiedAt = undefined
    r.lastEditedBy = actor.userId
    r.history.push(hist(`Edited ${keys.join(', ')} — ${reason.trim()}${wasVerified ? ' (correction of a verified record; re-verification required)' : ''}`))
    await r.save(sess())
    await audit({ entity: 'TxnRecord', ref: txnId, action: wasVerified ? 'Verified transaction data corrected' : 'Transaction data edited', before, after: Object.fromEntries(keys.map((k) => [k, r[k]])), detail: reason.trim() })
    if (wasVerified) await emitWorkflow({ module: 'Transaction Data', event: 'Submit', refId: txnId, frId: r.frId, vars: { Site_ID: r.siteId, ATM_ID: r.atmId, Current_Status: 'Re-verification required' }, nextAction: { title: `Re-verify corrected transaction data ${txnId}`, dueHours: 24 } })
    return r.toObject()
  })
}

/** Maker-checker bulk verify: records the actor created / last edited are skipped. */
export async function verifyTxns(ids: string[]) {
  return withTransaction(async () => {
    const actor = currentActor()
    const recs = await TxnRecord.find({ txnId: { $in: ids } }, null, sess())
    const done: string[] = []
    const blocked: { txnId: string; reason: string }[] = []
    for (const id of ids) if (!recs.some((r) => r.txnId === id)) blocked.push({ txnId: id, reason: 'Not found' })
    for (const r of recs) {
      if (r.verification === 'Verified') {
        blocked.push({ txnId: r.txnId, reason: 'Already verified' })
        continue
      }
      try {
        assertNotOwnRecord({ createdBy: r.createdBy, submittedBy: r.lastEditedBy }, 'transaction data')
      } catch {
        blocked.push({ txnId: r.txnId, reason: 'Maker-checker: you entered / edited this record' })
        continue
      }
      r.verification = 'Verified'
      r.verifiedBy = actor.userId
      r.verifiedByName = actor.name
      r.verifiedAt = new Date()
      r.returnReason = undefined
      r.history.push(hist('Verified'))
      await r.save(sess())
      done.push(r.txnId)
    }
    if (done.length) {
      await audit({ entity: 'TxnRecord', ref: done.length === 1 ? done[0]! : `${done.length} records`, action: 'Transaction data verified', detail: done.join(', ').slice(0, 900) })
      const refs = new Set(recs.filter((r) => done.includes(r.txnId)).map((r) => r.importBatch ?? r.txnId))
      for (const ref of refs) {
        const open = await TxnRecord.countDocuments({ $or: [{ importBatch: ref }, { txnId: ref }], verification: { $ne: 'Verified' } }, sess())
        if (!open) await emitWorkflow({ module: 'Transaction Data', event: 'Verify', refId: ref, vars: { Current_Status: 'Verified' } })
      }
    }
    return { done, blocked }
  })
}

export async function returnTxn(txnId: string, reason: string) {
  return withTransaction(async () => {
    const r = await TxnRecord.findOne({ txnId }, null, sess())
    if (!r) throw notFound('Transaction record')
    if (!reason?.trim()) throw badRequest('Return reason is mandatory', undefined, 'REASON_REQUIRED')
    if (r.verification !== 'Pending Verification') throw conflict(`Only pending records can be returned (record is ${r.verification})`, 'INVALID_STATE')
    assertNotOwnRecord({ createdBy: r.createdBy, submittedBy: r.lastEditedBy }, 'transaction data')
    r.verification = 'Returned for Correction'
    r.returnReason = reason.trim()
    r.history.push(hist(`Returned: ${reason.trim()}`))
    await r.save(sess())
    await audit({ entity: 'TxnRecord', ref: txnId, action: 'Transaction data returned', detail: reason.trim() })
    await emitWorkflow({ module: 'Transaction Data', event: 'Return', refId: txnId, frId: r.frId, vars: { Site_ID: r.siteId, ATM_ID: r.atmId, Current_Status: 'Returned for Correction' }, nextAction: { title: `Correct transaction data ${txnId}: ${reason.trim()}`.slice(0, 200), dueHours: 24 } })
    return r.toObject()
  })
}

// ── Import ──────────────────────────────────────────────────────────────
export const IMPORT_HEADERS = ['atm_id', 'txn_date', 'txn_count', 'amount', 'withdrawal_count', 'deposit_count', 'non_financial_count', 'source_ref']
export type ImportRow = TxnExtra & { line: number; atmId: string; siteId?: string; txnDate: string; txnCount: number; withdrawalCount: number; depositCount: number; nonFinancialCount: number; amountPaise: number; sourceRef: string; errors: string[] }

const int = (v: string | undefined) => (v === undefined || v.trim() === '' ? 0 : /^\d+$/.test(v.trim().replace(/,/g, '')) ? Number(v.trim().replace(/,/g, '')) : Number.NaN)

/** Validate parsed rows (Site Master, values, duplicates in file and in the database). Amount column is in rupees. */
export async function validateImport(rows: Record<string, string>[]): Promise<ImportRow[]> {
  const pick = (r: Record<string, string>, ...keys: string[]) => keys.map((k) => r[k]).find((v) => v !== undefined && v !== '') ?? ''
  const parsed = rows.map((r, i) => {
    const wd = int(pick(r, 'withdrawal_count', 'withdrawals'))
    const dep = int(pick(r, 'deposit_count', 'deposits'))
    const cnt = int(pick(r, 'txn_count', 'count', 'transactions'))
    const nf = pick(r, 'non_financial_count', 'non_financial') ? int(pick(r, 'non_financial_count', 'non_financial')) : Math.max(0, cnt - wd - dep)
    const amt = pick(r, 'amount', 'amount_inr', 'withdrawal_amount')
    return {
      line: i + 2, atmId: pick(r, 'atm_id', 'atm', 'site_id').toUpperCase(), txnDate: normDate(pick(r, 'txn_date', 'date')), txnCount: cnt, withdrawalCount: wd, depositCount: dep, nonFinancialCount: nf,
      amountPaise: amt ? rupeesToPaise(amt) : 0, ...Object.fromEntries(([['depositAmountPaise', 'deposit_amount'], ['issuedIndentPaise', 'issued_indent'], ['revisedIndentPaise', 'revised_indent'], ['withdrawalAmountPaise', 'withdrawal_amt'], ['loadedAmountPaise', 'loaded_amount']] as const).filter(([, c]) => pick(r, c)).map(([k, c]) => [k, rupeesToPaise(pick(r, c))])), sourceRef: pick(r, 'source_ref', 'source'), errors: [] as string[], raw: pick(r, 'atm_id', 'atm', 'site_id'),
    }
  })
  const refs = [...new Set(parsed.map((p) => p.raw).filter(Boolean))]
  const sites = await Site.find({ $or: [{ atmId: { $in: refs.map((x) => x.toUpperCase()) } }, { siteId: { $in: refs } }] }, { siteId: 1, atmId: 1 }).lean()
  const byRef = new Map<string, { siteId: string; atmId: string }>()
  for (const s of sites) {
    byRef.set(s.atmId, s)
    byRef.set(s.siteId.toUpperCase(), s)
  }
  const seen = new Set<string>()
  const keys = parsed.map((p) => ({ atmId: byRef.get(p.atmId)?.atmId ?? p.atmId, txnDate: p.txnDate }))
  const ors = keys.filter((k) => k.txnDate).map((k) => ({ atmId: k.atmId, txnDate: k.txnDate }))
  const existing = ors.length ? await TxnRecord.find({ $or: ors }, { atmId: 1, txnDate: 1 }).lean() : []
  const dbKeys = new Set(existing.map((e) => `${e.atmId}|${e.txnDate}`))
  return parsed.map(({ raw, ...p }) => {
    const s = byRef.get(p.atmId)
    if (!raw) p.errors.push('ATM ID is required')
    else if (!s) p.errors.push(`ATM / Site "${raw}" not found in the Site Master`)
    if (!p.txnDate) p.errors.push('Transaction date is missing or not a date')
    if (Number.isNaN(p.amountPaise)) p.errors.push('Amount must be a number (rupees, up to 2 decimals)')
    if ([p.txnCount, p.withdrawalCount, p.depositCount, p.nonFinancialCount].some(Number.isNaN)) p.errors.push('Counts must be whole numbers')
    else if (p.txnDate) p.errors.push(...checkTxnValues(p))
    const atmId = s?.atmId ?? p.atmId
    const key = `${atmId}|${p.txnDate}`
    if (s && p.txnDate) {
      if (seen.has(key)) p.errors.push('Duplicate row for this ATM and date in the file')
      else if (dbKeys.has(key)) p.errors.push('Data for this ATM and date already exists')
      seen.add(key)
    }
    return { ...p, atmId, siteId: s?.siteId, errors: [...new Set(p.errors)] }
  })
}

/** Commit the valid rows of an import (invalid rows are reported in the batch, not stored). */
export async function commitImport(fileName: string, rows: ImportRow[]) {
  return withTransaction(async () => {
    const actor = currentActor()
    const batchId = await nextId('TXB', 5)
    const ok = rows.filter((r) => !r.errors.length)
    const sites = await Site.find({ siteId: { $in: ok.map((r) => r.siteId!) } }, { siteId: 1, frId: 1, siteType: 1 }, sess()).lean()
    const sMap = new Map(sites.map((s) => [s.siteId, s]))
    const docs = []
    for (const r of ok) {
      const s = sMap.get(r.siteId!)!
      docs.push({
        txnId: await nextId('TXN', 6), siteId: r.siteId!, atmId: r.atmId, frId: s.frId, franchiseName: await franchiseName(s.frId), funding: fundingOf(s.siteType),
        txnDate: r.txnDate, month: r.txnDate.slice(0, 7), txnCount: r.txnCount, withdrawalCount: r.withdrawalCount, depositCount: r.depositCount, nonFinancialCount: r.nonFinancialCount, amountPaise: r.amountPaise, ...extrasOf(r),
        sourceRef: r.sourceRef || fileName, importBatch: batchId, entryMode: 'Import' as const, verification: 'Pending Verification' as const, createdBy: actor.userId, createdByName: actor.name,
        version: 1, versions: [], history: [hist(`Imported from ${fileName} (${batchId}, line ${r.line})`)],
      })
    }
    if (docs.length) await TxnRecord.insertMany(docs, sess())
    const bad = rows.filter((r) => r.errors.length)
    const [batch] = await TxnImportBatch.create(
      [{ batchId, fileName, at: new Date(), by: actor.userId, byName: actor.name, total: rows.length, accepted: docs.length, rejected: bad.length, rowErrors: bad.map((r) => ({ line: r.line, messages: r.errors })) }],
      sess(),
    )
    await audit({ entity: 'TxnImportBatch', ref: batchId, action: 'Transaction data imported', detail: `${fileName}: ${docs.length} accepted, ${bad.length} rejected` })
    if (docs.length) await emitWorkflow({ module: 'Transaction Data', event: 'Submit', refId: batchId, vars: { Current_Status: 'Pending Verification' }, nextAction: { title: `Verify imported transaction batch ${batchId} (${docs.length} rows)`, dueHours: 24 } })
    return batch!.toObject()
  })
}
