// Setup › Complaint Type Master (client Complaint_Type_Master.xlsx): seeded through ensureDefaults (insert-only), edited
// in Setup (/setup-config/complaint-types, Super Admin / Admin), read by GET /complaints/meta and enforced on complaint
// create / edit. Complaints carrying the pre-master categories keep working (legacy rows are inactive).
import { beforeAll, describe, expect, it } from 'vitest'
import { Complaint } from '../src/modules/complaints/model.js'
import { CLIENT_TYPE_COUNT, ComplaintType, DEFAULT_COMPLAINT_TYPES } from '../src/modules/complaints/typeMaster.js'
import { SetupSeedMark } from '../src/modules/setupcfg/model.js'
import { Site } from '../src/modules/sites/model.js'
import { ensureDefaults } from '../src/seed/ensureDefaults.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let admin: string, crm: string, ops: string, fr: string, frAtm: string
beforeAll(async () => {
  ;[admin, crm, ops, fr] = (await Promise.all([EMAIL.admin, EMAIL.subAdmin, EMAIL.ops, EMAIL.franchisee].map(async (e) => (await login(e)).token))) as [string, string, string, string]
  frAtm = (await Site.findOne({ frId: 'FR-UP-00305' }).lean())!.atmId
})
const raise = (body: Record<string, unknown>) => api().post(`${P}/complaints`).set(auth(fr)).send({ atmOrSite: frAtm, priority: 'High', title: 'Problem at the ATM', ...body })

describe('complaint type master: seed', () => {
  it('has the 53 client rows (exact wording) active and the 17 pre-master values inactive', async () => {
    expect(CLIENT_TYPE_COUNT).toBe(53)
    const rows = await ComplaintType.find({}, { _id: 0 }).sort({ sortOrder: 1 }).lean()
    const client = rows.filter((r) => !r.legacy)
    const legacy = rows.filter((r) => r.legacy)
    expect(client).toHaveLength(53)
    expect(client.every((r) => r.active)).toBe(true)
    expect(legacy).toHaveLength(17)
    expect(legacy.every((r) => !r.active)).toBe(true)
    const count = (c: string) => client.filter((r) => r.category === c).length
    expect([count('ATM'), count('Branding'), count('Electrical'), count('General'), count('Network'), count('Survillance'), count('TIS'), count('UPS'), count('EOD')]).toEqual([26, 4, 8, 1, 4, 1, 2, 4, 3])
    const row = (c: string, t: string) => client.find((r) => r.category === c && r.type === t)!
    expect(row('ATM', 'Grouting Issue')).toMatchObject({ flmRequired: false, department: 'Field Service', engineerType: 'ATM' })
    expect(row('ATM', 'ATM Keypad (EPP) Issue')).toMatchObject({ flmRequired: true, typeId: 'CT-0006' })
    expect(row('Network', 'V-SAT Issue')).toMatchObject({ flmRequired: true, department: 'Network Operations', engineerType: 'Network' })
    expect(row('UPS', 'Stabilizer Issue')).toMatchObject({ flmRequired: true, department: 'Field Service', engineerType: 'UPS' })
    expect(row('UPS', 'Isolation Transformer (IT) Issue')).toMatchObject({ flmRequired: false })
    expect(row('Electrical', 'MCB Issue')).toMatchObject({ flmRequired: false, engineerType: 'UPS', department: 'Field Service' })
    expect(row('General', 'ONTICO App Issue')).toMatchObject({ department: 'HD Team', engineerType: 'ATM' })
    expect(row('Survillance', 'Camera Issue')).toMatchObject({ flmRequired: false, department: 'Field Service' })
    expect(row('EOD', 'EOD Docket Number – Cash Stuck')).toMatchObject({ flmRequired: false, department: 'Cash Management' })
  })

  it('ensureDefaults is insert-only: a second run, an edited row or a deleted row is never touched', async () => {
    expect((await ensureDefaults()).inserted.filter((x) => x.startsWith('complaintType:'))).toEqual([])
    await ComplaintType.updateOne({ typeId: 'CT-0001' }, { flmRequired: false })
    await ComplaintType.deleteOne({ typeId: 'CT-0002' })
    await SetupSeedMark.deleteMany({ _id: /^ensure:complaintType:/ })
    const r = await ensureDefaults()
    expect(r.inserted).toContain('complaintType:CT-0002') // markers gone (= older database): the missing row comes back once
    expect(r.kept).toContain('complaintType:CT-0001')
    expect((await ComplaintType.findOne({ typeId: 'CT-0001' }).lean())!.flmRequired).toBe(false)
    await ComplaintType.deleteOne({ typeId: 'CT-0002' })
    expect((await ensureDefaults()).inserted).toEqual([]) // marked now: a deleted row is not brought back
    // restore for the tests below
    await ComplaintType.updateOne({ typeId: 'CT-0001' }, { flmRequired: true })
    await ComplaintType.create({ ...DEFAULT_COMPLAINT_TYPES[1]!, updatedBy: 'System' })
  })
})

