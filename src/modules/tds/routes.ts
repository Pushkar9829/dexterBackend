import { Router, type Request } from 'express'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { providers } from '../../providers/index.js'
import { audit } from '../audit/service.js'
import { StoredFile } from '../files/model.js'
import { Franchise } from '../franchises/model.js'
import { Site } from '../sites/model.js'
import { assertNotOwnRecord, emitWorkflow } from '../workflow/service.js'
import { ocrForFile } from '../opsintel/ocr.js'
import { inspectStoredFile } from '../opsintel/fileChecks.js'
import { assertVisible, attachFile, frScope, hist, isFranchisee, opsGuard, sendCsv } from '../opsintel/shared.js'
import { TDS_ACTIONS, TDS_DOC_TYPES, TDS_PERIODS, TDS_STATUSES, TdsDoc } from './model.js'

export const tdsRouter = Router()
const VIEW = opsGuard('TDS Letter', ['View', 'View Own'])
const UPLOAD = opsGuard('TDS Letter', ['Upload'])
const REVIEW = opsGuard('TDS Letter', ['Review'])
const HIDE = { _id: 0 } as const
const zFy = z.string().regex(/^20\d{2}-\d{2}$/).refine((v) => Number(v.slice(5)) === (Number(v.slice(0, 4)) + 1) % 100, 'Financial year must be like 2026-27')
/** FY like 2026-27 whose second part is the next year, not in the future beyond next FY. */
const fyValid = (fy: string) => {
  const y = Number(fy.slice(0, 4))
  return /^20\d{2}-\d{2}$/.test(fy) && Number(fy.slice(5)) === (y + 1) % 100 && y <= new Date().getFullYear() + 1
}
const QUARTER_OF: Record<string, string> = { Q1: 'Q1 (Apr–Jun)', Q2: 'Q2 (Jul–Sep)', Q3: 'Q3 (Oct–Dec)', Q4: 'Q4 (Jan–Mar)', Annual: 'Annual' }
const zMonth = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'Expected YYYY-MM')
/** client 14.12.2026: FY (Apr–Mar) and quarter of a YYYY-MM month, e.g. 2026-10 → 2026-27 · Q3 (Oct–Dec). */
export function fyQuarterOf(month: string): { fy: string; period: (typeof TDS_PERIODS)[number] } {
  const y = Number(month.slice(0, 4))
  const m = Number(month.slice(5, 7))
  const start = m >= 4 ? y : y - 1
  const period = m >= 4 && m <= 6 ? TDS_PERIODS[0] : m >= 7 && m <= 9 ? TDS_PERIODS[1] : m >= 10 ? TDS_PERIODS[2] : TDS_PERIODS[3]
  return { fy: `${start}-${String((start + 1) % 100).padStart(2, '0')}`, period }
}

/** Franchise users only see Active documents of their own franchise. */
const scope = (req: Request) => (isFranchisee(req) ? { ...frScope(req), status: 'Active' } : {})

/** client 13.12.2026: the ATM (when given) must belong to the letter's franchise. */
async function siteOf(atmId: string | undefined, frId: string) {
  if (!atmId) return {}
  const s = await Site.findOne({ atmId }, { atmId: 1, siteId: 1, frId: 1 }, sess()).lean()
  if (!s) throw badRequest(`ATM ${atmId} is not in the Site Master`, { field: 'atmId' }, 'ATM_NOT_FOUND')
  if (s.frId !== frId) throw badRequest(`ATM ${atmId} belongs to ${s.frId}, not ${frId}`, { field: 'atmId' }, 'ATM_FRANCHISE_MISMATCH')
  return { atmId: s.atmId, siteId: s.siteId }
}

const listQuery = paginationQuery.extend({ frId: z.string().optional(), fy: z.string().optional(), period: z.string().optional(), month: z.string().max(7).optional(), atmId: z.string().max(40).optional(), docType: z.string().optional(), status: z.enum(TDS_STATUSES).optional(), hitachiCode: z.string().max(40).optional() })
const filterOf = (req: any) => ({ ...pickFilters(req.valid.query, ['frId', 'fy', 'period', 'month', 'atmId', 'docType', 'status', 'hitachiCode']), ...textFilter(req.valid.query.q, ['tdsId', 'franchiseName', 'frId']), ...scope(req) })

tdsRouter.get('/', VIEW, validate({ query: listQuery }), async (req, res) => {
  res.json(await paginate(TdsDoc, filterOf(req), req.valid.query, { defaultSort: '-uploadedAt', projection: { ...HIDE, access: 0, ...(isFranchisee(req) ? { checks: 0, ocr: 0, history: 0 } : {}) } }))
})

