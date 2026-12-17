// Chargeback disputes — Full Funding & Self Funding (Operations spec §11.2 / §11.3, UAT 19–20):
// bank / NPCI file or email import → extracted DRAFT with a 24-hour franchise response window (auto-escalated by the
// cron job in ./jobs.ts when it lapses) → CRM data verification → franchise evidence → CRM evidence check against the
// §11.3 source record (CBR for Full Funding, Cash Loading for Self Funding) → Finance review → Admin approval →
// response submitted to bank / NPCI → follow-up → closure.
import { Router, type Request } from 'express'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { assertMaster, masterValues, zMaster } from '../../lib/masters.js'
import { HOUR } from '../../lib/misc.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate, zIsoDate } from '../../lib/validate.js'
import { audit } from '../audit/service.js'
import { findCashSource, findEodSource, findEvidenceSources } from '../cbr/lookup.js'
import { chargebackExtractor, patternExtractor } from './extractors.js'
import { Site } from '../sites/model.js'
import { assertNotOwnRecord, emitWorkflow } from '../workflow/service.js'
import { applyCorrection, assertVisible, attachFile, franchiseName, frScope, fundingOf, hist, isFranchisee, maskTail, normDate, opsGuard, parseTable, rupeesToPaise, sendCsv, tableUpload } from '../opsintel/shared.js'
import { CB_STATUSES, Chargeback, EVIDENCE_KINDS, type IntakeKind, RESPONSE_WINDOW_HOURS, REVIEW_DECISIONS, SF_NATURE_OF_INCIDENT, type ChargebackDoc } from './model.js'

import { chainGuard, chainSignoff, pendingBody } from '../access/chains.js'

export const chargebackRouter = Router()
const M = 'Chargeback Dispute' as const
const VIEW = opsGuard(M, ['View', 'View Own'])
const CRM = opsGuard(M, ['Verify', 'Process'])
const REVIEW = opsGuard(M, ['Review'])
const APPROVE = opsGuard(M, ['Approve'])
const HIDE = { _id: 0 } as const
// RBAC phase 5: approval chain ops.chargeback.case (legacy guards unchanged in legacy / shadow mode)
const CH = 'ops.chargeback.case'

// ── Extraction: pluggable extractor (./extractors.ts; default = text patterns). Values are always human-verified ──
/** Pattern extraction (kept for callers that need it synchronously). */
export const extractFromText = (text: string) => patternExtractor.fromText(text) as Record<string, string>
export const extractFromRow = (row: Record<string, string>) => patternExtractor.fromRow(row) as Record<string, string>
export const detectSource = (text: string): 'NPCI' | 'Bank' => (/\bNPCI\b|\bNFS\b|\bUPI\b/i.test(text) ? 'NPCI' : 'Bank')

export type Draft = { line: number; extracted: Record<string, string>; errors: string[]; atmId?: string }
export async function checkDrafts(items: Record<string, string>[]): Promise<Draft[]> {
  const refs = [...new Set(items.map((e) => (e.atmId ?? '').toUpperCase()).filter(Boolean))]
  const sites = await Site.find({ atmId: { $in: refs } }, { atmId: 1 }).lean()
  const known = new Set(sites.map((s) => s.atmId))
  return items.map((e, i) => {
    const errors: string[] = []
    const atmId = (e.atmId ?? '').toUpperCase()
    if (!atmId) errors.push('ATM ID not found in the text / file')
    else if (!known.has(atmId)) errors.push(`ATM ${atmId} not found in the Site Master`)
    if (!/^\d{12}$/.test(e.rrn ?? '')) errors.push('12-digit RRN not found')
    if (!(rupeesToPaise(e.amount ?? '') > 0)) errors.push('Amount not found')
    if (!normDate(e.txnDate ?? '')) errors.push('Transaction date not found')
    return { line: i + 2, extracted: e, errors, atmId }
  })
}

const vars = (r: Pick<ChargebackDoc, 'siteId' | 'atmId' | 'franchiseName'>, status: string) => ({ Site_ID: r.siteId, ATM_ID: r.atmId, Franchise_Name: r.franchiseName, Current_Status: status })

