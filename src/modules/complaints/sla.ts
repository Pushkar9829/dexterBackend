// Complaint resolution SLA hours per priority, read from Setup › SLA rules (category "Complaint Resolution", one active
// rule per severity = priority). A priority without an active rule keeps the built-in default (SLA_HOURS).
import { COMPLAINT_SLA_CATEGORY } from '../setupcfg/model.js'
import { slaHoursBySeverity } from '../setupcfg/service.js'
import { SLA_HOURS, type Priority } from './model.js'

export async function complaintSlaHours(): Promise<Record<Priority, number>> {
  return { ...SLA_HOURS, ...(await slaHoursBySeverity(COMPLAINT_SLA_CATEGORY)) }
}

export async function complaintSlaHoursFor(priority: Priority): Promise<number> {
  return (await complaintSlaHours())[priority]
}