tdsRouter.get('/export.csv', opsGuard('TDS Letter', ['View', 'Upload']), validate({ query: listQuery }), async (req, res) => {
  if (isFranchisee(req)) throw notFound('Report')
  const rows = await TdsDoc.find(filterOf(req), HIDE).sort('-uploadedAt').limit(20_000).lean()
  sendCsv(res, 'tds-document-master', [
    { key: 'tdsId', label: 'Document ID' }, { key: 'frId', label: 'Franchise ID' }, { key: 'franchiseName', label: 'Franchise' }, { key: 'fy', label: 'FY' }, { key: 'period', label: 'Period' }, { key: 'month', label: 'Month' }, { key: 'atmId', label: 'ATM ID' }, { key: 'docType', label: 'Type' },
    { key: 'tdsAmount', label: 'TDS amount (INR)' }, { key: 'fileName', label: 'File' }, { key: 'version', label: 'Version' }, { key: 'status', label: 'Status' }, { key: 'uploadedByName', label: 'Uploaded by' }, { key: 'uploadedAt', label: 'Uploaded at' }, { key: 'views', label: 'Franchise views' },
  ], rows.map((r) => ({ ...r, tdsAmount: r.tdsAmountPaise !== undefined ? (r.tdsAmountPaise / 100).toFixed(2) : '', fileName: r.file?.name, views: r.access.filter((a) => a.frId).length })))
})

tdsRouter.post('/ocr-preview', UPLOAD, validate({ body: z.object({ fileId: z.string().min(1) }) }), async (req, res) => {
  res.json(await ocrForFile(req.valid.body.fileId, 'tds', req))
})

