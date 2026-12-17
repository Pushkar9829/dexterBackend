import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { KycCase, OnboardingApplication } from '../src/modules/onboarding/model.js'
import { backfillDossiersFromApplications } from '../src/modules/onboarding/service.js'
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'
import { UNIT_STEP1 } from './onboarding.fixtures.js'

useSeededDb()

let admin: string, sub: string, ph: string
beforeAll(async () => {
  ;[admin, sub, ph] = (await Promise.all([EMAIL.admin, EMAIL.subAdmin, EMAIL.projectHead].map(async (e) => (await login(e)).token))) as [string, string, string]
})

const row = (atmId: string) => ({ atmId, bank: 'SBI', siteType: 'Offsite', distance: '0.4', direction: 'North', avgTxn: '120' })
const file = (name: string, fileId?: string) => ({ name, size: 2048, ...(fileId ? { fileId } : {}) })

/** A complete unit WLA Franchise Application Form (all sections). */
const FULL_FORM = {
  ...UNIT_STEP1,
  siteName: 'Mathura Cash Point',
  state: 'Uttar Pradesh',
  city: 'Mathura',
  district: 'Mathura',
  pinCode: '281001',
  existingAtmId: 'DXUP77701',
  applicantPhoto: file('photo.jpg', 'FIL-PHOTO0001'),
  franchiseName: 'Mathura Cash Point',
  nameOnCheque: 'Mathura Cash Point',
  contactNumber: '9876511122',
  alternateNumber: '9876511133',
  email: 'mathura.cash@example.com',
  corrAddress: '22 Holi Gate, Mathura',
  corrLandmark: 'Opp. Post Office',
  corrDistrict: 'Mathura',
  corrState: 'Uttar Pradesh',
  corrPin: '281001',
  bankName: 'HDFC Bank',
  branchName: 'Mathura Main',
  accountNumber: '50100099887766',
  ifsc: 'hdfc0001234',
  shopOwnerName: 'Kishan Lal',
  shopOwnerNumber: '9876511144',
  totalArea: '240',
  offeredArea: '120',
  meterType: 'Permanent',
  meterDetail: 'MTR-55 / 3 kW',
  powerHours: '20',
  nearestAtms: [row('SBI001'), row(''), row(''), row(''), row('')],
  hitachiAtms: [row('HIT01'), row('')],
  signature: file('sign.png'),
  documents: [{ status: 'Yes', file: file('site.pptx') }, { status: 'No', file: null }, ...Array.from({ length: 6 }, () => ({ status: '', file: null }))],
  images: [file('front.jpg'), ...Array.from({ length: 14 }, () => null)],
  siteNumber: 'SITE-UP-MTH-01',
  sourcedBy: 'Amit (SSE)',
  sourcingCode: 'SRC-MTH-01',
  fundingModel: 'SF',
}

/** Submit → KYC → approve. `tamper` edits the stored form after submit (data older than the submit checks). */
async function approve(form: Record<string, unknown>, tamper?: Record<string, unknown>) {
  const c = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ form, submit: true })
  expect(c.status, JSON.stringify(c.body)).toBe(201)
  if (tamper) await OnboardingApplication.updateOne({ appId: c.body.appId }, { $set: Object.fromEntries(Object.entries(tamper).map(([k, v]) => [`form.${k}`, v])) })
  const k = await api().post(`${P}/onboarding/applications/${c.body.appId}/status`).set(auth(ph)).send({ status: 'KYC pending' })
  await KycCase.updateOne({ caseId: k.body.kycCaseId }, { status: 'Approved' })
  await api().post(`${P}/onboarding/applications/${c.body.appId}/decision`).set(auth(ph)).send({ decision: 'Approved' }).expect(200)
  return (await OnboardingApplication.findOne({ appId: c.body.appId }).lean())!
}

