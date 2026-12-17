// "Ensure defaults": default records that code relies on but that older databases may not have, inserted at API
// startup (server.ts) and by the seed. Insert-only and idempotent:
//  - a record is inserted only when it is missing ($setOnInsert upsert / duplicate-key safe insert), never updated;
//  - each default gets a marker row (setup_seed_marks, "ensure:<kind>:<key>") once handled, so a record an admin
//    later deletes is not brought back on the next start;
//  - complaint SLA rules are skipped for a priority that already has any "Complaint Resolution" rule (an admin's own
//    rule keeps deciding the hours).
//  - complaint type master (client Complaint_Type_Master.xlsx + the pre-master values as inactive legacy rows): a row
//    is inserted only when its typeId and its category / type pair are both free.
// In-place update: the chargeback franchise reminder schedule (setup_notification_schedules "chargeback_franchise")
// moves to the current default (every 3 hours) when it is still the old seeded 3/day [10:00, 14:00, 18:00] by System.
// In-place update: the installation checklist (install_checklists "default") gets Sumit's per-item status lists
// for the default items whose statuses still equal the old defaults exactly (admin-edited items are left alone).
import { logger } from '../lib/logger.js'
import { bumpCounter } from '../db/counter.js'
import { CLIENT_TYPE_COUNT, ComplaintType, DEFAULT_COMPLAINT_TYPES } from '../modules/complaints/typeMaster.js'
import { DEFAULT_CHECKLISTS, InstallChecklistConfig, LEGACY_CHECKLIST_STATUSES } from '../modules/projects/model.js'
import { DEFAULT_COMPLAINT_SLA_RULES, LEGACY_FRANCHISE_SCHEDULE, defaultSchedules } from '../modules/setupcfg/defaults.js'
import { COMPLAINT_SLA_CATEGORY, NotificationSchedule, SetupSeedMark, SlaRule } from '../modules/setupcfg/model.js'
import { invalidateMasters } from '../lib/masters.js'
import { seedMasters } from '../modules/masters/seed.js'
import { EmailTemplate } from '../modules/workflow/model.js'
import { seedTemplateList } from '../modules/workflow/templates.js'

/** Email template codes the server reads directly and that must exist. */
export const ENSURED_TEMPLATE_CODES = ['TASK_ESCALATION_MANUAL'] as const

export type EnsureResult = { inserted: string[]; kept: string[]; /** only present when something was changed in place */ updated?: string[] }

const markId = (kind: string, key: string) => `ensure:${kind}:${key}`
const marked = async (id: string) => !!(await SetupSeedMark.exists({ _id: id }))
const mark = (id: string) => SetupSeedMark.updateOne({ _id: id }, { $setOnInsert: { at: new Date() } }, { upsert: true })