export async function createDrafts(drafts: Draft[], intake: { kind: IntakeKind; fileName?: string; raw: string; messageId?: string; from?: string; subject?: string }, source: 'NPCI' | 'Bank', receivedAt: Date) {
  return withTransaction(async () => {
    const actor = currentActor()
    const ids: string[] = []
    for (const d of drafts.filter((x) => !x.errors.length)) {
      const e = d.extracted
      const site = (await Site.findOne({ atmId: d.atmId }, { siteId: 1, atmId: 1, frId: 1, siteType: 1 }, sess()).lean())!
      const amt = rupeesToPaise(e.amount)
      const cbId = await nextId(`CBD-${new Date().getFullYear()}`, 4)
      const [cb] = await Chargeback.create(
        [{
          cbId, source, caseRef: e.caseRef ?? '', receivedAt, responseDueAt: new Date(receivedAt.getTime() + RESPONSE_WINDOW_HOURS * HOUR),
          intake: { ...intake, raw: intake.raw.slice(0, 4000), importedBy: actor.userId, importedByName: actor.name, row: intake.kind === 'File' ? d.line : undefined, extractor: chargebackExtractor().version }, extracted: e,
          atmId: site.atmId, siteId: site.siteId, frId: site.frId, franchiseName: await franchiseName(site.frId), funding: fundingOf(site.siteType), cardNumber: maskTail(e.cardNumber), rrn: e.rrn,
          txnAmountPaise: amt, disputeAmountPaise: amt, txnDate: normDate(e.txnDate), txnTime: e.txnTime ?? '', txnType: 'Withdrawal - Card', reason: e.reason ?? '',
          status: 'Awaiting Franchise Response', priorEvidence: [], followUps: [], version: 1, versions: [], cashSource: await findCashSource(site.atmId, normDate(e.txnDate)), eodSource: await findEodSource(site.atmId, normDate(e.txnDate)),
          history: [hist(`${source} ${intake.kind.toLowerCase()} received${intake.fileName ? ` (${intake.fileName})` : ''} — draft created; franchise response due within ${RESPONSE_WINDOW_HOURS} h`)],
        }],
        sess(),
      )
      await audit({ entity: 'Chargeback', ref: cbId, action: 'Chargeback draft created', detail: `${source} · ${site.atmId} · RRN ${e.rrn}` })
      await emitWorkflow({ module: 'Reconciliation', event: 'Pending', refId: cbId, frId: site.frId, vars: vars(cb!, `Draft — franchise response due in ${RESPONSE_WINDOW_HOURS} h`), nextAction: { title: `Verify chargeback ${cbId} data & chase franchise evidence`, ownerId: 'EMP-005', dueHours: RESPONSE_WINDOW_HOURS, priority: 'High' } })
      ids.push(cbId)
    }
    return ids
  })
}

// txn confirmations / outcomes / natures of incident read the admin-editable masters (the consts are their seeds)
chargebackRouter.get('/meta', VIEW, async (_req, res) =>
  res.json({
    statuses: CB_STATUSES, evidenceKinds: EVIDENCE_KINDS, txnConfirmations: await masterValues('cbTxnConfirmations'), reviewDecisions: REVIEW_DECISIONS, outcomes: await masterValues('cbOutcomes'), responseWindowHours: RESPONSE_WINDOW_HOURS,
    naturesOfIncident: (await masterValues('cbNatureOfIncident')).filter((n) => n !== SF_NATURE_OF_INCIDENT),
  }),
)

/** Bank / NPCI file import (CSV / XLSX / TXT). dryRun=true shows the extraction for human checking first. */
chargebackRouter.post('/import', CRM, tableUpload.single('file'), validate({ query: z.object({ dryRun: z.enum(['true', 'false']).optional(), source: z.enum(['NPCI', 'Bank']).optional(), receivedAt: z.string().datetime().optional() }) }), async (req, res) => {
  const f = req.file
  if (!f) throw badRequest('Attach the bank / NPCI file in the "file" field', undefined, 'FILE_REQUIRED')
  const isText = f.originalname.toLowerCase().endsWith('.txt')
  const x = chargebackExtractor()
  const items: Record<string, string>[] = isText ? [await x.fromText(f.buffer.toString('utf8'))] : await Promise.all((await parseTable(f.buffer, f.originalname)).map((row) => x.fromRow(row)))
  if (!items.length) throw badRequest('No rows found in the file', undefined, 'EMPTY_FILE')
  const drafts = await checkDrafts(items)
  const source = req.valid.query.source ?? detectSource(isText ? f.buffer.toString('utf8') : f.originalname)
  if (req.valid.query.dryRun === 'true') return void res.json({ dryRun: true, source, drafts })
  if (!drafts.some((d) => !d.errors.length)) throw badRequest('No usable chargeback rows — correct the file or enter manually', { drafts }, 'NO_VALID_ROWS')
  const ids = await createDrafts(drafts, { kind: 'File', fileName: f.originalname.replace(/[^\w.\- ()]/g, '_'), raw: isText ? f.buffer.toString('utf8') : `${items.length} row(s)` }, source, req.valid.query.receivedAt ? new Date(req.valid.query.receivedAt) : new Date())
  res.status(201).json({ created: ids, rejected: drafts.filter((d) => d.errors.length) })
})

