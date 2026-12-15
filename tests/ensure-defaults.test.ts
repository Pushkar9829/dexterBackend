// "Ensure defaults" step (seed/ensureDefaults.ts, run at API startup and by the seed): the TASK_ESCALATION_MANUAL
// email template and one Complaint Resolution SLA rule per complaint priority. Insert-only and idempotent: inserts
// once, a second run changes nothing, edited records are never overwritten and deleted ones are not brought back.
import { beforeAll, describe, expect, it } from 'vitest'
import { SLA_HOURS } from '../src/modules/complaints/model.js'
import { complaintSlaHours } from '../src/modules/complaints/sla.js'
import { DEFAULT_CHECKLISTS, InstallChecklistConfig, LEGACY_CHECKLIST_STATUSES } from '../src/modules/projects/model.js'
import { COMPLAINT_DEFAULT_HOURS, DEFAULT_COMPLAINT_SLA_RULES } from '../src/modules/setupcfg/defaults.js'
import { COMPLAINT_SLA_CATEGORY, NotificationSchedule, SetupSeedMark, SlaRule } from '../src/modules/setupcfg/model.js'
import { EmailTemplate } from '../src/modules/workflow/model.js'
import { ensureDefaults } from '../src/seed/ensureDefaults.js'
import { useSeededDb } from './helpers.js'

useSeededDb({ withNetwork: false })

const CODES = ['SLA-CR-CRITICAL', 'SLA-CR-HIGH', 'SLA-CR-MEDIUM', 'SLA-CR-LOW']
const snapshot = async () => ({
  tpl: await EmailTemplate.find({ code: 'TASK_ESCALATION_MANUAL' }, { _id: 0, createdAt: 0, updatedAt: 0 }).lean(),
  rules: await SlaRule.find({ category: COMPLAINT_SLA_CATEGORY }, { _id: 0, createdAt: 0, updatedAt: 0 }).sort('ruleCode').lean(),
})
/** Simulate an existing database from before this change: no template, no complaint rules, no markers. */
async function oldDatabase() {
  await EmailTemplate.deleteMany({ code: 'TASK_ESCALATION_MANUAL' })
  await SlaRule.deleteMany({ category: COMPLAINT_SLA_CATEGORY })
  await SetupSeedMark.deleteMany({ _id: /^ensure:/ })
}

