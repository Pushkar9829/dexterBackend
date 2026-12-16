// Shared Operations-A helpers: funding model, Site Master snapshot, bilingual acknowledgement, franchise scope.
// Used by CBR, Cash Loading, ALF, EOD and Forecasting.
import type { Request } from 'express'
import { z } from 'zod'
import { sess } from '../../db/transaction.js'
import type { Actor } from '../../lib/context.js'
import { badRequest, forbidden, notFound } from '../../lib/errors.js'
import { Franchise } from '../franchises/model.js'
import { bindFiles } from '../files/access.js'
import { StoredFile } from '../files/model.js'
import { Site, type SiteDoc } from '../sites/model.js'

// ── funding model (Operations §3.2 / §19.1) ──
export type FundingModel = 'Full Funding' | 'Self Funding' | 'Business Model' | 'CRA'
export const fundingOf = (siteType?: string): FundingModel => (siteType === 'FFM' ? 'Full Funding' : siteType === 'SF' ? 'Self Funding' : siteType === 'BM' ? 'Business Model' : 'CRA')
export type CashKind = 'CBR' | 'Cash Loading'
export const KIND_META: Record<CashKind, { funding: FundingModel; siteType: 'FFM' | 'SF'; prefix: string; master: string; otherRegister: string; formNames: string[]; amountLabel: string }> = {
  CBR: { funding: 'Full Funding', siteType: 'FFM', prefix: 'CBR', master: 'CBR Master', otherRegister: 'Cash Loading Register', formNames: ['CBR', 'Cash Replacement'], amountLabel: 'Injection Amount' },
  'Cash Loading': { funding: 'Self Funding', siteType: 'SF', prefix: 'CL', master: 'Cash Loading Master', otherRegister: 'CBR (Cash Replacement Management)', formNames: ['Cash Loading'], amountLabel: 'Loading Amount' },
}

// ── bilingual acknowledgement (Operations §2.2) — versioned text stored with each submission ──
export const ACK_VERSION = 'ACK-v1.0'
export const ACK_TEXT = {
  English: 'I confirm that I have entered and verified this data myself and that it is true and correct to the best of my knowledge.',
  Hindi: 'मैं पुष्टि करता/करती हूँ कि यह डेटा मैंने स्वयं भरा और सत्यापित किया है तथा यह मेरी जानकारी के अनुसार सही और सत्य है।',
} as const
export type AckLang = keyof typeof ACK_TEXT
export type Ack = { text: string; version: string; lang: AckLang; at: Date; by: string; byName: string }
export const zAck = z.object({ lang: z.enum(['English', 'Hindi']), accepted: z.literal(true, { errorMap: () => ({ message: 'Accept the acknowledgement to submit' }) }) })
export const makeAck = (lang: AckLang, actor: Pick<Actor, 'userId' | 'name'>, bilingual = true): Ack => ({
  text: bilingual ? `${ACK_TEXT.English}\n${ACK_TEXT.Hindi}` : ACK_TEXT[lang],
  version: ACK_VERSION,
  lang,
  at: new Date(),
  by: actor.userId,
  byName: actor.name,
})
export const AckSchemaDef = { text: String, version: String, lang: { type: String, enum: ['English', 'Hindi'] }, at: Date, by: String, byName: String }

// ── money / dates ──
/** Money is always integer paise. */
export const zPaise = z.number().int('Amounts are integer paise').nonnegative()
export const zPosPaise = z.number().int('Amounts are integer paise').positive()
export const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
export const zMonth = z.string().regex(/^\d{4}-\d{2}$/, 'Expected YYYY-MM')
/** Today's business date in IST (yyyy-mm-dd). */
export const todayIst = (now = new Date()) => new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10)
export const isoAdd = (iso: string, days: number) => {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)

// ── Site Master snapshot (§2.1: identification fields are fetched, never retyped) ──
export type SiteSnapshot = { siteId: string; atmId: string; frId: string; franchiseName: string; atmLocation: string; bank: string; wlaAccount: string; settlementExercise: string; siteType: string; machineType: string; fundingModel: FundingModel; state: string; district: string }
export const SnapshotSchemaDef = {
  siteId: { type: String, required: true, index: true },
  atmId: { type: String, required: true, index: true },
  frId: { type: String, required: true, index: true },
  franchiseName: String,
  atmLocation: String,
  bank: String,
  wlaAccount: String,
  settlementExercise: String,
  siteType: String,
  machineType: String,
  fundingModel: String,
  state: String,
  district: String,
}
const mask = (acc: string) => (acc.length > 4 ? `XXXX${acc.slice(-4)}` : acc)

export async function franchiseNameOf(frId: string) {
  return (await Franchise.findOne({ frId }, { name: 1 }, sess()).lean())?.name ?? frId
}

