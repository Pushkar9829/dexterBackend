// /setup-config — Setup screens' stored configuration. Mounted behind blockFranchisee: every staff user may read;
// changes are Super Admin / Admin only (catalogue key system.setup-config · Edit, the same key as PATCH /workflow/config). Every change
// is audited by the service. Defaults (the current app's sample values) are inserted on the first read.
// Complaint Type Master → /setup-config/complaint-types (model + service in complaints/typeMaster.ts).
// Address master → /courier/addresses and installation checklists → /installations/checklists (existing endpoints).
import { masterValues, zMaster } from '../../lib/masters.js'
import { limitedTo, requireAccess } from '../access/enforce.js'
import { Router, type Response } from 'express'
import type { FilterQuery, Model } from 'mongoose'
import { z } from 'zod'
import { notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { sendCsv, type Col } from '../opsintel/shared.js'
import { WF_MODULES } from '../workflow/model.js'
import {
  CFG_STATUSES, CONTACT_STATUSES, ESC_LEVEL_TITLES, EscalationContact, NotificationSchedule, ORG_ROOT, OrgUnit,
  SLA_SEVERITIES, SlaRule,
} from './model.js'
import * as svc from './service.js'
import { DEPARTMENTS, PRIORITIES } from '../complaints/model.js'
import { ComplaintType, createComplaintType, defaultPriority, ENGINEER_TYPES, updateComplaintType } from '../complaints/typeMaster.js'

export const setupConfigRouter = Router()
const WRITE = requireAccess('system.setup-config', 'Edit', limitedTo(['Super Admin', 'Admin']))
const HIDE = { _id: 0 } as const
const p = (v: unknown) => String(v)

const text = (max: number) => z.string().trim().max(max)
const req = (label: string, max: number) => z.string().trim().min(2, `${label}: at least 2 characters`).max(max)
const code = z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{2,39}$/, 'Use A-Z, 0-9 and - (3-40 characters)')
const email = z.union([z.literal(''), z.string().trim().toLowerCase().email('Enter a valid e-mail')])
const phone = z.union([z.literal(''), z.string().trim().regex(/^\+?[0-9][0-9\s()-]{6,18}$/, 'Phone: 7-15 digits')])
const hours = z.number().positive().max(24 * 90)
const listQ = paginationQuery.extend({ limit: z.coerce.number().int().min(1).max(200).default(50) })

async function exportCsv<T>(res: Response, name: string, model: Model<T>, filter: FilterQuery<T>, sort: string, cols: Col[], map: (d: T) => Record<string, unknown>) {
  const rows = await model.find(filter, HIDE).sort(sort).lean<T[]>()
  sendCsv(res, name, cols, rows.map((d, i) => ({ n: i + 1, ...map(d) })))
}

// SLA categories, escalation categories / channels and org unit types are admin-editable masters (System Configuration ›
// Masters); the consts in model.ts are only their seeds.
setupConfigRouter.get('/meta', async (_req, res) => {
  res.json({
    slaCategories: await masterValues('slaCategories'), slaSeverities: SLA_SEVERITIES, statuses: CFG_STATUSES, contactStatuses: CONTACT_STATUSES, escalationCategories: await masterValues('escalationCategories'),
    channels: await masterValues('escalationChannels'), levelTitles: ESC_LEVEL_TITLES, orgTypes: await masterValues('orgUnitTypes'), orgRoot: ORG_ROOT, modules: WF_MODULES,
  })
})

// ── SLA rules ───────────────────────────────────────────────────────────
const slaBody = z
  .object({
    ruleCode: code,
    ruleName: req('Rule name', 120),
    category: zMaster('slaCategories'),
    severity: z.enum(SLA_SEVERITIES),
    targetHours: hours,
    warningHours: hours.optional(),
    escalationTier: text(120).default(''),
    breachAction: text(200).default(''),
    description: text(1000).default(''),
    module: z.enum(WF_MODULES).nullable().optional(),
    status: z.enum(CFG_STATUSES).default('Active'),
  })
  .strict()