/** Pasted email text (or manual entry: pass the fields as text "ATM ID: … RRN: …"). */
chargebackRouter.post('/intake', CRM, validate({ body: z.object({ text: z.string().min(10).max(20_000), kind: z.enum(['Email', 'Manual', 'Bank File', 'NPCI']).default('Email'), source: z.enum(['NPCI', 'Bank']).optional(), receivedAt: z.string().datetime().optional(), dryRun: z.boolean().default(false) }) }), async (req, res) => {
  const b = req.valid.body
  // the intake channel implies the source when none is given (NPCI portal → NPCI, bank dispute file → Bank)
  if (!b.source && b.kind === 'NPCI') b.source = 'NPCI'
  if (!b.source && b.kind === 'Bank File') b.source = 'Bank'
  const drafts = await checkDrafts([await chargebackExtractor().fromText(b.text)])
  if (b.dryRun) return void res.json({ dryRun: true, source: b.source ?? detectSource(b.text), drafts })
  if (drafts[0]!.errors.length) throw badRequest(drafts[0]!.errors[0]!, drafts[0], 'EXTRACTION_INCOMPLETE')
  const ids = await createDrafts(drafts, { kind: b.kind, raw: b.text }, b.source ?? detectSource(b.text), b.receivedAt ? new Date(b.receivedAt) : new Date())
  res.status(201).json({ created: ids })
})

const listQuery = paginationQuery.extend({ status: z.enum(CB_STATUSES).optional(), atmId: z.string().toUpperCase().optional(), frId: z.string().optional(), funding: z.string().optional(), source: z.enum(['NPCI', 'Bank']).optional(), overdue: z.enum(['true']).optional() })
const filterOf = (req: any) => {
  const q = req.valid.query
  return { ...pickFilters(q, ['status', 'atmId', 'frId', 'funding', 'source']), ...(q.overdue ? { status: 'Escalated' } : {}), ...textFilter(q.q, ['cbId', 'rrn', 'atmId', 'caseRef', 'franchiseName']), ...frScope(req) }
}
const FR_HIDE = { intake: 0, extracted: 0, review: 0, versions: 0 } as const
chargebackRouter.get('/', VIEW, validate({ query: listQuery }), async (req, res) => {
  res.json(await paginate(Chargeback, filterOf(req), req.valid.query, { defaultSort: '-receivedAt', projection: { ...HIDE, ...(isFranchisee(req) ? FR_HIDE : { versions: 0, 'intake.raw': 0 }) } }))
})
chargebackRouter.get('/export.csv', opsGuard(M, ['View']), validate({ query: listQuery }), async (req, res) => {
  if (isFranchisee(req)) throw notFound('Report')
  const rows = await Chargeback.find(filterOf(req), HIDE).sort('-receivedAt').limit(20_000).lean()
  sendCsv(res, 'chargeback-disputes', [
    { key: 'cbId', label: 'Chargeback ID' }, { key: 'source', label: 'Source' }, { key: 'caseRef', label: 'NPCI / Bank reference' }, { key: 'atmId', label: 'ATM ID' }, { key: 'franchiseName', label: 'Franchise' }, { key: 'funding', label: 'Funding' },
    { key: 'rrn', label: 'RRN' }, { key: 'txnDate', label: 'Txn date' }, { key: 'amount', label: 'Dispute amount (INR)' }, { key: 'status', label: 'Status' }, { key: 'responseDueAt', label: 'Franchise response due' }, { key: 'outcome', label: 'Outcome' },
  ], rows.map((r) => ({ ...r, amount: (r.disputeAmountPaise / 100).toFixed(2), outcome: r.closure?.outcome })))
})
chargebackRouter.get('/:id', VIEW, async (req, res) => {
  const r = await Chargeback.findOne({ cbId: String(req.params.id) }, { ...HIDE, ...(isFranchisee(req) ? FR_HIDE : {}) }).lean()
  assertVisible(req, r, 'Chargeback')
  res.json(r)
})

async function load(id: string, req?: Request) {
  const r = await Chargeback.findOne({ cbId: id }, null, sess())
  if (req) assertVisible(req, r, 'Chargeback')
  if (!r) throw notFound('Chargeback')
  if (r.closure) throw conflict('Chargeback is closed', 'LOCKED')
  return r
}
const LOCKED = (r: ChargebackDoc) => ['Approved', 'Submitted to Bank', 'Closed'].includes(r.status)

