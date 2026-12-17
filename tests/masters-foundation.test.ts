// Masters step 1 (dynamic dropdowns): registry, insert-only seed of today's values, /masters API + rights,
// assertMaster semantics, and the worked example (Site Closure reasons read from the 'closureReasons' master).
import { beforeAll, describe, expect, it } from 'vitest'
import { assertMaster, invalidateMasters, masterOptions } from '../src/lib/masters.js'
import { Category } from '../src/modules/categories/model.js'
import { CLOSURE_REASONS } from '../src/modules/closure/model.js'
import { COURIER_COMPANIES } from '../src/modules/courier/model.js'
import { MASTER_DEFS, masterDef, seedOptions } from '../src/modules/masters/registry.js'
import { ensureMasterSeeded, resetMasterSeedMemo, seedMarkId, seedMasters } from '../src/modules/masters/seed.js'
import { SetupSeedMark } from '../src/modules/setupcfg/model.js'
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()
let t: Record<'admin' | 'ph' | 'ops' | 'fr', string>
let sites: string[] = []
const code = async (key: string, value: string) => (await masterOptions(key)).find((o) => o.value === value)!.code

beforeAll(async () => {
  const [admin, ph, ops, fr] = await Promise.all([login(EMAIL.admin), login(EMAIL.projectHead), login(EMAIL.ops), login(EMAIL.franchisee)])
  t = { admin: admin.token, ph: ph.token, ops: ops.token, fr: fr.token }
  sites = (await Site.find({}, { siteId: 1 }).sort('siteId').limit(4).lean()).map((s) => s.siteId)
})

describe('registry', () => {
  it('unique keys, every editable key has a seed or is a pre-existing Category key, sections valid', () => {
    const keys = MASTER_DEFS.map((d) => d.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys.length).toBeGreaterThan(200)
    for (const d of MASTER_DEFS) expect(d.seed.length > 0 || !!d.legacy, d.key).toBe(true)
    // the 15 Category keys of before stay
    for (const k of ['projectTypes', 'plans', 'siteTypes', 'settlementTypes', 'machineTypes', 'engineerTypes', 'tisCreatedBy', 'banks', 'bankBranches', 'craAgencies', 'vendors', 'states', 'districts', 'cities', 'payeeAccounts'])
      expect(masterDef(k), k).toBeTruthy()
  })
  it("seeds are today's values exactly", () => {
    expect(seedOptions(masterDef('closureReasons')!).map((o) => o.value)).toEqual([...CLOSURE_REASONS])
    expect(seedOptions(masterDef('couriers')!).map((o) => o.value)).toEqual([...COURIER_COMPANIES])
    expect(seedOptions(masterDef('closureReasons')!).find((o) => o.value === 'Other')!.locked).toBe(true)
    expect(seedOptions(masterDef('couriers')!).filter((o) => o.locked).map((o) => o.value)).toEqual(['Hand Delivery', 'By Hand'])
  })
})

