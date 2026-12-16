// Shared helpers for the Business modules (legal, projects, onboarding, hrms, tasks, broadcast, mail, reports, privacy).
import { moduleRight } from '../access/enforce.js'
import type { NextFunction, Request, Response } from 'express'
import mongoose from 'mongoose'
import type { Action, AppModule } from '../../config/constants.js'
import { pushTargets } from '../devices/push.js'
import { nextId, nextSeq } from '../../db/counter.js'
import { afterCommit, sess } from '../../db/transaction.js'
import { badRequest, forbidden, unauthorized } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { pushProvider } from '../../providers/push.js'
import { Site, type SiteDoc } from '../sites/model.js'
import { Notification } from '../workflow/model.js'

/** Resolve a Site Master site by Site ID, ATM ID or Site/LOI Number (every business record references the site master). */
export async function resolveSite(ref: string): Promise<SiteDoc> {
  const key = String(ref ?? '').trim()
  if (!key) throw badRequest('Site ID / ATM ID is required', undefined, 'SITE_REQUIRED')
  let s = await Site.findOne({ $or: [{ siteId: key }, { atmId: key.toUpperCase() }] }, null, sess()).lean<SiteDoc>()
  if (!s) {
    // Site/LOI Number (§2, §5.2): the LOI given at onboarding also identifies the site
    const p = await mongoose.connection.collection('projects').findOne({ loiNumber: new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }, { projection: { siteId: 1 }, ...sess() })
    if (p?.siteId) s = await Site.findOne({ siteId: p.siteId }, null, sess()).lean<SiteDoc>()
  }
  if (!s) throw badRequest(`Site ${key} is not in the Site Master`, { ref: key }, 'SITE_NOT_FOUND')
  return s
}

/** Validate an optional (siteId, atmId) pair: both must point at the same Site Master record. */
export async function resolveSitePair(siteId?: string, atmId?: string): Promise<SiteDoc> {
  const s = await resolveSite(siteId || atmId || '')
  if (siteId && atmId && s.atmId !== atmId.trim().toUpperCase()) throw badRequest(`ATM ID ${atmId} does not belong to site ${s.siteId}`, undefined, 'SITE_ATM_MISMATCH')
  return s
}

/** Passes when the role has ANY of the listed (module, action) rights. */
export function requireAnyRight(...pairs: [AppModule, Action][]) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const a = req.auth
    if (!a) throw unauthorized()
    for (const [m, act] of pairs) if (await moduleRight(a, m, act)) return next()
    throw forbidden(`Your role (${a.role}) cannot perform this action.`, 'FORBIDDEN', { anyOf: pairs })
  }
}

/** Self-service guard: Franchisee users only (results must be filtered to their own franchise). */
export function franchiseeOnly(req: Request, _res: Response, next: NextFunction) {
  if (!req.auth) throw unauthorized()
  if (!(req.auth.ownFranchiseOnly ?? req.auth.role === 'Franchisee') || !req.auth.franchiseId) throw forbidden('Self-service endpoints are for franchise users', 'FRANCHISEE_ONLY')
  next()
}

/** Business id from a private counter, e.g. bizId('LEGDOC', 'LEG', 5) → LEG-00001. */
export async function bizId(counter: string, prefix: string, pad = 4, startAt = 0) {
  const n = await nextSeq(counter, startAt)
  return `${prefix}-${String(n).padStart(pad, '0')}`
}

export const isoDay = (d: Date | number = new Date()) => new Date(d).toISOString().slice(0, 10)

// ── CSV export ──
const cell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v)
  // neutralise spreadsheet formula injection
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}
export const toCsv = (headers: string[], rows: unknown[][]) => [headers, ...rows].map((r) => r.map(cell).join(',')).join('\r\n')
export function sendCsv(res: Response, name: string, headers: string[], rows: unknown[][]) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\w.-]/g, '_')}.csv"`)
  res.send('﻿' + toCsv(headers, rows)) // BOM so Excel opens UTF-8 correctly
}

/** Paise helpers (money is always integer paise). */
export const rupeesToPaise = (r: number) => Math.round(r * 100)
export const paiseToRupees = (p: number) => p / 100

/**
 * In-app notification + mobile push to explicit recipients (email addresses / userIds). Push goes through the
 * push provider after commit; failures never break the caller.
 */
export async function notifyRecipients(input: { module: string; refId: string; text: string; recipients: { email?: string; userId?: string }[]; push?: boolean; pushTopics?: string[] }) {
  for (const r of input.recipients) {
    if (!r.email && !r.userId) continue
    await Notification.create([{ notificationId: await nextId('NTF', 6), at: new Date(), to: r.email ?? '', userId: r.userId, channel: input.push ? 'Mobile push' : 'In-app', module: input.module, refId: input.refId, text: input.text, read: false }], sess())
  }
  // registered device tokens first; recipients without a token fall back to their `user:<id>` topic
  const targets = input.push ? await pushTargets(input.recipients.map((r) => r.userId ?? '')) : { tokens: [], topics: [] }
  const topics = [...(input.pushTopics ?? []), ...targets.tokens, ...targets.topics]
  if (topics.length)
    await afterCommit(async () => {
      try {
        await pushProvider().send({ to: topics, title: input.module, body: input.text, data: { module: input.module, refId: input.refId } })
      } catch (err) {
        logger.error({ err }, 'push delivery failed')
      }
    })
}
