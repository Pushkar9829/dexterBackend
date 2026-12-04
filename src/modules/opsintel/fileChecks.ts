// Real document checks for uploaded operations files (WLA statements §6 step 2, TDS letters §7): the stored file's
// sniffed type (set by POST /files from the magic bytes) against the allowed list, and a readability check on the
// stored bytes (they can be read back, still match the type, are not empty; PDFs: end-of-file marker, encryption).
import { sess } from '../../db/transaction.js'
import { providers } from '../../providers/index.js'
import { StoredFile, type FileMime } from '../files/model.js'
import { sniff } from '../files/routes.js'

export type FileInspection = { mimeType?: string; name?: string; size?: number; typeOk: boolean; typeNote?: string; readable: boolean; readNote?: string; encrypted: boolean; truncated: boolean }

const LABEL: Record<string, string> = { 'application/pdf': 'PDF', 'image/jpeg': 'JPG', 'image/png': 'PNG', 'text/csv': 'CSV', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX', 'video/mp4': 'MP4' }
export const mimeLabels = (m: readonly string[]) => m.map((x) => LABEL[x] ?? x).join(' / ')

export async function inspectStoredFile(fileId: string, allowed: readonly FileMime[]): Promise<FileInspection> {
  const f = await StoredFile.findOne({ fileId }, { mimeType: 1, originalName: 1, size: 1, storageKey: 1 }, sess()).lean()
  if (!f) return { typeOk: false, typeNote: `File ${fileId} not found`, readable: false, readNote: 'File not found', encrypted: false, truncated: false }
  const typeOk = allowed.includes(f.mimeType)
  const typeNote = typeOk ? LABEL[f.mimeType] : `${LABEL[f.mimeType] ?? f.mimeType} is not accepted (allowed: ${mimeLabels(allowed)})`
  let buf: Buffer | undefined
  try {
    buf = await providers.storage.get(f.storageKey)
  } catch {
    return { mimeType: f.mimeType, name: f.originalName, size: f.size, typeOk, typeNote, readable: false, readNote: 'The stored file could not be read back', encrypted: false, truncated: false }
  }
  if (!buf?.length) return { mimeType: f.mimeType, name: f.originalName, size: f.size, typeOk, typeNote, readable: false, readNote: 'The file is empty', encrypted: false, truncated: false }
  const ext = f.originalName?.split('.').pop()?.toLowerCase()
  const real = sniff(buf, ext)
  if (real !== f.mimeType) return { mimeType: f.mimeType, name: f.originalName, size: f.size, typeOk, typeNote, readable: false, readNote: 'The stored content no longer matches its type', encrypted: false, truncated: false }
  let encrypted = false
  let truncated = false
  if (f.mimeType === 'application/pdf') {
    const tail = buf.subarray(Math.max(0, buf.length - 2048)).toString('latin1')
    truncated = !tail.includes('%%EOF')
    encrypted = buf.includes('/Encrypt')
  }
  return { mimeType: f.mimeType, name: f.originalName, size: f.size, typeOk, typeNote, readable: true, readNote: truncated ? 'PDF has no end-of-file marker — it may be incomplete' : undefined, encrypted, truncated }
}