describe('insert-only seed', () => {
  it('rows are in the database with the seed order; a second run is a no-op', async () => {
    const rows = await Category.find({ key: 'closureReasons' }).sort('sort').lean()
    expect(rows.map((r) => r.value)).toEqual([...CLOSURE_REASONS])
    expect(rows.every((r) => r.seeded && r.active)).toBe(true)
    expect(rows.find((r) => r.value === 'Other')!.locked).toBe(true)
    const again = await seedMasters()
    expect(again).toEqual({ keys: [], rows: 0 })
    expect(await Category.countDocuments({ key: 'closureReasons' })).toBe(CLOSURE_REASONS.length)
  })
  it('deactivated stays deactivated and a deleted value is never re-inserted', async () => {
    const c = await code('broadcastTypes', 'Festival Greeting')
    expect((await api().patch(`${P}/masters/broadcastTypes/${c}`).set(auth(t.admin)).send({ active: false })).status).toBe(200)
    await Category.deleteOne({ key: 'broadcastTypes', value: 'Training Notice' })
    await seedMasters()
    expect((await Category.findOne({ key: 'broadcastTypes', code: c }).lean())!.active).toBe(false)
    expect(await Category.exists({ key: 'broadcastTypes', value: 'Training Notice' })).toBeNull()
  })
  it('a key without a marker is seeded on first read (lazy), back-filling stored values as inactive', async () => {
    const key = 'closureReasons'
    const { SiteClosure } = await import('../src/modules/closure/model.js')
    await SiteClosure.collection.insertOne({ closureId: 'CLS-LEGACY', siteId: 'X', reason: 'Old legacy reason', status: 'Closed' })
    await Category.deleteMany({ key })
    await SetupSeedMark.deleteOne({ _id: seedMarkId(key) })
    resetMasterSeedMemo()
    invalidateMasters()
    const opts = await masterOptions(key)
    expect(opts.filter((o) => o.active).map((o) => o.value)).toEqual([...CLOSURE_REASONS])
    const legacy = opts.find((o) => o.value === 'Old legacy reason')!
    expect(legacy.active).toBe(false)
    expect(legacy.meta).toMatchObject({ legacy: true })
    expect(await ensureMasterSeeded(masterDef(key)!)).toBe(0)
    await SiteClosure.deleteOne({ closureId: 'CLS-LEGACY' })
  })
  it('seedRev tops up a key seeded earlier: new seed values inserted once, admin rows untouched', async () => {
    const key = 'banks'
    const def = masterDef(key)!
    await Category.deleteMany({ key })
    await Category.create({ key, code: 'BNK-9001', name: 'HDFC Bank', value: 'HDFC Bank', active: false })
    await Category.create({ key, code: 'BNK-9002', name: 'My Local Bank', value: 'My Local Bank', active: true })
    await SetupSeedMark.deleteOne({ _id: seedMarkId(key, def.seedRev) })
    await SetupSeedMark.updateOne({ _id: seedMarkId(key) }, { $set: { at: new Date() } }, { upsert: true }) // seeded before (rev 1)
    resetMasterSeedMemo()
    await seedMasters()
    invalidateMasters()
    const opts = await masterOptions(key)
    expect(opts.find((o) => o.value === 'State Bank of India')?.active).toBe(true)
    expect(opts.find((o) => o.value === 'HDFC Bank')?.active).toBe(false) // deactivated stays deactivated
    expect(opts.filter((o) => o.value === 'HDFC Bank')).toHaveLength(1)
    expect(opts.find((o) => o.value === 'My Local Bank')?.active).toBe(true)
    const n = opts.length
    resetMasterSeedMemo()
    await seedMasters()
    invalidateMasters()
    expect((await masterOptions(key)).length).toBe(n)
  })
})