/** "Charge Back Dispute Details" extras + "Communication & Remarks" (Sumit's franchise app / CRM web form). */
const COMMS_KEYS = ['natureOfIncident', 'adjustedAmountPaise', 'hitachiEmailDate', 'emailResponseDate', 'frRemark', 'wlaoRemark', 'sendStatus'] as const
const commsBody = z.object({
  // client 14.12.2026: "+ Add Option" adds a nature of incident, so any short text is accepted (the list is the default set)
  natureOfIncident: z.string().trim().min(2).max(120).optional(),
  adjustedAmountPaise: z.number().int().min(0).optional(),
  hitachiEmailDate: z.string().trim().max(20).optional(),
  emailResponseDate: z.string().trim().max(20).optional(),
  frRemark: z.string().trim().max(500).optional(),
  wlaoRemark: z.string().trim().max(500).optional(),
  sendStatus: z.enum(['Send', 'DONE', 'Pending']).optional(),
  documents: z.array(z.object({ fileId: z.string().max(60), name: z.string().trim().min(1).max(200) })).max(20).optional(),
})
type CommsBody = z.infer<typeof commsBody>
/** Applies the given communication fields; returns the field diff (empty when nothing changed). */
function applyComms(r: InstanceType<typeof Chargeback>, b: CommsBody) {
  if (b.adjustedAmountPaise !== undefined && b.adjustedAmountPaise > r.txnAmountPaise) throw badRequest('Adjusted amount cannot exceed the transaction amount', undefined, 'INVALID_AMOUNT')
  const keys = COMMS_KEYS.filter((k) => b[k] !== undefined && b[k] !== (r as any)[k])
  const diff = keys.map((k) => ({ field: k, from: (r as any)[k], to: b[k] }))
  for (const k of keys) (r as any)[k] = b[k]
  if (b.documents?.length) {
    const a = currentActor()
    const have = new Set((r.documents ?? []).map((d) => d.fileId))
    const add = b.documents.filter((d) => !have.has(d.fileId)).map((d) => ({ fileId: d.fileId, name: d.name, kind: 'Document', at: new Date(), by: a.name }))
    if (add.length) {
      r.documents = [...(r.documents ?? []), ...add]
      ;(diff as { field: string; from: unknown; to: unknown }[]).push({ field: 'documents', from: undefined, to: add.map((d) => d.name).join(', ') })
    }
  }
  return diff
}

/** CRM verification of the extracted data against the email / file; any change needs a reason. */
const dataPatch = z.object({
  atmId: z.string().optional(), rrn: z.string().regex(/^\d{12}$/).optional(), txnAmountPaise: z.number().int().positive().optional(), disputeAmountPaise: z.number().int().positive().optional(),
  txnDate: zIsoDate.optional(), txnTime: z.string().optional(), reason: z.string().optional(), caseRef: z.string().optional(), txnType: z.string().optional(),
})
chargebackRouter.post('/:id/verify-data', CRM, validate({ body: z.object({ patch: dataPatch.default({}), reason: z.string().trim().default('') }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (LOCKED(r)) throw conflict(`Chargeback is ${r.status}`, 'LOCKED')
    // re-verification is allowed until the franchise evidence arrives — always with a reason
    const again = !!r.dataVerified
    if (again && r.evidence) throw conflict('Data already verified and the franchise evidence is in — use a correction instead', 'ALREADY_VERIFIED')
    const { patch, reason } = req.valid.body
    if (again && reason.length < 3) throw badRequest('A reason is mandatory when verifying the data again', undefined, 'REASON_REQUIRED')
    const keys = (Object.keys(patch) as (keyof typeof patch)[]).filter((k) => patch[k] !== undefined && patch[k] !== (r as any)[k])
    if (keys.length && reason.length < 3) throw badRequest('A valid reason is mandatory when modifying extracted data', undefined, 'REASON_REQUIRED')
    if (keys.includes('atmId')) {
      const s = await Site.findOne({ atmId: patch.atmId!.toUpperCase() }, { siteId: 1, atmId: 1, frId: 1, siteType: 1 }, sess()).lean()
      if (!s) throw badRequest(`ATM ${patch.atmId} was not found in the Site Master`, undefined, 'SITE_NOT_FOUND')
      Object.assign(r, { atmId: s.atmId, siteId: s.siteId, frId: s.frId, franchiseName: await franchiseName(s.frId), funding: fundingOf(s.siteType) })
    }
    const before = Object.fromEntries(keys.map((k) => [k, (r as any)[k]]))
    for (const k of keys) if (k !== 'atmId') (r as any)[k] = patch[k]
    if (r.funding !== 'Full Funding' && r.funding !== 'Self Funding') throw badRequest('Chargebacks apply to Full Funding or Self Funding sites only', undefined, 'FUNDING_NOT_ELIGIBLE')
    if (!/^\d{12}$/.test(r.rrn) || !(r.disputeAmountPaise > 0) || !r.txnDate || !r.reason) throw badRequest('ATM ID, 12-digit RRN, dispute amount, txn date and reason must be valid before verification', undefined, 'INVALID_DATA')
    if (keys.includes('txnDate') || keys.includes('atmId')) {
      r.cashSource = await findCashSource(r.atmId, r.txnDate)
      r.eodSource = await findEodSource(r.atmId, r.txnDate)
    }
    const a = currentActor()
    r.dataVerified = { by: a.userId, byName: a.name, at: new Date() }
    const diff = keys.map((k) => ({ field: String(k), from: (before as any)[k], to: (r as any)[k] }))
    r.history.push(hist(`${again ? 'Data re-verified' : 'Data verified'}${keys.length ? ` with changes (${keys.join(', ')})` : again ? '' : ' — matches the email / file'}${reason ? `: ${reason}` : ''}`, diff))
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: again ? 'Chargeback data re-verified' : 'Chargeback data verified', before: keys.length ? before : undefined, after: keys.length ? Object.fromEntries(keys.map((k) => [k, (r as any)[k]])) : undefined, detail: reason || undefined })
    return r.toObject()
  })
  res.json(out)
})