describe('ensure defaults', () => {
  beforeAll(oldDatabase)

  it('the default hours are the built-in complaint SLA hours, severity = priority', () => {
    expect(COMPLAINT_DEFAULT_HOURS).toEqual(SLA_HOURS)
    expect(DEFAULT_COMPLAINT_SLA_RULES.map((r) => [r.ruleCode, r.severity, r.targetHours])).toEqual([
      ['SLA-CR-CRITICAL', 'Critical', 24], ['SLA-CR-HIGH', 'High', 48], ['SLA-CR-MEDIUM', 'Medium', 72], ['SLA-CR-LOW', 'Low', 120],
    ])
  })

  it('inserts the missing records once; a second run changes nothing', async () => {
    const r1 = await ensureDefaults()
    expect(r1.inserted.sort()).toEqual(['emailTemplate:TASK_ESCALATION_MANUAL', ...CODES.map((c) => `slaRule:${c}`)].sort())
    const s1 = await snapshot()
    expect(s1.tpl).toHaveLength(1)
    expect(s1.tpl[0]).toMatchObject({ module: 'Work Management', status: 'Active', version: 1, subject: 'Escalation L{Escalation_Level}: {Task_ID} {Task_Title} ({Record_ID})' })
    expect(s1.tpl[0]!.body).toContain('{Escalation_Reason}')
    expect(s1.rules.map((r) => [r.ruleCode, r.severity, r.targetHours, r.status])).toEqual([
      ['SLA-CR-CRITICAL', 'Critical', 24, 'Active'], ['SLA-CR-HIGH', 'High', 48, 'Active'], ['SLA-CR-LOW', 'Low', 120, 'Active'], ['SLA-CR-MEDIUM', 'Medium', 72, 'Active'],
    ])
    // same hours as before → complaint SLA unchanged
    expect(await complaintSlaHours()).toEqual(SLA_HOURS)

    const r2 = await ensureDefaults()
    expect(r2).toEqual({ inserted: [], kept: [] })
    expect(await snapshot()).toEqual(s1)
  })

  it('never overwrites an edited record, even when the markers are gone', async () => {
    await EmailTemplate.updateOne({ code: 'TASK_ESCALATION_MANUAL' }, { subject: 'Edited subject {Task_ID}', status: 'Inactive' })
    await SlaRule.updateOne({ ruleCode: 'SLA-CR-HIGH' }, { targetHours: 12, warningHours: 9 })
    const before = await snapshot()
    await ensureDefaults()
    expect(await snapshot()).toEqual(before)
    await SetupSeedMark.deleteMany({ _id: /^ensure:/ })
    const r = await ensureDefaults()
    expect(r.inserted).toEqual([])
    expect(await snapshot()).toEqual(before)
    expect((await EmailTemplate.findOne({ code: 'TASK_ESCALATION_MANUAL' }).lean())!).toMatchObject({ subject: 'Edited subject {Task_ID}', status: 'Inactive' })
    expect((await complaintSlaHours()).High).toBe(12)
  })

  it('does not bring back a deleted default, and leaves a priority that already has its own rule alone', async () => {
    await SlaRule.deleteOne({ ruleCode: 'SLA-CR-LOW' })
    await ensureDefaults()
    expect(await SlaRule.exists({ ruleCode: 'SLA-CR-LOW' })).toBeNull()

    await oldDatabase()
    await SlaRule.create({ ruleCode: 'SLA-MY-CRIT', ruleName: 'Our critical complaints', category: COMPLAINT_SLA_CATEGORY, severity: 'Critical', targetHours: 8, status: 'Inactive' })
    const r = await ensureDefaults()
    expect(r.kept).toContain('slaRule:SLA-CR-CRITICAL')
    expect(await SlaRule.exists({ ruleCode: 'SLA-CR-CRITICAL' })).toBeNull()
    expect((await snapshot()).rules.map((x) => x.ruleCode)).toEqual(['SLA-CR-HIGH', 'SLA-CR-LOW', 'SLA-CR-MEDIUM', 'SLA-MY-CRIT'])
  })

  it("moves the installation checklist to Sumit's status lists only where the old default statuses are untouched, once", async () => {
    const legacy = (stage: 'readiness' | 'equipment') => DEFAULT_CHECKLISTS[stage].map((it) => ({ ...it, statuses: LEGACY_CHECKLIST_STATUSES[stage][it.key] ?? it.statuses }))
    const readiness = legacy('readiness').map((it) => (it.key === 'grouting' ? { ...it, statuses: ['Complete', 'Pending', 'Cured'] } : it)) // admin-edited
    const equipment = [...legacy('equipment'), { key: 'earthing', label: 'Earthing', statuses: ['Done', 'Pending'], photos: 'Optional' as const, mandatory: false, active: true }] // admin-added
    await InstallChecklistConfig.findOneAndUpdate({ _id: 'default' }, { readiness, equipment, version: 4 }, { upsert: true })
    await SetupSeedMark.deleteMany({ _id: /^ensure:/ })
    const r = await ensureDefaults()
    expect(r.updated).toContain('installChecklist:readiness.signage_board')
    expect(r.updated).not.toContain('installChecklist:readiness.grouting')
    const cfg = (await InstallChecklistConfig.findById('default').lean())!
    expect(cfg.version).toBe(5)
    const st = (stage: 'readiness' | 'equipment', key: string) => cfg[stage].find((i) => i.key === key)!.statuses
    expect(st('readiness', 'signage_board')).toEqual(['Done', 'Pending', 'Fabrication Pending'])
    expect(st('readiness', 'tis_status')).toEqual(['Complete', 'Pending', 'Under Verification'])
    expect(st('readiness', 'grouting')).toEqual(['Complete', 'Pending', 'Cured'])
    expect(st('equipment', 'vsat')).toEqual(DEFAULT_CHECKLISTS.equipment.find((i) => i.key === 'vsat')!.statuses)
    expect(st('equipment', 'atm_type')).toEqual(['Delivered', 'Pending'])
    expect(st('equipment', 'earthing')).toEqual(['Done', 'Pending'])
    // idempotent, and an admin putting the old list back later is not overridden
    await InstallChecklistConfig.updateOne({ _id: 'default' }, { $set: { 'readiness.0.statuses': ['Complete', 'Pending', 'N/A'] } })
    expect((await ensureDefaults()).updated).toBeUndefined()
    expect((await InstallChecklistConfig.findById('default').lean())!.readiness[0]!.statuses).toEqual(['Complete', 'Pending', 'N/A'])
  })

  it('moves the untouched old chargeback franchise schedule (3/day) to every 3 hours, once; an edited one is kept', async () => {
    const legacy = { perDay: 3, times: ['10:00', '14:00', '18:00'] }
    await NotificationSchedule.updateOne({ key: 'chargeback_franchise' }, { $set: { ...legacy, updatedBy: 'System' }, $setOnInsert: { label: 'Chargeback – Franchise response reminders (within 24 h)' } }, { upsert: true })
    await SetupSeedMark.deleteMany({ _id: /^ensure:/ })
    const r = await ensureDefaults()
    expect(r.updated).toContain('notificationSchedule:chargeback_franchise')
    expect((await NotificationSchedule.findOne({ key: 'chargeback_franchise' }).lean())!).toMatchObject({ perDay: 7, times: ['03:00', '06:00', '09:00', '12:00', '15:00', '18:00', '21:00'] })
    // an admin who later sets 3/day back keeps it (marker), and an admin-edited old schedule is never touched
    await NotificationSchedule.updateOne({ key: 'chargeback_franchise' }, { $set: { ...legacy, updatedBy: 'admin@dexter' } })
    await ensureDefaults()
    await SetupSeedMark.deleteMany({ _id: /^ensure:/ })
    expect((await ensureDefaults()).updated ?? []).not.toContain('notificationSchedule:chargeback_franchise')
    expect((await NotificationSchedule.findOne({ key: 'chargeback_franchise' }).lean())!).toMatchObject(legacy)
  })
})
