// Shared helpers for the Operations B modules (txndata, wla, tds, courier, disputes, complaints, opsintel).
import { opsDecision } from '../opsperm/middleware.js'
import type { NextFunction, Request, Response } from 'express'
import ExcelJS from 'exceljs'
import { assertRowCap, assertSafeXlsx } from '../../lib/xlsxGuard.js'
import multer from 'multer'
import { Schema } from 'mongoose'
import { parse as parseCsv } from 'csv-parse/sync'
import type { Role } from '../../config/constants.js'
import { env } from '../../config/env.js'
import { sess } from '../../db/transaction.js'
import { badRequest, forbidden, notFound, unauthorized } from '../../lib/errors.js'
import { Franchise } from '../franchises/model.js'
import { defaultOpsMatrix, RBAC_TO_OPS, type OpsAction, type OpsModule } from '../rbac/defaults.js'
import { Site, type SiteDoc } from '../sites/model.js'
import { StoredFile } from '../files/model.js'
import { currentActor } from '../../lib/context.js'

export type FieldDiff = { field: string; from: unknown; to: unknown }
export type Hist = { at: Date; by: string; text: string; diff?: FieldDiff[] }
export const hist = (text: string, diff?: FieldDiff[]): Hist => ({ at: new Date(), by: currentActor().name, text, ...(diff?.length ? { diff } : {}) })

export type FundingModel = 'Full Funding' | 'Self Funding' | 'Business Model' | 'CRA'
/** Site type → funding model (frontend data/workflow.ts fundingOf). */
export const fundingOf = (siteType?: string): FundingModel => (siteType === 'FFM' ? 'Full Funding' : siteType === 'SF' ? 'Self Funding' : siteType === 'BM' ? 'Business Model' : 'CRA')
export const FUNDING_MODELS: FundingModel[] = ['Full Funding', 'Self Funding', 'Business Model', 'CRA']

// ── Operations permission guard ─────────────────────────────────────────
const MATRIX = defaultOpsMatrix()
/**
 * Operations matrix guard (Operations spec §17): passes when the user holds ANY of `actions` on `module` in the live
 * (DB-editable) matrix, with per-employee role mapping, per-user Grant / Revoke overrides and the global action right as
 * ceiling. No ERP-role bypass: every caller goes through the matrix (an empty `actions` list means Control).
 * Role resolution (opsperm/service opsRolesOf): an explicit per-employee mapping wins; without one the documented
 * RBAC_TO_OPS default applies (intended default, editable per employee in Operations › Permissions).
 */
export function opsGuard(module: OpsModule, actions: OpsAction[], key?: string) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = req.auth
    if (!a) throw unauthorized()
    for (const act of actions.length ? actions : (['Control'] as OpsAction[])) if (await opsDecision(a, module, act, key)) return next()
    throw forbidden(`Your role (${a.role}) cannot ${(actions.length ? actions : ['Control']).join(' / ').toLowerCase()} in ${module}.`, 'OPS_FORBIDDEN', { module, actions })
  }
}
/** Static default-matrix check (used for display / non-request contexts). */
export function opsAllowed(role: Role, module: OpsModule, actions: OpsAction[]) {
  const ops = RBAC_TO_OPS[role]
  const granted = ops ? MATRIX[module][ops] : []
  return granted.includes('Control') || actions.some((x) => granted.includes(x))
}
/** Own-franchise data scope (phase 4: set per request by authenticate through the access flag; legacy = role Franchisee). */
export const isFranchisee = (req: Request) => !!(req.auth?.ownFranchiseOnly ?? req.auth?.role === 'Franchisee')
export const ADMINS: Role[] = ['Super Admin', 'Admin']

/** Data scope for queries: Franchisee users only see their own franchise. */
export function frScope(req: Request, field = 'frId'): Record<string, unknown> {
  if (isFranchisee(req)) return { [field]: req.auth!.franchiseId ?? '__no_franchise__' }
  return {}
}
/** Throws 404 (not 403, to avoid leaking existence) when a franchisee touches another franchise's record. */
export function assertVisible(req: Request, rec: { frId?: string } | null | undefined, what = 'Record'): asserts rec {
  if (!rec) throw notFound(what)
  if (isFranchisee(req) && rec.frId !== req.auth!.franchiseId) throw notFound(what)
}

