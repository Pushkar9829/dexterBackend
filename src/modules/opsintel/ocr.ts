import type { Request } from 'express'
import { badRequest } from '../../lib/errors.js'
import { providers } from '../../providers/index.js'
import { ocrProvider, type OcrKind, type OcrResult } from '../../providers/ocr.js'
import { StoredFile } from '../files/model.js'
import { isFranchisee } from './shared.js'

/** Run the OCR provider over an uploaded file. The result is only a suggestion (requiresConfirmation). */
export async function ocrForFile(fileId: string, kind: OcrKind, req?: Request): Promise<OcrResult & { fileId: string; fileName: string }> {
  const f = await StoredFile.findOne({ fileId }).lean()
  if (!f) throw badRequest(`File ${fileId} not found — upload it through /files first`, { fileId }, 'FILE_NOT_FOUND')
  if (req && isFranchisee(req) && f.uploadedBy !== req.auth!.userId && f.frId !== req.auth!.franchiseId) throw badRequest(`File ${fileId} not found`, { fileId }, 'FILE_NOT_FOUND')
  let data: Buffer | undefined
  try {
    data = await providers.storage.get(f.storageKey)
  } catch {
    data = undefined
  }
  const r = await ocrProvider().extract({ kind, fileName: f.originalName, mimeType: f.mimeType, data })
  return { ...r, text: undefined, fileId, fileName: f.originalName }
}