// client 14.12.2026: the form asks for the Month only (no Quarter); FY and quarter are derived from it. Older clients
// still send fy + period (both required when no month is given).
const uploadBody = z.object({
  frId: z.string().trim().min(1), month: zMonth.optional(), fy: zFy.optional(), period: z.enum(TDS_PERIODS).optional(), docType: z.enum(TDS_DOC_TYPES), tdsAmountPaise: z.number().int().min(0).optional(), fileId: z.string().min(1),
  remarks: z.string().max(500).optional(), replacingId: z.string().optional(),
  hitachiCode: z.string().trim().max(40).optional(), atmId: z.string().trim().max(40).optional(), clDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD').optional(), actionTaken: z.enum(TDS_ACTIONS).optional(),
}).superRefine((b, ctx) => {
  if (b.month) {
    const d = fyQuarterOf(b.month)
    if (b.fy && b.fy !== d.fy) ctx.addIssue({ code: 'custom', path: ['fy'], message: `${b.month} falls in FY ${d.fy}` })
    if (b.period && b.period !== d.period) ctx.addIssue({ code: 'custom', path: ['period'], message: `${b.month} falls in ${d.period}` })
  } else {
    if (!b.fy) ctx.addIssue({ code: 'custom', path: ['fy'], message: 'Financial year (or month) is required' })
    if (!b.period) ctx.addIssue({ code: 'custom', path: ['period'], message: 'Period (or month) is required' })
  }
})
/** Upload (CRM / Finance) → franchise + FY mapping → validation → master. A duplicate needs an explicit replacement (old version superseded). */
tdsRouter.post('/', UPLOAD, validate({ body: uploadBody }), async (req, res) => {
  const raw = req.valid.body
  const b = { ...raw, ...(raw.month ? fyQuarterOf(raw.month) : { fy: raw.fy!, period: raw.period! }) }
  const out = await withTransaction(async () => {
    const fr = await Franchise.findOne({ frId: b.frId }, { frId: 1, name: 1, tier: 1, status: 1 }, sess()).lean()
    if (!fr || fr.tier !== 'Franchise') throw badRequest(`Franchise ${b.frId} not found (TDS letters map to a Franchise-tier partner)`, undefined, 'FRANCHISE_NOT_FOUND')
    // TDS letters are PDF only (§7), checked before anything else so a non-PDF is always refused; the stored bytes must read back as a PDF
    const file0 = await inspectStoredFile(b.fileId, ['application/pdf'])
    if (!file0.typeOk) throw badRequest(`TDS letters must be PDF files — ${file0.typeNote}`, { mimeType: file0.mimeType }, 'PDF_REQUIRED')
    if (!file0.readable) throw badRequest(`The TDS document cannot be read: ${file0.readNote}`, undefined, 'FILE_UNREADABLE')
    // monthly letters (client 14.12.2026) are unique per franchise + ATM + month; older quarterly ones per FY + quarter
    const dupKey = b.month ? { month: b.month, ...(b.atmId ? { atmId: b.atmId } : {}) } : { fy: b.fy, period: b.period, month: { $exists: false } }
    const dup = await TdsDoc.findOne({ frId: b.frId, docType: b.docType, status: 'Active', ...dupKey }, null, sess())
    if (dup && dup.tdsId !== b.replacingId) throw conflict(`An active ${b.docType} for ${b.month ?? `${b.fy} ${b.period}`} already exists (${dup.tdsId}) — upload it as a replacement`, 'DUPLICATE_TDS', { existing: dup.tdsId })
    const prev = b.replacingId ? dup : null
    if (b.replacingId && !prev) throw notFound('Active document to replace')
    const ocr = await ocrForFile(b.fileId, 'tds', req)
    const mismatches: string[] = []
    if (ocr.fields.fy && ocr.fields.fy !== b.fy) mismatches.push(`OCR read FY ${ocr.fields.fy}, confirmed ${b.fy}`)
    if (ocr.fields.quarter && QUARTER_OF[ocr.fields.quarter] !== b.period) mismatches.push(`OCR read ${ocr.fields.quarter}, confirmed ${b.period}`)
    if (ocr.fields.frId && ocr.fields.frId !== b.frId) mismatches.push(`OCR read franchise ${ocr.fields.frId}, confirmed ${b.frId}`)
    const actor = currentActor()
    const tdsId = await nextId(`TDS-${b.fy.replace('-', '')}`, 4)
    const file = await attachFile(b.fileId, { entity: 'TdsDoc', ref: tdsId, frId: b.frId })
    const now = new Date()
    const [doc] = await TdsDoc.create(
      [{
        tdsId, frId: b.frId, franchiseName: fr.name, fy: b.fy, period: b.period, month: b.month, docType: b.docType, tdsAmountPaise: b.tdsAmountPaise, file,
        checks: [
          { label: 'Franchise exists and is a Franchise-tier partner', ok: fr.tier === 'Franchise', note: `${fr.frId} · ${fr.tier}` },
          { label: 'Financial year / period valid', ok: fyValid(b.fy) && (TDS_PERIODS as readonly string[]).includes(b.period), note: `${b.fy} · ${b.period}` },
          { label: b.month ? 'No other active document for this franchise, ATM, month and type' : 'No other active document for this franchise, FY, period and type', ok: !dup || dup.tdsId === prev?.tdsId, note: prev ? `Replaces ${prev.tdsId}` : undefined },
          { label: 'File is a readable PDF', ok: file0.typeOk && file0.readable && !file0.truncated, note: file0.readNote ?? `${file0.name ?? ''} (${file0.size ?? 0} bytes)` },
          { label: 'PDF is not password protected (franchise can open it)', ok: !file0.encrypted, note: file0.encrypted ? 'Encrypted PDF' : undefined },
          { label: 'OCR suggestion matches the confirmed values', ok: !mismatches.length, note: mismatches.join('; ') || undefined },
          { label: 'Franchise status', ok: fr.status === 'Active', note: fr.status },
        ],
        ocr: { provider: ocr.provider, fields: ocr.fields, confidence: ocr.confidence, confirmedBy: actor.name, confirmedAt: now, mismatches },
        uploadedBy: actor.userId, uploadedByName: actor.name, uploaderRole: actor.role, uploadedAt: now, status: 'Active', version: prev ? prev.version + 1 : 1, replaces: prev?.tdsId,
        remarks: b.remarks?.trim() || undefined, hitachiCode: b.hitachiCode?.trim() || undefined, ...(await siteOf(b.atmId, b.frId)), clDate: b.clDate, actionTaken: b.actionTaken,
        history: [hist(prev ? `Uploaded as replacement of ${prev.tdsId}` : 'Uploaded')], access: [],
      }],
      sess(),
    )
    if (prev) {
      prev.status = 'Superseded'
      prev.supersededBy = tdsId
      prev.history.push(hist(`Superseded by ${tdsId}`))
      await prev.save(sess())
    }
    await audit({ entity: 'TdsDoc', ref: tdsId, action: prev ? 'TDS document replaced' : 'TDS document uploaded', after: doc!.toObject() })
    await emitWorkflow({ module: 'TDS Letter', event: 'Submit', refId: tdsId, frId: b.frId, vars: { Franchise_Name: fr.name, Current_Status: 'Published to franchise' }, nextAction: { title: `Review TDS document ${tdsId} (${fr.name}, ${b.fy} ${b.period})`, dueHours: 72 } })
    return doc!.toObject()
  })
  res.status(201).json(out)
})

