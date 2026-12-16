import { createHash } from 'node:crypto'
import { globalRight } from '../access/enforce.js'
import { Router } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { badRequest, forbidden, notFound } from '../../lib/errors.js'
import { validate } from '../../lib/validate.js'
import { providers } from '../../providers/index.js'
import { audit } from '../audit/service.js'
import { can } from '../rbac/service.js'
import { fileAccess, newFileId, whoOf } from './access.js'
import { StoredFile, type FileMime } from './model.js'

export const filesRouter = Router()

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const BY_EXT: Record<string, FileMime> = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', csv: 'text/csv', xlsx: XLSX, mp4: 'video/mp4' }
/**
 * Allowed types and size limit per upload purpose. Documents (default): PDF / JPG / PNG. Spreadsheet purposes (WLA
 * statements, transaction data) add CSV / XLSX; complaint evidence adds MP4 video with its own larger limit.
 */
const DOCS: FileMime[] = ['application/pdf', 'image/jpeg', 'image/png']
const SHEETS: FileMime[] = [...DOCS, 'text/csv', XLSX]
const VIDEO_PURPOSES = ['complaint-evidence', 'complaint-video', 'evidence']
const SHEET_PURPOSES = ['wla-statement', 'wla', 'txn-data', 'transaction-data', 'tds', 'payout-file']
export function uploadRule(purpose?: string, mime?: FileMime): { allowed: FileMime[]; maxBytes: number } {
  const p = (purpose ?? '').toLowerCase()
  if (VIDEO_PURPOSES.includes(p)) return { allowed: [...DOCS, 'video/mp4'], maxBytes: (mime === 'video/mp4' ? env.UPLOAD_VIDEO_MAX_MB : env.UPLOAD_MAX_MB) * 1024 * 1024 }
  if (SHEET_PURPOSES.includes(p)) return { allowed: SHEETS, maxBytes: env.UPLOAD_MAX_MB * 1024 * 1024 }
  return { allowed: DOCS, maxBytes: env.UPLOAD_MAX_MB * 1024 * 1024 }
}

/** Detect the real type from magic bytes — the client's Content-Type / extension is not trusted. */
export function sniff(buf: Buffer, ext?: string): FileMime | null {
  if (buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  // XLSX = ZIP container holding the OOXML workbook parts
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x504b0304) return buf.includes('[Content_Types].xml') && buf.includes('xl/') ? XLSX : null
  // MP4 / ISO-BMFF: box size, then "ftyp"
  if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp') return 'video/mp4'
  // CSV has no magic bytes: accept only for a .csv name when the bytes are UTF-8 text (no NUL / control bytes) with a delimiter
  if (ext === 'csv' && buf.length > 0 && !buf.includes(0)) {
    const text = buf.toString('utf8')
    if (!text.includes('\uFFFD') && ![...text.slice(0, 4096)].some((ch) => { const c = ch.charCodeAt(0); return (c >= 1 && c <= 8) || (c >= 14 && c <= 31) }) && /[,;\t]/.test(text.split(/\r?\n/)[0] ?? '')) return 'text/csv'
  }
  return null
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: Math.max(env.UPLOAD_MAX_MB, env.UPLOAD_VIDEO_MAX_MB) * 1024 * 1024, files: 1, fields: 10 },
  fileFilter: (_req, file, cb) => {
    const ext = file.originalname.split('.').pop()?.toLowerCase() ?? ''
    if (!BY_EXT[ext]) return cb(badRequest('Only PDF, JPG, PNG, CSV, XLSX or MP4 files are allowed (per purpose)', { allowed: Object.keys(BY_EXT) }, 'FILE_TYPE_NOT_ALLOWED'))
    cb(null, true)
  },
})

const meta = z.object({ purpose: z.string().max(60).optional(), entity: z.string().max(60).optional(), ref: z.string().max(80).optional() })

