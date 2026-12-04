// Complaint escalation through the central hierarchy (Operations spec §12 / §14.2) instead of a fixed per-department
// list: level N goes to the N-th person up the owner's reporting chain (owner → reportsTo …, exit-aware), labelled
// with the designation of the Complaint row in Setup › Hierarchy & escalation (WorkflowConfig.escalation, seeded from
// ESCALATION_LEVELS), and the escalation contacts linked to the Complaint module at that level are copied in.
import { moduleEscalationContacts } from '../setupcfg/service.js'
import { ESCALATION_LEVELS } from '../workflow/templates.js'
import { chainFor, getConfig } from '../workflow/service.js'
import type { ComplaintDoc } from './model.js'

export async function escalationTarget(c: Pick<ComplaintDoc, 'owner'>, level: number) {
  const cfg = await getConfig()
  const rule = cfg.escalation.find((r) => r.module === 'Complaint' && r.level === level)
  const designation = rule?.designation ?? ESCALATION_LEVELS.find(([l]) => l === level)?.[1] ?? `L${level}`
  const chain = await chainFor(c.owner ?? cfg.moduleOwners.Complaint ?? cfg.approverEmployeeId)
  const person = chain[level - 1] ?? chain[chain.length - 1]
  const contacts = (await moduleEscalationContacts()).filter((x) => x.level === level && x.modules.includes('Complaint')).map((x) => x.email)
  return { level, designation, ownerId: person?.employeeId, to: person ? `${person.name} (${designation})` : designation, contacts }
}
