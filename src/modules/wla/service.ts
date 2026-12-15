import type { Request } from 'express'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { assertNotOwnRecord, emitWorkflow } from '../workflow/service.js'
import { ocrForFile } from '../opsintel/ocr.js'
import { inspectStoredFile, mimeLabels } from '../opsintel/fileChecks.js'
import type { FileMime } from '../files/model.js'
import { assertOwnSite, attachFile, franchiseName, hist, isFranchisee, maskTail, resolveSite } from '../opsintel/shared.js'
import { REVIEW_KEYS, WLA_WITHDRAWABLE, type WLA_ACTIONS, WlaStatement, type WlaCheck, type WlaReview } from './model.js'

export const periodRange = (p: string) => {
  const [y, m] = p.split('-').map(Number)
  const last = new Date(Date.UTC(y!, m!, 0)).getUTCDate()
  return { from: `${p}-01`, to: `${p}-${String(last).padStart(2, '0')}` }
}

/** Bank statement formats accepted for a WLA statement (scans or the bank's export). */
// client 15.12.2026: WLA statements are PDF only
export const WLA_FILE_TYPES: FileMime[] = ['application/pdf']

export type WlaUploadInput = { site: string; period: string; fileId: string; passwordProtected: boolean; readable: boolean; remarks?: string; replacingId?: string; hitachiCode?: string; clDate?: string; actionTaken?: (typeof WLA_ACTIONS)[number] }

/**
 * Upload (franchise via mobile, or CRM on behalf) → validation checks → OCR suggestion compared with the
 * values the uploader confirmed → Pending Verification + CRM task. A Returned statement is replaced by a new version.
 */
