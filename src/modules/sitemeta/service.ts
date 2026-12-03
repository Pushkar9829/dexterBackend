// Master Data UI state service: custom site fields + column prefs (org-wide), custom field values per site,
// Task-department reminders, and per-user form drafts. Changes to shared data are audited.
import { randomUUID } from 'node:crypto'
import { nextId } from '../../db/counter.js'
import { escapeRegex } from '../../lib/pagination.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, notFound } from '../../lib/errors.js'
import { audit } from '../audit/service.js'
import { Site } from '../sites/model.js'
import { User } from '../users/model.js'
import { Notification } from '../workflow/model.js'
import { CONFIG_KEY, DEFAULT_STUCK_DAYS, MasterDraft, MasterReminder, SiteCustomValue, SiteMetaConfig, type DEPARTMENTS, type SiteMetaConfigDoc } from './model.js'

const HIDE = { _id: 0 } as const

export async function getConfig(): Promise<SiteMetaConfigDoc> {
  const doc = await SiteMetaConfig.findOneAndUpdate({ key: CONFIG_KEY }, { $setOnInsert: { key: CONFIG_KEY, custom: [], hidden: [], stuckDays: DEFAULT_STUCK_DAYS } }, { upsert: true, new: true, projection: HIDE }).lean<SiteMetaConfigDoc>()
  return doc!
}

/** All custom field values, keyed siteId → field key → value. */
export async function allValues(): Promise<Record<string, Record<string, string>>> {
  const rows = await SiteCustomValue.find({}, { _id: 0, siteId: 1, values: 1 }).lean()
  return Object.fromEntries(rows.map((r) => [r.siteId, r.values ?? {}]))
}

export type ColumnsInput = { custom?: { key: string; label: string }[]; hidden?: string[] }

/** Admin column manager: replace the custom field list and/or the hidden column list. */
export async function saveColumns(input: ColumnsInput) {
  const cfg = await getConfig()
  const actor = currentActor()
  const next: Pick<SiteMetaConfigDoc, 'custom' | 'hidden'> = { custom: cfg.custom, hidden: cfg.hidden }
  if (input.custom) {
    const seenKey = new Set<string>()
    const seenLabel = new Set<string>()
    for (const c of input.custom) {
      const l = c.label.toLowerCase()
      if (seenKey.has(c.key)) throw badRequest(`Duplicate field key ${c.key}`, undefined, 'DUPLICATE_FIELD')
      if (seenLabel.has(l)) throw badRequest(`A column named "${c.label}" already exists.`, undefined, 'DUPLICATE_FIELD')
      seenKey.add(c.key)
      seenLabel.add(l)
    }
    const prev = new Map(cfg.custom.map((c) => [c.key, c]))
    next.custom = input.custom.map((c) => prev.get(c.key) ? { ...prev.get(c.key)!, label: c.label } : { key: c.key, label: c.label, createdOn: new Date(), createdBy: actor.name })
  }
  if (input.hidden) next.hidden = [...new Set(input.hidden)]
  const doc = await SiteMetaConfig.findOneAndUpdate({ key: CONFIG_KEY }, { $set: { ...next, updatedBy: actor.name } }, { new: true, projection: HIDE }).lean<SiteMetaConfigDoc>()
  const added = next.custom.filter((c) => !cfg.custom.some((x) => x.key === c.key)).map((c) => c.label)
  const removed = cfg.custom.filter((c) => !next.custom.some((x) => x.key === c.key)).map((c) => c.label)
  await audit({
    entity: 'SiteMetaConfig', ref: CONFIG_KEY, action: 'Site Master columns updated',
    detail: [added.length ? `added: ${added.join(', ')}` : '', removed.length ? `removed: ${removed.join(', ')}` : '', input.hidden ? `hidden: ${next.hidden.length}` : ''].filter(Boolean).join('; ') || undefined,
    before: { custom: cfg.custom.map((c) => c.label), hidden: cfg.hidden }, after: { custom: next.custom.map((c) => c.label), hidden: next.hidden },
  })
  return doc!
}

export async function saveStuckDays(days: number) {
  const cfg = await getConfig()
  const doc = await SiteMetaConfig.findOneAndUpdate({ key: CONFIG_KEY }, { $set: { stuckDays: days, updatedBy: currentActor().name } }, { new: true, projection: HIDE }).lean<SiteMetaConfigDoc>()
  if (cfg.stuckDays !== days) await audit({ entity: 'SiteMetaConfig', ref: CONFIG_KEY, action: 'Stuck-stage threshold changed', detail: `${cfg.stuckDays} → ${days} days` })
  return doc!
}