const slaPatch = slaBody.partial().extend({ ruleCode: z.string().optional(), warningHours: hours.optional() }).strict()
const slaQ = listQ.extend({ category: z.string().trim().max(120).optional(), severity: z.enum(SLA_SEVERITIES).optional(), status: z.enum(CFG_STATUSES).optional(), module: z.enum(WF_MODULES).optional() })
const slaFilter = (q: z.infer<typeof slaQ>) => ({ ...pickFilters(q, ['category', 'severity', 'status', 'module']), ...textFilter(q.q, ['ruleCode', 'ruleName', 'category', 'breachAction']) })

setupConfigRouter.get('/sla-rules', validate({ query: slaQ }), async (req, res) => {
  await svc.ready.sla()
  const q = req.valid.query
  res.json(await paginate(SlaRule, slaFilter(q), q, { defaultSort: 'ruleCode', projection: HIDE }))
})
setupConfigRouter.get('/sla-rules/export.csv', validate({ query: slaQ }), async (req, res) => {
  await svc.ready.sla()
  const cols: Col[] = [{ key: 'n', label: '#' }, { key: 'ruleCode', label: 'Rule Code' }, { key: 'ruleName', label: 'Rule Name' }, { key: 'category', label: 'Category' }, { key: 'severity', label: 'Severity' }, { key: 'targetHours', label: 'Target Resolution (h)' }, { key: 'warningHours', label: 'Warning Threshold (h)' }, { key: 'escalationTier', label: 'Escalation Tier' }, { key: 'breachAction', label: 'Breach Action' }, { key: 'module', label: 'Workflow Module' }, { key: 'status', label: 'Status' }]
  await exportCsv(res, 'sla-rules', SlaRule, slaFilter(req.valid.query), 'ruleCode', cols, (d) => ({ ...d, module: d.module ?? '' }))
})
setupConfigRouter.get('/sla-rules/:code', async (req, res) => {
  await svc.ready.sla()
  const d = await SlaRule.findOne({ ruleCode: p(req.params.code).toUpperCase() }, HIDE).lean()
  if (!d) throw notFound('SLA rule')
  res.json(d)
})
setupConfigRouter.post('/sla-rules', WRITE, validate({ body: slaBody }), async (req, res) => {
  res.status(201).json(await svc.createSlaRule(req.valid.body))
})
setupConfigRouter.patch('/sla-rules/:code', WRITE, validate({ body: slaPatch }), async (req, res) => {
  res.json(await svc.updateSlaRule(p(req.params.code), req.valid.body))
})
setupConfigRouter.delete('/sla-rules/:code', WRITE, async (req, res) => {
  res.json(await svc.deleteSlaRule(p(req.params.code)))
})

// ── Escalation contacts ─────────────────────────────────────────────────
const contactBody = z
  .object({
    level: z.number().int().min(1).max(5),
    category: zMaster('escalationCategories', 80),
    role: req('Role / designation', 120),
    contactName: req('Contact name', 120),
    email: email.default(''),
    phone: phone.default(''),
    triggerTime: text(160).default(''),
    channels: z.array(zMaster('escalationChannels', 60)).max(30).default(['Email']).refine((a) => new Set(a).size === a.length, 'Channels are listed twice'),
    status: z.enum(CONTACT_STATUSES).default('Active'),
    backupContact: text(160).default(''),
    modules: z.array(z.enum(WF_MODULES)).max(WF_MODULES.length).default([]).refine((a) => new Set(a).size === a.length, 'Modules are listed twice'),
  })
  .strict()