export async function uploadWla(input: WlaUploadInput, req: Request) {
  return withTransaction(async () => {
    const site = await resolveSite(input.site)
    assertOwnSite(req, site)
    const actor = currentActor()
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.period)) throw badRequest('Period must be YYYY-MM', undefined, 'INVALID_PERIOD')
    const prev = input.replacingId ? await WlaStatement.findOne({ wlaId: input.replacingId }, null, sess()) : null
    if (input.replacingId) {
      if (!prev || prev.siteId !== site.siteId) throw notFound('Statement to replace')
      if (prev.status !== 'Returned' && prev.status !== 'Withdrawn') throw conflict('Only a Returned or Withdrawn statement can be replaced', 'INVALID_STATE')
    }
    const dup = await WlaStatement.findOne({ siteId: site.siteId, period: input.period, status: { $in: ['Pending Verification', 'Accepted', 'Processed'] } }, { wlaId: 1, status: 1 }, sess()).lean()
    const ocr = await ocrForFile(input.fileId, 'wla', req)
    const acct = site.account
    const mismatches: string[] = []
    if (ocr.fields.period && ocr.fields.period !== input.period) mismatches.push(`OCR read period ${ocr.fields.period}, uploader confirmed ${input.period}`)
    if (ocr.fields.accountLast4 && acct?.accountNo && !acct.accountNo.endsWith(ocr.fields.accountLast4)) mismatches.push(`OCR read account …${ocr.fields.accountLast4}, mapped WLA account is ${maskTail(acct.accountNo)}`)
    const now = new Date()
    // real checks on the stored file: sniffed type against the allowed list + the bytes read back
    const file0 = await inspectStoredFile(input.fileId, WLA_FILE_TYPES)
    const checks: WlaCheck[] = [
      { key: 'fileType', label: `File type ${mimeLabels(WLA_FILE_TYPES)}`, ok: file0.typeOk, note: file0.typeNote },
      { key: 'fileReadable', label: 'File can be read back and matches its type', ok: file0.readable, note: file0.readNote },
      { key: 'readable', label: 'Uploader confirms the file opens and is readable', ok: input.readable },
      { key: 'password', label: 'Password protection declared correctly', ok: !file0.encrypted || input.passwordProtected, note: file0.encrypted && !input.passwordProtected ? 'The PDF is encrypted but was not declared password protected' : undefined },
      // client 15.12.2026: uploads were blocked on the current month / a missing account mapping — only a future month blocks now;
      // the month-complete and account-mapping results stay on the record as review notes
      { key: 'period', label: 'Statement month is not in the future', ok: periodRange(input.period).from <= now.toISOString().slice(0, 10), note: periodRange(input.period).from > now.toISOString().slice(0, 10) ? 'Future month' : periodRange(input.period).to >= now.toISOString().slice(0, 10) ? 'Month not yet complete (review note)' : undefined },
      { key: 'account', label: 'Site has an approved WLA account mapping', ok: acct?.approval === 'Approved', note: acct ? `${acct.type} · ${maskTail(acct.accountNo)} (${acct.approval})` : 'No account mapped' },
      { key: 'duplicate', label: 'No other pending / accepted statement for this site & month', ok: !dup, note: dup ? `${dup.wlaId} (${dup.status})` : undefined },
      { key: 'ocr', label: 'OCR suggestion matches the confirmed values', ok: !mismatches.length, note: mismatches.join('; ') || undefined },
    ]
    const blocking = checks.filter((c) => !c.ok && ['fileType', 'fileReadable', 'readable', 'period', 'duplicate'].includes(c.key))
    if (blocking.length) throw badRequest(`Upload blocked: ${blocking.map((c) => `${c.label}${c.note ? ` (${c.note})` : ''}`).join('; ')}`, { checks }, 'WLA_CHECKS_FAILED')
    const wlaId = await nextId('WLA', 6)
    const file = await attachFile(input.fileId, { entity: 'WlaStatement', ref: wlaId, frId: site.frId }, req)
    const range = periodRange(input.period)
    const [rec] = await WlaStatement.create(
      [{
        wlaId, version: prev ? prev.version + 1 : 1, rootId: prev?.rootId ?? wlaId, replaces: prev?.wlaId, frId: site.frId, franchiseName: await franchiseName(site.frId), siteId: site.siteId, atmId: site.atmId,
        wlaAccount: acct ? `${acct.type} · ${maskTail(acct.accountNo)}` : '', bank: acct?.bank ?? '', period: input.period, periodFrom: range.from, periodTo: range.to, file,
        passwordProtected: input.passwordProtected, readable: input.readable, checks,
        ocr: { provider: ocr.provider, fields: ocr.fields, confidence: ocr.confidence, confirmedBy: actor.name, confirmedAt: now, mismatches },
        channel: isFranchisee(req) ? 'Mobile App' : 'Web (on behalf)', uploadedBy: actor.userId, uploadedByName: actor.name, uploadedAt: now, status: 'Pending Verification', remarks: input.remarks?.trim() || undefined,
        hitachiCode: input.hitachiCode?.trim() || undefined, clDate: input.clDate, actionTaken: input.actionTaken,
        history: [hist(prev ? `Uploaded as replacement of ${prev.wlaId}` : 'Uploaded')], access: [],
      }],
      sess(),
    )
    if (prev) {
      const wasWithdrawn = prev.status === 'Withdrawn'
      prev.status = 'Replaced'
      prev.replacedBy = wlaId
      prev.history.push(hist(`Replaced by ${wlaId}${wasWithdrawn ? ' (after withdrawal)' : ''}`))
      await prev.save(sess())
    }
    await audit({ entity: 'WlaStatement', ref: wlaId, action: prev ? 'WLA statement replaced' : 'WLA statement uploaded', after: rec!.toObject() })
    await emitWorkflow({ module: 'WLA Statement', event: 'Submit', refId: wlaId, frId: site.frId, vars: { Site_ID: site.siteId, ATM_ID: site.atmId, Franchise_Name: rec!.franchiseName, Current_Status: 'Pending Verification' }, nextAction: { title: `Verify WLA statement ${wlaId} (${site.atmId}, ${input.period})`, dueHours: 48 } })
    return rec!.toObject()
  })
}

/** CRM review: Accepted needs every checklist item; Returned / Rejected need a reason. Uploader cannot review. */
export async function reviewWla(wlaId: string, decision: 'Accepted' | 'Returned' | 'Rejected', review: WlaReview, reason?: string) {
  return withTransaction(async () => {
    const r = await WlaStatement.findOne({ wlaId }, null, sess())
    if (!r) throw notFound('WLA statement')
    if (r.status !== 'Pending Verification') throw conflict(`Only pending statements can be reviewed (status ${r.status})`, 'INVALID_STATE')
    assertNotOwnRecord({ createdBy: r.uploadedBy }, 'a WLA statement')
    if (decision === 'Accepted' && !REVIEW_KEYS.every((k) => review[k])) throw badRequest('Every review check must pass to accept the statement', undefined, 'REVIEW_INCOMPLETE')
    if (decision !== 'Accepted' && !reason?.trim()) throw badRequest('A reason is mandatory to return or reject', undefined, 'REASON_REQUIRED')
    const actor = currentActor()
    r.status = decision
    r.review = review
    r.reason = reason?.trim() || undefined
    r.verifiedBy = actor.userId
    r.verifiedByName = actor.name
    r.verifiedAt = new Date()
    r.history.push(hist(`${decision}${r.reason ? `: ${r.reason}` : ''}`))
    await r.save(sess())
    await audit({ entity: 'WlaStatement', ref: wlaId, action: `WLA statement ${decision.toLowerCase()}`, detail: r.reason })
    const vars = { Site_ID: r.siteId, ATM_ID: r.atmId, Franchise_Name: r.franchiseName, Current_Status: decision }
    if (decision === 'Accepted') await emitWorkflow({ module: 'WLA Statement', event: 'Verify', refId: wlaId, frId: r.frId, vars, nextAction: { title: `Process accepted WLA statement ${wlaId} (${r.period})`, ownerId: 'EMP-008', dueHours: 72 } })
    else if (decision === 'Returned') await emitWorkflow({ module: 'WLA Statement', event: 'Return', refId: wlaId, frId: r.frId, vars })
    else await emitWorkflow({ module: 'WLA Statement', event: 'Reject', refId: wlaId, frId: r.frId, vars })
    return r.toObject()
  })
}