export async function ensureDefaults(): Promise<EnsureResult> {
  const res: EnsureResult = { inserted: [], kept: [] }

  // Email templates (same definition as the seed list)
  const templates = seedTemplateList()
  for (const code of ENSURED_TEMPLATE_CODES) {
    const id = markId('emailTemplate', code)
    if (await marked(id)) continue
    const def = templates.find((t) => t.code === code)!
    const r = await EmailTemplate.updateOne({ code }, { $setOnInsert: { ...def, updatedBy: 'System' } }, { upsert: true })
    ;(r.upsertedCount ? res.inserted : res.kept).push(`emailTemplate:${code}`)
    await mark(id)
  }

  // Complaint Resolution SLA rules, one per priority
  for (const rule of DEFAULT_COMPLAINT_SLA_RULES) {
    const id = markId('slaRule', rule.ruleCode)
    if (await marked(id)) continue
    const taken = await SlaRule.exists({ $or: [{ ruleCode: rule.ruleCode }, { category: COMPLAINT_SLA_CATEGORY, severity: rule.severity }] })
    if (taken) res.kept.push(`slaRule:${rule.ruleCode}`)
    else {
      const r = await SlaRule.updateOne({ ruleCode: rule.ruleCode }, { $setOnInsert: { ...rule, updatedBy: 'System' } }, { upsert: true })
      ;(r.upsertedCount ? res.inserted : res.kept).push(`slaRule:${rule.ruleCode}`)
    }
    await mark(id)
  }

  // Complaint type master (Setup › Complaint Type Master)
  let typesInserted = 0
  for (const row of DEFAULT_COMPLAINT_TYPES) {
    const id = markId('complaintType', row.typeId)
    if (await marked(id)) continue
    const taken = await ComplaintType.exists({ $or: [{ typeId: row.typeId }, { category: row.category, type: row.type }] }).collation({ locale: 'en', strength: 2 })
    if (taken) res.kept.push(`complaintType:${row.typeId}`)
    else {
      const r = await ComplaintType.updateOne({ typeId: row.typeId }, { $setOnInsert: { ...row, updatedBy: 'System' } }, { upsert: true })
      ;(r.upsertedCount ? res.inserted : res.kept).push(`complaintType:${row.typeId}`)
      typesInserted += r.upsertedCount
    }
    await mark(id)
  }
  if (typesInserted) await bumpCounter('CT', CLIENT_TYPE_COUNT) // new rows from Setup continue at CT-0054

  // Chargeback franchise reminders → current default (every 3 h), only if still the untouched old seed
  const frMark = markId('notificationSchedule', 'chargeback_franchise:every3h')
  if (!(await marked(frMark))) {
    const def = defaultSchedules().find((x) => x.key === 'chargeback_franchise')!
    if (def.perDay !== LEGACY_FRANCHISE_SCHEDULE.perDay) {
      const r = await NotificationSchedule.updateOne(
        { key: 'chargeback_franchise', updatedBy: 'System', perDay: LEGACY_FRANCHISE_SCHEDULE.perDay, times: [...LEGACY_FRANCHISE_SCHEDULE.times] },
        { $set: { perDay: def.perDay, times: def.times } },
      )
      if (r.modifiedCount) (res.updated ??= []).push('notificationSchedule:chargeback_franchise')
    }
    await mark(frMark)
  }

  // Installation checklist statuses → Sumit's lists (only items still on the exact old default statuses)
  const ckMark = markId('installChecklist', 'sumitStatuses')
  if (!(await marked(ckMark))) {
    const cfg = await InstallChecklistConfig.findById('default').lean()
    let done = true
    if (cfg) {
      const changed: string[] = []
      const same = (a: string[] | undefined, b: string[]) => !!a && a.length === b.length && a.every((x, i) => x === b[i])
      const next = (stage: 'readiness' | 'equipment') =>
        (cfg[stage] ?? []).map((it) => {
          const legacy = LEGACY_CHECKLIST_STATUSES[stage][it.key]
          const def = DEFAULT_CHECKLISTS[stage].find((d) => d.key === it.key)
          if (!legacy || !def || !same(it.statuses, legacy)) return it
          changed.push(`installChecklist:${stage}.${it.key}`)
          return { ...it, statuses: [...def.statuses] }
        })
      const readiness = next('readiness')
      const equipment = next('equipment')
      if (changed.length) {
        const r = await InstallChecklistConfig.updateOne({ _id: 'default', version: cfg.version ?? { $exists: false } }, { $set: { readiness, equipment, updatedBy: 'System' }, $inc: { version: 1 } })
        if (r.modifiedCount) (res.updated ??= []).push(...changed)
        else done = false // changed meanwhile (version moved) — try again on the next start
      }
    }
    if (done) await mark(ckMark)
  }

  // Dynamic masters (dropdown lists): today's values, once per key (insert-only; markers master:<key>)
  await seedMasters()
  invalidateMasters()
  return res
}

/** Startup wrapper: logs, never throws (a failure here must not stop the API). */
export async function ensureDefaultsOnStartup() {
  try {
    const r = await ensureDefaults()
    if (r.inserted.length) logger.info({ inserted: r.inserted }, 'ensure defaults: inserted missing records')
    if (r.updated?.length) logger.info({ updated: r.updated }, 'ensure defaults: updated untouched defaults in place')
  } catch (err) {
    logger.error({ err }, 'ensure defaults failed')
  }
}