const contactPatch = contactBody.partial().extend({ contactId: z.string().optional() }).strict()
const contactQ = listQ.extend({ level: z.coerce.number().int().min(1).max(5).optional(), category: z.string().max(80).optional(), status: z.enum(CONTACT_STATUSES).optional(), module: z.enum(WF_MODULES).optional() })
const contactFilter = (q: z.infer<typeof contactQ>) => ({ ...pickFilters(q, ['level', 'category', 'status']), ...(q.module ? { modules: q.module } : {}), ...textFilter(q.q, ['contactName', 'role', 'email', 'category']) })

setupConfigRouter.get('/escalation-contacts', validate({ query: contactQ }), async (req, res) => {
  await svc.ready.contacts()
  const q = req.valid.query
  res.json(await paginate(EscalationContact, contactFilter(q), q, { defaultSort: 'level contactId', projection: HIDE }))
})
setupConfigRouter.get('/escalation-contacts/export.csv', validate({ query: contactQ }), async (req, res) => {
  await svc.ready.contacts()
  const cols: Col[] = [{ key: 'n', label: '#' }, { key: 'contactId', label: 'Contact ID' }, { key: 'level', label: 'Level' }, { key: 'levelTitle', label: 'Level Title' }, { key: 'category', label: 'Incident Category' }, { key: 'role', label: 'Role / Designation' }, { key: 'contactName', label: 'Contact Name' }, { key: 'email', label: 'Email' }, { key: 'phone', label: 'Phone' }, { key: 'triggerTime', label: 'Trigger Condition' }, { key: 'channels', label: 'Channels' }, { key: 'modules', label: 'Workflow Modules' }, { key: 'status', label: 'Status' }]
  await exportCsv(res, 'escalation-hierarchy', EscalationContact, contactFilter(req.valid.query), 'level contactId', cols, (d) => ({ ...d, level: `Level ${d.level}`, levelTitle: ESC_LEVEL_TITLES[d.level] ?? '', channels: d.channels.join('; '), modules: d.modules.join('; ') }))
})
setupConfigRouter.get('/escalation-contacts/:id', async (req, res) => {
  await svc.ready.contacts()
  const d = await EscalationContact.findOne({ contactId: p(req.params.id).toUpperCase() }, HIDE).lean()
  if (!d) throw notFound('Escalation contact')
  res.json(d)
})
setupConfigRouter.post('/escalation-contacts', WRITE, validate({ body: contactBody }), async (req, res) => {
  res.status(201).json(await svc.createContact(req.valid.body))
})
setupConfigRouter.patch('/escalation-contacts/:id', WRITE, validate({ body: contactPatch }), async (req, res) => {
  res.json(await svc.updateContact(p(req.params.id), req.valid.body))
})
setupConfigRouter.delete('/escalation-contacts/:id', WRITE, async (req, res) => {
  res.json(await svc.deleteContact(p(req.params.id)))
})

// ── Organisation units ──────────────────────────────────────────────────
const count = z.number().int().min(0).max(1_000_000)
const unitBody = z
  .object({
    code,
    name: req('Unit name', 120),
    type: zMaster('orgUnitTypes'),
    parentUnit: req('Parent unit', 120),
    headOfUnit: req('Head of unit', 160),
    location: req('Location', 120),
    staffCount: count.default(0),
    managedAtms: count.default(0),
    status: z.enum(CFG_STATUSES).default('Active'),
    contactEmail: email.default(''),
    contactPhone: phone.default(''),
  })
  .strict()
const unitPatch = unitBody.partial().extend({ code: z.string().optional() }).strict()
const unitQ = listQ.extend({ type: z.string().trim().max(120).optional(), status: z.enum(CFG_STATUSES).optional(), parentUnit: z.string().max(120).optional() })
const unitFilter = (q: z.infer<typeof unitQ>) => ({ ...pickFilters(q, ['type', 'status', 'parentUnit']), ...textFilter(q.q, ['code', 'name', 'headOfUnit', 'location']) })