/** Finance processing of an accepted statement — the final step; the record is locked afterwards. */
export async function processWla(wlaId: string, note: string) {
  return withTransaction(async () => {
    const r = await WlaStatement.findOne({ wlaId }, null, sess())
    if (!r) throw notFound('WLA statement')
    if (r.status !== 'Accepted') throw conflict(`Only accepted statements can be processed (status ${r.status})`, 'INVALID_STATE')
    assertNotOwnRecord({ createdBy: r.uploadedBy, submittedBy: r.verifiedBy }, 'a WLA statement')
    const actor = currentActor()
    r.status = 'Processed'
    r.processedBy = actor.userId
    r.processedByName = actor.name
    r.processedAt = new Date()
    r.processNote = note.trim()
    r.history.push(hist(`Processed by Finance: ${note.trim()}`))
    await r.save(sess())
    await audit({ entity: 'WlaStatement', ref: wlaId, action: 'WLA statement processed', detail: note.trim() })
    await emitWorkflow({ module: 'WLA Statement', event: 'Close', refId: wlaId, frId: r.frId, vars: { Site_ID: r.siteId, ATM_ID: r.atmId, Current_Status: 'Processed' } })
    return r.toObject()
  })
}

/**
 * Uploader withdraws a statement that is not yet processed (Pending Verification / Returned / Accepted) with a
 * reason → Withdrawn. Franchise users may withdraw their own franchise's statements; staff only the ones they
 * uploaded on behalf. Open tasks are closed; audited + access-logged. A withdrawn statement can be replaced by a
 * new upload (replacingId) or simply uploaded afresh for the same site & month.
 */
export async function withdrawWla(wlaId: string, reason: string, req: Request) {
  return withTransaction(async () => {
    const r = await WlaStatement.findOne({ wlaId }, null, sess())
    if (!r || (isFranchisee(req) && r.frId !== req.auth!.franchiseId)) throw notFound('WLA statement')
    const actor = currentActor()
    if (!isFranchisee(req) && r.uploadedBy !== actor.userId) throw forbidden('Only the uploader (or the franchise) can withdraw this statement.', 'NOT_UPLOADER')
    if (!WLA_WITHDRAWABLE.includes(r.status)) throw conflict(`A ${r.status} statement can no longer be withdrawn`, 'INVALID_STATE')
    const why = reason.trim()
    if (why.length < 3) throw badRequest('A reason is mandatory to withdraw', { reason: 'Required' }, 'REASON_REQUIRED')
    const before = r.status
    const now = new Date()
    r.status = 'Withdrawn'
    r.withdrawnBy = actor.userId
    r.withdrawnByName = actor.name
    r.withdrawnAt = now
    r.withdrawReason = why
    r.history.push(hist(`Withdrawn by uploader: ${why}`))
    r.access.push({ at: now, by: actor.name, action: 'Withdraw' })
    await r.save(sess())
    await audit({ entity: 'WlaStatement', ref: wlaId, action: 'WLA statement withdrawn', detail: why, before: { status: before }, after: { status: 'Withdrawn' } })
    await emitWorkflow({ module: 'WLA Statement', event: 'Close', refId: wlaId, frId: r.frId, vars: { Site_ID: r.siteId, ATM_ID: r.atmId, Franchise_Name: r.franchiseName, Current_Status: 'Withdrawn' } })
    return r.toObject()
  })
}

export async function logWlaAccess(wlaId: string, action: 'View' | 'Download') {
  await WlaStatement.updateOne({ wlaId }, { $push: { access: { at: new Date(), by: currentActor().name, action } } })
  await audit({ entity: 'WlaStatement', ref: wlaId, action: `WLA statement ${action.toLowerCase()}` }).catch(() => undefined)
}