/** Franchise evidence (own franchise only). Allowed after the window lapsed too (flagged late). */
/** Franchise evidence; CRM staff may submit it on the franchise's behalf (reason mandatory, recorded as such). */
chargebackRouter.post('/:id/evidence', opsGuard(M, ['Respond', 'Verify', 'Process']), validate({ body: z.object({ txnConfirmation: zMaster('cbTxnConfirmations'), eodDetails: z.string().trim().min(2).max(2000), remarks: z.string().max(2000).default(''), files: z.array(z.object({ fileId: z.string(), kind: z.enum(EVIDENCE_KINDS) })).min(1).max(20), onBehalfReason: z.string().trim().max(500).optional() }).merge(commsBody) }), async (req, res) => {
  const onBehalf = !isFranchisee(req)
  if (onBehalf && (req.valid.body.onBehalfReason ?? '').length < 3) throw badRequest('Submitting evidence on behalf of the franchise needs a reason', undefined, 'REASON_REQUIRED')
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id), req)
    if (!['Awaiting Franchise Response', 'Escalated'].includes(r.status)) throw conflict(`Evidence cannot be submitted while the chargeback is ${r.status}`, 'INVALID_STATE')
    const b = req.valid.body
    b.txnConfirmation = (await assertMaster('cbTxnConfirmations', b.txnConfirmation, { allowStored: r.evidence?.txnConfirmation, field: 'txnConfirmation' }))!
    if (!(b.files as { kind: string }[]).some((f) => f.kind === 'Transaction confirmation' || f.kind === 'EOD details')) throw badRequest('Upload at least the transaction confirmation or EOD proof', undefined, 'EVIDENCE_REQUIRED')
    const a = currentActor()
    const files = []
    for (const f of b.files as { fileId: string; kind: string }[]) files.push({ ...(await attachFile(f.fileId, { entity: 'Chargeback', ref: r.cbId, frId: r.frId }, req)), kind: f.kind, at: new Date(), by: a.name })
    const late = Date.now() > r.responseDueAt.getTime()
    r.evidence = { txnConfirmation: b.txnConfirmation, eodDetails: b.eodDetails, remarks: b.remarks, files, submittedAt: new Date(), submittedBy: a.userId, submittedByName: a.name, late, ...(onBehalf ? { onBehalf: true, onBehalfReason: b.onBehalfReason } : {}) }
    r.markModified('evidence')
    const comms = applyComms(r, b)
    r.status = 'Evidence Submitted'
    r.history.push(hist(`${onBehalf ? `Evidence submitted by ${a.name} on behalf of the franchise (${b.onBehalfReason})` : 'Franchise evidence submitted'} (${files.length} file(s))${late ? ' — after the 24 h window' : ''}`, comms.length ? comms : undefined))
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: onBehalf ? 'Chargeback evidence submitted on behalf of franchise' : 'Chargeback evidence submitted', detail: [onBehalf ? b.onBehalfReason : '', late ? 'late' : ''].filter(Boolean).join(' · ') || undefined })
    await emitWorkflow({ module: 'Reconciliation', event: 'Submit', refId: r.cbId, frId: r.frId, vars: vars(r, 'Evidence submitted'), nextAction: { title: `Check franchise evidence for chargeback ${r.cbId} against ${r.funding === 'Full Funding' ? 'CBR' : 'Cash Loading'}`, ownerId: 'EMP-005', dueHours: 12, priority: 'High' } })
    return r.toObject()
  })
  res.json(out)
})