/** Upload one PDF / JPG / PNG (multipart field "file"). Needs the Create or Edit global right. */
filesRouter.post('/', upload.single('file'), validate({ body: meta }), async (req, res) => {
  const a = req.auth!
  if (!(await globalRight(a, 'Create')) && !(await globalRight(a, 'Edit'))) throw forbidden('Your role cannot upload documents', 'FORBIDDEN')
  const f = req.file
  if (!f) throw badRequest('Attach a file in the "file" field', undefined, 'FILE_REQUIRED')
  const ext = f.originalname.split('.').pop()!.toLowerCase()
  const real = sniff(f.buffer, ext)
  if (!real || real !== BY_EXT[ext]) throw badRequest('File content does not match its type', undefined, 'FILE_CONTENT_MISMATCH')
  const rule = uploadRule(req.valid.body.purpose, real)
  if (!rule.allowed.includes(real)) throw badRequest(`${ext.toUpperCase()} files are not accepted for purpose "${req.valid.body.purpose ?? 'document'}"`, { allowed: rule.allowed }, 'FILE_TYPE_NOT_ALLOWED')
  if (f.size > rule.maxBytes) throw badRequest(`File is larger than ${Math.round(rule.maxBytes / 1024 / 1024)} MB`, { maxBytes: rule.maxBytes }, 'FILE_TOO_LARGE')
  const fileId = newFileId() // non-guessable (FIL-<12 base32>); older sequential ids stay valid
  const now = new Date()
  const key = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${fileId}.${ext === 'jpeg' ? 'jpg' : ext}`
  await providers.storage.put(key, f.buffer, real)
  const safeName = f.originalname.replace(/[^\w.\- ()]/g, '_').slice(0, 150)
  const doc = await StoredFile.create({
    fileId, originalName: safeName, mimeType: real, size: f.size, sha256: createHash('sha256').update(f.buffer).digest('hex'), storageKey: key, provider: providers.storage.name,
    ...req.valid.body, frId: a.franchiseId, uploadedBy: a.userId, uploadedByName: a.name,
  })
  await audit({ entity: 'File', ref: fileId, action: 'File uploaded', detail: `${safeName} (${real}, ${f.size} bytes)` })
  const { storageKey: _k, ...out } = doc.toObject() as any
  delete out._id
  res.status(201).json(out)
})

/**
 * Loads a file the caller may read (see files/access.ts): uploader, security admins, own franchise (Franchisee), or
 * the right of the module that owns the file (entity / purpose). Unknown owner → uploader + security admins only.
 */
async function loadVisible(req: Parameters<Parameters<typeof filesRouter.get>[1]>[0]) {
  const doc = await StoredFile.findOne({ fileId: String(req.params.fileId) }).lean()
  if (!doc) throw notFound('File')
  const verdict = await fileAccess(doc, whoOf(req))
  if (!verdict.ok) {
    if (verdict.hide) throw notFound('File')
    throw forbidden(`You cannot open this document (${verdict.reason})`, 'FILE_FORBIDDEN')
  }
  return doc
}
filesRouter.get('/:fileId', async (req, res) => {
  const { storageKey: _k, _id, ...doc } = (await loadVisible(req)) as any
  void _id
  res.json(doc)
})
filesRouter.get('/:fileId/download', async (req, res) => {
  const doc = await loadVisible(req)
  if (!(await can(req.auth!.role, 'Download')) && doc.uploadedBy !== req.auth!.userId) throw forbidden('Your role cannot download documents', 'FORBIDDEN')
  const body = await providers.storage.get(doc.storageKey).catch((e: { code?: string }) => {
    // Metadata exists but the bytes are gone (e.g. an earlier deploy kept uploads on an ephemeral disk).
    if (e?.code === 'ENOENT') throw notFound('File content', 'FILE_CONTENT_MISSING')
    throw e
  })
  res.setHeader('Content-Type', doc.mimeType)
  res.setHeader('Content-Disposition', `attachment; filename="${doc.originalName.replace(/"/g, '')}"`)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.send(body)
})
/**
 * Short-lived direct download link: an S3 presigned GET (S3_PRESIGN_TTL_SEC) when the storage provider supports it,
 * otherwise the authenticated API download path. Same permission checks as /download; every link issued is audited.
 */
filesRouter.get('/:fileId/url', async (req, res) => {
  const doc = await loadVisible(req)
  if (!(await can(req.auth!.role, 'Download')) && doc.uploadedBy !== req.auth!.userId) throw forbidden('Your role cannot download documents', 'FORBIDDEN')
  const storage = providers.storage
  if (storage.signedUrl && doc.provider === storage.name) {
    const s = await storage.signedUrl(doc.storageKey, { fileName: doc.originalName, contentType: doc.mimeType })
    await audit({ entity: 'File', ref: doc.fileId, action: 'Download link issued', detail: `presigned, expires ${s.expiresAt.toISOString()}` })
    return res.json({ url: s.url, expiresAt: s.expiresAt, direct: true })
  }
  res.json({ url: `${env.API_PREFIX}/files/${doc.fileId}/download`, expiresAt: null, direct: false })
})
