// Payout Management shared helpers: money (integer paise), guards (Payout spec §18 roles), site / hierarchy lookups,
// month helpers and the maker-checker / lock helpers used by every payout sub-module.
//
// ROUNDING RULES (deterministic, documented in docs/api/finance.md):
//  • every amount is an integer number of paise; rates per transaction are integer paise per txn.
//  • a percentage is applied as basis points (pct × 100, itself rounded to an integer) with BigInt arithmetic and
//    rounded HALF-UP (away from zero) to the paisa — `pctOf`.
//  • totals are always the sum of already-rounded line amounts (never re-rounded).
import { assertAccess, globalRight } from '../access/enforce.js'
import type { AccessAction } from '../access/catalog.js'
import type { NextFunction, Request, Response } from 'express'
import { z } from 'zod'
import type { Action, Role } from '../../config/constants.js'
import { sess } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, forbidden, notFound, unauthorized } from '../../lib/errors.js'
import { Franchise, type FranchiseDoc } from '../franchises/model.js'
import { Site, type SiteDoc } from '../sites/model.js'

// ── money ────────────────────────────────────────────────────────────────
export type Paise = number
export const zPaise = z.number().int('Money must be integer paise').min(0).max(1e13)
export const zSignedPaise = z.number().int('Money must be integer paise').min(-1e13).max(1e13)
/** Percentage with at most 2 decimals (stored as given, applied as basis points). */
export const zPct = (max = 100) => z.number().min(0).max(max).refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-9, 'At most 2 decimals')
export const sumP = (xs: Paise[]) => xs.reduce((a, b) => a + b, 0)
/** pct% of p, half-up (away from zero) to the paisa; exact integer arithmetic. */
export function pctOf(p: Paise, pct: number): Paise {
  const bps = BigInt(Math.round(pct * 100))
  const n = BigInt(p) * bps
  const d = 10000n
  const neg = n < 0n
  const a = neg ? -n : n
  const q = (a + d / 2n) / d
  return Number(neg ? -q : q)
}
export const rupees = (p: Paise) => (p / 100).toFixed(2)

// ── dates / months ───────────────────────────────────────────────────────
export const zMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Month must be YYYY-MM')
export const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD')
export const today = () => new Date().toISOString().slice(0, 10)
export function monthBounds(m: string) {
  const [y, mo] = m.split('-').map(Number) as [number, number]
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate()
  return { start: `${m}-01`, end: `${m}-${String(last).padStart(2, '0')}` }
}
export function addDays(d: string, n: number) {
  const t = new Date(`${d}T00:00:00Z`)
  t.setUTCDate(t.getUTCDate() + n)
  return t.toISOString().slice(0, 10)
}
/** Indian financial year of a YYYY-MM month (April start): 2026-09 → 2026-27. */
export function fyOf(month: string) {
  const [y, m] = month.split('-').map(Number) as [number, number]
  const s = m >= 4 ? y : y - 1
  return `${s}-${String((s + 1) % 100).padStart(2, '0')}`
}
export const overlapsPeriod = (aFrom: string, aTo: string | null | undefined, bFrom: string, bTo: string | null | undefined) => aFrom <= (bTo ?? '9999-12-31') && bFrom <= (aTo ?? '9999-12-31')

// ── guards (Payout spec §18) ─────────────────────────────────────────────
export const PAYOUT_VIEW: Role[] = ['Super Admin', 'Admin', 'Sub-Admin', 'Finance Team', 'MIS Team']
export const PAYOUT_MAKER: Role[] = ['Super Admin', 'Admin', 'Sub-Admin', 'Finance Team']
export const PAYOUT_CHECKER: Role[] = ['Super Admin', 'Admin', 'Finance Team']
const need = (req: Request) => {
  if (!req.auth) throw unauthorized()
  return req.auth
}
/**
 * Catalogue key (phase 4; legacy rule = the role list) AND the global action right (frontend `can`), both through the
 * ACCESS_ENGINE flag.
 */
export function payoutGuard(key: string, keyAction: AccessAction, roles: Role[], action: Action, what = 'Payout Management') {
  const deny = { message: `${what} is limited to ${roles.join(' / ')}.`, code: 'ROLE_REQUIRED', details: { roles } }
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = need(req)
    await assertAccess(a, key, keyAction, deny)
    if (!(await globalRight(a, action))) throw forbidden(`Your role (${a.role}) cannot ${action.toLowerCase()}.`, 'FORBIDDEN', { action })
    next()
  }
}
export const canView = payoutGuard('finance.payouts', 'View', PAYOUT_VIEW, 'View')
export const canCreate = payoutGuard('finance.payouts', 'Create', PAYOUT_MAKER, 'Create')
export const canEdit = payoutGuard('finance.payouts', 'Edit', PAYOUT_MAKER, 'Edit')
/** Checker decisions (approve AND reject) need the Approve right — Finance Team has no global Reject right. */
export const canApprove = payoutGuard('finance.payouts', 'Approve', PAYOUT_CHECKER, 'Approve')
/** §21 rules sign-off: Super Admin / Admin / Finance Team with Approve. */
export const canSignOffRules = payoutGuard('finance.payout-rules', 'Approve', PAYOUT_CHECKER, 'Approve', 'Finance rule sign-off')