/** Communication & Remarks (WLAO / FR remarks, Hitachi email + response dates, nature of incident, adjusted amount). */
chargebackRouter.post('/:id/communication', opsGuard(M, ['Respond', 'Verify', 'Process']), validate({ body: commsBody }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id), req)
    const diff = applyComms(r, req.valid.body)
    if (!diff.length) throw badRequest('Nothing changed', undefined, 'NO_CHANGE')
    r.history.push(hist(`Communication & remarks updated (${diff.map((d) => d.field).join(', ')})`, diff))
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: 'Chargeback communication updated', before: Object.fromEntries(diff.map((d) => [d.field, d.from])), after: Object.fromEntries(diff.map((d) => [d.field, d.to])) })
    return r.toObject()
  })
  res.json(out)
})

/** Sumit 8d8afe2 "Apply / Send Email" → "Send Email Now": logs the system-generated dispute email as sent (template,
 * recipients, subject) on the record. The server does not mail Hitachi / the bank itself. */
const disputeEmailBody = z.object({ template: z.string().trim().min(1).max(200), to: z.string().trim().min(3).max(500), subject: z.string().trim().min(1).max(500) }).strict()
chargebackRouter.post('/:id/dispute-email', opsGuard(M, ['Respond', 'Verify', 'Process']), validate({ body: disputeEmailBody }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id), req)
    const a = currentActor()
    const b = req.valid.body
    r.disputeEmail = { at: new Date(), by: a.userId, byName: a.name, to: b.to, template: b.template, subject: b.subject }
    r.history.push(hist(`Dispute email sent to ${b.to} (${b.template})`))
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: 'Chargeback dispute email sent', detail: `${b.to} · ${b.subject}` })
    return r.toObject()
  })
  res.json(out)
})

/** CRM evidence check against the source record (§11.3). Mismatch needs a note. Evidence submitter cannot check it. */
chargebackRouter.post('/:id/evidence-check', CRM, validate({ body: z.object({ result: z.enum(['Matched', 'Mismatch']), note: z.string().trim().max(1000).default('') }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Evidence Submitted') throw conflict(`No evidence awaiting a check (status ${r.status})`, 'INVALID_STATE')
    if (!r.dataVerified) throw conflict('Verify the extracted data first', 'DATA_NOT_VERIFIED')
    assertNotOwnRecord({ submittedBy: r.evidence?.submittedBy }, 'this evidence')
    if (req.valid.body.result === 'Mismatch' && !req.valid.body.note) throw badRequest('Explain the mismatch', undefined, 'NOTE_REQUIRED')
    // §11.3: the master record (CBR for Full Funding, Cash Loading for Self Funding) AND the EOD of the same date
    const src = await findEvidenceSources(r.atmId, r.txnDate)
    r.cashSource = src.cash ?? r.cashSource ?? null
    r.eodSource = src.eod ?? r.eodSource ?? null
    const a = currentActor()
    const cashTxt = r.cashSource ? `${r.cashSource.kind} ${r.cashSource.refId} (${r.cashSource.status})` : `${r.funding === 'Full Funding' ? 'CBR' : 'Cash Loading'} record not found`
    const eodTxt = r.eodSource ? `EOD ${r.eodSource.refId} (${r.eodSource.status})` : 'EOD not found'
    const against = `${cashTxt} + ${eodTxt}`
    if (req.valid.body.result === 'Matched' && !(r.cashSource && r.eodSource) && !req.valid.body.note) throw badRequest('Matched without both the cash record and the EOD needs a note explaining the evidence used', { cash: !!r.cashSource, eod: !!r.eodSource }, 'NOTE_REQUIRED')
    r.evidenceCheck = { against, result: req.valid.body.result, note: req.valid.body.note, by: a.userId, byName: a.name, at: new Date(), cashRef: r.cashSource?.refId, eodRef: r.eodSource?.refId, sourcesComplete: !!(r.cashSource && r.eodSource) }
    r.status = 'Evidence Verified'
    r.history.push(hist(`Evidence ${req.valid.body.result.toLowerCase()} against ${against}${req.valid.body.note ? ` — ${req.valid.body.note}` : ''}`))
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: 'Chargeback evidence checked', detail: `${req.valid.body.result} vs ${against}` })
    await emitWorkflow({ module: 'Reconciliation', event: 'Verify', refId: r.cbId, frId: r.frId, vars: vars(r, 'Evidence verified'), nextAction: { title: `Financial review of chargeback ${r.cbId}`, ownerId: 'EMP-008', dueHours: 12, priority: 'High' } })
    return r.toObject()
  })
  res.json(out)
})

