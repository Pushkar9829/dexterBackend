import { createHash } from 'node:crypto'
import { limitedTo, requireAccess } from '../access/enforce.js'
import { Router } from 'express'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { escapeRegex, paginationQuery } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { Franchise } from '../franchises/model.js'
import { OnboardingApplication } from '../onboarding/model.js'
import { Site } from '../sites/model.js'
import { AuditLog } from './model.js'

/**
 * ATM audit trail (Audit Trail box): every ATM with its count of recorded events, and per ATM the full trail —
 * who did what, when, from which IP / device — across the site record, its franchise and the application that
 * created it. Mounted under /audit, so Super Admin / Admin only (same as the audit log viewer).
 */
export const atmTrailRouter = Router()

const listQuery = paginationQuery.extend({ q: z.string().max(80).optional() })

/** "Chrome on Windows" style parts from a user-agent string (best effort; blank when unknown). */
export function deviceOf(ua?: string) {
  if (!ua) return { os: '', browser: '', device: '' }
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad|iOS/i.test(ua) ? 'iOS' : /Windows/i.test(ua) ? 'Windows' : /Mac OS X|Macintosh/i.test(ua) ? 'macOS' : /Linux/i.test(ua) ? 'Linux' : 'Other'
  const browser = /; wv\)/.test(ua) ? 'Chrome Mobile WebView' : /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? (/Mobile/.test(ua) ? 'Chrome Mobile' : 'Chrome') : /Safari\//.test(ua) ? 'Safari' : /okhttp|Dalvik/i.test(ua) ? 'Mobile app' : /node|curl|axios|undici/i.test(ua) ? 'System' : 'Other'
  const device = /iPad|Tablet/i.test(ua) ? 'Tablet' : /Mobile|Android|iPhone/i.test(ua) ? 'Smartphone' : 'Other'
  return { os, browser, device }
}

atmTrailRouter.get('/', requireAccess('projects.atm-audit-trail', 'View', limitedTo(['Super Admin', 'Admin'])), validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query as z.infer<typeof listQuery>
  const rx = q.q ? new RegExp(escapeRegex(q.q.trim()), 'i') : null
  const frMatch = rx ? await Franchise.distinct('frId', { name: rx }) : []
  const filter = rx ? { $or: [{ atmId: rx }, { siteId: rx }, { frId: rx }, { location: rx }, { city: rx }, ...(frMatch.length ? [{ frId: { $in: frMatch } }] : [])] } : {}
  const [sites, total] = await Promise.all([
    Site.find(filter, { siteId: 1, atmId: 1, frId: 1, location: 1, city: 1, state: 1, operational: 1, _id: 0 }).sort({ siteId: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    Site.countDocuments(filter),
  ])
  const ids = sites.map((s) => s.siteId)
  const [names, counts] = await Promise.all([
    Franchise.find({ frId: { $in: [...new Set(sites.map((s) => s.frId))] } }, { frId: 1, name: 1, _id: 0 }).lean(),
    AuditLog.aggregate<{ _id: string; n: number; last: Date }>([{ $match: { entity: 'Site', ref: { $in: ids } } }, { $group: { _id: '$ref', n: { $sum: 1 }, last: { $max: '$at' } } }]),
  ])
  const nameOf = new Map(names.map((f) => [f.frId, f.name]))
  const countOf = new Map(counts.map((c) => [c._id, c]))
  res.json({
    items: sites.map((s) => ({ ...s, franchiseName: nameOf.get(s.frId) ?? '', events: countOf.get(s.siteId)?.n ?? 0, lastEventAt: countOf.get(s.siteId)?.last })),
    page: q.page, limit: q.limit, total, pages: Math.max(1, Math.ceil(total / q.limit)),
  })
})

atmTrailRouter.get('/:siteId', requireAccess('projects.atm-audit-trail', 'View', limitedTo(['Super Admin', 'Admin'])), async (req, res) => {
  const siteId = String(req.params.siteId)
  const site = await Site.findOne({ siteId }, { siteId: 1, atmId: 1, frId: 1, location: 1, city: 1, state: 1, operational: 1, createdAt: 1 }).lean()
  if (!site) throw notFound('Site')
  const [fr, apps] = await Promise.all([
    Franchise.findOne({ frId: site.frId }, { frId: 1, name: 1, _id: 0 }).lean(),
    OnboardingApplication.find({ 'network.siteIds': siteId }, { appId: 1, _id: 0 }).lean(),
  ])
  const refs = [
    { entity: 'Site', ref: siteId },
    { entity: 'Franchise', ref: site.frId },
    ...apps.map((a) => ({ entity: 'OnboardingApplication', ref: (a as { appId: string }).appId })),
  ]
  const logs = await AuditLog.find({ $or: refs }, { at: 1, actor: 1, ip: 1, userAgent: 1, entity: 1, ref: 1, action: 1, detail: 1, outcome: 1 }).sort({ at: 1 }).limit(1000).lean()
  const events = logs.map((l) => ({
    at: l.at, name: l.actor?.name || 'System', role: l.actor?.role ?? '', ip: l.ip ?? '', ...deviceOf(l.userAgent),
    record: l.entity === 'Site' ? `Site ${l.ref}` : l.entity === 'Franchise' ? `Franchise ${l.ref}` : `Application ${l.ref}`,
    activity: l.action, detail: l.detail ?? '', outcome: l.outcome ?? 'success',
  }))
  // Hash of the trail's content, so a printed copy can be matched to the record it came from.
  const hash = createHash('sha256').update(JSON.stringify({ siteId, atmId: site.atmId, events })).digest('hex')
  res.json({
    document: {
      name: `${site.atmId} · ${site.siteId} · ATM audit trail`,
      id: hash.slice(0, 7).toUpperCase(),
      hash,
      status: site.operational ? 'Completed' : 'In progress',
      generatedAt: new Date(),
    },
    site: { ...site, franchiseName: fr?.name ?? '' },
    events,
  })
})