// ── Site Master ─────────────────────────────────────────────────────────
export type SiteRef = Pick<SiteDoc, 'siteId' | 'atmId' | 'frId' | 'siteType' | 'machineType' | 'state' | 'district' | 'location' | 'address' | 'operational' | 'engineer' | 'account' | 'pin'>
const SITE_PROJ = { siteId: 1, atmId: 1, frId: 1, siteType: 1, machineType: 1, state: 1, district: 1, location: 1, address: 1, operational: 1, engineer: 1, account: 1, pin: 1 }

/** Resolve an ATM ID or Site ID against the Site Master (every site reference must exist). */
export async function resolveSite(ref: string): Promise<SiteRef> {
  const q = String(ref ?? '').trim()
  if (!q) throw badRequest('ATM ID / Site ID is required', undefined, 'SITE_REQUIRED')
  const s = await Site.findOne({ $or: [{ atmId: q.toUpperCase() }, { siteId: q }] }, SITE_PROJ, sess()).lean<SiteRef>()
  if (!s) throw badRequest(`ATM / Site "${q}" was not found in the Site Master`, { ref: q }, 'SITE_NOT_FOUND')
  return s
}
export async function findSite(ref: string): Promise<SiteRef | null> {
  const q = String(ref ?? '').trim()
  if (!q) return null
  return Site.findOne({ $or: [{ atmId: q.toUpperCase() }, { siteId: q }] }, SITE_PROJ, sess()).lean<SiteRef>()
}
/** Franchisee users may only reference their own franchise's sites. */
export function assertOwnSite(req: Request, site: { frId: string }) {
  if (isFranchisee(req) && site.frId !== req.auth!.franchiseId) throw forbidden('This site is not mapped to your franchise.', 'NOT_YOUR_SITE')
}

const frNames = new Map<string, string>()
export async function franchiseName(frId: string): Promise<string> {
  const hit = frNames.get(frId)
  if (hit) return hit
  const f = await Franchise.findOne({ frId }, { name: 1 }, sess()).lean()
  const name = f?.name ?? frId
  if (f) frNames.set(frId, name)
  return name
}

/** Validate a stored file reference (uploaded through POST /files) and tag it with the owning record. */
export async function attachFile(fileId: string, tag: { entity: string; ref: string; frId?: string }, req?: Request) {
  const f = await StoredFile.findOne({ fileId }, null, sess())
  if (!f) throw badRequest(`File ${fileId} not found — upload it through /files first`, { fileId }, 'FILE_NOT_FOUND')
  if (req && isFranchisee(req) && f.uploadedBy !== req.auth!.userId) throw badRequest(`File ${fileId} was not uploaded by you`, { fileId }, 'FILE_NOT_FOUND')
  f.entity = tag.entity
  f.ref = tag.ref
  if (tag.frId) f.frId = tag.frId
  await f.save(sess())
  return { fileId: f.fileId, name: f.originalName, size: f.size, mimeType: f.mimeType }
}

// ── Values ──────────────────────────────────────────────────────────────
export const maskTail = (v: string | undefined, keep = 4) => {
  const s = String(v ?? '').replace(/\s/g, '')
  return s.length > keep ? `XXXX${s.slice(-keep)}` : s
}
/** Normalises 2026-11-03 / 03-11-2026 / 03.11.2026 / 03/11/26 / Date into YYYY-MM-DD (or '' when unparseable). */
export function normDate(v: unknown): string {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0, 10)
  const s = String(v ?? '').trim()
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  if (m) return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(s)
  if (m) {
    const y = m[3]!.length === 2 ? `20${m[3]}` : m[3]
    return `${y}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`
  }
  return ''
}
export const isValidIsoDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d
/** "1,234.50" / "₹ 1234" → paise (integer) or NaN. */
export function rupeesToPaise(v: unknown): number {
  const s = String(v ?? '').replace(/[₹,\s]|Rs\.?|INR/gi, '')
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return Number.NaN
  const [r, p = ''] = s.split('.')
  return Number(r) * 100 + Number(p.padEnd(2, '0'))
}
export const todayIso = () => new Date().toISOString().slice(0, 10)

// ── CSV ─────────────────────────────────────────────────────────────────
export type Col = { key: string; label: string }
const cell = (v: unknown) => {
  const s = v === undefined || v === null ? '' : v instanceof Date ? v.toISOString() : String(v)
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s // CSV formula-injection guard
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}
export const toCsv = (cols: Col[], rows: Record<string, unknown>[]) => [cols.map((c) => cell(c.label)).join(','), ...rows.map((r) => cols.map((c) => cell(r[c.key])).join(','))].join('\r\n')
export function sendCsv(res: Response, name: string, cols: Col[], rows: Record<string, unknown>[]) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\w.-]/g, '_')}.csv"`)
  res.send(toCsv(cols, rows))
}