chargebackRouter.post('/:id/evidence-return', CRM, validate({ body: z.object({ reason: z.string().trim().min(3) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Evidence Submitted' || !r.evidence) throw conflict('No evidence to return', 'INVALID_STATE')
    r.priorEvidence.push({ ...(r.toObject().evidence as any), returnedReason: req.valid.body.reason })
    r.evidence = undefined
    r.status = 'Awaiting Franchise Response'
    r.responseDueAt = new Date(Date.now() + RESPONSE_WINDOW_HOURS * HOUR)
    r.escalation = undefined
    r.history.push(hist(`Evidence returned to franchise: ${req.valid.body.reason} — new ${RESPONSE_WINDOW_HOURS} h window`))
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: 'Chargeback evidence returned', detail: req.valid.body.reason })
    await emitWorkflow({ module: 'Reconciliation', event: 'Return', refId: r.cbId, frId: r.frId, vars: vars(r, 'Evidence returned'), nextAction: { title: `Chase franchise re-submission for chargeback ${r.cbId}`, ownerId: 'EMP-005', dueHours: RESPONSE_WINDOW_HOURS, priority: 'High' } })
    return r.toObject()
  })
  res.json(out)
})

/** Finance review → recommendation + recovery amount. Also possible for escalated chargebacks with no franchise response. */
chargebackRouter.post('/:id/review', chainGuard(CH, 'Review', REVIEW), validate({ body: z.object({ decision: z.enum(REVIEW_DECISIONS), summary: z.string().trim().min(5).max(2000), recoveryPaise: z.number().int().min(0).default(0) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Evidence Verified' && r.status !== 'Escalated') throw conflict(`Chargeback is not ready for financial review (status ${r.status})`, 'INVALID_STATE')
    if (!r.dataVerified) throw conflict('CRM must verify the extracted data first', 'DATA_NOT_VERIFIED')
    const b = req.valid.body
    if (b.recoveryPaise > r.disputeAmountPaise) throw badRequest('Recovery cannot exceed the dispute amount', undefined, 'INVALID_AMOUNT')
    if (r.status === 'Escalated' && b.decision.startsWith('Representment')) throw badRequest('No franchise evidence — representment is not possible', undefined, 'NO_EVIDENCE')
    assertNotOwnRecord({ createdBy: r.intake.importedBy, submittedBy: r.evidenceCheck?.by }, 'this chargeback')
    const a = currentActor()
    r.review = { ...b, by: a.userId, byName: a.name, at: new Date() }
    r.status = 'Pending Approval'
    r.history.push(hist(`Financial review: ${b.decision} (recovery ₹${(b.recoveryPaise / 100).toFixed(2)})`))
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: 'Chargeback financially reviewed', detail: b.decision })
    await emitWorkflow({ module: 'Reconciliation', event: 'Submit', refId: r.cbId, frId: r.frId, vars: vars(r, 'Pending approval'), nextAction: { title: `Approve chargeback response ${r.cbId}`, ownerId: 'EMP-002', dueHours: 6, priority: 'High' } })
    return r.toObject()
  })
  res.json(out)
})

chargebackRouter.post('/:id/approve', chainGuard(CH, 'Approve', APPROVE), validate({ body: z.object({ note: z.string().max(500).optional() }) }), async (req, res) => {
  const pre = await load(String(req.params.id))
  if (pre.status === 'Pending Approval') {
    const so = await chainSignoff(req.auth, CH, 'Approve', { id: pre.cbId, amountPaise: pre.disputeAmountPaise, actors: [pre.intake.importedBy, pre.dataVerified?.by, pre.evidenceCheck?.by, pre.review?.by], round: `${pre.status}|${pre.review?.at ? new Date(pre.review.at).getTime() : ''}` })
    if (!so.proceed) return void res.status(202).json(pendingBody(so))
  }
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Pending Approval') throw conflict(`Only a reviewed chargeback can be approved (status ${r.status})`, 'INVALID_STATE')
    const a = currentActor()
    if ([r.intake.importedBy, r.dataVerified?.by, r.evidenceCheck?.by, r.review?.by].includes(a.userId)) throw forbidden('Maker-checker: the importer / verifier / reviewer cannot approve this chargeback.', 'MAKER_CHECKER')
    r.approval = { by: a.userId, byName: a.name, at: new Date(), note: req.valid.body.note }
    r.status = 'Approved'
    r.history.push(hist('Approved — record locked'))
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: 'Chargeback approved' })
    await emitWorkflow({ module: 'Reconciliation', event: 'Approve', refId: r.cbId, frId: r.frId, vars: vars(r, 'Approved'), nextAction: { title: `Submit response for chargeback ${r.cbId} to ${r.source}`, ownerId: 'EMP-005', dueHours: 4, priority: 'High' } })
    return r.toObject()
  })
  res.json(out)
})