describe('/masters API: reads, rights, locked rules', () => {
  it('any signed-in user reads active options; inactive only for editors with ?all=1', async () => {
    const fr = await api().get(`${P}/masters/broadcastTypes`).query({ all: 1 }).set(auth(t.fr))
    expect(fr.status).toBe(200)
    expect(fr.body.canEdit).toBe(false)
    expect(fr.body.options.map((o: any) => o.value)).not.toContain('Festival Greeting')
    const ad = await api().get(`${P}/masters/broadcastTypes`).query({ all: 1 }).set(auth(t.admin))
    expect(ad.body.canEdit).toBe(true)
    expect(ad.body.options.find((o: any) => o.value === 'Festival Greeting').active).toBe(false)
    const sum = await api().get(`${P}/masters`).query({ summary: 1 }).set(auth(t.admin))
    expect(sum.body.masters.length).toBe(MASTER_DEFS.length)
    expect(sum.body.masters[0].options).toBeUndefined()
    const some = await api().get(`${P}/masters`).query({ keys: 'closureReasons,couriers' }).set(auth(t.ops))
    expect(some.body.masters.map((m: any) => m.key)).toEqual(['couriers', 'closureReasons'])
    expect((await api().get(`${P}/masters/nope`).set(auth(t.admin))).status).toBe(400)
  })
  it('writes need system.categories rights', async () => {
    expect((await api().post(`${P}/masters/broadcastTypes`).set(auth(t.ops)).send({ label: 'Ops type' })).status).toBe(403)
    expect((await api().post(`${P}/masters/broadcastTypes`).set(auth(t.fr)).send({ label: 'FR type' })).status).toBe(403)
    const c = await code('broadcastTypes', 'Announcement')
    expect((await api().patch(`${P}/masters/broadcastTypes/${c}`).set(auth(t.ops)).send({ label: 'X' })).status).toBe(403)
    expect((await api().get(`${P}/masters/broadcastTypes/export.csv`).set(auth(t.ops))).status).toBe(403)
  })
  it('add, duplicate, rename keeps the stored value, reorder, import, export, usage', async () => {
    const add = await api().post(`${P}/masters/broadcastTypes`).set(auth(t.admin)).send({ label: 'Holiday Notice' })
    expect(add.status).toBe(201)
    expect(add.body).toMatchObject({ value: 'Holiday Notice', label: 'Holiday Notice', active: true, locked: false })
    expect((await api().post(`${P}/masters/broadcastTypes`).set(auth(t.admin)).send({ label: 'holiday notice' })).status).toBe(409)
    const ren = await api().patch(`${P}/masters/broadcastTypes/${add.body.code}`).set(auth(t.admin)).send({ label: 'Holiday / Leave Notice' })
    expect(ren.body).toMatchObject({ value: 'Holiday Notice', label: 'Holiday / Leave Notice' })
    const ro = await api().post(`${P}/masters/broadcastTypes/reorder`).set(auth(t.admin)).send({ codes: [add.body.code] })
    expect(ro.status).toBe(200)
    expect(ro.body.options[0].value).toBe('Holiday Notice')
    const imp = await api().post(`${P}/masters/broadcastTypes/import`).set(auth(t.admin)).send({ rows: [{ label: 'Holiday Notice' }, { label: 'Audit Notice' }] })
    expect(imp.body).toEqual({ added: 1, skipped: 1 })
    const csv = await api().get(`${P}/masters/broadcastTypes/export.csv`).set(auth(t.admin))
    expect(csv.status).toBe(200)
    expect(csv.text.split('\n')[0]).toBe('value,label,parent,description,active,locked,sort')
    expect(csv.text).toContain('Holiday Notice,Holiday / Leave Notice')
    const audit = await api().get(`${P}/masters/broadcastTypes/${add.body.code}/usage`).set(auth(t.admin))
    expect(audit.body).toMatchObject({ value: 'Holiday Notice', total: 0 })
  })
  it('locked values cannot be deactivated; fixed lists accept no new values but labels can be renamed', async () => {
    const other = await code('closureReasons', 'Other')
    const off = await api().patch(`${P}/masters/closureReasons/${other}`).set(auth(t.admin)).send({ active: false })
    expect(off.status).toBe(409)
    expect(off.body.error.code).toBe('MASTER_LOCKED')
    const ren = await api().patch(`${P}/masters/closureReasons/${other}`).set(auth(t.admin)).send({ label: 'Other (describe)' })
    expect(ren.body).toMatchObject({ value: 'Other', label: 'Other (describe)', locked: true })
    const fixed = MASTER_DEFS.find((d) => d.codesLocked && !d.legacy)!
    expect((await api().post(`${P}/masters/${fixed.key}`).set(auth(t.admin)).send({ label: 'New code' })).body.error.code).toBe('MASTER_FIXED')
    const fc = (await masterOptions(fixed.key))[0]!
    expect((await api().patch(`${P}/masters/${fixed.key}/${fc.code}`).set(auth(t.admin)).send({ active: false })).status).toBe(409)
    expect((await api().patch(`${P}/masters/${fixed.key}/${fc.code}`).set(auth(t.admin)).send({ label: `${fc.label} (renamed)` })).body.value).toBe(fc.value)
    // the old Categories routes follow the same rules
    expect((await api().post(`${P}/categories/siteTypes`).set(auth(t.admin)).send({ code: 'NEW', name: 'New model' })).status).toBe(409)
    expect((await api().patch(`${P}/masters/closureReasons/${other}`).set(auth(t.admin)).send({ value: 'X' })).status).toBe(400) // value never changes
  })
})

describe('assertMaster', () => {
  it('active ok, inactive rejected, unchanged stored inactive ok, locked ok, case canonicalised, unknown rejected', async () => {
    expect(await assertMaster('broadcastTypes', 'Announcement')).toBe('Announcement')
    expect(await assertMaster('broadcastTypes', 'announcement')).toBe('Announcement')
    expect(await assertMaster('broadcastTypes', undefined)).toBeUndefined()
    await expect(assertMaster('broadcastTypes', 'Festival Greeting')).rejects.toMatchObject({ status: 400, code: 'MASTER_VALUE' })
    expect(await assertMaster('broadcastTypes', 'Festival Greeting', { allowStored: 'Festival Greeting' })).toBe('Festival Greeting')
    await expect(assertMaster('broadcastTypes', 'Festival Greeting', { allowStored: 'Announcement' })).rejects.toMatchObject({ code: 'MASTER_VALUE' })
    await expect(assertMaster('broadcastTypes', 'Never heard of it')).rejects.toMatchObject({ code: 'MASTER_VALUE' })
    expect(await assertMaster('couriers', 'By Hand')).toBe('By Hand')
  })
})

