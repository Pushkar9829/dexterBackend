// "Ensure defaults": default records that code relies on but that older databases may not have, inserted at API
// startup (server.ts) and by the seed. Insert-only and idempotent:
//  - a record is inserted only when it is missing ($setOnInsert upsert / duplicate-key safe insert), never updated;
//  - each default gets a marker row (setup_seed_marks, "ensure:<kind>:<key>") once handled, so a record an admin
//    later deletes is not brought back on the next start;
//  - complaint SLA rules are skipped for a priority that already has any "Complaint Resolution" rule (an admin's own
//    rule keeps deciding the hours).
import { logger } from '../lib/logger.js'
import { DEFAULT_COMPLAINT_SLA_RULES } from '../modules/setupcfg/defaults.js'
import { COMPLAINT_SLA_CATEGORY, SetupSeedMark, SlaRule } from '../modules/setupcfg/model.js'
import { EmailTemplate } from '../modules/workflow/model.js'
import { seedTemplateList } from '../modules/workflow/templates.js'

/** Email template codes the server reads directly and that must exist. */
export const ENSURED_TEMPLATE_CODES = ['TASK_ESCALATION_MANUAL'] as const

export type EnsureResult = { inserted: string[]; kept: string[] }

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
  return res
}

/** Startup wrapper: logs, never throws (a failure here must not stop the API). */
export async function ensureDefaultsOnStartup() {
  try {
    const r = await ensureDefaults()
    if (r.inserted.length) logger.info({ inserted: r.inserted }, 'ensure defaults: inserted missing records')
  } catch (err) {
    logger.error({ err }, 'ensure defaults failed')
  }
}