// ── maker-checker ────────────────────────────────────────────────────────
export function assertChecker(makerUserId: string | undefined, what: string) {
  if (makerUserId && makerUserId === currentActor().userId) throw forbidden(`Maker-checker: you cannot approve ${what} that you created or submitted.`, 'MAKER_CHECKER')
}
export const actorRef = () => {
  const a = currentActor()
  return { userId: a.userId, name: a.name }
}
export type Trail = { at: Date; by: string; byName: string; action: string; note?: string }
export const trail = (action: string, note?: string): Trail => {
  const a = currentActor()
  return { at: new Date(), by: a.userId, byName: a.name, action, note }
}

// ── site / hierarchy lookups ─────────────────────────────────────────────
export type SiteLite = Pick<SiteDoc, 'siteId' | 'atmId' | 'frId' | 'siteType' | 'machineType' | 'state' | 'district' | 'plan' | 'payout' | 'account' | 'operational' | 'location'>
const SITE_FIELDS = { _id: 0, siteId: 1, atmId: 1, frId: 1, siteType: 1, machineType: 1, state: 1, district: 1, plan: 1, payout: 1, account: 1, operational: 1, location: 1 }
export async function siteByAtm(atmId: string): Promise<SiteLite | null> {
  return Site.findOne({ atmId: atmId.trim().toUpperCase() }, SITE_FIELDS, sess()).lean<SiteLite>()
}
export async function sitesByAtm(atmIds: string[]): Promise<Map<string, SiteLite>> {
  const ids = [...new Set(atmIds.map((a) => a.trim().toUpperCase()))]
  const list = await Site.find({ atmId: { $in: ids } }, SITE_FIELDS, sess()).lean<SiteLite[]>()
  return new Map(list.map((s) => [s.atmId, s]))
}
/** Every site reference is validated against the sites collection. */
export async function requireSite(atmId: string): Promise<SiteLite> {
  const s = await siteByAtm(atmId)
  if (!s) throw badRequest(`ATM ID ${atmId} is not in the Site Master`, { atmId }, 'UNMAPPED_SITE')
  return s
}
export async function requireSiteRef(ref: { atmId?: string; siteId?: string }): Promise<SiteLite> {
  if (!ref.atmId && !ref.siteId) throw badRequest('A site reference (atmId or siteId) is required', undefined, 'SITE_REQUIRED')
  const s = ref.atmId ? await siteByAtm(ref.atmId) : await Site.findOne({ siteId: ref.siteId }, SITE_FIELDS, sess()).lean<SiteLite>()
  if (!s) throw badRequest(`Site ${ref.atmId ?? ref.siteId} is not in the Site Master`, ref, 'UNMAPPED_SITE')
  if (ref.atmId && ref.siteId && s.siteId !== ref.siteId) throw badRequest(`ATM ${s.atmId} belongs to site ${s.siteId}, not ${ref.siteId}`, ref, 'SITE_MISMATCH')
  return s
}
export const isBmSiteType = (s: Pick<SiteDoc, 'siteType'>) => s.siteType === 'BM'

export type Parents = { frName: string; mfId?: string; mfName: string; smfId?: string; smfName: string; tlId?: string }
type FrLite = Pick<FranchiseDoc, 'frId' | 'name' | 'tier' | 'parent'>
/** Franchise name + MF / Super MF above it (frontend parentsOf). Returns a resolver with a per-call cache. */
export function parentsResolver() {
  const cache = new Map<string, FrLite | null>()
  const fr = async (id: string) => {
    if (!cache.has(id)) cache.set(id, await Franchise.findOne({ frId: id }, { _id: 0, frId: 1, name: 1, tier: 1, parent: 1 }, sess()).lean<FrLite>())
    return cache.get(id) ?? null
  }
  return async (frId: string): Promise<Parents> => {
    const f = await fr(frId)
    const out: Parents = { frName: f?.name ?? frId, mfName: '—', smfName: '—' }
    if (!f) return out
    if (f.parent.kind === 'MF') {
      out.mfId = f.parent.id
      out.mfName = f.parent.name
      const m = await fr(f.parent.id)
      if (m?.parent.kind === 'SMF') {
        out.smfId = m.parent.id
        out.smfName = m.parent.name
      }
    } else if (f.parent.kind === 'SMF') {
      out.smfId = f.parent.id
      out.smfName = f.parent.name
    } else if (f.parent.kind === 'Company') out.mfName = 'Dexter India (Direct Company)'
    else if (f.parent.kind === 'Team Leader') out.tlId = f.parent.id
    return out
  }
}
export const parentsOf = (frId: string) => parentsResolver()(frId)
export async function requireFranchise(frId: string, tiers?: FranchiseDoc['tier'][]) {
  const f = await Franchise.findOne({ frId }, { _id: 0, frId: 1, name: 1, tier: 1, status: 1, parent: 1 }, sess()).lean()
  if (!f) throw badRequest(`Franchise ${frId} not found`, { frId }, 'UNKNOWN_FRANCHISE')
  if (tiers && !tiers.includes(f.tier)) throw badRequest(`${frId} is a ${f.tier}, expected ${tiers.join(' / ')}`, { frId }, 'WRONG_TIER')
  return f
}
export const notFoundIf = <T>(v: T | null | undefined, what: string): T => {
  if (!v) throw notFound(what)
  return v
}
/** Hide Mongo internals from API output. */
export const strip = <T extends Record<string, unknown>>(d: T) => {
  const { _id, ...rest } = d as any
  void _id
  return rest as Omit<T, '_id'>
}
