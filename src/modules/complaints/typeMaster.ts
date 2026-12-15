// Complaint Type Master (client sheet Complaint_Type_Master.xlsx, "Modification will be setup option"):
// Category → Complaint Type, with FLM Required, routing department and engineer type. Edited in Setup
// (/setup-config/complaint-types); read by GET /complaints/meta and by complaint create / edit validation.
// The 7 categories / 17 sub-categories used before the client master are kept as INACTIVE "legacy" rows, so complaints
// that already carry them still display and can still be edited (a complaint may keep its current value).
import mongoose, { Schema } from 'mongoose'
import { bumpCounter, nextId } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { escapeRegex } from '../../lib/pagination.js'
import { audit } from '../audit/service.js'
import { CATEGORIES as LEGACY_CATEGORIES, DEPARTMENT_FOR as LEGACY_DEPARTMENT_FOR, DEPARTMENTS, PRIORITIES, type Department, type Priority } from './model.js'

/** Engineer types as in Master Data › Engineer Type (site engineer mapping). */
export const ENGINEER_TYPES = ['ATM', 'Network', 'UPS'] as const
export type EngineerType = (typeof ENGINEER_TYPES)[number]

export type ComplaintTypeDoc = {
  typeId: string
  category: string
  type: string
  flmRequired: boolean
  active: boolean
  sortOrder: number
  department: Department
  engineerType: EngineerType
  /** Complaint priority "as per issue" (UAT 15.12.2026); absent on older rows → defaultPriority(category). */
  priority?: Priority
  /** Value used before the client master (kept inactive for old complaints). */
  legacy?: boolean
  updatedBy?: string
  createdAt?: Date
  updatedAt?: Date
}
const ComplaintTypeSchema = new Schema<ComplaintTypeDoc>(
  {
    typeId: { type: String, required: true, unique: true },
    category: { type: String, required: true, index: true },
    type: { type: String, required: true },
    flmRequired: { type: Boolean, required: true },
    active: { type: Boolean, default: true, index: true },
    sortOrder: { type: Number, default: 0 },
    department: { type: String, enum: DEPARTMENTS, required: true },
    engineerType: { type: String, enum: ENGINEER_TYPES, required: true },
    priority: { type: String, enum: PRIORITIES },
    legacy: Boolean,
    updatedBy: String,
  },
  { versionKey: false, timestamps: true },
)
ComplaintTypeSchema.index({ category: 1, type: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } })
export const ComplaintType = mongoose.model<ComplaintTypeDoc>('ComplaintType', ComplaintTypeSchema, 'complaint_types')

// ── Defaults ────────────────────────────────────────────────────────────
/** Client master, exact wording (incl. "Survillance"). [category, complaint type, FLM required] */
const CLIENT_MASTER: [string, string, boolean][] = [
  ...(
    [
      ['100 Denomination Cassette Issue', true], ['200 Denomination Cassette Issue', true], ['500 Denomination Cassette Issue', true], ['ATM Dispenser Issue', true],
      ['ATM Display Issue', true], ['ATM Keypad (EPP) Issue', true], ['ATM Machine Issue', true], ['ATM Presenter Issue', true], ['Slow TXN Processing Issue', true],
      ['ATM Software Issue', true], ['ATM Withdrawal Slip Issue', true], ['Card Reader Issue', true], ['Cassette Configuration Issue', true], ['Dispenser Shutter Issue', true],
      ['Duracell Battery Issue', true], ['Grouting Issue', false], ['Hard Disk Issue', true], ['Hood Lock Issue', true], ['ATM Shutter Issue', true], ['Printer Issue', true],
      ['RP Roll Issue', true], ['Routine Preventive Maintenance', true], ['ATM Shutter Tampering Issue', true], ['SNG Lock Issue', true], ['UPI Application Issue', true], ['White Card Issue', true],
    ] as [string, boolean][]
  ).map(([t, f]): [string, string, boolean] => ['ATM', t, f]),
  ['Branding', 'Branding Issue', false], ['Branding', 'Wall Stickers Issue', false], ['Branding', 'Lollipop Issue', false], ['Branding', 'Signage Board Issue', false],
  ...['DB Box Issue', 'Earthing Issue', 'Electrical Issue', 'MCB Issue', 'Power Supply Issue', 'Raw Power Issue', 'Timer Issue', 'Tubelight Issue'].map((t): [string, string, boolean] => ['Electrical', t, false]),
  ['General', 'ONTICO App Issue', false],
  ['Network', 'Network Flapping Issue', true], ['Network', 'Network Issue', true], ['Network', 'Router Issue', true], ['Network', 'V-SAT Issue', true],
  ['Survillance', 'Camera Issue', false],
  ['TIS', 'Lobby Door Issue', false], ['TIS', 'Main Door Issue', false],
  ['UPS', 'Battery Backup Issue', false], ['UPS', 'Isolation Transformer (IT) Issue', false], ['UPS', 'Stabilizer Issue', true], ['UPS', 'UPS Issue', true],
  // client's second sheet (EOD)
  ['EOD', 'EOD Docket', false], ['EOD', 'EOD Docket Number – Cash Stuck', false], ['EOD', 'EOD Cash Reconciliation', false],
]