chargebackRouter.post('/:id/reject-review', chainGuard(CH, 'Approve', APPROVE), validate({ body: z.object({ reason: z.string().trim().min(3) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Pending Approval') throw conflict('Nothing pending approval', 'INVALID_STATE')
    r.status = r.evidenceCheck ? 'Evidence Verified' : 'Escalated'
    r.review = undefined
    r.history.push(hist(`Review sent back by approver: ${req.valid.body.reason}`))
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: 'Chargeback review returned', detail: req.valid.body.reason })
    await emitWorkflow({ module: 'Reconciliation', event: 'Return', refId: r.cbId, frId: r.frId, vars: vars(r, 'Review returned'), nextAction: { title: `Redo financial review of ${r.cbId}`, ownerId: 'EMP-008', dueHours: 6 } })
    return r.toObject()
  })
  res.json(out)
})

chargebackRouter.post('/:id/submit-to-bank', CRM, validate({ body: z.object({ channel: z.string().min(2).default('NPCI DMS portal'), reference: z.string().trim().min(2) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Approved') throw conflict('Only an approved response can be submitted', 'INVALID_STATE')
    const a = currentActor()
    const withinSla = Date.now() <= r.receivedAt.getTime() + 2 * RESPONSE_WINDOW_HOURS * HOUR
    r.submission = { at: new Date(), by: a.name, channel: req.valid.body.channel, reference: req.valid.body.reference, withinSla }
    r.status = 'Submitted to Bank'
    r.history.push(hist(`Response submitted via ${req.valid.body.channel} (${req.valid.body.reference})${withinSla ? '' : ' — outside SLA'}`))
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: 'Chargeback response submitted', detail: req.valid.body.reference })
    await emitWorkflow({ module: 'Reconciliation', event: 'Pending', refId: r.cbId, frId: r.frId, vars: vars(r, 'Submitted'), nextAction: { title: `Follow up ${r.source} decision for ${r.cbId}`, ownerId: 'EMP-005', dueHours: 72 } })
    return r.toObject()
  })
  res.json(out)
})

chargebackRouter.post('/:id/follow-ups', CRM, validate({ body: z.object({ note: z.string().trim().min(2), bankStatus: z.string().trim().min(2) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Submitted to Bank') throw conflict('Follow-ups are recorded after submission', 'INVALID_STATE')
    r.followUps.push({ at: new Date(), by: currentActor().name, ...req.valid.body })
    r.history.push(hist(`Follow-up: ${req.valid.body.bankStatus}`))
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: 'Chargeback follow-up', detail: req.valid.body.bankStatus })
    return r.toObject()
  })
  res.json(out)
})

chargebackRouter.post('/:id/close', CRM, validate({ body: z.object({ outcome: zMaster('cbOutcomes'), note: z.string().max(1000).default('') }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (r.status !== 'Submitted to Bank') throw conflict('Submit the response before closing', 'INVALID_STATE')
    req.valid.body.outcome = (await assertMaster('cbOutcomes', req.valid.body.outcome, { field: 'outcome' }))!
    r.closure = { ...req.valid.body, at: new Date(), by: currentActor().name }
    r.status = 'Closed'
    r.history.push(hist(`Closed: ${req.valid.body.outcome}`))
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: 'Chargeback closed', detail: req.valid.body.outcome })
    await emitWorkflow({ module: 'Reconciliation', event: 'Close', refId: r.cbId, frId: r.frId, vars: vars(r, 'Closed') })
    return r.toObject()
  })
  res.json(out)
})

/** Controlled correction of a locked (approved / submitted) chargeback: Admin, reason + version history. */
chargebackRouter.post('/:id/correction', APPROVE, validate({ body: z.object({ reason: z.string().trim().min(5), patch: z.object({ caseRef: z.string().optional(), reason: z.string().optional(), txnTime: z.string().optional(), txnType: z.string().optional() }) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const r = await load(String(req.params.id))
    if (!LOCKED(r)) throw conflict('The record is not locked yet — use the normal workflow', 'NOT_LOCKED')
    const keys = applyCorrection(r, ['caseRef', 'reason', 'txnTime', 'txnType'], req.valid.body.patch, req.valid.body.reason)
    await r.save(sess())
    await audit({ entity: 'Chargeback', ref: r.cbId, action: `Chargeback corrected (v${r.version})`, detail: `${keys.join(', ')}: ${req.valid.body.reason}` })
    return r.toObject()
  })
  res.json(out)
})
