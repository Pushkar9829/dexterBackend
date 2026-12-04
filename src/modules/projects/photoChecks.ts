// Rule-based photo checks for Site Installation uploads (Site spec §5.6 "AI image checks to assist", §16 photo
// count / size). Runs on the server, no external AI service: file type, file size, count per checklist item,
// required angles present, and duplicate detection by content hash (same install or another site).
import { sess } from '../../db/transaction.js'
import { StoredFile } from '../files/model.js'
import { SiteInstallation, type InstallDoc, type PhotoCheck, type PhotoStage } from './model.js'
import type { ProjectSettings } from './settings.js'

export const PHOTO_RULE_VERSION = 'photo-rules-1.0'

const EXT_MIME: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', pdf: 'application/pdf', gif: 'image/gif', bmp: 'image/bmp', mp4: 'video/mp4' }
export const mimeFromName = (name: string) => EXT_MIME[name.split('.').pop()?.toLowerCase() ?? ''] as string | undefined

export type PhotoFacts = { mime?: string; sizeKb?: number; hash?: string }

/** File facts: the stored file (sniffed mime, size, sha256) wins over what the client declares. */
export async function photoFacts(input: { name: string; fileId?: string; mime?: string; sizeKb?: number; hash?: string }): Promise<PhotoFacts> {
  if (input.fileId) {
    const f = await StoredFile.findOne({ fileId: input.fileId }, { mimeType: 1, size: 1, sha256: 1 }, sess()).lean()
    if (f) return { mime: f.mimeType, sizeKb: Math.ceil((f.size ?? 0) / 1024), hash: f.sha256 }
  }
  return { mime: input.mime ?? mimeFromName(input.name), sizeKb: input.sizeKb, hash: input.hash }
}

const active = (r: Pick<InstallDoc, 'photos'>) => r.photos.filter((p) => !p.deleted && !p.replacedById)

/**
 * Checks for a new photo. `error` blocks the upload; `warning` is stored on the photo to help the CRM reviewer
 * (it never rejects anything by itself — the CRM decides).
 */
export async function checkPhoto(
  r: Pick<InstallDoc, 'installId' | 'photos'>,
  input: { stage: PhotoStage; itemKey: string; angle?: string; replacesId?: string },
  facts: PhotoFacts,
  rules: ProjectSettings['photo'],
): Promise<PhotoCheck[]> {
  const out: PhotoCheck[] = []
  if (!facts.mime) out.push({ code: 'FILE_TYPE_UNKNOWN', level: 'warning', message: 'File type could not be confirmed — check the image manually' })
  else if (!rules.mimes.includes(facts.mime)) out.push({ code: 'FILE_TYPE', level: 'error', message: `File type ${facts.mime} is not allowed (allowed: ${rules.mimes.join(', ')})` })
  if (facts.sizeKb !== undefined && facts.sizeKb > rules.maxSizeKb) out.push({ code: 'FILE_SIZE', level: 'error', message: `File is ${facts.sizeKb} KB — the limit is ${rules.maxSizeKb} KB` })
  if (facts.sizeKb !== undefined && facts.sizeKb > 0 && facts.sizeKb < 15) out.push({ code: 'LOW_RESOLUTION', level: 'warning', message: 'Very small file — the photo may be blurred or low resolution' })
  const sameItem = active(r).filter((p) => p.stage === input.stage && p.itemKey === input.itemKey && p.photoId !== input.replacesId)
  if (sameItem.length >= rules.maxPerItem) out.push({ code: 'MAX_COUNT', level: 'error', message: `This item already has ${sameItem.length} photo(s) — the limit is ${rules.maxPerItem}` })
  if (facts.hash) {
    const dupHere = active(r).find((p) => p.hash === facts.hash && p.photoId !== input.replacesId)
    if (dupHere) out.push({ code: 'DUPLICATE', level: 'warning', message: `Same image as ${dupHere.photoId} (${dupHere.stage}/${dupHere.itemKey})` })
    const other = await SiteInstallation.findOne({ installId: { $ne: r.installId }, photos: { $elemMatch: { hash: facts.hash, deleted: { $exists: false } } } }, { installId: 1, siteId: 1 }, sess()).lean()
    if (other) out.push({ code: 'DUPLICATE_OTHER_SITE', level: 'warning', message: `Same image already used on site ${other.siteId} (${other.installId})` })
  }
  const angles = rules.requiredAngles[input.itemKey] ?? []
  if (angles.length) {
    if (input.angle && !angles.includes(input.angle)) out.push({ code: 'ANGLE_UNKNOWN', level: 'warning', message: `Angle "${input.angle}" is not one of: ${angles.join(', ')}` })
    const have = new Set([...sameItem.map((p) => p.angle).filter(Boolean), input.angle].filter(Boolean) as string[])
    const missing = angles.filter((a) => !have.has(a))
    if (missing.length) out.push({ code: 'ANGLES_MISSING', level: 'warning', message: `Required angle(s) still missing: ${missing.join(', ')}` })
  }
  return out
}

/** Item-level summary for the CRM: required angles missing, duplicates, count per item (read-only). */
export function photoSummary(r: Pick<InstallDoc, 'photos'>, rules: ProjectSettings['photo']) {
  const byItem = new Map<string, { stage: string; itemKey: string; count: number; angles: Set<string>; warnings: number }>()
  for (const p of active(r)) {
    const k = `${p.stage}/${p.itemKey}`
    const cur = byItem.get(k) ?? { stage: p.stage, itemKey: p.itemKey, count: 0, angles: new Set<string>(), warnings: 0 }
    cur.count++
    if (p.angle) cur.angles.add(p.angle)
    cur.warnings += (p.checks ?? []).filter((c) => c.level === 'warning').length
    byItem.set(k, cur)
  }
  const hashes = new Map<string, string[]>()
  for (const p of active(r)) if (p.hash) hashes.set(p.hash, [...(hashes.get(p.hash) ?? []), p.photoId])
  return {
    ruleVersion: PHOTO_RULE_VERSION,
    items: [...byItem.values()].map((i) => ({ stage: i.stage, itemKey: i.itemKey, count: i.count, warnings: i.warnings, missingAngles: (rules.requiredAngles[i.itemKey] ?? []).filter((a) => !i.angles.has(a)) })),
    duplicates: [...hashes.values()].filter((ids) => ids.length > 1),
  }
}