/** Engineer type for a category: ATM → ATM, Network → Network, UPS & Electrical → UPS, others → ATM. */
export const defaultEngineerType = (category: string): EngineerType =>
  /^network/i.test(category) ? 'Network' : /^(ups|electrical)$/i.test(category) || /^power/i.test(category) ? 'UPS' : 'ATM'
const DEPARTMENT_BY_CATEGORY: Record<string, Department> = {
  ATM: 'Field Service', Electrical: 'Field Service', UPS: 'Field Service', Survillance: 'Field Service', TIS: 'Field Service', Branding: 'Field Service',
  Network: 'Network Operations', General: 'HD Team', EOD: 'Cash Management',
}
/** Routing department for a category of the client master (falls back to the pre-master mapping, then HD Team). */
export const defaultDepartment = (category: string): Department => DEPARTMENT_BY_CATEGORY[category] ?? LEGACY_DEPARTMENT_FOR[category] ?? 'HD Team'

/**
 * Priority of an issue category when the master row has none set (UAT 15.12.2026 "Priority as per issue"): ATM, Network,
 * UPS and Electrical stop or risk the ATM → High; EOD, TIS, surveillance and general → Medium; branding → Low.
 * Editable per row in Setup › Complaint Type Master.
 */
const PRIORITY_BY_CATEGORY: Record<string, Priority> = { ATM: 'High', Network: 'High', UPS: 'High', Electrical: 'High', EOD: 'Medium', TIS: 'Medium', Survillance: 'Medium', General: 'Medium', Branding: 'Low' }
export const defaultPriority = (category: string): Priority => PRIORITY_BY_CATEGORY[category] ?? 'Medium'
/** The priority a complaint of this master row gets. */
export const priorityOf = (row?: Pick<ComplaintTypeDoc, 'category' | 'priority'> | null, category = row?.category ?? ''): Priority => row?.priority ?? defaultPriority(category)

export const CLIENT_TYPE_COUNT = CLIENT_MASTER.length
export const DEFAULT_COMPLAINT_TYPES: Omit<ComplaintTypeDoc, 'updatedBy' | 'createdAt' | 'updatedAt'>[] = [
  ...CLIENT_MASTER.map(([category, type, flmRequired], i) => ({
    typeId: `CT-${String(i + 1).padStart(4, '0')}`, category, type, flmRequired, active: true, sortOrder: (i + 1) * 10, department: defaultDepartment(category), engineerType: defaultEngineerType(category),
  })),
  // pre-master values: inactive (not offered for new complaints), still valid on the complaints that carry them
  ...Object.entries(LEGACY_CATEGORIES).flatMap(([category, subs]) => subs.map((type) => ({ category, type }))).map(({ category, type }, i) => ({
    typeId: `CT-L${String(i + 1).padStart(2, '0')}`, category, type, flmRequired: true, active: false, legacy: true, sortOrder: 10_000 + (i + 1) * 10,
    department: LEGACY_DEPARTMENT_FOR[category] ?? 'HD Team', engineerType: defaultEngineerType(category),
  })),
]

// ── Readers ─────────────────────────────────────────────────────────────
const HIDE = { _id: 0 } as const
export type ComplaintTypeView = Omit<ComplaintTypeDoc, 'createdAt'>
export async function listComplaintTypes(filter: Record<string, unknown> = {}): Promise<ComplaintTypeView[]> {
  return ComplaintType.find(filter, { ...HIDE, createdAt: 0 }, sess()).sort({ sortOrder: 1, typeId: 1 }).lean<ComplaintTypeView[]>()
}
/** Today's meta shape: Record<category, type[]> from the ACTIVE rows, in master order. */
export function categoriesOf(rows: Pick<ComplaintTypeDoc, 'category' | 'type' | 'active'>[]) {
  const out: Record<string, string[]> = {}
  for (const r of rows) if (r.active) (out[r.category] ??= []).push(r.type)
  return out
}
export const findComplaintType = (category: string, type: string) =>
  ComplaintType.findOne({ category, type }, HIDE, sess()).collation({ locale: 'en', strength: 2 }).lean<ComplaintTypeDoc>()