// ── Tabular import (CSV / XLSX parsed server-side) ──────────────────────
export const TABLE_EXT = ['csv', 'xlsx', 'txt']
export const tableUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.UPLOAD_MAX_MB * 1024 * 1024, files: 1, fields: 20 },
  fileFilter: (_req, file, cb) => {
    const ext = file.originalname.split('.').pop()?.toLowerCase() ?? ''
    if (!TABLE_EXT.includes(ext)) return cb(badRequest('Only CSV, XLSX or TXT files can be imported', { allowed: TABLE_EXT }, 'FILE_TYPE_NOT_ALLOWED'))
    cb(null, true)
  },
})
const headerKey = (h: string) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')

/** Parse a CSV / XLSX buffer into rows keyed by normalised header (snake_case, lower). */
export async function parseTable(buf: Buffer, fileName: string): Promise<Record<string, string>[]> {
  const ext = fileName.split('.').pop()?.toLowerCase()
  if (ext === 'xlsx') {
    if (buf.subarray(0, 2).toString('latin1') !== 'PK') throw badRequest('The file is not a valid XLSX workbook', undefined, 'FILE_UNREADABLE')
    assertSafeXlsx(buf) // zip-bomb guard before ExcelJS inflates anything
    const wb = new ExcelJS.Workbook()
    try {
      await wb.xlsx.load(buf as unknown as ExcelJS.Buffer)
    } catch {
      throw badRequest('The XLSX workbook could not be read', undefined, 'FILE_UNREADABLE')
    }
    const ws = wb.worksheets[0]
    if (!ws) return []
    assertRowCap(ws.rowCount)
    const headers: string[] = []
    ws.getRow(1).eachCell({ includeEmpty: true }, (c, i) => (headers[i] = headerKey(c.text ?? '')))
    const out: Record<string, string>[] = []
    ws.eachRow((row, n) => {
      if (n === 1) return
      const rec: Record<string, string> = {}
      headers.forEach((h, i) => {
        if (!h) return
        const c = row.getCell(i)
        rec[h] = c.value instanceof Date ? c.value.toISOString().slice(0, 10) : (c.text ?? '').trim()
      })
      if (Object.values(rec).some(Boolean)) out.push(rec)
    })
    return out
  }
  try {
    const rows = parseCsv(buf.toString('utf8').replace(/^\uFEFF/, ''), { columns: (h: string[]) => h.map(headerKey), skip_empty_lines: true, trim: true, relax_column_count: true }) as Record<string, string>[]
    return rows
  } catch (err) {
    throw badRequest(`CSV could not be parsed: ${(err as Error).message}`, undefined, 'FILE_UNREADABLE')
  }
}

/** Snapshot-based controlled correction for locked records (reason + version history). */
export type VersionEntry = { version: number; at: Date; by: string; reason: string; before: Record<string, unknown> }
export const HistSchema = new Schema({ at: Date, by: String, text: String, diff: { type: [{ _id: false, field: String, from: Schema.Types.Mixed, to: Schema.Types.Mixed }], default: undefined } }, { _id: false })
export const VersionSchema = new Schema({ version: Number, at: Date, by: String, reason: String, before: Schema.Types.Mixed }, { _id: false })

/** Locked records: snapshot the editable fields, apply the patch, bump the version (controlled correction). */
export function applyCorrection<T extends { version: number; versions: VersionEntry[]; history: Hist[] }>(doc: T, fields: readonly string[], patch: Record<string, unknown>, reason: string) {
  if (!reason?.trim()) throw badRequest('A reason is mandatory for a correction', undefined, 'REASON_REQUIRED')
  const keys = fields.filter((k) => patch[k] !== undefined && JSON.stringify((doc as any)[k]) !== JSON.stringify(patch[k]))
  if (!keys.length) throw badRequest('Nothing changed', undefined, 'NO_CHANGE')
  const before = Object.fromEntries(keys.map((k) => [k, (doc as any)[k]]))
  doc.versions.push({ version: doc.version, at: new Date(), by: currentActor().name, reason: reason.trim(), before })
  for (const k of keys) (doc as any)[k] = patch[k]
  doc.version += 1
  doc.history.push(hist(`Correction v${doc.version} (${keys.join(', ')}): ${reason.trim()}`))
  return keys
}