describe('approval copies the WLA Franchise Application Form into the franchise', () => {
  it('dossier (text + tables + checklist + images + files), bank, contact; site gets city + funding model', async () => {
    const app = await approve(FULL_FORM)
    expect(app.network!.dossierCopied).toBe(true)
    const f = (await Franchise.findOne({ frId: app.network!.frId }).select('+bank.accountNo').lean())!
    expect(f).toMatchObject({ name: 'Mathura Cash Point', state: 'Uttar Pradesh', city: 'Mathura', contactMobile: '9876511122', contactEmail: 'mathura.cash@example.com' })
    expect(f.bank).toEqual({ name: 'HDFC Bank', ifsc: 'HDFC0001234', accountNo: '50100099887766' })
    const d = f.dossier!
    expect(d).toMatchObject({
      siteName: 'Mathura Cash Point', siteState: 'Uttar Pradesh', siteCity: 'Mathura', circle: 'UP East', district: 'Mathura', siteType: 'Full Shop', plan: 'Topaz',
      nameOnCheque: 'Mathura Cash Point', alternateNumber: '9876511133', branchName: 'Mathura Main',
      corrAddress: '22 Holi Gate, Mathura', corrLandmark: 'Opp. Post Office', corrDistrict: 'Mathura', corrState: 'Uttar Pradesh', corrPin: '281001',
      shopOwnerName: 'Kishan Lal', shopOwnerNumber: '9876511144', meterType: 'Permanent', meterDetail: 'MTR-55 / 3 kW',
      siteNumber: 'SITE-UP-MTH-01', siteSourcedBy: 'Amit (SSE)', sourcingCode: 'SRC-MTH-01',
    })
    expect(d.dexterErpUserId).toMatch(/^DXT-UP-FR\d{4}$/) // still system provisioned
    expect(d.applicantPhoto).toEqual(file('photo.jpg', 'FIL-PHOTO0001'))
    expect(d.signature).toEqual(file('sign.png'))
    expect(d.nearestAtms).toHaveLength(5)
    expect(d.nearestAtms![0]).toEqual(row('SBI001'))
    expect(d.hitachiAtms![0]!.atmId).toBe('HIT01')
    expect(d.documents![0]).toEqual({ status: 'Yes', file: file('site.pptx') })
    expect(d.images).toHaveLength(10) // client 08.12.2026: 15 slots → 10
    expect(d.images![0]).toEqual(file('front.jpg'))
    // site: created with the city; funding model from the form's fundingModel, never from "Full Shop"
    expect(await Site.findOne({ siteId: 'SITE-UP-MTH-01' }).lean()).toMatchObject({ atmId: 'DXUP77701', frId: f.frId, city: 'Mathura', siteType: 'SF' })
  })

  it('invalid bank values are not copied (noted on the application); no fundingModel → FFM', async () => {
    const { fundingModel, ...noFunding } = FULL_FORM
    void fundingModel
    const app = await approve({ ...noFunding, franchiseName: 'Vrindavan Point', email: 'vrindavan@example.com', siteNumber: 'SITE-UP-VRN-01', existingAtmId: 'DXUP77702' }, { ifsc: 'BAD', accountNumber: '12ab' })
    expect(app.network!.skipped.map((x) => x.reason).join(' | ')).toMatch(/IFSC "BAD" invalid.*account number invalid/)
    const f = (await Franchise.findOne({ frId: app.network!.frId }).select('+bank.accountNo').lean())!
    expect(f.bank).toEqual({ name: 'HDFC Bank' })
    expect((await Site.findOne({ siteId: 'SITE-UP-VRN-01' }).lean())!.siteType).toBe('FFM')
  })
})

describe('submit checks the unit form like the wizard', () => {
  it('format rules of steps 1–4 on filled fields', async () => {
    const r = await api().post(`${P}/onboarding/applications`).set(auth(sub)).send({ form: { ...FULL_FORM, latitude: '123', corrPin: '12', shopOwnerNumber: '12345', offeredArea: '500', applicantPhoto: null }, submit: true })
    expect(r.body.error.code).toBe('INCOMPLETE_APPLICATION')
    expect(Object.keys(r.body.error.details.errors).sort()).toEqual(['applicantPhoto', 'corrPin', 'latitude', 'offeredArea', 'shopOwnerNumber'])
  })
})