/**
 * The master row a complaint may use. A new value must be an ACTIVE row; `current` (the complaint's stored pair) is
 * always accepted so complaints with legacy / deactivated values keep working.
 */
export async function assertComplaintType(category: string, type: string, current?: { category: string; subcategory: string }) {
  const row = await findComplaintType(category, type)
  if (current && current.category === category && current.subcategory === type) return row
  if (row?.active) return row
  const active = categoriesOf(await listComplaintTypes({ active: true }))
  if (!active[category]) throw badRequest(`Unknown category ${category}`, { categories: Object.keys(active) }, 'INVALID_CATEGORY')
  throw badRequest(row ? `Complaint type ${type} (${category}) is inactive` : `Unknown sub-category ${type} for ${category}`, { subcategories: active[category] }, 'INVALID_SUBCATEGORY')
}

// ── Setup › Complaint Type Master (writes: Super Admin / Admin, audited) ──
export type ComplaintTypeInput = { category: string; type: string; flmRequired: boolean; active?: boolean; sortOrder?: number; department?: Department; engineerType?: EngineerType; priority?: Priority }

async function assertNoDuplicate(category: string, type: string, exceptId?: string) {
  const dupe = await ComplaintType.findOne(
    { category: new RegExp(`^${escapeRegex(category)}$`, 'i'), type: new RegExp(`^${escapeRegex(type)}$`, 'i'), ...(exceptId ? { typeId: { $ne: exceptId } } : {}) },
    { typeId: 1 },
    sess(),
  ).lean()
  if (dupe) throw conflict(`${category} / ${type} already exists (${dupe.typeId})`, 'DUPLICATE', { typeId: dupe.typeId })
}

export async function createComplaintType(input: ComplaintTypeInput) {
  return withTransaction(async () => {
    const category = input.category.trim()
    const type = input.type.trim()
    await assertNoDuplicate(category, type)
    await bumpCounter('CT', CLIENT_TYPE_COUNT)
    const typeId = await nextId('CT', 4)
    const last = await ComplaintType.findOne({ legacy: { $ne: true } }, { sortOrder: 1 }, sess()).sort({ sortOrder: -1 }).lean()
    const [doc] = await ComplaintType.create(
      [{
        typeId, category, type, flmRequired: input.flmRequired, active: input.active ?? true, sortOrder: input.sortOrder ?? (last?.sortOrder ?? 0) + 10,
        department: input.department ?? defaultDepartment(category), engineerType: input.engineerType ?? defaultEngineerType(category), ...(input.priority ? { priority: input.priority } : {}), updatedBy: currentActor().name,
      }],
      sess(),
    )
    await audit({ category: 'workflow', entity: 'ComplaintType', ref: typeId, action: 'Complaint type created', after: doc!.toObject() })
    const { _id, ...view } = doc!.toObject()
    return view
  })
}

export async function updateComplaintType(typeId: string, patch: Partial<ComplaintTypeInput>) {
  return withTransaction(async () => {
    const doc = await ComplaintType.findOne({ typeId: typeId.toUpperCase() }, null, sess())
    if (!doc) throw notFound('Complaint type')
    const before = doc.toObject()
    const next = { ...patch, ...(patch.category !== undefined ? { category: patch.category.trim() } : {}), ...(patch.type !== undefined ? { type: patch.type.trim() } : {}) }
    if (next.category !== undefined || next.type !== undefined) await assertNoDuplicate(next.category ?? doc.category, next.type ?? doc.type, doc.typeId)
    for (const [k, v] of Object.entries(next)) if (v !== undefined) (doc as any)[k] = v
    if (!doc.isModified()) throw badRequest('Nothing changed', undefined, 'NO_CHANGE')
    doc.updatedBy = currentActor().name
    await doc.save(sess())
    const only = Object.keys(patch).filter((k) => (patch as any)[k] !== undefined)
    const action = only.length === 1 && only[0] === 'active' ? `Complaint type ${doc.active ? 'activated' : 'deactivated'}` : 'Complaint type updated'
    await audit({ category: 'workflow', entity: 'ComplaintType', ref: doc.typeId, action, before, after: doc.toObject() })
    const { _id, ...view } = doc.toObject()
    return view
  })
}