setupConfigRouter.get('/org-units', validate({ query: unitQ }), async (req, res) => {
  await svc.ready.units()
  const q = req.valid.query
  res.json(await paginate(OrgUnit, unitFilter(q), q, { defaultSort: 'code', projection: HIDE }))
})
setupConfigRouter.get('/org-units/export.csv', validate({ query: unitQ }), async (req, res) => {
  await svc.ready.units()
  const cols: Col[] = [{ key: 'n', label: '#' }, { key: 'code', label: 'Unit Code' }, { key: 'name', label: 'Unit Name' }, { key: 'type', label: 'Unit Type' }, { key: 'parentUnit', label: 'Parent Unit' }, { key: 'headOfUnit', label: 'Head of Unit' }, { key: 'location', label: 'Location / City' }, { key: 'staffCount', label: 'Associated Staff' }, { key: 'managedAtms', label: 'Managed ATMs' }, { key: 'contactEmail', label: 'Email' }, { key: 'contactPhone', label: 'Phone' }, { key: 'status', label: 'Status' }]
  await exportCsv(res, 'organization-units', OrgUnit, unitFilter(req.valid.query), 'code', cols, (d) => ({ ...d }))
})
setupConfigRouter.get('/org-units/:code', async (req, res) => {
  await svc.ready.units()
  const d = await OrgUnit.findOne({ code: p(req.params.code).toUpperCase() }, HIDE).lean()
  if (!d) throw notFound('Organisation unit')
  res.json(d)
})
setupConfigRouter.post('/org-units', WRITE, validate({ body: unitBody }), async (req, res) => {
  res.status(201).json(await svc.createUnit(req.valid.body))
})
setupConfigRouter.patch('/org-units/:code', WRITE, validate({ body: unitPatch }), async (req, res) => {
  res.json(await svc.updateUnit(p(req.params.code), req.valid.body))
})
setupConfigRouter.delete('/org-units/:code', WRITE, async (req, res) => {
  res.json(await svc.deleteUnit(p(req.params.code)))
})

// ── Notification schedules (fixed keys read by the reminder jobs; per-day count + reference times) ──
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const scheduleBody = z
  .object({ perDay: z.number().int().min(0).max(12), times: z.array(z.string().regex(TIME_RE, 'Time as HH:MM (24-hour)')).max(12) })
  .strict()
  .superRefine((d, ctx) => {
    if (d.times.length !== d.perDay) ctx.addIssue({ code: 'custom', path: ['times'], message: `Give exactly ${d.perDay} time(s)` })
    if (new Set(d.times).size !== d.times.length) ctx.addIssue({ code: 'custom', path: ['times'], message: 'Times must be different' })
  })
setupConfigRouter.get('/notification-schedules', async (_req, res) => {
  await svc.ready.schedules()
  res.json({ items: await NotificationSchedule.find({}, HIDE).sort('key').lean() })
})
setupConfigRouter.get('/notification-schedules/export.csv', async (_req, res) => {
  await svc.ready.schedules()
  const cols: Col[] = [{ key: 'n', label: '#' }, { key: 'key', label: 'Key' }, { key: 'label', label: 'Schedule' }, { key: 'perDay', label: 'Per day' }, { key: 'times', label: 'Times' }]
  await exportCsv(res, 'notification-schedules', NotificationSchedule, {}, 'key', cols, (d) => ({ ...d, times: d.times.join(' / ') }))
})
setupConfigRouter.patch('/notification-schedules/:key', WRITE, validate({ body: scheduleBody }), async (req, res) => {
  res.json(await svc.updateSchedule(p(req.params.key), req.valid.body))
})

// ── Notification recipients (designated e-mail IDs of system mails, e.g. the daily approved-CBR digest) ──
const recipientsBody = z.object({ emails: z.array(z.string().trim().toLowerCase().email('Enter valid e-mail addresses').max(200)).max(50) }).strict()
setupConfigRouter.get('/notification-recipients', async (_req, res) => {
  res.json({ items: await svc.listRecipients() })
})
setupConfigRouter.put('/notification-recipients/:key', WRITE, validate({ body: recipientsBody }), async (req, res) => {
  res.json(await svc.updateRecipients(p(req.params.key), req.valid.body.emails))
})

