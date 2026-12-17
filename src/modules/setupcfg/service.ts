// Setup configuration service: seed-on-first-read, CRUD with validation + audit, and the readers used by the
// background jobs (reminder plan, SLA due hours, escalation contacts).
import type { Model } from 'mongoose'
import { bumpCounter, nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { escapeRegex } from '../../lib/pagination.js'
import { env } from '../../config/env.js'
import { audit } from '../audit/service.js'
import { assertMaster, assertMasterList } from '../../lib/masters.js'
import type { WfModule } from '../workflow/model.js'
import { DEFAULT_ESCALATION_CONTACTS, DEFAULT_ORG_UNITS, DEFAULT_SLA_RULES, defaultSchedules, type ScheduleKey } from './defaults.js'
import {
  EscalationContact, NotificationRecipients, NotificationSchedule, ORG_ROOT, OrgUnit, SetupSeedMark, SlaRule, type RecipientKey,
  type EscalationContactDoc, type NotificationScheduleDoc, type OrgUnitDoc, type SlaRuleDoc,
} from './model.js'

const HIDE = { _id: 0 } as const
/** API answers never carry Mongo `_id` (the business key identifies the row). */
const out = <T extends { _id?: unknown }>(d: T): Omit<T, '_id'> => {
  const { _id, ...rest } = d
  return rest
}

// ── Seed on first read ──────────────────────────────────────────────────
/**
 * Inserts the defaults once per database: a marker row (upserted atomically) guards it, so concurrent first reads
 * seed once and deleting every row later does not bring the samples back.
 */
async function seedOnce(name: string, model: Model<any>, rows: Record<string, unknown>[], after?: () => Promise<unknown>) {
  const r = await SetupSeedMark.updateOne({ _id: name }, { $setOnInsert: { at: new Date() } }, { upsert: true })
  if (!r.upsertedCount) return
  try {
    await model.insertMany(rows.map((x) => ({ ...x, updatedBy: 'System' })), { ordered: false })
  } catch (err: any) {
    if (err?.code !== 11000 && !err?.writeErrors) throw err // a row with that key already exists → keep it
  }
  await after?.()
}
export const ready = {
  sla: () => seedOnce('slaRules', SlaRule, DEFAULT_SLA_RULES),
  contacts: () => seedOnce('escalationContacts', EscalationContact, DEFAULT_ESCALATION_CONTACTS, () => bumpCounter('ESCC', DEFAULT_ESCALATION_CONTACTS.length)),
  units: () => seedOnce('orgUnits', OrgUnit, DEFAULT_ORG_UNITS),
  schedules: () => seedOnce('notificationSchedules', NotificationSchedule, defaultSchedules()),
}

const by = () => currentActor().name
const immutable = (field: string, given: unknown, current: string) => {
  if (given !== undefined && String(given).trim().toUpperCase() !== current.toUpperCase()) throw badRequest(`${field} cannot be changed after the record is created`, { field }, 'CODE_IMMUTABLE')
}

// ── SLA rules ───────────────────────────────────────────────────────────
export type SlaInput = Omit<SlaRuleDoc, 'updatedBy' | 'createdAt' | 'updatedAt' | 'module'> & { module?: WfModule | null }

async function assertOneActivePerModule(module: string | undefined | null, status: string, exceptCode?: string) {
  if (!module || status !== 'Active') return
  const other = await SlaRule.findOne({ module, status: 'Active', ...(exceptCode ? { ruleCode: { $ne: exceptCode } } : {}) }, { ruleCode: 1 }, sess()).lean()
  if (other) throw conflict(`${other.ruleCode} is already the active SLA rule for ${module}. Deactivate it or pick another module.`, 'SLA_MODULE_TAKEN', { ruleCode: other.ruleCode })
}
function checkWarning(target: number, warning?: number) {
  if (warning !== undefined && warning >= target) throw badRequest('The warning threshold must be shorter than the target resolution time', { field: 'warningHours' }, 'VALIDATION_ERROR')
}

export async function createSlaRule(input: SlaInput) {
  await ready.sla()
  return withTransaction(async () => {
    const ruleCode = input.ruleCode.trim().toUpperCase()
    if (await SlaRule.exists({ ruleCode }).session(sess().session ?? null)) throw conflict(`Rule code ${ruleCode} already exists`, 'DUPLICATE')
    checkWarning(input.targetHours, input.warningHours)
    input = { ...input, category: (await assertMaster('slaCategories', input.category, { field: 'category' }))! }
    await assertOneActivePerModule(input.module, input.status)
    const { module, ...rest } = input
    const [doc] = await SlaRule.create([{ ...rest, ruleCode, ...(module ? { module } : {}), updatedBy: by() }], sess())
    await audit({ category: 'workflow', entity: 'SlaRule', ref: ruleCode, action: 'SLA rule created', after: doc!.toObject() })
    return out(doc!.toObject())
  })
}

export async function updateSlaRule(code: string, patch: Partial<SlaInput>) {
  await ready.sla()
  return withTransaction(async () => {
    const doc = await SlaRule.findOne({ ruleCode: code.toUpperCase() }, null, sess())
    if (!doc) throw notFound('SLA rule')
    immutable('Rule code', patch.ruleCode, doc.ruleCode)
    const before = doc.toObject()
    const { ruleCode: _c, module, ...rest } = patch
    if (rest.category !== undefined) rest.category = (await assertMaster('slaCategories', rest.category, { allowStored: before.category, field: 'category' }))!
    Object.assign(doc, rest)
    if (module !== undefined) doc.module = module ?? undefined
    checkWarning(doc.targetHours, doc.warningHours ?? undefined)
    await assertOneActivePerModule(doc.module, doc.status, doc.ruleCode)
    doc.updatedBy = by()
    await doc.save(sess())
    await audit({ category: 'workflow', entity: 'SlaRule', ref: doc.ruleCode, action: patch.status && Object.keys(patch).length === 1 ? `SLA rule ${patch.status === 'Active' ? 'activated' : 'deactivated'}` : 'SLA rule updated', before, after: doc.toObject() })
    return out(doc.toObject())
  })
}

export async function deleteSlaRule(code: string) {
  await ready.sla()
  return withTransaction(async () => {
    const doc = await SlaRule.findOneAndDelete({ ruleCode: code.toUpperCase() }, sess()).lean()
    if (!doc) throw notFound('SLA rule')
    await audit({ category: 'workflow', entity: 'SlaRule', ref: doc.ruleCode, action: 'SLA rule deleted', before: doc })
    return { deleted: true, ruleCode: doc.ruleCode }
  })
}

/** Due time (hours) for a new workflow task of `module`: the active SLA rule linked to that module, if any. */
export async function slaHoursFor(module: string): Promise<number | undefined> {
  const r = await SlaRule.findOne({ module, status: 'Active' }, { targetHours: 1 }, sess()).lean()
  return r?.targetHours
}

/**
 * Target hours per severity from the active rules of one SLA category (e.g. Complaint Resolution). When several active
 * rules share a severity, the lowest rule code wins. Severities without an active rule are absent: callers keep their default.
 */
export async function slaHoursBySeverity(category: SlaRuleDoc['category']): Promise<Partial<Record<SlaRuleDoc['severity'], number>>> {
  const rows = await SlaRule.find({ category, status: 'Active' }, { severity: 1, targetHours: 1, ruleCode: 1 }, sess()).sort({ ruleCode: 1 }).lean()
  const out: Partial<Record<SlaRuleDoc['severity'], number>> = {}
  for (const r of rows) if (out[r.severity] === undefined && r.targetHours > 0) out[r.severity] = r.targetHours
  return out
}

// ── Escalation contacts ─────────────────────────────────────────────────
export type ContactInput = Omit<EscalationContactDoc, 'contactId' | 'updatedBy'>

async function assertNoDuplicateContact(i: Pick<ContactInput, 'level' | 'category' | 'contactName'>, exceptId?: string) {
  const dupe = await EscalationContact.findOne(
    { level: i.level, category: i.category, contactName: new RegExp(`^${escapeRegex(i.contactName.trim())}$`, 'i'), ...(exceptId ? { contactId: { $ne: exceptId } } : {}) },
    { contactId: 1 },
    sess(),
  ).lean()
  if (dupe) throw conflict(`${i.contactName} is already listed at Level ${i.level} for ${i.category} (${dupe.contactId})`, 'DUPLICATE', { contactId: dupe.contactId })
}

export async function createContact(input: ContactInput) {
  await ready.contacts()
  return withTransaction(async () => {
    input = { ...input, category: (await assertMaster('escalationCategories', input.category, { field: 'category' }))!, channels: (await assertMasterList('escalationChannels', input.channels, { field: 'channels' }))! }
    await assertNoDuplicateContact(input)
    const contactId = await nextId('ESCC', 3)
    const [doc] = await EscalationContact.create([{ ...input, contactId, updatedBy: by() }], sess())
    await audit({ category: 'workflow', entity: 'EscalationContact', ref: contactId, action: 'Escalation contact added', after: doc!.toObject() })
    return out(doc!.toObject())
  })
}

export async function updateContact(id: string, patch: Partial<ContactInput> & { contactId?: string }) {
  await ready.contacts()
  return withTransaction(async () => {
    const doc = await EscalationContact.findOne({ contactId: id.toUpperCase() }, null, sess())
    if (!doc) throw notFound('Escalation contact')
    immutable('Contact ID', patch.contactId, doc.contactId)
    const before = doc.toObject()
    const { contactId: _c, ...rest } = patch
    if (rest.category !== undefined) rest.category = (await assertMaster('escalationCategories', rest.category, { allowStored: before.category, field: 'category' }))!
    if (rest.channels !== undefined) rest.channels = (await assertMasterList('escalationChannels', rest.channels, { allowStored: before.channels, field: 'channels' }))!
    Object.assign(doc, rest)
    await assertNoDuplicateContact(doc, doc.contactId)
    doc.updatedBy = by()
    await doc.save(sess())
    await audit({ category: 'workflow', entity: 'EscalationContact', ref: doc.contactId, action: 'Escalation contact updated', before, after: doc.toObject() })
    return out(doc.toObject())
  })
}

export async function deleteContact(id: string) {
  await ready.contacts()
  return withTransaction(async () => {
    const doc = await EscalationContact.findOneAndDelete({ contactId: id.toUpperCase() }, sess()).lean()
    if (!doc) throw notFound('Escalation contact')
    await audit({ category: 'workflow', entity: 'EscalationContact', ref: doc.contactId, action: 'Escalation contact removed', before: doc })
    return { deleted: true, contactId: doc.contactId }
  })
}

/** Active contacts linked to workflow modules (read once per escalation run). */
export async function moduleEscalationContacts() {
  return EscalationContact.find({ status: 'Active', 'modules.0': { $exists: true }, email: { $ne: '' } }, { ...HIDE, contactId: 1, level: 1, modules: 1, email: 1, contactName: 1 }).lean()
}

// ── Organisation units ──────────────────────────────────────────────────
export type UnitInput = Omit<OrgUnitDoc, 'updatedBy'>
const nameRx = (n: string) => new RegExp(`^${escapeRegex(n.trim())}$`, 'i')

async function assertParent(parent: string, selfName?: string) {
  if (parent === ORG_ROOT) return
  if (selfName && parent.trim().toLowerCase() === selfName.trim().toLowerCase()) throw badRequest('A unit cannot be its own parent', { field: 'parentUnit' }, 'INVALID_PARENT')
  // walk up from the parent: it must exist and must not lead back to this unit (no cycles)
  let cur: string | undefined = parent
  for (let guard = 0; cur && cur !== ORG_ROOT && guard < 50; guard++) {
    const p: Pick<OrgUnitDoc, 'name' | 'parentUnit'> | null = await OrgUnit.findOne({ name: nameRx(cur) }, { name: 1, parentUnit: 1 }, sess()).lean()
    if (!p) throw badRequest(guard === 0 ? `Parent unit "${parent}" does not exist` : `Parent chain is broken at "${cur}"`, { field: 'parentUnit' }, 'INVALID_PARENT')
    if (selfName && guard > 0 && p.name.toLowerCase() === selfName.toLowerCase()) throw badRequest('That parent would create a loop in the hierarchy', { field: 'parentUnit' }, 'INVALID_PARENT')
    cur = p.parentUnit
  }
}

export async function createUnit(input: UnitInput) {
  await ready.units()
  return withTransaction(async () => {
    const code = input.code.trim().toUpperCase()
    if (await OrgUnit.exists({ code }).session(sess().session ?? null)) throw conflict(`Unit code ${code} already exists`, 'DUPLICATE')
    if (await OrgUnit.exists({ name: nameRx(input.name) }).session(sess().session ?? null)) throw conflict(`A unit named "${input.name}" already exists`, 'DUPLICATE_NAME')
    if (input.name.trim().toLowerCase() === ORG_ROOT.toLowerCase()) throw badRequest(`"${ORG_ROOT}" is the organisation root`, { field: 'name' }, 'VALIDATION_ERROR')
    await assertParent(input.parentUnit)
    input = { ...input, type: (await assertMaster('orgUnitTypes', input.type, { field: 'type' }))! }
    const [doc] = await OrgUnit.create([{ ...input, code, updatedBy: by() }], sess())
    await audit({ category: 'workflow', entity: 'OrgUnit', ref: code, action: 'Organisation unit created', after: doc!.toObject() })
    return out(doc!.toObject())
  })
}

export async function updateUnit(code: string, patch: Partial<UnitInput>) {
  await ready.units()
  return withTransaction(async () => {
    const doc = await OrgUnit.findOne({ code: code.toUpperCase() }, null, sess())
    if (!doc) throw notFound('Organisation unit')
    immutable('Unit code', patch.code, doc.code)
    const before = doc.toObject()
    const { code: _c, ...rest } = patch
    if (rest.type !== undefined) rest.type = (await assertMaster('orgUnitTypes', rest.type, { allowStored: before.type, field: 'type' }))!
    const oldName = doc.name
    if (rest.name && rest.name.trim().toLowerCase() !== oldName.toLowerCase()) {
      if (await OrgUnit.exists({ name: nameRx(rest.name), code: { $ne: doc.code } }).session(sess().session ?? null)) throw conflict(`A unit named "${rest.name}" already exists`, 'DUPLICATE_NAME')
      if (rest.name.trim().toLowerCase() === ORG_ROOT.toLowerCase()) throw badRequest(`"${ORG_ROOT}" is the organisation root`, { field: 'name' }, 'VALIDATION_ERROR')
    }
    Object.assign(doc, rest)
    if (rest.parentUnit !== undefined) await assertParent(doc.parentUnit, oldName)
    doc.updatedBy = by()
    await doc.save(sess())
    let renamedChildren = 0
    if (doc.name !== oldName) renamedChildren = (await OrgUnit.updateMany({ parentUnit: oldName }, { parentUnit: doc.name }, sess())).modifiedCount
    await audit({ category: 'workflow', entity: 'OrgUnit', ref: doc.code, action: 'Organisation unit updated', before, after: doc.toObject(), detail: renamedChildren ? `${renamedChildren} child unit(s) moved to the new name` : undefined })
    return out(doc.toObject())
  })
}

export async function deleteUnit(code: string) {
  await ready.units()
  return withTransaction(async () => {
    const doc = await OrgUnit.findOne({ code: code.toUpperCase() }, null, sess())
    if (!doc) throw notFound('Organisation unit')
    const children = await OrgUnit.countDocuments({ parentUnit: doc.name }).session(sess().session ?? null)
    if (children) throw conflict(`${doc.name} still has ${children} child unit(s). Move or delete them first.`, 'HAS_CHILDREN', { children })
    const before = doc.toObject()
    await doc.deleteOne(sess())
    await audit({ category: 'workflow', entity: 'OrgUnit', ref: before.code, action: 'Organisation unit deleted', before })
    return { deleted: true, code: before.code }
  })
}

// ── Notification schedules ──────────────────────────────────────────────
export async function updateSchedule(key: string, patch: Pick<NotificationScheduleDoc, 'perDay' | 'times'>) {
  await ready.schedules()
  return withTransaction(async () => {
    const doc = await NotificationSchedule.findOne({ key }, null, sess())
    if (!doc) throw notFound('Notification schedule')
    const before = doc.toObject()
    doc.perDay = patch.perDay
    doc.times = [...patch.times].sort()
    doc.updatedBy = by()
    await doc.save(sess())
    await audit({ category: 'workflow', entity: 'NotificationSchedule', ref: key, action: 'Notification schedule updated', before, after: doc.toObject(), detail: `${before.perDay}/day [${before.times.join(', ')}] → ${doc.perDay}/day [${doc.times.join(', ')}]` })
    return out(doc.toObject())
  })
}

/** Reminders per day for each audience, as stored in Setup › Notifications › Schedules (env values are the seed). */
export async function storedReminderPlan(): Promise<{ franchise: number; crm: number }> {
  await ready.schedules()
  const rows = await NotificationSchedule.find({ key: { $in: ['chargeback_franchise', 'chargeback_crm'] satisfies ScheduleKey[] } }, { key: 1, perDay: 1 }).lean()
  const fallback = Object.fromEntries(defaultSchedules().map((s) => [s.key, s.perDay]))
  const of = (k: ScheduleKey) => rows.find((r) => r.key === k)?.perDay ?? fallback[k] ?? 0
  return { franchise: of('chargeback_franchise'), crm: of('chargeback_crm') }
}

// ── Notification recipients (designated e-mail IDs) ─────────────────────
const RECIPIENT_LABELS: Record<RecipientKey, string> = {
  cbr_daily_recipients: 'CBR (Full Funding) – daily approved digest: designated e-mail IDs (WLA operator / internal)',
}
const normEmails = (xs: string[]) => [...new Set(xs.map((x) => x.trim().toLowerCase()).filter(Boolean))]
/** Rows exist from the first read on: inserted once with the env seed (CBR_DAILY_DIGEST_RECIPIENTS), then Admin-owned. */
export async function readyRecipients() {
  const seed: Record<RecipientKey, string[]> = { cbr_daily_recipients: normEmails(env.CBR_DAILY_DIGEST_RECIPIENTS.split(/[,;\s]+/)) }
  for (const key of Object.keys(RECIPIENT_LABELS) as RecipientKey[])
    await NotificationRecipients.updateOne({ key }, { $setOnInsert: { key, label: RECIPIENT_LABELS[key], emails: seed[key], updatedBy: 'System' } }, { upsert: true }).catch((err: any) => {
      if (err?.code !== 11000) throw err // concurrent first reads: the other one inserted it
    })
}
export async function listRecipients() {
  await readyRecipients()
  return NotificationRecipients.find({}, HIDE).sort('key').lean()
}
export async function updateRecipients(key: string, emails: string[]) {
  await readyRecipients()
  return withTransaction(async () => {
    const doc = await NotificationRecipients.findOne({ key }, null, sess())
    if (!doc) throw notFound('Notification recipients')
    const next = normEmails(emails)
    const bad = next.filter((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e))
    if (bad.length) throw badRequest(`Invalid e-mail address: ${bad.join(', ')}`, { field: 'emails' }, 'INVALID_ADDRESS')
    const before = doc.toObject()
    doc.emails = next
    doc.updatedBy = by()
    await doc.save(sess())
    await audit({ category: 'workflow', entity: 'NotificationRecipients', ref: key, action: 'Notification recipients updated', before, after: doc.toObject(), detail: `[${before.emails.join(', ')}] → [${next.join(', ')}]` })
    return out(doc.toObject())
  })
}
/** Designated e-mail IDs for a system-generated mail (read by the jobs). */
export async function recipientsFor(key: RecipientKey): Promise<string[]> {
  await readyRecipients()
  return (await NotificationRecipients.findOne({ key }, { emails: 1 }).lean())?.emails ?? []
}