describe('GET /complaints/meta', () => {
  it('returns the active categories in the old shape plus the rows with FLM / department / engineer type', async () => {
    const m = (await api().get(`${P}/complaints/meta`).set(auth(fr))).body
    expect(Object.keys(m.categories)).toEqual(['ATM', 'Branding', 'Electrical', 'General', 'Network', 'Survillance', 'TIS', 'UPS', 'EOD'])
    expect(m.categories.ATM).toHaveLength(26)
    expect(m.categories.Network).toEqual(['Network Flapping Issue', 'Network Issue', 'Router Issue', 'V-SAT Issue'])
    expect(m.categories['Power & UPS']).toBeUndefined()
    expect(m.types).toHaveLength(53)
    expect(m.types.find((t: any) => t.type === 'Grouting Issue')).toEqual({ typeId: 'CT-0016', category: 'ATM', type: 'Grouting Issue', flmRequired: false, department: 'Field Service', engineerType: 'ATM', priority: 'High' }) // priority: UAT 15.12.2026 (category default)
    expect(m.types.find((t: any) => t.type === 'Router Issue')).toMatchObject({ flmRequired: true, engineerType: 'Network' })
    expect(m.legacyCategories['Power & UPS']).toEqual(['Battery failure', 'UPS alarm', 'Mains power outage'])
  })
})

describe('Setup › Complaint Type Master routes', () => {
  it('lists with filters; only Super Admin / Admin may change; add, edit, deactivate (no delete)', async () => {
    const all = (await api().get(`${P}/setup-config/complaint-types?legacy=false`).set(auth(ops))).body
    expect(all.total).toBe(53)
    expect(all.items[0]).toMatchObject({ typeId: 'CT-0001', category: 'ATM', type: '100 Denomination Cassette Issue' })
    expect(all.engineerTypes).toEqual(['ATM', 'Network', 'UPS'])
    expect((await api().get(`${P}/setup-config/complaint-types?category=UPS&q=stabil`).set(auth(ops))).body.items.map((x: any) => x.type)).toEqual(['Stabilizer Issue'])
    expect((await api().get(`${P}/setup-config/complaint-types`).set(auth(fr))).status).toBe(403)

    expect((await api().post(`${P}/setup-config/complaint-types`).set(auth(ops)).send({ category: 'ATM', type: 'Anti-skimmer Issue', flmRequired: true })).status).toBe(403)
    expect((await api().post(`${P}/setup-config/complaint-types`).set(auth(admin)).send({ category: 'atm', type: 'grouting issue', flmRequired: true })).body.error.code).toBe('DUPLICATE')
    const c = await api().post(`${P}/setup-config/complaint-types`).set(auth(admin)).send({ category: 'ATM', type: 'Anti-skimmer Issue', flmRequired: true })
    expect(c.status).toBe(201)
    expect(c.body).toMatchObject({ typeId: 'CT-0054', active: true, department: 'Field Service', engineerType: 'ATM' })
    const e = await api().patch(`${P}/setup-config/complaint-types/CT-0054`).set(auth(admin)).send({ flmRequired: false, engineerType: 'UPS' })
    expect(e.body).toMatchObject({ flmRequired: false, engineerType: 'UPS' })
    expect((await api().patch(`${P}/setup-config/complaint-types/CT-0054`).set(auth(admin)).send({ flmRequired: false })).body.error.code).toBe('NO_CHANGE')
    expect((await api().delete(`${P}/setup-config/complaint-types/CT-0054`).set(auth(admin))).status).toBe(404)

    const meta1 = (await api().get(`${P}/complaints/meta`).set(auth(fr))).body
    expect(meta1.types.find((t: any) => t.typeId === 'CT-0054')).toMatchObject({ flmRequired: false, engineerType: 'UPS' })
    expect((await api().patch(`${P}/setup-config/complaint-types/CT-0054`).set(auth(admin)).send({ active: false })).body.active).toBe(false)
    expect((await api().get(`${P}/complaints/meta`).set(auth(fr))).body.categories.ATM).not.toContain('Anti-skimmer Issue')
    expect((await raise({ category: 'ATM', subcategory: 'Anti-skimmer Issue' })).body.error.code).toBe('INVALID_SUBCATEGORY')
  })
})