// ── Complaint Type Master (client Complaint_Type_Master.xlsx) ───────────
// Rows are activated / deactivated, never deleted: complaints keep the category / type text they were raised with.
const ctBody = z
  .object({
    category: req('Category', 60),
    type: req('Complaint type', 100),
    flmRequired: z.boolean(),
    active: z.boolean().default(true),
    sortOrder: z.number().int().min(0).max(1_000_000).optional(),
    department: z.enum(DEPARTMENTS).optional(),
    engineerType: z.enum(ENGINEER_TYPES).optional(),
    /** UAT 15.12.2026: complaint priority "as per issue" (absent = the category default). */
    priority: z.enum(PRIORITIES).optional(),
  })
  .strict()
const ctPatch = ctBody.partial().extend({ typeId: z.string().optional() }).strict()
const ctQ = listQ.extend({ limit: z.coerce.number().int().min(1).max(200).default(200), category: z.string().max(60).optional(), active: z.enum(['true', 'false']).optional(), legacy: z.enum(['true', 'false']).optional() })
const ctFilter = (q: z.infer<typeof ctQ>) => ({
  ...pickFilters(q, ['category']),
  ...(q.active ? { active: q.active === 'true' } : {}),
  ...(q.legacy === 'true' ? { legacy: true } : q.legacy === 'false' ? { legacy: { $ne: true } } : {}),
  ...textFilter(q.q, ['typeId', 'category', 'type', 'department']),
})
setupConfigRouter.get('/complaint-types', validate({ query: ctQ }), async (req, res) => {
  const q = req.valid.query
  const page = await paginate(ComplaintType, ctFilter(q), q, { defaultSort: 'sortOrder', projection: HIDE })
  const categories = (await ComplaintType.distinct('category')).sort((a, b) => a.localeCompare(b))
  // priority: the stored value, else the category default (rows created before UAT 15.12.2026)
  const items = page.items.map((d) => ({ ...d, priority: d.priority ?? defaultPriority(d.category), priorityDefaulted: !d.priority }))
  res.json({ ...page, items, categories, departments: DEPARTMENTS, engineerTypes: ENGINEER_TYPES, priorities: PRIORITIES })
})
setupConfigRouter.get('/complaint-types/export.csv', validate({ query: ctQ }), async (req, res) => {
  const cols: Col[] = [{ key: 'n', label: 'S.N.' }, { key: 'typeId', label: 'ID' }, { key: 'category', label: 'Category' }, { key: 'type', label: 'Complaint Type' }, { key: 'flm', label: 'FLM Required' }, { key: 'department', label: 'Department' }, { key: 'engineerType', label: 'Engineer type' }, { key: 'status', label: 'Active' }]
  await exportCsv(res, 'complaint-types', ComplaintType, ctFilter(req.valid.query), 'sortOrder', cols, (d) => ({ ...d, flm: d.flmRequired ? 'Yes' : 'NO', status: d.active ? 'Yes' : 'No' }))
})
setupConfigRouter.get('/complaint-types/:id', async (req, res) => {
  const d = await ComplaintType.findOne({ typeId: p(req.params.id).toUpperCase() }, HIDE).lean()
  if (!d) throw notFound('Complaint type')
  res.json(d)
})
setupConfigRouter.post('/complaint-types', WRITE, validate({ body: ctBody }), async (req, res) => {
  res.status(201).json(await createComplaintType(req.valid.body))
})
setupConfigRouter.patch('/complaint-types/:id', WRITE, validate({ body: ctPatch }), async (req, res) => {
  const { typeId: _id, ...patch } = req.valid.body
  res.json(await updateComplaintType(p(req.params.id), patch))
})