describe('worked example: Site Closure reasons', () => {
  let closureId = ''
  it('a value the admin adds is accepted and listed in /site-closures/meta', async () => {
    const add = await api().post(`${P}/masters/closureReasons`).set(auth(t.admin)).send({ label: 'Highway widening' })
    expect(add.status).toBe(201)
    const meta = await api().get(`${P}/site-closures/meta`).set(auth(t.ph))
    expect(meta.body.reasons).toContain('Highway widening')
    expect(meta.body.reasonOptions.find((o: any) => o.value === 'Other').label).toBe('Other (describe)')
    const r = await api().post(`${P}/site-closures`).set(auth(t.ph)).send({ ref: sites[0], reason: 'Highway widening', closureDate: '2026-12-10' })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    closureId = r.body.closureId
    const use = await api().get(`${P}/masters/closureReasons/${add.body.code}/usage`).set(auth(t.admin))
    expect(use.body.total).toBe(1)
  })
  it('an inactive value is rejected on create; the unchanged stored value is accepted on edit', async () => {
    const hw = await code('closureReasons', 'Highway widening')
    const reloc = await code('closureReasons', 'Site relocation')
    await api().patch(`${P}/masters/closureReasons/${hw}`).set(auth(t.admin)).send({ active: false })
    await api().patch(`${P}/masters/closureReasons/${reloc}`).set(auth(t.admin)).send({ active: false })
    const meta = await api().get(`${P}/site-closures/meta`).set(auth(t.ph))
    expect(meta.body.reasons).not.toContain('Site relocation')
    const bad = await api().post(`${P}/site-closures`).set(auth(t.ph)).send({ ref: sites[1], reason: 'Site relocation', closureDate: '2026-12-10' })
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('MASTER_VALUE')
    const same = await api().patch(`${P}/site-closures/${closureId}`).set(auth(t.ph)).send({ reason: 'Highway widening', remarks: 'edited later' })
    expect(same.status, JSON.stringify(same.body)).toBe(200)
    const other = await api().patch(`${P}/site-closures/${closureId}`).set(auth(t.ph)).send({ reason: 'Site relocation' })
    expect(other.status).toBe(400)
    expect((await api().patch(`${P}/site-closures/${closureId}`).set(auth(t.ph)).send({ reason: 'Agreement termination' })).status).toBe(200)
    // the reserved "Other" still needs details
    expect((await api().patch(`${P}/site-closures/${closureId}`).set(auth(t.ph)).send({ reason: 'Other' })).body.error.code).toBe('REASON_REQUIRED')
  })
})

describe('dak masters façade', () => {
  it('/courier/meta and /courier/masters read the couriers master; values added there land in the master', async () => {
    const add = await api().post(`${P}/courier/masters`).set(auth(t.ops)).send({ kind: 'courier', value: 'Shree Maruti Courier' })
    expect(add.status).toBe(201)
    expect((await masterOptions('couriers')).find((o) => o.value === 'Shree Maruti Courier')!.active).toBe(true)
    const dtdc = await code('couriers', 'DTDC')
    await api().patch(`${P}/masters/couriers/${dtdc}`).set(auth(t.admin)).send({ active: false })
    const meta = await api().get(`${P}/courier/meta`).set(auth(t.ops))
    expect(meta.body.courierCompanies).toContain('Shree Maruti Courier')
    expect(meta.body.courierCompanies).not.toContain('DTDC')
    const m = await api().get(`${P}/courier/masters/courier`).set(auth(t.ops))
    expect(m.body.added).toEqual(['Shree Maruti Courier'])
  })
})

