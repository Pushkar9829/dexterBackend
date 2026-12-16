// Network profile extras: PAN / GSTIN / registered address / PIN / bank (on the Franchise document) and the
// versioned franchise documents (own collection). Bank account numbers are stored in full (select:false) and returned
// masked (last 4) except to the roles that see full account numbers elsewhere (Super Admin, Admin, Finance Team —
// Master Data account mapping `seeAccounts`). A masked value echoed back on save keeps the stored number
// (onboarding `mergeKeepingMasked` rule).
import { allowed, type Who } from '../access/enforce.js'
import mongoose, { Schema } from 'mongoose'
import { z } from 'zod'
import { nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { bindFiles } from '../files/access.js'
import { StoredFile } from '../files/model.js'
import { Franchise } from './model.js'

/** A value as the API shows it masked (same rule as onboarding `isMaskedValue`; copied to avoid an import cycle). */
export const isMaskedValue = (v: unknown) => typeof v === 'string' && (/[•*]/.test(v) || /^[Xx]{2,}\d{0,4}$/.test(v.replace(/[\s-]/g, '')))

export const PAN_RX = /^[A-Z]{5}\d{4}[A-Z]$/
export const GSTIN_RX = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/
export const IFSC_RX = /^[A-Z]{4}[A-Z0-9]{7}$/
export const PIN_RX = /^[1-9]\d{5}$/
export const ACCOUNT_RX = /^\d{6,18}$/

/** Empty string clears the field. */
const opt = (rx: RegExp, msg: string) => z.union([z.literal(''), z.string().trim().toUpperCase().regex(rx, msg)]).optional()
export const profileFields = {
  pan: opt(PAN_RX, 'Invalid PAN (e.g. ABCDE1234F)'),
  gstin: opt(GSTIN_RX, 'Invalid GSTIN (15 characters, e.g. 09ABCDE1234F1Z5)'),
  registeredAddress: z.string().trim().max(300).optional(),
  pin: z.union([z.literal(''), z.string().trim().regex(PIN_RX, 'Invalid PIN code (6 digits)')]).optional(),
  bank: z
    .object({
      name: z.string().trim().max(100).optional(),
      ifsc: opt(IFSC_RX, 'Invalid IFSC (e.g. HDFC0001234)'),
      /** 6-18 digits, '' to clear, or the masked value as returned (keeps the stored number). */
      accountNo: z.string().trim().max(30).refine((v) => v === '' || ACCOUNT_RX.test(v) || isMaskedValue(v), 'Account number: 6-18 digits').optional(),
    })
    .strict()
    .optional(),
}
export const PROFILE_KEYS = ['pan', 'gstin', 'registeredAddress', 'pin', 'bank'] as const
export type ProfilePatch = { pan?: string; gstin?: string; registeredAddress?: string; pin?: string; bank?: { name?: string; ifsc?: string; accountNo?: string } }

/** Unmasked account numbers: catalogue key franchise.bank-account · View (legacy: Super Admin / Admin / Finance Team). */
export const seesFullAccount = (who?: Who) => (who ? allowed(who, 'franchise.bank-account', 'View') : Promise.resolve(false))
export const maskAccountNo = (n?: string) => (n ? `${'X'.repeat(Math.max(2, n.length - 4))}${n.slice(-4)}` : n)

/** API view of a franchise: account number masked unless `full` (the caller sees full numbers — seesFullAccount). */
export function viewFranchise<T extends Record<string, any>>(f: T, full = false): T {
  if (!f?.bank?.accountNo || full) return f
  return { ...f, bank: { ...f.bank, accountNo: maskAccountNo(f.bank.accountNo), accountNoMasked: true } }
}
/** Audit snapshot: account number always masked. */
export const auditView = <T extends Record<string, any>>(f: T) => viewFranchise(f)

/** Apply a validated profile patch to a loaded franchise (loaded with +bank.accountNo). Returns the changed keys. */
export function applyProfile(f: any, p: ProfilePatch): string[] {
  const changed: string[] = []
  for (const k of ['pan', 'gstin', 'registeredAddress', 'pin'] as const) {
    if (p[k] === undefined) continue
    const v = p[k] || undefined
    if ((f[k] ?? undefined) !== v) {
      f[k] = v
      changed.push(k)
    }
  }
  if (p.bank) {
    const cur = { name: f.bank?.name, ifsc: f.bank?.ifsc, accountNo: f.bank?.accountNo }
    const next = { ...cur }
    if (p.bank.name !== undefined) next.name = p.bank.name || undefined
    if (p.bank.ifsc !== undefined) next.ifsc = p.bank.ifsc || undefined
    if (p.bank.accountNo !== undefined) {
      if (isMaskedValue(p.bank.accountNo)) {
        if (!cur.accountNo) throw badRequest('Enter the full account number', undefined, 'ACCOUNT_REQUIRED')
      } else next.accountNo = p.bank.accountNo || undefined
    }
    for (const k of ['name', 'ifsc', 'accountNo'] as const) if ((cur[k] ?? undefined) !== (next[k] ?? undefined)) changed.push(`bank.${k}`)
    if (changed.some((c) => c.startsWith('bank.'))) f.bank = next
  }
  const pan = f.pan as string | undefined
  const gstin = f.gstin as string | undefined
  if (pan && gstin && gstin.slice(2, 12) !== pan) throw badRequest('The GSTIN does not contain this PAN (characters 3-12)', { pan, gstin }, 'GSTIN_PAN_MISMATCH')
  return changed
}

// ── Documents with versions ─────────────────────────────────────────────
export const DOC_STATUSES = ['Current', 'Superseded'] as const
export type FranchiseDocumentDoc = {
  docId: string
  frId: string
  type: string
  fileId: string
  name: string
  size: number
  version: number
  status: (typeof DOC_STATUSES)[number]
  note?: string
  uploadedBy: string
  uploadedByName: string
  uploadedAt: Date
}
const FranchiseDocumentSchema = new Schema<FranchiseDocumentDoc>(
  {
    docId: { type: String, required: true, unique: true },
    frId: { type: String, required: true },
    type: { type: String, required: true, trim: true },
    fileId: { type: String, required: true },
    name: String,
    size: Number,
    version: { type: Number, required: true },
    status: { type: String, enum: DOC_STATUSES, default: 'Current' },
    note: String,
    uploadedBy: String,
    uploadedByName: String,
    uploadedAt: { type: Date, default: () => new Date() },
  },
  { versionKey: false },
)
FranchiseDocumentSchema.index({ frId: 1, type: 1, version: -1 }, { unique: true })
export const FranchiseDocument = mongoose.model<FranchiseDocumentDoc>('FranchiseDocument', FranchiseDocumentSchema, 'franchise_documents')

export const documentBody = z.object({ type: z.string().trim().min(2).max(60), fileId: z.string().trim().min(3).max(60), note: z.string().trim().max(300).optional() }).strict()

export async function listDocuments(frId: string) {
  return FranchiseDocument.find({ frId }, { _id: 0 }, sess()).sort({ uploadedAt: -1, version: -1 }).lean()
}

/** Upload a new version of a document type (earlier versions are kept as Superseded). NOC clears nocPending (audited). */
export async function addDocument(frId: string, input: { type: string; fileId: string; note?: string }) {
  return withTransaction(async () => {
    const f = await Franchise.findOne({ frId }, { frId: 1, status: 1, nocPending: 1 }, sess())
    if (!f) throw notFound('Franchise')
    if (f.status === 'Exited') throw conflict('An exited franchise cannot take new documents', 'FRANCHISE_EXITED')
    const file = await StoredFile.findOne({ fileId: input.fileId }, { fileId: 1, originalName: 1, size: 1 }, sess()).lean()
    if (!file) throw badRequest(`Unknown file id ${input.fileId} — upload via /files first`, undefined, 'UNKNOWN_FILE')
    const last = await FranchiseDocument.findOne({ frId, type: input.type }, { version: 1 }, sess()).sort({ version: -1 }).lean()
    const version = (last?.version ?? 0) + 1
    await FranchiseDocument.updateMany({ frId, type: input.type, status: 'Current' }, { $set: { status: 'Superseded' } }, sess())
    const a = currentActor()
    const [doc] = await FranchiseDocument.create(
      [{ docId: await nextId('FDOC', 5), frId, type: input.type, fileId: input.fileId, name: file.originalName ?? input.fileId, size: file.size ?? 0, version, status: 'Current', note: input.note, uploadedBy: a.userId, uploadedByName: a.name, uploadedAt: new Date() }],
      sess(),
    )
    await bindFiles([input.fileId], 'Franchise', frId)
    await audit({ entity: 'Franchise document', ref: frId, action: `${input.type} uploaded (v${version})`, detail: input.note, after: { type: input.type, fileId: input.fileId, version } })
    let nocCleared = false
    if (input.type.trim().toUpperCase() === 'NOC' && f.nocPending) {
      f.nocPending = false
      await f.save(sess())
      nocCleared = true
      await audit({ entity: 'Franchise', ref: frId, action: 'NOC uploaded — NOC pending cleared', detail: `NOC v${version} (${input.fileId})`, before: { nocPending: true }, after: { nocPending: false } })
    }
    const { _id, ...plain } = doc!.toObject()
    void _id
    return { document: plain, nocCleared }
  })
}