async function logAccess(tdsId: string, req: Request, action: 'View' | 'Download') {
  const a = currentActor()
  await TdsDoc.updateOne({ tdsId }, { $push: { access: { at: new Date(), by: a.name, action, channel: isFranchisee(req) ? 'Mobile App' : 'Web', frId: req.auth!.franchiseId } } })
  await audit({ entity: 'TdsDoc', ref: tdsId, action: `TDS document ${action.toLowerCase()}` }).catch(() => undefined)
}

tdsRouter.get('/:tdsId', VIEW, async (req, res) => {
  const d = await TdsDoc.findOne({ tdsId: String(req.params.tdsId), ...scope(req) }, { ...HIDE, ...(isFranchisee(req) ? { access: 0, checks: 0, ocr: 0, history: 0 } : {}) }).lean()
  assertVisible(req, d, 'TDS document')
  await logAccess(d.tdsId, req, 'View')
  res.json(d)
})

/** Access log (staff oversight) — reading it does NOT add a View entry. */
tdsRouter.get('/:tdsId/access-log', VIEW, async (req, res) => {
  if (isFranchisee(req)) throw notFound('TDS document')
  const d = await TdsDoc.findOne({ tdsId: String(req.params.tdsId) }, { _id: 0, tdsId: 1, frId: 1, access: 1 }).lean()
  if (!d) throw notFound('TDS document')
  const items = [...(d.access ?? [])].reverse()
  res.json({ tdsId: d.tdsId, total: items.length, views: items.filter((x) => x.action === 'View').length, downloads: items.filter((x) => x.action === 'Download').length, franchiseViews: items.filter((x: any) => x.frId).length, items })
})
tdsRouter.get('/:tdsId/download', opsGuard('TDS Letter', ['Download', 'View']), async (req, res) => {
  const d = await TdsDoc.findOne({ tdsId: String(req.params.tdsId), ...scope(req) }, { tdsId: 1, frId: 1, file: 1 }).lean()
  assertVisible(req, d, 'TDS document')
  const f = await StoredFile.findOne({ fileId: d.file.fileId }).lean()
  if (!f) throw notFound('File')
  await logAccess(d.tdsId, req, 'Download')
  res.setHeader('Content-Type', f.mimeType)
  res.setHeader('Content-Disposition', `attachment; filename="${f.originalName.replace(/"/g, '')}"`)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.send(await providers.storage.get(f.storageKey))
})

/** Finance review (maker-checker: not the uploader). */
tdsRouter.post('/:tdsId/review', REVIEW, validate({ body: z.object({ note: z.string().trim().max(500).default('') }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const d = await TdsDoc.findOne({ tdsId: String(req.params.tdsId) }, null, sess())
    if (!d) throw notFound('TDS document')
    if (d.status !== 'Active') throw conflict(`Document is ${d.status}`, 'INVALID_STATE')
    if (d.reviewedAt) throw conflict('Document already reviewed', 'ALREADY_REVIEWED')
    assertNotOwnRecord({ createdBy: d.uploadedBy }, 'a TDS document')
    const a = currentActor()
    Object.assign(d, { reviewedBy: a.userId, reviewedByName: a.name, reviewedAt: new Date(), reviewNote: req.valid.body.note || undefined })
    d.history.push(hist(`Reviewed${req.valid.body.note ? `: ${req.valid.body.note}` : ''}`))
    await d.save(sess())
    await audit({ entity: 'TdsDoc', ref: d.tdsId, action: 'TDS document reviewed', detail: req.valid.body.note })
    await emitWorkflow({ module: 'TDS Letter', event: 'Verify', refId: d.tdsId, frId: d.frId, vars: { Franchise_Name: d.franchiseName, Current_Status: 'Reviewed' } })
    return d.toObject()
  })
  res.json(out)
})

tdsRouter.post('/:tdsId/withdraw', REVIEW, validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  const out = await withTransaction(async () => {
    const d = await TdsDoc.findOne({ tdsId: String(req.params.tdsId) }, null, sess())
    if (!d) throw notFound('TDS document')
    if (d.status !== 'Active') throw conflict(`Only active documents can be withdrawn (status ${d.status})`, 'INVALID_STATE')
    d.status = 'Withdrawn'
    d.withdrawnReason = req.valid.body.reason
    d.history.push(hist(`Withdrawn: ${req.valid.body.reason}`))
    await d.save(sess())
    await audit({ entity: 'TdsDoc', ref: d.tdsId, action: 'TDS document withdrawn', detail: req.valid.body.reason })
    await emitWorkflow({ module: 'TDS Letter', event: 'Close', refId: d.tdsId, frId: d.frId, vars: { Current_Status: 'Withdrawn' } })
    return d.toObject()
  })
  res.json(out)
})