export async function snapshotOf(site: Pick<SiteDoc, 'siteId' | 'atmId' | 'frId' | 'location' | 'account' | 'siteType' | 'machineType' | 'state' | 'district'>): Promise<SiteSnapshot> {
  return {
    siteId: site.siteId,
    atmId: site.atmId,
    frId: site.frId,
    franchiseName: await franchiseNameOf(site.frId),
    atmLocation: site.location ?? '',
    bank: site.account?.bank ?? 'Not mapped',
    wlaAccount: site.account ? `${site.account.type} · ${mask(site.account.accountNo ?? '')}` : 'Not mapped',
    settlementExercise: site.account ? `${site.account.type} settlement · ${site.account.settlement}` : 'Settlement not mapped',
    siteType: site.siteType,
    machineType: site.machineType,
    fundingModel: fundingOf(site.siteType),
    state: site.state ?? '',
    district: site.district ?? '',
  }
}

/** Find a site by ATM ID (preferred) or Site ID in the Site Master. */
export async function findSite(ref: string) {
  const q = ref.trim()
  if (!q) throw badRequest('Enter an ATM ID.', undefined, 'SITE_REQUIRED')
  const site = (await Site.findOne({ atmId: q.toUpperCase() }, null, sess()).lean()) ?? (await Site.findOne({ siteId: q }, null, sess()).lean())
  if (!site) throw badRequest(`ATM / Site "${q}" was not found in the Site Master.`, undefined, 'SITE_NOT_FOUND')
  return site
}

/** UAT 1–3: the site's funding model (Site Master) decides which register may be used. */
export async function checkSiteFor(kind: CashKind, ref: string, label: string = kind) {
  const site = await findSite(ref)
  const snap = await snapshotOf(site)
  const m = KIND_META[kind]
  if (snap.fundingModel !== m.funding) {
    const msg =
      snap.fundingModel === 'Full Funding' || snap.fundingModel === 'Self Funding'
        ? `This is a ${snap.fundingModel} site — use ${m.otherRegister}. ${label} is only for ${m.funding} sites.`
        : `This is a ${snap.fundingModel} site (${snap.siteType}) — CBR is only for Full Funding and Cash Loading only for Self Funding sites.`
    throw badRequest(msg, { siteId: snap.siteId, atmId: snap.atmId, fundingModel: snap.fundingModel }, 'FUNDING_MISMATCH')
  }
  return { site, snap }
}

// ── franchise self-service scope ──
/** A Franchisee may only act on its own franchise's sites/records. */
export function assertOwnFranchise(req: Request, frId: string) {
  const a = req.auth!
  if ((a.ownFranchiseOnly ?? a.role === 'Franchisee') && a.franchiseId !== frId) throw forbidden('This site / record belongs to another franchise.', 'NOT_OWN_FRANCHISE')
}
/** Own-franchise data scope (phase 4: set per request by authenticate through the access flag; legacy = role Franchisee). */
export const isFranchisee = (req: Request) => !!(req.auth?.ownFranchiseOnly ?? req.auth?.role === 'Franchisee')
/** Query filter for a franchise user's own records (staff: no filter). */
export const ownFilter = (req: Request): Record<string, unknown> => (isFranchisee(req) ? { frId: req.auth!.franchiseId ?? '__none__' } : {})

// ── supporting documents (files module refs) ──
export type DocRef = { fileId: string; name: string; size: number; at: Date; by: string; byName: string }
export const DocSchemaDef = { fileId: String, name: String, size: Number, at: Date, by: String, byName: String }
/** Validate uploaded file ids (files module) and turn them into document refs. Franchise users only attach their own files. */
export async function docRefs(fileIds: string[], actor: Pick<Actor, 'userId' | 'name' | 'role' | 'franchiseId' | 'ownFranchiseOnly'>, entity?: string): Promise<DocRef[]> {
  const out: DocRef[] = []
  for (const fileId of [...new Set(fileIds)]) {
    const f = await StoredFile.findOne({ fileId }, null, sess()).lean()
    if (!f) throw badRequest(`File ${fileId} not found — upload it first (POST /files)`, undefined, 'FILE_NOT_FOUND')
    if ((actor.ownFranchiseOnly ?? actor.role === 'Franchisee') && f.uploadedBy !== actor.userId && f.frId !== actor.franchiseId) throw forbidden(`File ${fileId} is not yours`, 'FILE_NOT_OWN')
    out.push({ fileId, name: f.originalName, size: f.size, at: new Date(), by: actor.userId, byName: actor.name })
  }
  if (entity) await bindFiles(out.map((d) => d.fileId), entity)
  return out
}

/** Load a document by business id or 404. */
export async function mustFind<T>(p: Promise<T | null>, what: string): Promise<T> {
  const v = await p
  if (!v) throw notFound(what)
  return v
}