describe('complaints against the master', () => {
  it('create accepts active rows only (canonical spelling, department from the row)', async () => {
    const ok = await raise({ category: 'eod', subcategory: 'eod cash reconciliation' })
    expect(ok.status).toBe(201)
    expect(ok.body).toMatchObject({ category: 'EOD', subcategory: 'EOD Cash Reconciliation', department: 'Cash Management' })
    expect((await raise({ category: 'UPS', subcategory: 'UPS Issue', flm: 'Done' })).body).toMatchObject({ department: 'Field Service', flm: 'Done', component: 'UPS unit · APC 2kVA' })
    expect((await raise({ category: 'Power & UPS', subcategory: 'Battery failure' })).body.error.code).toBe('INVALID_CATEGORY') // legacy value: not for new complaints
    expect((await raise({ category: 'Network', subcategory: 'Router fault' })).body.error.code).toBe('INVALID_SUBCATEGORY')
    expect((await raise({ category: 'Network', subcategory: 'Camera Issue' })).body.error.code).toBe('INVALID_SUBCATEGORY')
  })

  it('a complaint with a legacy category still reads and patches; moving it to a master type works, back to legacy does not', async () => {
    const old = (await raise({ category: 'Network', subcategory: 'Router Issue' })).body
    await Complaint.updateOne({ complaintId: old.complaintId }, { category: 'Power & UPS', subcategory: 'Battery failure', department: 'HD Team' }) // as stored before the master
    const id = old.complaintId
    expect((await api().get(`${P}/complaints/${id}`).set(auth(crm))).body).toMatchObject({ category: 'Power & UPS', subcategory: 'Battery failure' })
    const t = await api().patch(`${P}/complaints/${id}`).set(auth(crm)).send({ title: 'Battery drains overnight', category: 'Power & UPS', subcategory: 'Battery failure', reason: 'Clearer title' })
    expect(t.status).toBe(200)
    expect(t.body).toMatchObject({ title: 'Battery drains overnight', category: 'Power & UPS', subcategory: 'Battery failure', department: 'HD Team' })
    expect((await api().patch(`${P}/complaints/${id}`).set(auth(crm)).send({ subcategory: 'UPS alarm', reason: 'Other legacy value' })).body.error.code).toBe('INVALID_CATEGORY')
    const m = await api().patch(`${P}/complaints/${id}`).set(auth(crm)).send({ category: 'UPS', subcategory: 'Battery Backup Issue', reason: 'Moved to the client master' })
    expect(m.status).toBe(200)
    expect(m.body).toMatchObject({ category: 'UPS', subcategory: 'Battery Backup Issue', department: 'Field Service' })
    // the seeded demo complaints (pre-master categories) still list
    const list = (await api().get(`${P}/complaints?category=Network`).set(auth(crm))).body
    expect(list.items.length).toBeGreaterThan(0)
  })
})