describe('PATCH /franchises/:id dossier', () => {
  it('accepts the new keys, clears with null / "", rejects unknown keys and malformed tables', async () => {
    const fr = (await Franchise.findOne({ tier: 'Franchise', status: { $ne: 'Exited' } }).lean())!
    const url = `${P}/franchises/${fr.frId}`
    const ok = await api().patch(url).set(auth(admin)).send({
      dossier: {
        circle: 'UP West', siteState: 'Uttar Pradesh', siteCity: 'Agra', corrAddress: '1 MG Road', corrPin: '282001', shopOwnerName: 'Owner', meterType: 'Temporary', permanentMeter: 'TMP-1', siteSourcedBy: 'Ravi',
        nearestAtms: [row('A1')], hitachiAtms: [row('H1'), row('H2')], documents: [{ status: 'Yes', file: file('pan.pdf', 'FIL-X') }], images: [null, file('right.jpg')], signature: file('s.png'),
      },
    })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body.dossier).toMatchObject({ circle: 'UP West', siteCity: 'Agra', meterType: 'Temporary', permanentMeter: 'TMP-1', siteSourcedBy: 'Ravi', images: [null, file('right.jpg')] })
    expect(ok.body.dossier.hitachiAtms).toHaveLength(2)
    const audit = await AuditLog.findOne({ entity: 'Franchise', ref: fr.frId, action: 'Franchise updated' }).sort({ at: -1 }).lean()
    expect(audit!.detail).toMatch(/Dossier: .*nearestAtms/)

    const cleared = await api().patch(url).set(auth(admin)).send({ dossier: { signature: null, circle: '' } })
    expect(cleared.body.dossier.signature).toBeUndefined()
    expect(cleared.body.dossier.circle).toBeUndefined()
    expect(cleared.body.dossier.nearestAtms).toHaveLength(1) // untouched

    for (const bad of [
      { unknownKey: 'x' },
      { hitachiAtms: [row('1'), row('2'), row('3')] }, // 48 has rows A–B only
      { nearestAtms: [{ ...row('1'), extra: 1 }] },
      { images: Array.from({ length: 16 }, () => null) },
      { documents: [{ status: 'Maybe' }] },
      { applicantPhoto: { name: 'p.jpg' } },
    ]) {
      const r = await api().patch(url).set(auth(admin)).send({ dossier: bad })
      expect(r.status, JSON.stringify(bad)).toBe(400)
      expect(r.body.error.code).toBe('VALIDATION_ERROR')
    }
    // ATM site type comes from the admin-editable 'atmLocationTypes' master (masters wiring): an unknown value is a MASTER_VALUE error
    const roof = await api().patch(url).set(auth(admin)).send({ dossier: { nearestAtms: [{ ...row('1'), siteType: 'Roof' }] } })
    expect(roof.status).toBe(400)
    expect(roof.body.error.code).toBe('MASTER_VALUE')
    // 146 stays system provisioned
    const erp = (await Franchise.findOne({ frId: fr.frId }).lean())!.dossier?.dexterErpUserId
    await api().patch(url).set(auth(admin)).send({ dossier: { dexterErpUserId: 'DXT-HACK' } }).expect(200)
    expect((await Franchise.findOne({ frId: fr.frId }).lean())!.dossier?.dexterErpUserId).toBe(erp)
  })
})

describe('startup backfill of approved franchises', () => {
  it('fills only empty dossier keys from the approved application, once', async () => {
    const fr = (await Franchise.findOne({ tier: 'Franchise', frId: { $nin: await OnboardingApplication.distinct('network.frId') } }).lean())!
    await Franchise.updateOne({ frId: fr.frId }, { $set: { 'dossier.siteName': 'Kept name' }, $unset: { 'dossier.circle': '', 'dossier.corrAddress': '', 'dossier.nearestAtms': '' } })
    const any = (await OnboardingApplication.findOne({ status: { $ne: 'Approved' } }).lean())!
    await OnboardingApplication.updateOne(
      { appId: any.appId },
      { $set: { status: 'Approved', form: { ...FULL_FORM, siteName: 'From form' }, network: { frId: fr.frId, siteIds: [], skipped: [], at: new Date(), by: 'test' } } },
    )
    expect(await backfillDossiersFromApplications()).toBeGreaterThanOrEqual(1)
    const d = (await Franchise.findOne({ frId: fr.frId }).lean())!.dossier!
    expect(d.siteName).toBe('Kept name') // never overwritten
    expect(d.circle).toBe('UP East')
    expect(d.corrAddress).toBe('22 Holi Gate, Mathura')
    expect(d.nearestAtms![0]!.atmId).toBe('SBI001')
    expect((await OnboardingApplication.findOne({ appId: any.appId }).lean())!.network!.dossierCopied).toBe(true)
    // a field cleared later is not filled again
    await Franchise.updateOne({ frId: fr.frId }, { $unset: { 'dossier.circle': '' } })
    expect(await backfillDossiersFromApplications()).toBe(0)
    expect((await Franchise.findOne({ frId: fr.frId }).lean())!.dossier!.circle).toBeUndefined()
  })
})
