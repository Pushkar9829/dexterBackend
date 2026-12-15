// Site context of a complaint (client UAT 15.12.2026, "Complaint – Operation"): everything the Log complaint form
// fills by itself once the ATM is picked, and that the complaint keeps as a snapshot at registration.
//   FR name / mobile / e-mail → the franchise mapped to the ATM (Franchise name / contactMobile / contactEmail)
//   Project                   → HPY-BM for a Business Model site (siteType BM), HPY-WLA otherwise
//   RM                        → the site's Manager / RM mapping (Master Data › Sites › manager)
//   RH                        → the RM's reporting manager (manager.reportingManager), else the RM employee's reportsTo
//   SSM                       → the franchise registration "Site Sourcing SSE / SSM Details" (dossier.sourcedBy)
//   Engineer                  → the site's engineer mapping (Master Data › Engineer mapping)
// Mobile numbers of RH / SSM come from the employee database when the name / id matches an employee.
import { sess } from '../../db/transaction.js'
import { Employee } from '../employees/model.js'
import { Franchise } from '../franchises/model.js'
import { Site } from '../sites/model.js'
import { projectOf, type Contact } from './model.js'

export type ComplaintSiteContext = {
  siteId: string
  atmId: string
  frId: string
  frName: string
  frMobile?: string
  frEmail?: string
  state?: string
  project: string
  siteType?: string
  machineType?: string
  location?: string
  contacts: { rh?: Contact; ssm?: Contact; rm?: Contact; engineer?: Contact }
  /** What could not be filled from the masters (shown on the form). */
  missing: string[]
}

const EMP_ID = /\b(EMP-\d+)\b/i
async function employeeContact(ref?: string): Promise<Contact | undefined> {
  const q = ref?.trim()
  if (!q) return undefined
  const id = q.match(EMP_ID)?.[1]?.toUpperCase()
  const name = q.replace(/\(.*?\)/g, '').trim()
  const e = await Employee.findOne({ $or: [...(id ? [{ employeeId: id }] : []), { employeeId: q }, { name }] }, { name: 1, mobile: 1, email: 1, employeeId: 1, reportsTo: 1 }, sess()).lean()
  return e ? { name: e.name, mobile: e.mobile || undefined, email: e.email || undefined } : { name: name || q }
}

/** "SSE: Amit Patil (EMP-0418) / SSM: Neha Joshi (EMP-0206)" → the SSM part; free text otherwise. */
function ssmPart(v?: string) {
  const t = v?.trim()
  if (!t) return undefined
  const m = t.match(/SSM\s*[:\-]\s*([^/|,;]+)/i)
  return (m?.[1] ?? t).trim()
}

export async function complaintSiteContext(ref: { siteId?: string; atmId?: string }): Promise<ComplaintSiteContext | null> {
  const site = await Site.findOne(ref.atmId ? { atmId: ref.atmId.trim().toUpperCase() } : { siteId: String(ref.siteId ?? '').trim() }, { _id: 0, siteId: 1, atmId: 1, frId: 1, state: 1, siteType: 1, machineType: 1, location: 1, manager: 1, engineer: 1 }, sess()).lean()
  if (!site) return null
  const fr = await Franchise.findOne({ frId: site.frId }, { _id: 0, name: 1, contactMobile: 1, contactEmail: 1, 'dossier.sourcedBy': 1, 'dossier.sseSsmDetails': 1 }, sess()).lean<{ name?: string; contactMobile?: string; contactEmail?: string; dossier?: Record<string, unknown> }>()
  const m = site.manager
  const rm: Contact | undefined = m?.name ? { name: m.name, mobile: m.mobile || undefined, email: m.email || undefined } : undefined
  let rh = await employeeContact(m?.reportingManager)
  if (!rh && m?.managerId) {
    const rmEmp = await Employee.findOne({ employeeId: m.managerId }, { reportsTo: 1 }, sess()).lean()
    rh = await employeeContact(rmEmp?.reportsTo)
  }
  const ssmText = ssmPart(String(fr?.dossier?.sourcedBy ?? fr?.dossier?.sseSsmDetails ?? '') || undefined)
  const ssm = ssmText ? await employeeContact(ssmText) : undefined
  const engineer: Contact | undefined = site.engineer?.name ? { name: site.engineer.name, mobile: site.engineer.mobile || undefined, type: site.engineer.type || undefined } : undefined
  const missing = [
    ...(fr?.contactMobile ? [] : ['FR mobile']), ...(fr?.contactEmail ? [] : ['FR email']),
    ...(rh ? [] : ['RH']), ...(ssm ? [] : ['SSM']), ...(rm ? [] : ['RM']), ...(engineer ? [] : ['Engineer']),
  ]
  return {
    siteId: site.siteId, atmId: site.atmId, frId: site.frId, frName: fr?.name ?? site.frId, frMobile: fr?.contactMobile || undefined, frEmail: fr?.contactEmail || undefined,
    state: site.state, project: projectOf(site.siteType), siteType: site.siteType, machineType: site.machineType || undefined, location: site.location,
    contacts: { ...(rh ? { rh } : {}), ...(ssm ? { ssm } : {}), ...(rm ? { rm } : {}), ...(engineer ? { engineer } : {}) }, missing,
  }
}
