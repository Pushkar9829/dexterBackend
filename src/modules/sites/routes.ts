import { Router, type Request } from 'express'
import { z } from 'zod'
import type { MasterAccess } from '../../config/constants.js'
import { notFound } from '../../lib/errors.js'
import { escapeRegex, paginate, paginationQuery, pickFilters, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { requireAction, requireMasterAccess } from '../../middleware/rbac.js'
import { BizProject } from '../projects/model.js'
import { requireInstall } from '../projects/roles.js'
import { assertLoiFree, saveProject } from '../projects/service.js'
import { LEGAL_DOCS, LEGAL_FINAL, LEGAL_UPLOAD, LEGAL_VERIFICATION, STEP_STATUSES, Site, TIS_WORK_STATUSES, TIS_WORKS, type TisWorkKey } from './model.js'
import { listProjection, projectSite } from './projection.js'
import * as svc from './service.js'
import { recomputeAll, recomputeSteps, stepReport } from './flow.js'
import { assignHandover, confirmTakeover, lifecycleRows, lifecycleStatusOf, mapCashRegister } from './lifecycle.js'
import { siteReport } from './report.js'

/**
 * Site Master (Master Data, spec §7–§12). Hidden from Operations / MIS / Field / Engineer / Franchisee / Sub-Admin
 * (MASTER_ACCESS 'none'). Finance sees the account part, Legal the legal part, Project Team the project part.
 * Write routes also need the role's global action right (Create / Edit / Approve).
 */
export const sitesRouter = Router()
type Part = Exclude<MasterAccess, 'none'>
const part = (req: Request) => (req as any).masterAccess as Part
const ALL_PARTS = ['project', 'finance', 'legal'] as const

const siteId = z.string().trim().regex(/^[A-Za-z0-9-]{4,40}$/, 'Site ID: letters, digits and - (4-40)')
const atmId = z.string().trim().regex(/^[A-Za-z0-9]{4,20}$/, 'ATM ID: letters and digits (4-20)')
const createBody = z.object({
  siteId,
  atmId,
  frId: z.string().trim().min(3).max(40),
  projectId: z.string().trim().max(40).optional(),
  projectType: z.string().trim().min(1).max(40),
  plan: z.string().trim().min(1).max(40),
  siteType: z.enum(['FFM', 'SF', 'CRA', 'BM']),
  machineType: z.string().trim().min(1).max(40),
  modelNo: z.string().trim().max(40).optional(),
  location: z.string().trim().min(2).max(200),
  address: z.string().trim().min(2).max(300),
  state: z.string().trim().min(2).max(60),
  district: z.string().trim().min(2).max(60),
  city: z.string().trim().min(2).max(60).optional(),
  pin: z.string().regex(/^\d{6}$/),
  investment: z.number().int().min(0).optional(),
  /** Site/LOI Number given at onboarding (spec §2, §4.4) — kept on the project overlay, unique when filled. */
  loiNumber: z.string().trim().min(3).max(40).optional(),
})
const baseUpdate = createBody.omit({ siteId: true, frId: true, loiNumber: true }).partial().extend({ operational: z.boolean().optional(), monthlyTxns: z.number().int().min(0).optional() }).strict()

const listQuery = paginationQuery.extend({
  frId: z.string().optional(),
  state: z.string().optional(),
  siteType: z.string().optional(),
  installation: z.enum(STEP_STATUSES).optional(),
  operational: z.enum(['true', 'false']).optional(),
})

sitesRouter.get('/', requireMasterAccess(...ALL_PARTS), validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query
  const filter = { ...pickFilters(q, ['frId', 'state', 'siteType', 'installation']), ...(q.operational ? { operational: q.operational === 'true' } : {}), ...textFilter(q.q, ['siteId', 'atmId', 'projectId', 'location', 'frId']) }
  const page = await paginate(Site, filter, q, { defaultSort: 'siteId', projection: listProjection(part(req)) })
  await svc.withAtmMapping(page.items)
  await svc.withStepOwners(page.items as never)
  const lois = new Map((await BizProject.find({ siteId: { $in: page.items.map((s) => s.siteId) } }, { siteId: 1, loiNumber: 1 }).lean()).map((p) => [p.siteId, p.loiNumber]))
  const overall = await lifecycleStatusOf(page.items as never)
  res.json({ ...page, access: part(req), items: page.items.map((s) => ({ ...projectSite(s, part(req)), loiNumber: lois.get(s.siteId) ?? '', lifecycleStatus: overall.get(s.siteId) })) })
})
/** Master Data overview / analytics — Admin and Project Head only ('full'). */
sitesRouter.get('/overview', requireMasterAccess(), async (_req, res) => {
  res.json(await svc.overview())
})
sitesRouter.get('/pending-activities', requireMasterAccess(...ALL_PARTS), validate({ query: z.object({ dept: z.enum(['Project', 'Legal', 'Finance', 'Operations', 'Technical']).optional(), frId: z.string().optional() }) }), async (req, res) => {
  res.json({ items: await svc.pendingActivities(req.valid.query, part(req)) })
})
/** Auto-fetch by ATM ID (§9.3): any module picking an ATM ID gets the site's basic info. */
// Site directory for every staff role (Operations / MIS / field / engineers need ATM → site resolution).
// Only non-confidential identity fields — no investment, accounts, legal or mapping data (Master Data stays restricted).
const DIRECTORY_FIELDS = { _id: 0, siteId: 1, atmId: 1, frId: 1, siteType: 1, machineType: 1, modelNo: 1, state: 1, district: 1, location: 1, operational: 1 } as const
sitesRouter.get('/directory', requireAction('View'), validate({ query: z.object({ q: z.string().optional(), frId: z.string().optional(), siteType: z.string().optional(), by: z.enum(['atm', 'site']).optional() }) }), async (req, res) => {
  const q = req.query as { q?: string; frId?: string; siteType?: string; by?: 'atm' | 'site' }
  const filter: Record<string, unknown> = {}
  if (q.frId) filter.frId = q.frId
  if (q.siteType) filter.siteType = q.siteType
  // UAT 07.12.2026 §5: an ATM ID field searches ATM IDs only and a Site ID field Site IDs only (no cross-matching)
  if (q.q && q.by) {
    const rx = new RegExp(`^${escapeRegex(q.q.trim())}`, 'i')
    filter[q.by === 'atm' ? 'atmId' : 'siteId'] = rx
  } else if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), 'i')
    filter.$or = [{ siteId: rx }, { atmId: rx }, { location: rx }]
  }
  res.json({ items: await Site.find(filter, DIRECTORY_FIELDS).sort({ siteId: 1 }).limit(5000).lean() })
})