/** Set the custom field values of one site. Only defined custom fields are accepted; empty strings clear a value. */
export async function saveValues(siteId: string, values: Record<string, string>) {
  if (!(await Site.exists({ siteId }))) throw notFound('Site')
  const cfg = await getConfig()
  const known = new Set(cfg.custom.map((c) => c.key))
  const unknown = Object.keys(values).filter((k) => !known.has(k))
  if (unknown.length) throw badRequest(`Unknown custom field(s): ${unknown.join(', ')}`, { unknown }, 'UNKNOWN_FIELD')
  const before = (await SiteCustomValue.findOne({ siteId }).lean())?.values ?? {}
  const next: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...before, ...values })) if (known.has(k) && v.trim()) next[k] = v.trim()
  await SiteCustomValue.updateOne({ siteId }, { $set: { values: next, updatedBy: currentActor().name } }, { upsert: true })
  const label = (k: string) => cfg.custom.find((c) => c.key === k)?.label ?? k
  await audit({ entity: 'Site', ref: siteId, action: 'Custom fields updated', before: Object.fromEntries(Object.entries(before).map(([k, v]) => [label(k), v])), after: Object.fromEntries(Object.entries(next).map(([k, v]) => [label(k), v])) })
  return { siteId, values: next }
}

// ── Reminders ─────────────────────────────────────────────────────────
export type ReminderInput = { to: string; siteId: string; dept: (typeof DEPARTMENTS)[number]; work: string; pendingDays: number }

export async function listReminders(q: { siteId?: string; limit: number }) {
  const rows = await MasterReminder.find(q.siteId ? { siteId: q.siteId } : {}, { ...HIDE, sentById: 0 }).sort({ at: -1 }).limit(q.limit).lean()
  return rows.map((r) => ({ ...r, notified: !!r.notificationId }))
}

/** The one active user whose name is exactly `name` (case-insensitive), or null when none / several match. */
async function uniqueActiveUser(name: string) {
  const users = await User.find({ name: new RegExp(`^${escapeRegex(name.trim())}$`, 'i'), status: 'Active' }, { _id: 0, userId: 1, email: 1, name: 1 }).limit(2).lean()
  return users.length === 1 ? users[0]! : null
}

/**
 * Record reminders. When "to" names exactly one active user, that user also gets an in-app notification
 * (GET /notifications); otherwise the reminder is recorded only (notified: false).
 */
export async function sendReminders(items: ReminderInput[]) {
  const actor = currentActor()
  const at = new Date()
  const byName = new Map<string, Awaited<ReturnType<typeof uniqueActiveUser>>>()
  for (const n of new Set(items.map((i) => i.to.trim().toLowerCase()))) byName.set(n, await uniqueActiveUser(n))
  const rows = []
  for (const i of items) {
    const user = byName.get(i.to.trim().toLowerCase()) ?? null
    const reminderId = `REM-${randomUUID().slice(0, 13).toUpperCase()}`
    let notificationId: string | undefined
    if (user) {
      notificationId = await nextId('NTF', 6)
      await Notification.create({ notificationId, at, to: user.email ?? '', userId: user.userId, channel: 'In-app', module: 'Master Data', refId: i.siteId, text: `Reminder from the Task Department (${actor.name}): ${i.work} for ${i.siteId} has been pending ${i.pendingDays} day(s).`, read: false })
    }
    rows.push({ ...i, reminderId, at, from: 'Task Department', sentBy: actor.name, sentById: actor.userId, toUserId: user?.userId, notificationId })
  }
  await MasterReminder.insertMany(rows)
  const notified = rows.filter((r) => r.notificationId).length
  await audit({
    entity: 'MasterReminder', ref: rows.length === 1 ? rows[0]!.siteId : `${rows.length} sites`, action: rows.length === 1 ? 'Reminder sent' : 'Reminders sent',
    detail: `${notified} of ${rows.length} notified in-app; ` + rows.slice(0, 20).map((r) => `${r.siteId} → ${r.to}: ${r.work}`).join('; '),
  })
  return rows.map(({ sentById: _s, ...r }) => ({ ...r, notified: !!r.notificationId }))
}

// ── Drafts (per user) ─────────────────────────────────────────────────
const SECRET_KEYS = /^(accountNo|confirmNo|accountNumber|password)$/i
export async function getDraft(key: string) {
  const d = await MasterDraft.findOne({ userId: currentActor().userId, key }, { _id: 0, key: 1, data: 1, updatedAt: 1 }).lean()
  return d ?? null
}
export async function listDrafts() {
  return MasterDraft.find({ userId: currentActor().userId }, { _id: 0, key: 1, data: 1, updatedAt: 1 }).sort({ updatedAt: -1 }).lean()
}
/** Account numbers are never kept in drafts (also stripped on the client). */
export async function saveDraft(key: string, data: Record<string, string>) {
  const clean = Object.fromEntries(Object.entries(data).filter(([k]) => !SECRET_KEYS.test(k)))
  const d = await MasterDraft.findOneAndUpdate({ userId: currentActor().userId, key }, { $set: { data: clean } }, { upsert: true, new: true, projection: { _id: 0, key: 1, data: 1, updatedAt: 1 } }).lean()
  return d!
}
export async function clearDraft(key: string) {
  const r = await MasterDraft.deleteOne({ userId: currentActor().userId, key })
  return { deleted: r.deletedCount > 0 }
}
