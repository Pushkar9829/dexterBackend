import { Router } from 'express'
import { z } from 'zod'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { providers } from '../../providers/index.js'
import { StoredFile } from '../files/model.js'
import { ocrForFile } from '../opsintel/ocr.js'
import { assertVisible, frScope, isFranchisee, opsGuard, sendCsv } from '../opsintel/shared.js'
import { WLA_ACTIONS, WLA_STATUSES, WlaStatement } from './model.js'
import { logWlaAccess, processWla, reviewWla, uploadWla, withdrawWla } from './service.js'
import { notFound } from '../../lib/errors.js'

export const wlaRouter = Router()
const VIEW = opsGuard('WLA Statement', ['View', 'View Own', 'Verify'])
const UPLOAD = opsGuard('WLA Statement', ['Upload', 'Verify']) // franchise (mobile) or CRM on behalf
const VERIFY = opsGuard('WLA Statement', ['Verify'])
const PROCESS = opsGuard('WLA Statement', ['Process'])
const HIDE = { _id: 0 } as const

const listQuery = paginationQuery.extend({ status: z.enum(WLA_STATUSES).optional(), period: z.string().regex(/^\d{4}-\d{2}$/).optional(), siteId: z.string().optional(), atmId: z.string().toUpperCase().optional(), frId: z.string().optional() })
const filterOf = (req: any) => ({ ...pickFilters(req.valid.query, ['status', 'period', 'siteId', 'atmId', 'frId']), ...textFilter(req.valid.query.q, ['wlaId', 'siteId', 'atmId', 'franchiseName']), ...frScope(req) })

wlaRouter.get('/', VIEW, validate({ query: listQuery }), async (req, res) => {
  res.json(await paginate(WlaStatement, filterOf(req), req.valid.query, { defaultSort: '-uploadedAt', projection: { ...HIDE, access: 0 } }))
})

wlaRouter.get('/export.csv', opsGuard('WLA Statement', ['View', 'Verify']), validate({ query: listQuery }), async (req, res) => {
  const rows = await WlaStatement.find(filterOf(req), HIDE).sort('-uploadedAt').limit(20_000).lean()
  sendCsv(res, 'wla-statement-master', [
    { key: 'wlaId', label: 'Statement ID' }, { key: 'version', label: 'Version' }, { key: 'replaces', label: 'Replaces' }, { key: 'franchiseName', label: 'Franchise' }, { key: 'siteId', label: 'Site ID' }, { key: 'atmId', label: 'ATM ID' },
    { key: 'wlaAccount', label: 'WLA account' }, { key: 'bank', label: 'Bank' }, { key: 'period', label: 'Period' }, { key: 'fileName', label: 'File' }, { key: 'channel', label: 'Channel' }, { key: 'uploadedByName', label: 'Uploaded by' },
    { key: 'uploadedAt', label: 'Uploaded at' }, { key: 'status', label: 'Status' }, { key: 'reason', label: 'Reason' }, { key: 'verifiedByName', label: 'Verified by' }, { key: 'processedByName', label: 'Processed by' },
  ], rows.map((r) => ({ ...r, fileName: r.file?.name })))
})

/** OCR suggestion for an uploaded file (before the upload form is submitted). Always to be confirmed by the user. */
wlaRouter.post('/ocr-preview', UPLOAD, validate({ body: z.object({ fileId: z.string().min(1) }) }), async (req, res) => {
  res.json(await ocrForFile(req.valid.body.fileId, 'wla', req))
})

const uploadBody = z.object({
  site: z.string().trim().min(1), period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), fileId: z.string().min(1), passwordProtected: z.boolean().default(false), readable: z.boolean(),
  remarks: z.string().max(500).optional(), replacingId: z.string().optional(),
  hitachiCode: z.string().trim().max(40).optional(), clDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD').optional(), actionTaken: z.enum(WLA_ACTIONS).optional(),
})
wlaRouter.post('/', UPLOAD, validate({ body: uploadBody }), async (req, res) => {
  res.status(201).json(await uploadWla(req.valid.body, req))
})

wlaRouter.get('/:wlaId', VIEW, async (req, res) => {
  const r = await WlaStatement.findOne({ wlaId: String(req.params.wlaId) }, HIDE).lean()
  assertVisible(req, r, 'WLA statement')
  await logWlaAccess(r.wlaId, 'View')
  res.json(r)
})

/** Access log (staff oversight) — reading it does NOT add a View entry. */
wlaRouter.get('/:wlaId/access-log', VIEW, async (req, res) => {
  if (isFranchisee(req)) throw notFound('WLA statement')
  const r = await WlaStatement.findOne({ wlaId: String(req.params.wlaId) }, { _id: 0, wlaId: 1, frId: 1, access: 1 }).lean()
  if (!r) throw notFound('WLA statement')
  const items = [...(r.access ?? [])].reverse()
  res.json({ wlaId: r.wlaId, total: items.length, views: items.filter((x) => x.action === 'View').length, downloads: items.filter((x) => x.action === 'Download').length, items })
})
wlaRouter.get('/:wlaId/download', VIEW, async (req, res) => {
  const r = await WlaStatement.findOne({ wlaId: String(req.params.wlaId) }, { frId: 1, wlaId: 1, file: 1 }).lean()
  assertVisible(req, r, 'WLA statement')
  const f = await StoredFile.findOne({ fileId: r.file.fileId }).lean()
  if (!f) throw notFound('File')
  await logWlaAccess(r.wlaId, 'Download')
  res.setHeader('Content-Type', f.mimeType)
  res.setHeader('Content-Disposition', `attachment; filename="${f.originalName.replace(/"/g, '')}"`)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.send(await providers.storage.get(f.storageKey))
})

const reviewBody = z.object({
  decision: z.enum(['Accepted', 'Returned', 'Rejected']),
  review: z.object({ readable: z.boolean(), accountVisible: z.boolean(), periodVisible: z.boolean(), chequeVisible: z.boolean(), documentCorrect: z.boolean() }),
  reason: z.string().max(500).optional(),
})
wlaRouter.post('/:wlaId/review', VERIFY, validate({ body: reviewBody }), async (req, res) => {
  const b = req.valid.body
  res.json(await reviewWla(String(req.params.wlaId), b.decision, b.review, b.reason))
})

wlaRouter.post('/:wlaId/process', PROCESS, validate({ body: z.object({ note: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  res.json(await processWla(String(req.params.wlaId), req.valid.body.note))
})

/** Uploader withdraws a not-yet-processed statement (reason mandatory). */
wlaRouter.post('/:wlaId/withdraw', UPLOAD, validate({ body: z.object({ reason: z.string().trim().min(3).max(500) }) }), async (req, res) => {
  res.json(await withdrawWla(String(req.params.wlaId), req.valid.body.reason, req))
})