sitesRouter.get('/by-atm/:atmId', requireMasterAccess(...ALL_PARTS), async (req, res) => {
  const s = await Site.findOne({ atmId: String(req.params.atmId).toUpperCase() }).lean()
  if (!s) throw notFound('Site')
  await svc.withAtmMapping([s])
  res.json(projectSite(s, part(req)))
})
// UAT 08.12 Part 5: site lifecycle dashboard (one row per site, department cells, filters)
sitesRouter.get('/lifecycle', requireMasterAccess(...ALL_PARTS), validate({ query: z.object({ frId: z.string().optional(), siteId: z.string().optional(), q: z.string().max(80).optional(), dept: z.string().max(40).optional(), executive: z.string().max(80).optional(), view: z.string().max(40).optional() }) }), async (req, res) => {
  const items = await lifecycleRows(req.query as Record<string, string>)
  res.json({ items, total: items.length })
})
// Site flow (08.12): every step re-derived from its owning module. Report (read-only) and re-check (forward-only save).
sitesRouter.post('/recompute-steps', requireMasterAccess(), requireAction('Edit'), async (_req, res) => {
  res.json(await recomputeAll())
})
sitesRouter.get('/:siteId/steps-check', requireMasterAccess(...ALL_PARTS), async (req, res) => {
  const siteId = String(req.params.siteId)
  const r = await stepReport(siteId)
  if (!r) throw notFound('Site')
  const [lifecycle] = await lifecycleRows({ siteId })
  res.json({ items: r, lifecycle: lifecycle ?? null })
})
// 09.12 Master Data › Site master › Full report: every module's record and one status-history timeline (read-only).
sitesRouter.get('/:siteId/report', requireMasterAccess(...ALL_PARTS), async (req, res) => {
  const r = await siteReport(String(req.params.siteId))
  if (!r) throw notFound('Site')
  res.json(r)
})
sitesRouter.post('/:siteId/recompute-steps', requireMasterAccess(...ALL_PARTS), requireAction('Edit'), async (req, res) => {
  const siteId = String(req.params.siteId)
  if (!(await Site.exists({ siteId }))) throw notFound('Site')
  const out = await recomputeSteps(siteId)
  res.json({ ...out, items: await stepReport(siteId) })
})
// UAT 08.12 §12 / §15 / §16: cash loading register, operations handover + takeover
sitesRouter.post('/:siteId/cash-register', requireMasterAccess(...ALL_PARTS), requireAction('Edit'), validate({ body: z.object({ remark: z.string().trim().max(300).optional() }) }), async (req, res) => {
  res.json({ site: await mapCashRegister(String(req.params.siteId), req.body.remark) })
})
sitesRouter.post('/:siteId/handover/assign', requireMasterAccess(...ALL_PARTS), requireAction('Edit'), validate({ body: z.object({ employeeId: z.string().trim().max(40).optional(), name: z.string().trim().min(2).max(80) }) }), async (req, res) => {
  res.json({ site: await assignHandover(String(req.params.siteId), req.body) })
})
sitesRouter.post('/:siteId/handover/takeover', requireMasterAccess(...ALL_PARTS), requireAction('Approve'), validate({ body: z.object({ checklist: z.record(z.string(), z.boolean()), remark: z.string().trim().max(300).optional() }) }), async (req, res) => {
  res.json({ site: await confirmTakeover(String(req.params.siteId), req.body.checklist, req.body.remark) })
})
sitesRouter.get('/:siteId', requireMasterAccess(...ALL_PARTS), async (req, res) => {
  const s = await Site.findOne({ siteId: String(req.params.siteId) }).lean()
  if (!s) throw notFound('Site')
  await svc.withAtmMapping([s])
  await svc.withStepOwners([s] as never)
  const loiNumber = (await BizProject.findOne({ siteId: s.siteId }, { loiNumber: 1 }).lean())?.loiNumber ?? ''
  res.json({ access: part(req), site: { ...projectSite(s, part(req)), loiNumber } })
})