describe('per-list filter (MasterDef.tags) and hideOnForm', () => {
  it('masterOptions / assertMaster filter by the meta tag; an untagged value applies to every list', async () => {
    const f = { field: 'lists', value: 'acChange' }
    const vals = (await masterOptions('financeDocTypes', { filter: f })).map((o) => o.value)
    expect(vals).toEqual(['Cancelled Cheque', 'Bank Statement', 'PAN Card Copy', 'Passbook Copy', 'Branch NOC Letter'])
    expect(await assertMaster('financeDocTypes', 'Passbook Copy', { filter: f })).toBe('Passbook Copy')
    await expect(assertMaster('financeDocTypes', 'Voter ID', { filter: f })).rejects.toMatchObject({ code: 'MASTER_VALUE' })
    expect(await assertMaster('financeDocTypes', 'Voter ID', { filter: f, allowStored: 'Voter ID' })).toBe('Voter ID') // stored value on edit
    const add = await api().post(`${P}/masters/financeDocTypes`).set(auth(t.admin)).send({ label: 'Board Resolution Copy' })
    expect(add.status).toBe(201)
    expect(await assertMaster('financeDocTypes', 'Board Resolution Copy', { filter: f })).toBe('Board Resolution Copy') // untagged → every list
    const tag = await api().patch(`${P}/masters/financeDocTypes/${add.body.code}`).set(auth(t.admin)).send({ meta: { lists: ['accountOpening'] } })
    expect(tag.body.meta).toMatchObject({ lists: ['accountOpening'] })
    await expect(assertMaster('financeDocTypes', 'Board Resolution Copy', { filter: f })).rejects.toMatchObject({ code: 'MASTER_VALUE' })
    expect(await assertMaster('financeDocTypes', 'Board Resolution Copy', { filter: { field: 'lists', value: 'accountOpening' } })).toBe('Board Resolution Copy')
    const reg = await api().get(`${P}/masters/financeDocTypes`).set(auth(t.ops))
    expect(reg.body.tags.field).toBe('lists')
    expect(reg.body.tags.options.map((o: any) => o.value)).toContain('vendorKyc')
  })
  it('hideOnForm is a meta flag the admin toggles; the value stays active and valid on the server', async () => {
    const opts = await masterOptions('legalOtherCategories')
    expect(opts.filter((o) => o.meta?.hideOnForm).map((o) => o.value).sort()).toEqual(['Bank Mandate', 'Board Resolution', 'Legal Notice', 'MF Agreement', 'Power of Attorney', 'SMF Agreement'])
    expect((await masterOptions('cbNatureOfIncident')).find((o) => o.value === 'Chargeback Raised')!.meta).toMatchObject({ hideOnForm: true })
    const c = await code('legalOtherCategories', 'Indemnity Bond')
    const r = await api().patch(`${P}/masters/legalOtherCategories/${c}`).set(auth(t.admin)).send({ meta: { hideOnForm: true } })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ active: true, meta: { hideOnForm: true } })
    expect(await assertMaster('legalOtherCategories', 'Indemnity Bond')).toBe('Indemnity Bond')
    expect((await api().patch(`${P}/masters/legalOtherCategories/${c}`).set(auth(t.admin)).send({ meta: { hideOnForm: false } })).body.meta.hideOnForm).toBe(false)
  })
  it('seedRev fills seed meta flags an existing row lacks, never one the admin set', async () => {
    const key = 'legalOtherCategories'
    const def = masterDef(key)!
    await Category.updateOne({ key, value: 'Bank Mandate' }, { $unset: { meta: 1 } })
    await Category.updateOne({ key, value: 'Power of Attorney' }, { $set: { meta: { hideOnForm: false } } })
    await SetupSeedMark.deleteOne({ _id: seedMarkId(key, def.seedRev) })
    resetMasterSeedMemo()
    await seedMasters()
    invalidateMasters()
    const opts = await masterOptions(key)
    expect(opts.find((o) => o.value === 'Bank Mandate')!.meta).toMatchObject({ hideOnForm: true })
    expect(opts.find((o) => o.value === 'Power of Attorney')!.meta).toMatchObject({ hideOnForm: false })
    expect(opts.filter((o) => o.value === 'Bank Mandate')).toHaveLength(1)
  })
  it('new keys: craAgencies codes with names, rpMachineTypes fixed, kycEntityTypes, applicationCategories form tags', async () => {
    const cra = await masterOptions('craAgencies')
    expect(cra.find((o) => o.value === 'CMS')).toMatchObject({ label: 'CMS Info Systems', locked: true, active: true })
    expect(cra.filter((o) => ['CMS', 'SIS', 'Writer', 'Brinks', 'Other'].includes(o.value))).toHaveLength(5)
    expect((await masterOptions('rpMachineTypes')).map((o) => o.value)).toEqual(['NCR', 'CRM', 'Perto'])
    expect(masterDef('rpMachineTypes')!.codesLocked).toBe(true)
    expect((await masterOptions('kycEntityTypes')).map((o) => o.value)).toEqual(['Proprietorship', 'Individual', 'Partnership', 'Private Limited', 'LLP', 'Public Limited', 'HUF', 'Firm', 'Other'])
    expect((await masterOptions('kycEntityTypes', { filter: { field: 'lists', value: 'upload' } })).map((o) => o.value)).toEqual(['Proprietorship', 'Individual', 'Partnership', 'Private Limited', 'LLP'])
    expect((await masterOptions('franchiseEntityTypes')).map((o) => o.value)).not.toContain('HUF')
    expect((await masterOptions('applicationCategories', { filter: { field: 'forms', value: 'masterForm' } })).map((o) => o.value)).toEqual(['Master Franchise', 'Super Master Franchise'])
  })
})
