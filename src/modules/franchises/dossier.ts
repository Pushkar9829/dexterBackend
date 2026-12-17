// Franchise dossier: the WLA Franchise Application Form as kept on the franchise (Sumit 8d8afe2
// src/pages/franchise/dossier/sections.tsx). Text fields are strings (DOSSIER_KEYS); the tables / checklist / images /
// file references are typed and bounded (DOSSIER_STRUCT_KEYS). Approval copies the form in (dossierFromForm).
import { z } from 'zod'
import { DOSSIER_KEYS, DOSSIER_STRUCT_KEYS, MASTER_DOSSIER_KEYS, type FranchiseDossier } from './model.js'

/** Wizard file reference ({ name, size, fileId } — fileId once uploaded to /files). */
export const fileRef = z.object({ name: z.string().trim().min(1).max(200), size: z.number().int().min(0).max(200 * 1024 * 1024), fileId: z.string().trim().max(60).optional() }).strict()
const cell = z.string().trim().max(100)
/** 47 / 48 table row (A–E / A–B). */
export const atmRow = z.object({ atmId: cell, bank: cell, siteType: z.string().trim().max(60) /* 'atmLocationTypes' master ('' = not set); checked in the service */, distance: cell, direction: cell, avgTxn: cell }).partial().strict()
/** Checklist for WLA Site (8 documents, Sumit's DOCUMENTS order): Yes / No + attachment. */
export const docRow = z.object({ status: z.enum(['', 'Yes', 'No']).optional(), file: fileRef.nullable().optional() }).strict()

export const DOSSIER_LIMITS = { nearestAtms: 5, hitachiAtms: 2, documents: 8, images: 10 } as const
/** Client 08.12.2026: the PPT images went from 15 slots to 10. Old 15-slot index of each new slot (terrace right /
 *  left / opposite / back and satellite view were dropped). Same map as the frontend (src/data/applications.ts). */
export const OLD_IMAGE_INDEX = [0, 1, 2, 3, 4, 5, 6, 7, 12, 13] as const
/** An images array in the 10-slot order; an old 15-slot array is remapped and the dropped views are left out. */
export const imagesOf = <T>(a: readonly (T | null | undefined)[]): (T | null)[] =>
  (a.length > DOSSIER_LIMITS.images ? OLD_IMAGE_INDEX.map((i) => a[i]) : a.slice()).map((x) => x ?? null)

/** Structured dossier fields; `null` clears one. */
export const dossierStructFields = {
  applicantPhoto: fileRef.nullable().optional(),
  signature: fileRef.nullable().optional(),
  nearestAtms: z.array(atmRow).max(DOSSIER_LIMITS.nearestAtms).nullable().optional(),
  hitachiAtms: z.array(atmRow).max(DOSSIER_LIMITS.hitachiAtms).nullable().optional(),
  documents: z.array(docRow).max(DOSSIER_LIMITS.documents).nullable().optional(),
  images: z.preprocess((v) => (Array.isArray(v) && v.length === 15 ? imagesOf(v) : v), // an old 15-slot array is remapped
    z.array(fileRef.nullable()).max(DOSSIER_LIMITS.images)).nullable().optional(),
} satisfies Record<(typeof DOSSIER_STRUCT_KEYS)[number], z.ZodTypeAny>

/** PATCH body: text fields ('' clears) + structured fields (null clears). Unknown keys are rejected. */
export const dossierBody = z
  .object({
    ...(Object.fromEntries(DOSSIER_KEYS.map((k) => [k, z.string().trim().max(500).optional()])) as Record<(typeof DOSSIER_KEYS)[number], z.ZodOptional<z.ZodString>>),
    ...dossierStructFields,
  })
  .strict()

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '')
const isEmptyRow = (r: Record<string, unknown>) => Object.values(r).every((v) => !str(v))

/** Form key → dossier key where they differ (the site's own state / city; the franchise keeps its own). */
const FROM_FORM: Partial<Record<(typeof DOSSIER_KEYS)[number], string>> = {
  siteState: 'state', siteCity: 'city',
  // the wizard's "Site Sourced By" (form.sourcedBy) is the dossier's "Site Sourced By"; "SSE / SSM Details" has no wizard field
  siteSourcedBy: 'sourcedBy', sourcedBy: 'sseSsmDetails',
}

/**
 * Dossier of a new franchise from its approved application form: every dossier key that has a value (unit form), or
 * the master-form keys (Master / Super Master). Values that do not fit the dossier schema are dropped, never stored.
 * dexterErpUserId is never copied (system provisioned).
 */
export function dossierFromForm(form: Record<string, unknown>, master: boolean): FranchiseDossier {
  const out: Record<string, unknown> = {}
  const keys = master ? MASTER_DOSSIER_KEYS : DOSSIER_KEYS
  for (const k of keys) {
    if (k === 'dexterErpUserId') continue
    const v = str(form[FROM_FORM[k] ?? k]).slice(0, 500)
    if (v) out[k] = v
  }
  if (master) return out as FranchiseDossier
  for (const k of DOSSIER_STRUCT_KEYS) {
    const raw = form[k]
    if (raw === undefined || raw === null) continue
    const parsed = dossierStructFields[k].safeParse(raw)
    if (!parsed.success || parsed.data == null) continue
    const v = parsed.data
    // keep only what carries information: a file, a filled row, a marked / attached document, an uploaded image
    if (Array.isArray(v)) {
      const useful = k === 'images' ? v.some(Boolean) : k === 'documents' ? (v as z.infer<typeof docRow>[]).some((d) => d.status || d.file) : (v as Record<string, unknown>[]).some((r) => !isEmptyRow(r))
      if (useful) out[k] = v
    } else out[k] = v
  }
  return out as FranchiseDossier
}