// §6.1 master data creation: Onboarding Executive (functional role) or an authorized (full-access) user
sitesRouter.post('/', requireMasterAccess('project'), requireAction('Create'), requireInstall('CreateSite'), validate({ body: createBody }), async (req, res) => {
  const { loiNumber, ...input } = req.valid.body
  if (loiNumber) await assertLoiFree(loiNumber)
  const site = await svc.createSite(input)
  if (loiNumber) await saveProject(site.siteId, { loiNumber })
  res.status(201).json({ ...projectSite(site, part(req)), loiNumber: loiNumber ?? '' })
})
sitesRouter.patch('/:siteId', requireMasterAccess('project'), requireAction('Edit'), validate({ body: baseUpdate }), async (req, res) => {
  res.json(projectSite(await svc.updateSiteBase(String(req.params.siteId), req.valid.body), part(req)))
})

// ── Finance part ──
const accountBody = z.object({
  type: z.string().trim().min(2).max(20),
  bank: z.string().trim().min(2).max(80),
  holder: z.string().trim().min(2).max(150),
  accountNo: z.string().regex(/^\d{9,18}$/, 'Account number: 9-18 digits'),
  ifsc: z.string().regex(/^[A-Z]{4}[A-Z0-9]{7}$/, 'Invalid IFSC'),
  branch: z.string().trim().min(2).max(100),
})
sitesRouter.put('/:siteId/account', requireMasterAccess('finance'), requireAction('Edit'), validate({ body: accountBody }), async (req, res) => {
  res.json(projectSite(await svc.setAccount(String(req.params.siteId), req.valid.body), part(req)))
})
sitesRouter.post('/:siteId/account/settlement', requireMasterAccess('finance'), requireAction('Edit'), validate({ body: z.object({ status: z.enum(['Active', 'Pending', 'Stopped']), reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  res.json(projectSite(await svc.requestSettlementChange(String(req.params.siteId), req.valid.body.status, req.valid.body.reason), part(req)))
})
sitesRouter.post('/:siteId/account/settlement/decision', requireMasterAccess('finance'), requireAction('Approve'), validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), remark: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(projectSite(await svc.decideSettlementChange(String(req.params.siteId), req.valid.body.decision, req.valid.body.remark), part(req)))
})
sitesRouter.put('/:siteId/payout', requireMasterAccess('finance'), requireAction('Edit'), validate({ body: accountBody.pick({ bank: true, accountNo: true, ifsc: true }) }), async (req, res) => {
  res.status(202).json(projectSite(await svc.setPayout(String(req.params.siteId), req.valid.body), part(req)))
})
sitesRouter.post('/:siteId/payout/decision', requireMasterAccess('finance'), requireAction('Approve'), validate({ body: z.object({ decision: z.enum(['Approved', 'Rejected']), remark: z.string().max(300).optional() }) }), async (req, res) => {
  res.json(projectSite(await svc.decidePayout(String(req.params.siteId), req.valid.body.decision, req.valid.body.remark), part(req)))
})

// ── Project part ──
sitesRouter.put(
  '/:siteId/engineer',
  requireMasterAccess('project'),
  requireAction('Assign'),
  validate({ body: z.object({ engineerId: z.string().min(2).max(40), name: z.string().min(2).max(100), mobile: z.string().regex(/^[6-9]\d{9}$/), type: z.string().min(2).max(30) }) }),
  async (req, res) => {
    res.json(projectSite(await svc.setEngineer(String(req.params.siteId), req.valid.body), part(req)))
  },
)
sitesRouter.put(
  '/:siteId/manager',
  requireMasterAccess('project'),
  requireAction('Assign'),
  validate({ body: z.object({ managerId: z.string().min(2).max(40), name: z.string().min(2).max(100), empCode: z.string().max(40).default(''), mobile: z.string().regex(/^[6-9]\d{9}$/), email: z.string().email(), department: z.string().max(60).default(''), reportingManager: z.string().max(100).default('') }) }),
  async (req, res) => {
    res.json(projectSite(await svc.setManager(String(req.params.siteId), req.valid.body), part(req)))
  },
)
sitesRouter.put(
  '/:siteId/tis',
  requireMasterAccess('project'),
  requireAction('Edit'),
  validate({ body: z.object({ createdBy: z.string().min(1).max(60), otherName: z.string().max(100).optional(), responsible: z.string().min(2).max(100), createdOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), photos: z.number().int().min(0).max(100), verification: z.enum(['Pending', 'Verified', 'Rejected']).optional(), closedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), verifiedBy: z.string().max(100).optional(), remarks: z.string().max(500).optional(),
    model: z.enum(['Back Room', 'Cabinet']).optional(),
    sfr: z.object({ status: z.enum(['Pending', 'Done']), inspectedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), inspectedBy: z.string().max(100).optional(), reportFileId: z.string().max(80).optional(), reportName: z.string().max(200).optional(), vendor: z.string().max(100).optional(), remark: z.string().max(500).optional() }).optional(),
    // 'fabrication' was retired by the client (09.12.2026); older clients may still send it — dropped, not refused
    works: z.preprocess((v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'fabrication')) : v), z.record(z.enum(TIS_WORKS.map((w) => w.key) as [TisWorkKey, ...TisWorkKey[]]), z.object({ status: z.enum(TIS_WORK_STATUSES), vendor: z.string().max(100).optional(), remark: z.string().max(300).optional(), photoFileId: z.string().max(80).optional(), photoName: z.string().max(200).optional() }))).optional() }) }),
  async (req, res) => {
    res.json(projectSite(await svc.setTis(String(req.params.siteId), req.valid.body), part(req)))
  },
)

// ── Steps (every part, own department only) ──
sitesRouter.patch(
  '/:siteId/steps/:key',
  requireMasterAccess(...ALL_PARTS),
  requireAction('Edit'),
  validate({ body: z.object({ status: z.enum(STEP_STATUSES).optional(), assignedTo: z.string().max(100).optional(), remark: z.string().max(500).optional() }).strict() }),
  async (req, res) => {
    res.json(projectSite(await svc.updateStep(String(req.params.siteId), String(req.params.key), part(req), req.valid.body), part(req)))
  },
)

// ── Legal part ──
sitesRouter.patch(
  '/:siteId/legal/:doc',
  requireMasterAccess('legal'),
  requireAction('Edit'),
  validate({ params: z.object({ siteId: z.string(), doc: z.enum(LEGAL_DOCS) }), body: z.object({ upload: z.enum(LEGAL_UPLOAD).optional(), verification: z.enum(LEGAL_VERIFICATION).optional(), final: z.enum(LEGAL_FINAL).optional(), fileId: z.string().max(40).optional(), remark: z.string().max(500).optional() }).strict() }),
  async (req, res) => {
    res.json(projectSite(await svc.updateLegal(req.valid.params.siteId, req.valid.params.doc, req.valid.body), part(req)))
  },
)
