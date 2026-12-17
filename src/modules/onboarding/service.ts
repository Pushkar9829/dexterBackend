import { nextSeq } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { logger } from '../../lib/logger.js'
import { assertMaster } from '../../lib/masters.js'
import { kycProvider } from '../../providers/kyc.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { createEmployee } from '../employees/service.js'
import type { HydratedDocument } from 'mongoose'
import { ENTITY_TYPES, Franchise, type EntityType, type ParentRef, type Tier } from '../franchises/model.js'
import { ALLOWED_PARENT, changeStatus, createFranchise } from '../franchises/service.js'
import { dossierFromForm, imagesOf } from '../franchises/dossier.js'
import { ACCOUNT_RX, GSTIN_RX, IFSC_RX as FR_IFSC_RX, PAN_RX, PIN_RX as FR_PIN_RX } from '../franchises/profile.js'
import { StoredFile } from '../files/model.js'
import { Site } from '../sites/model.js'
import { createSite } from '../sites/service.js'
import { bizId } from '../projects/common.js'
import { startInstallation } from '../projects/service.js'
import { recomputeForFranchise, recomputeSteps } from '../sites/flow.js'
import { loiVerified } from '../sites/lifecycle.js'
import { assertNotOwnRecord, emitWorkflow } from '../workflow/service.js'
import { assertGstUploadAllowed } from '../finance/gst/status.js'
import { KYC_DOCS, KYC_REQUIRED_DOCS, KycCase, type KycDocType, OnboardingApplication, OnboardingEmployee, type AppStatus, type ApplicationDoc, type KycCaseDoc, type OnbEmployeeDoc } from './model.js'

// ══════════════════════════════ Applications ══════════════════════════════

/** Data minimisation: Aadhaar numbers are reduced to the last four digits wherever they appear in free-form input. */
export function minimise<T extends Record<string, unknown>>(form: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(form)) {
    if (/aadhaar/i.test(k) && typeof v === 'string' && /\d{12}/.test(v.replace(/\s/g, ''))) out[k] = `XXXX-XXXX-${v.replace(/\D/g, '').slice(-4)}`
    else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = minimise(v as Record<string, unknown>)
    else out[k] = v
  }
  return out as T
}
export const maskAccount = (v: unknown) => (typeof v === 'string' && v.replace(/\D/g, '').length >= 6 ? v.replace(/\d(?=\d{4})/g, 'X') : v)
/** A value as the API shows it masked (`XXXXXXXX1234`, `••••1234`, `****1234`) — never a real new value. */
export const isMaskedValue = (v: unknown) => typeof v === 'string' && (/[•*]/.test(v) || /^[Xx]{2,}\d{0,4}$/.test(v.replace(/[\s-]/g, '')))
/**
 * Merge an edited form / profile into the stored one: keys not sent are kept, and masked values echoed back by the
 * client (account numbers shown masked in GET responses) keep the stored value instead of overwriting it.
 */
export function mergeKeepingMasked(prev: Record<string, unknown> | undefined, next: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(prev ?? {}) }
  for (const [k, v] of Object.entries(next)) {
    const old = prev?.[k]
    if (isMaskedValue(v) && old !== undefined && old !== null && old !== '') continue
    if (v && typeof v === 'object' && !Array.isArray(v) && old && typeof old === 'object' && !Array.isArray(old)) out[k] = mergeKeepingMasked(old as Record<string, unknown>, v as Record<string, unknown>)
    else out[k] = v
  }
  return out
}

/** Master / Super Master applications use the 12-section master form (A–L); unit (Franchise) applications the site form. */
export const isMasterType = (type: ApplicationDoc['type'] | undefined) => type === 'Master Franchise' || type === 'Super Master Franchise'

const txt = (v: unknown) => (typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v).trim())
const MOBILE_10 = /^[6-9]\d{9}$/
const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
const PIN_RX = /^\d{6}$/
const IFSC_RX = /^[A-Z]{4}[A-Z0-9]{7}$/

/** Unit form step 1 required fields (Sumit 8d8afe2 pages/onboarding/wizard/validate.ts STEP1_REQUIRED). */
const UNIT_STEP1_REQUIRED: [string, string][] = [
  ['siteName', 'Proposed Site Location Name'], ['state', 'State'], ['city', 'City'], ['circle', 'Circle / Zone'], ['district', 'District'], ['pinCode', 'Pin Code'],
  ['landmark', 'Landmark'], ['rbiCategory', 'RBI Category'], ['siteAddress', 'Site Complete Address'], ['latitude', 'Site Latitude'], ['longitude', 'Site Longitude'],
  ['siteType', 'Site Type'], ['tisType', 'TIS Type'], ['projectType', 'Project Type'], ['businessType', 'Business Type'], ['plan', 'Strategy / Plan / Model Name'],
]
const hasFile = (v: unknown) => !!v && typeof v === 'object' && !!txt((v as { name?: unknown }).name)
const num = (v: unknown) => Number(txt(v))

/**
 * Fields an application must have before it can be submitted, by category. Unit (Franchise): franchise name, contact
 * number, email (as before) plus Sumit's wizard rules (validateStep 1–4 — the v2 wizard runs the same checks before
 * submit): step 1 required fields + applicant photograph, and the format checks of steps 1–4 on filled fields.
 * Master / Super Master: the master form's mandatory fields (frontend wizard validateMasterSection, sections A, B, C,
 * D, E, G, I — F has no mandatory field). Returns field → message.
 */
export function submitErrors(type: ApplicationDoc['type'] | undefined, form: Record<string, unknown>): Record<string, string> {
  const e: Record<string, string> = {}
  const need = (k: string, label: string) => {
    if (!txt(form[k])) e[k] = `${label} is required`
  }
  if (!isMasterType(type)) {
    for (const [k, label] of [...UNIT_STEP1_REQUIRED, ['franchiseName', 'Franchise name'], ['contactNumber', 'Contact number'], ['email', 'Email']] as const) need(k, label)
    if (!hasFile(form.applicantPhoto)) e.applicantPhoto = 'Upload the applicant photograph'
    const phone = (k: string) => {
      if (txt(form[k]) && !MOBILE_10.test(txt(form[k]).replace(/\D/g, ''))) e[k] = 'Enter a valid 10-digit number'
    }
    // 1 · site
    if (txt(form.pinCode) && !PIN_RX.test(txt(form.pinCode))) e.pinCode = 'Enter a 6-digit pin code'
    const lat = num(form.latitude)
    if (txt(form.latitude) && (Number.isNaN(lat) || lat < -90 || lat > 90)) e.latitude = 'Latitude must be between -90 and 90'
    const lng = num(form.longitude)
    if (txt(form.longitude) && (Number.isNaN(lng) || lng < -180 || lng > 180)) e.longitude = 'Longitude must be between -180 and 180'
    // 2 · franchise & bank
    phone('contactNumber')
    phone('alternateNumber')
    if (txt(form.email) && !EMAIL_RX.test(txt(form.email))) e.email = 'Enter a valid email'
    if (txt(form.corrPin) && !PIN_RX.test(txt(form.corrPin))) e.corrPin = 'Enter a 6-digit pin code'
    if (txt(form.ifsc) && !IFSC_RX.test(txt(form.ifsc).toUpperCase())) e.ifsc = 'IFSC looks like HDFC0001234'
    if (txt(form.accountNumber) && !isMaskedValue(form.accountNumber) && !/^\d{9,18}$/.test(txt(form.accountNumber))) e.accountNumber = 'Account number is 9–18 digits'
    // 3 · shop
    phone('shopOwnerNumber')
    for (const k of ['totalArea', 'offeredArea', 'carpetArea', 'powerHours']) if (txt(form[k]) && Number.isNaN(num(form[k]))) e[k] = 'Enter a number'
    if (txt(form.powerHours) && !e.powerHours && (num(form.powerHours) < 0 || num(form.powerHours) > 24)) e.powerHours = 'Between 0 and 24'
    if (txt(form.offeredArea) && txt(form.totalArea) && num(form.offeredArea) > num(form.totalArea)) e.offeredArea = 'Cannot exceed total shop area'
    // 4 · CRA
    phone('branchManagerNumber')
    if (txt(form.branchDistance) && Number.isNaN(num(form.branchDistance))) e.branchDistance = 'Enter distance in KM'
    // 47 · nearby ATMs: either at least one ATM row, or an explicit "no ATM nearby" confirmation (UAT 06.12.2026 §11)
    const rows = Array.isArray(form.nearestAtms) ? (form.nearestAtms as Record<string, unknown>[]) : []
    const filled = rows.filter((r) => txt(r?.atmId) || txt(r?.bank))
    const nearby = txt(form.nearbyAtmAvailable)
    if (!nearby) e.nearbyAtmAvailable = 'Say whether there is an ATM nearby'
    else if (nearby === 'Yes' && !filled.length) e.nearbyAtmAvailable = 'Enter at least one nearby ATM (ATM ID or bank and distance)'
    else if (nearby === 'Yes' && filled.some((r) => !txt(r.distance))) e.nearbyAtmAvailable = 'Enter the distance for every nearby ATM'
    else if (nearby === 'No' && form.noNearbyAtmConfirmed !== true) e.noNearbyAtmConfirmed = 'Confirm that there is no ATM nearby'
    return e
  }
  // A · Franchise & territory
  need('franchiseName', 'Franchise Name')
  need('territoryType', 'Territory Type')
  need('state', 'State')
  need('district', 'District')
  need('proposedOperationalTerritory', 'Proposed Operational Territory')
  need('applicationSource', 'Application Source')
  if (['Employee', 'Vendor', 'Referral'].includes(txt(form.applicationSource)) && !txt(form.referredBy)) e.referredBy = 'Referral source details required'
  // B · Applicant entity
  need('applicantType', 'Applicant Type')
  if (txt(form.applicantType) && txt(form.applicantType) !== 'Individual' && !txt(form.legalBusinessName)) e.legalBusinessName = 'Legal Business Name is required for business entities'
  need('businessTypeNature', 'Business nature')
  if (txt(form.pan) && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(txt(form.pan).toUpperCase())) e.pan = 'Enter valid 10-character PAN (e.g. ABCDE1234F)'
  if (txt(form.gstin) && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(txt(form.gstin).toUpperCase())) e.gstin = 'Enter valid 15-character GSTIN'
  if (!txt(form.businessEmail)) e.businessEmail = 'Business Email is required'
  else if (!EMAIL_RX.test(txt(form.businessEmail))) e.businessEmail = 'Enter a valid business email'
  if (!txt(form.businessMobile)) e.businessMobile = 'Business Mobile is required'
  else if (!MOBILE_10.test(txt(form.businessMobile).replace(/\D/g, ''))) e.businessMobile = 'Enter a valid 10-digit mobile number'
  // C · Applicant / authorised person
  need('applicantAuthorizedPersonName', 'Applicant Name')
  if (!txt(form.personalMobile)) e.personalMobile = 'Personal Mobile is required'
  else if (!MOBILE_10.test(txt(form.personalMobile).replace(/\D/g, ''))) e.personalMobile = 'Enter a valid 10-digit mobile number'
  // D · Address
  need('registeredPermanentAddress', 'Permanent Address')
  if (txt(form.commSameAsPermanent) === 'No' && !txt(form.communicationAddress)) e.communicationAddress = 'Communication address is required'
  need('cityDistrict', 'City / District')
  need('addressState', 'State')
  if (!txt(form.pinCode)) e.pinCode = 'PIN code is required'
  else if (!PIN_RX.test(txt(form.pinCode))) e.pinCode = 'Enter a valid 6-digit PIN code'
  // E · Office & business profile
  need('officeOwnership', 'Office Ownership')
  need('officeAddress', 'Office Address')
  need('investmentCapacity', 'Investment Capacity')
  need('existingBusinessOccupation', 'Current Business / Occupation')
  // G · Bank
  need('bankName', 'Bank Name')
  need('branchName', 'Branch Name')
  need('beneficiaryName', 'Beneficiary Name')
  need('bankAccountNumber', 'Bank Account Number')
  if (!txt(form.confirmBankAccountNumber)) e.confirmBankAccountNumber = 'Please confirm account number'
  else if (txt(form.bankAccountNumber) && !isMaskedValue(form.confirmBankAccountNumber) && !isMaskedValue(form.bankAccountNumber) && txt(form.bankAccountNumber) !== txt(form.confirmBankAccountNumber)) e.confirmBankAccountNumber = 'Account numbers do not match'
  if (!txt(form.ifscCode)) e.ifscCode = 'IFSC Code is required'
  else if (!IFSC_RX.test(txt(form.ifscCode).toUpperCase())) e.ifscCode = 'IFSC format is HDFC0001234'
  need('accountType', 'Account Type')
  // I · Declarations
  if (!form.declarationInfoAccuracy) e.declarationInfoAccuracy = 'Accuracy declaration is mandatory'
  if (!form.declarationKycConsent) e.declarationKycConsent = 'KYC verification consent is mandatory'
  if (!form.agreementTermsAccepted) e.agreementTermsAccepted = 'Terms acceptance is mandatory before execution'
  need('declarationPlace', 'Declaration place')
  need('declarationDate', 'Declaration date')
  need('signatoryName', 'Authorized Signatory Name')
  return e
}

const TRANSITIONS: Record<AppStatus, AppStatus[]> = {
  Draft: ['Under review'],
  // Draft = returned to the maker for correction (reason required)
  'Under review': ['KYC pending', 'Rejected', 'Draft'],
  'KYC pending': ['Approved', 'Rejected', 'Under review'],
  Approved: [],
  Rejected: ['Under review'],
}

async function loadApp(appId: string) {
  const a = await OnboardingApplication.findOne({ appId }, null, sess())
  if (!a) throw notFound('Application')
  return a
}

export async function saveApplication(appId: string | null, input: { applicantName?: string; applicantEmail?: string; type?: ApplicationDoc['type']; form: Record<string, unknown>; submit?: boolean; source?: string }) {
  return withTransaction(async () => {
    const actor = currentActor()
    let app = appId ? await loadApp(appId) : null
    const before = app?.toObject()
    const form = before ? mergeKeepingMasked(before.form as Record<string, unknown>, minimise(input.form)) : minimise(input.form)
    const type: ApplicationDoc['type'] = input.type ?? app?.type ?? 'Franchise'
    const master = isMasterType(type)
    // master form: name / e-mail / city come from its own fields (franchiseName or legal name, businessEmail, cityDistrict)
    const name = input.applicantName || String(form.franchiseName || (master ? form.legalBusinessName || form.applicantAuthorizedPersonName : form.shopOwnerName) || 'Untitled applicant')
    const email = input.applicantEmail || String(form.email || (master ? form.businessEmail || form.personalEmail : '') || '')
    const city = txt(form.city) || (master ? txt(form.cityDistrict) || txt(form.district) : '')
    if (app) {
      if (!['Draft', 'Rejected', 'Under review'].includes(app.status)) throw conflict(`Application is ${app.status} and can no longer be edited`, 'LOCKED')
      app.form = form
      app.applicantName = name
      app.applicantEmail = email
      if (input.type) app.type = input.type
      app.state = String(form.state ?? app.state ?? '')
      app.city = city || String(app.city ?? '')
      app.markModified('form')
    } else {
      const n = await nextSeq('ONBAPP')
      app = (await OnboardingApplication.create([{ appId: `APP-${new Date().getFullYear()}-${String(n).padStart(4, '0')}`, applicantName: name, applicantEmail: email, type, status: 'Draft', form, state: String(form.state ?? ''), city, source: input.source, history: [{ at: new Date(), by: actor.name, byUserId: actor.userId, to: 'Draft', note: 'Created' }], createdBy: actor.userId }], sess()))[0]!
    }
    const doc = app!
    if (input.submit && doc.status !== 'Under review') {
      if (!TRANSITIONS[doc.status].includes('Under review')) throw conflict(`Cannot submit an application that is ${doc.status}`, 'INVALID_STATE')
      // category-aware: unit applications need the site form's fields, master / super master the master form's
      const errors = submitErrors(doc.type, form)
      const missing = Object.keys(errors)
      if (missing.length) throw badRequest('Complete the mandatory fields before submitting', { missing, errors, category: master ? 'master' : 'unit' }, 'INCOMPLETE_APPLICATION')
      doc.history.push({ at: new Date(), by: actor.name, byUserId: actor.userId, from: doc.status, to: 'Under review', note: 'Submitted' })
      doc.status = 'Under review'
      doc.submittedAt = new Date()
      doc.adminApproval = undefined
    }
    // GST certificate may come later (no hard validation): track it from the form's GST document.
    const gstFile = gstFileOf(form)
    if (gstFile && doc.gst?.status !== 'Verified' && doc.gst?.fileId !== gstFile.fileId)
      doc.gst = { status: 'Uploaded', fileId: gstFile.fileId, name: gstFile.name, gstin: txt(form.gstin) || doc.gst?.gstin, uploadedAt: new Date(), uploadedBy: actor.name, uploadedByUserId: actor.userId }
    else if (!doc.gst && doc.status !== 'Draft') doc.gst = { status: 'Pending', gstin: txt(form.gstin) || undefined }
    // client 09.12.2026: a unit franchise is submitted with its Site Number — Projects › Site installation finds the
    // approved application by it, and an approved application can no longer be edited to add it.
    if (input.submit && doc.type === 'Franchise' && !/^[A-Za-z0-9-]{4,40}$/.test(txt(form.siteNumber)))
      throw badRequest('Enter the Site Number (4–40 letters, digits or hyphens) before submitting', { siteNumber: 'Required' }, 'SITE_NUMBER_REQUIRED')
    // Registration shows in KYC at once (same onboarding record), but verification waits for the admin approval.
    if (input.submit && !doc.kycCaseId) doc.kycCaseId = (await openKycFromApplication(doc.toObject(), 'Awaiting admin approval')).caseId
    await doc.save(sess())
    await audit({ entity: 'OnboardingApplication', ref: doc.appId, action: before ? 'Application updated' : 'Application created', before, after: doc.toObject() })
    if (input.submit)
      await emitWorkflow({ module: 'Onboarding', event: 'Submit', refId: doc.appId, vars: { Record_ID: doc.appId, Franchise_Name: doc.applicantName, Site_ID: String(form.siteName || '') || undefined, Current_Status: doc.status, Pending_Action: 'Review & approve application' }, nextAction: { title: `Review onboarding application ${doc.appId} (${doc.applicantName})` } })
    return doc.toObject()
  })
}

/** Status flow: Under review → KYC pending (opens a KYC case) → Approved / Rejected. Maker-checker on approve / reject. */
export async function setApplicationStatus(appId: string, to: AppStatus, note?: string) {
  return withTransaction(async () => {
    const app = await loadApp(appId)
    const from = app.status
    if (from === to) return app.toObject()
    if (!TRANSITIONS[from].includes(to)) throw conflict(`An application cannot move from ${from} to ${to}`, 'INVALID_STATE', { allowed: TRANSITIONS[from] })
    // Maker-checker: the admin approval (Under review → KYC pending), return and decisions are never by the maker.
    if (to === 'Approved' || to === 'Rejected' || to === 'KYC pending' || (from === 'Under review' && to === 'Draft')) assertNotOwnRecord({ createdBy: app.createdBy }, 'an application')
    if (to === 'Rejected' && !note?.trim()) throw badRequest('A rejection reason is required', undefined, 'REASON_REQUIRED')
    if (to === 'Draft' && !note?.trim()) throw badRequest('Say what needs correcting', undefined, 'REASON_REQUIRED')
    const actor = currentActor()
    if (to === 'KYC pending') {
      // Admin verified the data and documents: KYC verification may start now.
      app.adminApproval = { by: actor.name, byUserId: actor.userId, at: new Date(), note }
      if (!app.kycCaseId) app.kycCaseId = (await openKycFromApplication(app.toObject())).caseId
      else {
        const k = await KycCase.findOne({ caseId: app.kycCaseId }, null, sess())
        if (k && k.status === 'Awaiting admin approval') {
          k.status = 'Under Verification'
          k.history.push({ at: new Date(), by: actor.name, action: 'Admin approved the application', detail: note || 'KYC verification can start' })
          await k.save(sess())
        }
      }
    }
    if (to === 'Approved') {
      const k = app.kycCaseId ? await KycCase.findOne({ caseId: app.kycCaseId }, { status: 1 }, sess()).lean() : null
      if (k?.status !== 'Approved') throw conflict('KYC must be approved before the application can be approved', 'KYC_NOT_APPROVED')
    }
    await moveApplication(app, to, note)
    return app.toObject()
  })
}

/** The status move itself (decision, history, save, network on approval, audit, workflow). Runs inside a transaction. */
async function moveApplication(app: HydratedDocument<ApplicationDoc>, to: AppStatus, note?: string) {
  const actor = currentActor()
  const from = app.status
  const appId = app.appId
  if (to === 'Approved' || to === 'Rejected') app.decision = { by: actor.name, byUserId: actor.userId, at: new Date(), reason: note }
  app.history.push({ at: new Date(), by: actor.name, byUserId: actor.userId, from, to, note })
  app.status = to
  await app.save(sess())
  if (to === 'Approved') {
    const network = await provisionNetwork(app)
    await completeOnboardingStep(network.siteIds, appId)
    for (const id of network.siteIds) await recomputeSteps(id)
    // client 09.12.2026: an approved application (= KYC approved) makes the franchise Active — no separate network approval
    const fr = network.frId ? await Franchise.findOne({ frId: network.frId }, { status: 1 }, sess()).lean() : null
    if (fr?.status === 'Pending Approval') await changeStatus(network.frId, 'Active', `Application ${appId} approved (KYC ${app.kycCaseId ?? ''} approved)`)
  }
  await audit({ entity: 'OnboardingApplication', ref: appId, action: `Application ${from} → ${to}`, detail: note, before: { status: from }, after: { status: to } })
  const event = to === 'Approved' ? 'Approve' : to === 'Rejected' ? 'Reject' : to === 'Under review' || to === 'Draft' ? 'Return' : 'Submit'
  await emitWorkflow({ module: 'Onboarding', event, refId: appId, vars: { Record_ID: appId, Franchise_Name: app.applicantName, Current_Status: to, Pending_Action: note }, nextAction: to === 'KYC pending' ? { title: `KYC verification for ${app.applicantName} (${app.kycCaseId})`, dueHours: 48 } : undefined })
}

// ══════════════════════════ Approval → network ══════════════════════════

const TIER_OF_TYPE: Record<ApplicationDoc['type'], Tier> = { Franchise: 'Franchise', 'Master Franchise': 'Master', 'Super Master Franchise': 'Super Master' }
/** Site funding models (sites.siteType). NOT the form's "8. Site Type" (Full Shop / Shop in Shop), which is a shop format. */
const FUNDING_MODELS = ['FFM', 'SF', 'CRA', 'BM'] as const
const s = (v: unknown) => (typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v).trim())

/** Parent for the new franchise: the form's master franchise id when it is a usable MF / SMF of a fitting tier, else Company. */
async function parentFromForm(tier: Tier, form: Record<string, unknown>): Promise<{ kind: ParentRef['kind']; id?: string }> {
  const id = s(form.masterFranchiseId) || s(form.parentFranchiseId)
  if (id) {
    const p = await Franchise.findOne({ frId: id }, { tier: 1, status: 1 }, sess()).lean()
    const kind = p?.tier === 'Master' ? 'MF' : p?.tier === 'Super Master' ? 'SMF' : null
    if (p && kind && ALLOWED_PARENT[tier].includes(kind) && !['Exited', 'Suspended'].includes(p.status)) return { kind, id }
  }
  return { kind: 'Company' }
}

/**
 * Approving an application creates the franchise in the network (franchises service → status Pending Approval, so the
 * network approval right still applies) and, for a Franchise-tier application with site details (Site ID + ATM ID),
 * a site stub through the sites service. Idempotent: an application that already has `network.frId` is left alone.
 * Site details that are missing / invalid / taken are skipped (reason recorded) — they never block the approval.
 */
export async function provisionNetwork(app: HydratedDocument<ApplicationDoc>) {
  const form = app.form as Record<string, unknown>
  const tier = TIER_OF_TYPE[app.type] ?? 'Franchise'
  const state = s(form.state) || s(app.state)
  const city = s(form.city) || s(app.city)
  if (app.network?.frId) {
    // client 09.12.2026: the franchise exists (KYC approval approves the application) but its site does not yet —
    // "Start site installation" adds the site to the existing franchise.
    if (tier !== 'Franchise' || app.network.siteIds?.length) return app.network
    const fr = await Franchise.findOne({ frId: app.network.frId }, { frId: 1, name: 1 }, sess()).lean()
    if (!fr) return app.network
    const made = await siteFromForm(form, fr, state, city, app.createdBy)
    if (!made.siteIds.length) return { ...app.network, skipped: made.skipped }
    app.network = { ...app.network, siteIds: made.siteIds, skipped: made.skipped }
    app.markModified('network')
    await app.save(sess())
    await audit({ entity: 'OnboardingApplication', ref: app.appId, action: 'Site created for the approved franchise', detail: `${fr.frId} · sites ${made.siteIds.join(', ')}`, after: app.network })
    return app.network
  }
  if (!state || !city) throw badRequest('The application has no state / city — complete the form before approval', undefined, 'INCOMPLETE_APPLICATION')
  const profileNotes: { reason: string }[] = []
  const fr = await createFranchise({
    name: s(form.franchiseName) || app.applicantName, tier, state, city, parent: await parentFromForm(tier, form),
    contactEmail: [s(form.email), s(form.businessEmail), s(app.applicantEmail)].find((m) => EMAIL_RX.test(m)) || undefined,
    contactMobile: [s(form.contactNumber), s(form.businessMobile)].map((m) => m.replace(/\D/g, '')).find((m) => MOBILE_10.test(m)) || undefined,
    ...profileFromForm(form, profileNotes),
    dossier: dossierFromForm(form, isMasterType(app.type)),
    // owner is the franchisee, creator is the application's maker (the approving admin showed as both)
    owner: s(form.applicantAuthorizedPersonName) || s(form.nameOnCheque) || app.applicantName, createdBy: app.createdBy,
  })
  const { siteIds, skipped } = tier === 'Franchise' ? await siteFromForm(form, fr, state, city, app.createdBy) : { siteIds: [] as string[], skipped: [] as { reason: string }[] }
  skipped.push(...profileNotes) // site reasons first
  await linkKycCase(app.kycCaseId, fr.frId)
  const actor = currentActor()
  app.network = { frId: fr.frId, siteIds, skipped, at: new Date(), by: actor.userId, dossierCopied: true }
  app.markModified('network')
  await app.save(sess())
  await audit({ entity: 'OnboardingApplication', ref: app.appId, action: 'Network records created from approved application', detail: `${fr.frId}${siteIds.length ? ` · sites ${siteIds.join(', ')}` : ''}${skipped.length ? ` · skipped: ${skipped.map((x) => x.reason).join('; ')}` : ''}`, after: app.network })
  return app.network
}

/** The site of a unit application (Site ID + ATM ID from the form); missing / invalid / taken values are skipped with a reason. */
async function siteFromForm(form: Record<string, unknown>, fr: { frId: string; name: string }, state: string, city: string, maker?: string) {
  const siteIds: string[] = []
  const skipped: { reason: string }[] = []
  const siteId = s(form.siteNumber) || s(form.siteId)
  const atmId = (s(form.existingAtmId) || s(form.atmId)).toUpperCase()
  if (!siteId && !atmId) return { siteIds, skipped }
  const pin = s(form.pinCode)
  const reason = !siteId || !/^[A-Za-z0-9-]{4,40}$/.test(siteId) ? 'Site ID missing or invalid'
    : atmId && !/^[A-Z0-9]{4,20}$/.test(atmId) ? 'ATM ID invalid'
    : !/^\d{6}$/.test(pin) ? 'PIN code missing or invalid'
    : (await Site.exists({ $or: [{ siteId }, ...(atmId ? [{ atmId }] : [])] }).session(sess().session ?? null)) ? `Site ${siteId}${atmId ? ` / ATM ${atmId}` : ''} already exists`
    : null
  if (reason) skipped.push({ reason })
  else {
    // Funding model: the form's "8. Site Type" (Full Shop / Shop in Shop) is the shop format, not the funding model,
    // so it is never mapped here. The unit wizard has no funding-model field; an application that carries one
    // (fundingModel) uses it, otherwise the site starts as FFM (the existing default) and is changed later through
    // the funding change request (sites/fundingChange.ts).
    const fm = s(form.fundingModel).toUpperCase()
    const siteType = (FUNDING_MODELS as readonly string[]).includes(fm) ? (fm as (typeof FUNDING_MODELS)[number]) : 'FFM'
    const site = await createSite({
      createdBy: maker, siteId, atmId, frId: fr.frId, projectType: s(form.projectType) || 'WLA', plan: s(form.plan) || 'Standard', siteType, siteTypeDefaulted: siteType !== fm, shopFormat: s(form.siteType) || undefined, machineType: s(form.machineType) || 'ATM',
      location: s(form.siteName) || `${fr.name} - ${city}`, address: s(form.siteAddress) || s(form.corrAddress) || city, state, district: s(form.district) || city, city, pin,
    })
    siteIds.push(site.siteId)
  }
  return { siteIds, skipped }
}

/**
 * Site Master step 1 "Franchise Onboarding (Registration, KYC, Basic info)" is done once the application is finally
 * approved (registration + KYC approved). Sites created earlier at installation start carry it as Pending until then.
 */
async function completeOnboardingStep(siteIds: string[], appId: string) {
  const by = currentActor().name
  for (const siteId of siteIds) {
    const site = await Site.findOne({ siteId }, null, sess())
    const prev = site?.steps?.onboarding
    if (!site || prev?.status === 'Completed') continue
    const next = { ...(prev ?? { assignedTo: '' }), status: 'Completed' as const, since: new Date(), updatedAt: new Date(), updatedBy: by, remark: `Application ${appId} approved (registration + KYC)` }
    site.steps = { ...site.steps, onboarding: next }
    site.markModified('steps')
    await site.save(sess())
    await audit({ entity: 'Site', ref: siteId, action: 'Step "onboarding" updated', before: { onboarding: prev }, after: { onboarding: next }, detail: `From application ${appId}` })
  }
}

/**
 * The application's KYC case is opened before the franchise exists, so it has no franchiseId. When the franchise is
 * created (final approval, or earlier when site installation starts) the case is linked to it and the franchise KYC
 * follows the case: Approved → Verified, still under verification → In review. Later KYC decisions then reach the
 * franchise through decideKyc.
 */
async function linkKycCase(caseId: string | undefined, frId: string) {
  if (!caseId) return
  const k = await KycCase.findOne({ caseId }, null, sess())
  if (!k) return
  if (!k.franchiseId) {
    k.franchiseId = frId
    await k.save(sess())
  }
  const kyc = k.status === 'Approved' ? 'Verified' : k.status === 'Under Verification' ? 'In review' : null
  if (!kyc) return
  const fr = await Franchise.findOne({ frId }, null, sess())
  if (fr && fr.kyc !== kyc) {
    const before = fr.kyc
    fr.kyc = kyc
    await fr.save(sess())
    await audit({ entity: 'Franchise', ref: frId, action: 'KYC status changed', before: { kyc: before }, after: { kyc }, detail: `From KYC case ${caseId}` })
  }
}

/**
 * Franchise profile fields from the application form (bank via the profile's bank {name, ifsc, accountNo}; PAN / GSTIN /
 * registered address / PIN from the master form). Only valid values are copied; invalid bank values are noted in
 * `skipped` (never block the approval). Unit form: 20 bankName, 22 accountNumber, 23 ifsc (21 branch name is a dossier
 * field); master form: bankName, bankAccountNumber, ifscCode.
 */
function profileFromForm(form: Record<string, unknown>, skipped: { reason: string }[]) {
  const out: { bank?: { name?: string; ifsc?: string; accountNo?: string }; pan?: string; gstin?: string; registeredAddress?: string; pin?: string; entity?: EntityType } = {}
  // client 09.12.2026: the form's Business Type is the franchise's entity type (was left at the default "Individual")
  const ent = s(form.businessType)
  if ((ENTITY_TYPES as readonly string[]).includes(ent)) out.entity = ent as EntityType
  const bank: { name?: string; ifsc?: string; accountNo?: string } = {}
  const name = s(form.bankName).slice(0, 100)
  if (name) bank.name = name
  const ifsc = (s(form.ifsc) || s(form.ifscCode)).toUpperCase()
  if (ifsc) {
    if (FR_IFSC_RX.test(ifsc)) bank.ifsc = ifsc
    else skipped.push({ reason: `Bank IFSC "${ifsc}" invalid — not copied to the franchise` })
  }
  const acct = s(form.accountNumber) || s(form.bankAccountNumber)
  if (acct && !isMaskedValue(acct)) {
    if (ACCOUNT_RX.test(acct)) bank.accountNo = acct
    else skipped.push({ reason: 'Bank account number invalid — not copied to the franchise' })
  }
  if (Object.keys(bank).length) out.bank = bank
  const pan = s(form.pan).toUpperCase()
  if (PAN_RX.test(pan)) out.pan = pan
  const gstin = s(form.gstin).toUpperCase()
  if (GSTIN_RX.test(gstin) && (!out.pan || gstin.slice(2, 12) === out.pan)) out.gstin = gstin
  const reg = s(form.registeredPermanentAddress).slice(0, 300)
  if (reg) {
    out.registeredAddress = reg
    if (FR_PIN_RX.test(s(form.pinCode))) out.pin = s(form.pinCode)
  }
  return out
}

/**
 * One-off backfill (API startup; idempotent): franchises approved before the dossier copy existed get the empty dossier
 * keys filled from their approved application form. Never overwrites a value; each application is processed once
 * (network.dossierCopied), so a field cleared later on the franchise is not filled again. Returns franchises updated.
 */
export async function backfillDossiersFromApplications(): Promise<number> {
  let n = 0
  try {
    const apps = await OnboardingApplication.find({ status: 'Approved', 'network.frId': { $exists: true }, 'network.dossierCopied': { $ne: true } }, { appId: 1, type: 1, form: 1, network: 1 }).lean()
    for (const a of apps) {
      const frId = a.network!.frId
      const f = await Franchise.findOne({ frId }, { dossier: 1 }).lean()
      if (f) {
        const cur = (f.dossier ?? {}) as Record<string, unknown>
        const set: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(dossierFromForm((a.form ?? {}) as Record<string, unknown>, isMasterType(a.type)))) if (cur[k] === undefined || cur[k] === null || cur[k] === '') set[`dossier.${k}`] = v
        if (Object.keys(set).length) {
          await Franchise.updateOne({ frId }, { $set: set })
          await audit({ entity: 'Franchise', ref: frId, action: 'Dossier filled from approved application', detail: `${a.appId}: ${Object.keys(set).map((k) => k.slice(8)).join(', ')}` })
          n++
        }
      }
      await OnboardingApplication.updateOne({ appId: a.appId }, { $set: { 'network.dossierCopied': true } })
    }
    if (n) logger.info({ count: n }, 'onboarding: franchise dossiers filled from approved applications')
  } catch (err) {
    logger.error({ err }, 'onboarding: dossier backfill failed')
  }
  return n
}

/**
 * Site installation in parallel with KYC (client, 07.12.2026): once the admin has verified & approved a unit franchise
 * application (status KYC pending), installation can start before KYC / final approval. It creates the network
 * records now (franchise, status Pending Approval, and the site with the given Site ID + ATM ID, both required), so the
 * site shows in Site master, and opens the installation record (Projects › Site installation, Project Executive + CRM
 * Executive + target date) so the six-stage workflow starts at once. The final approval later finds network.frId set
 * and creates nothing again.
 */
export async function startSiteInstallation(appId: string, input: { siteId: string; atmId?: string; executive: string; crmExecutive: string; targetDate: string }) {
  return withTransaction(async () => {
    const app = await loadApp(appId)
    if (app.type !== 'Franchise') throw badRequest('Site installation is for a unit franchise application', undefined, 'NOT_UNIT_APPLICATION')
    if (app.status !== 'KYC pending' && app.status !== 'Approved') throw conflict(app.status === 'Under review' ? 'An Admin must verify & approve the application before site installation starts' : `Site installation cannot start while the application is ${app.status}`, 'INVALID_STATE')
    if (app.network?.siteIds?.length) throw conflict(`Site installation already started (site ${app.network.siteIds.join(', ')})`, 'ALREADY_STARTED')
    const siteId = input.siteId.trim()
    // client 09.12.2026: the ATM ID is optional here — it is entered at Tech live
    const atmId = (input.atmId ?? '').trim().toUpperCase()
    const taken = await Site.findOne({ $or: [{ siteId }, ...(atmId ? [{ atmId }] : [])] }, { siteId: 1, atmId: 1 }, sess()).lean()
    if (taken) throw conflict(taken.siteId === siteId ? `Site ID ${siteId} already exists` : `ATM ID ${atmId} is already mapped to site ${taken.siteId}`, taken.siteId === siteId ? 'SITE_ID_TAKEN' : 'ATM_ID_TAKEN')
    if (!/^\d{6}$/.test(s((app.form as Record<string, unknown>).pinCode))) throw badRequest('The application has no valid 6-digit PIN code — correct the form first', undefined, 'PIN_REQUIRED')
    app.form = { ...(app.form as Record<string, unknown>), siteNumber: siteId, existingAtmId: atmId }
    app.markModified('form')
    const network = await provisionNetwork(app)
    if (!network.siteIds.includes(siteId)) throw badRequest(`The site could not be created: ${network.skipped.map((x) => x.reason).join('; ') || 'unknown reason'}`, undefined, 'SITE_NOT_CREATED')
    // Approved already (registration + KYC done): the new site's onboarding step is complete straight away.
    if (app.status === 'Approved') {
      await completeOnboardingStep(network.siteIds, appId)
      for (const id of network.siteIds) await recomputeSteps(id)
    }
    // UAT 08.12 LOI gate: the site (and its Legal / Finance / Onboarding tasks) exists now, but the installation record
    // (Projects › Site installation) opens only once the signed LOI is uploaded and verified. The staff picked here are
    // kept and used then (openPendingInstallation). startInstallation never duplicates a running record.
    const actor = currentActor()
    const staff = { executive: input.executive, crmExecutive: input.crmExecutive, targetDate: input.targetDate }
    const site = await Site.findOne({ siteId }, { legal: 1 }, sess()).lean()
    if (loiVerified(site)) {
      const { record } = await startInstallation(siteId, staff)
      app.network = { ...network, installation: { siteId, atmId, installId: record.installId, at: new Date(), by: actor.name, openedAt: new Date() } } as typeof app.network
    } else app.network = { ...network, installation: { siteId, atmId, at: new Date(), by: actor.name, pending: staff } } as typeof app.network
    app.markModified('network')
    await app.save(sess())
    const inst = app.network!.installation!
    await audit({ entity: 'OnboardingApplication', ref: appId, action: inst.installId ? 'Site installation started' : 'Site created — installation locked until the LOI is verified', detail: `Site ${siteId} · ATM ${atmId} · franchise ${network.frId}${inst.installId ? ` · installation ${inst.installId}` : ' · LOI task opened for Legal'} (KYC continues in parallel)` })
    return app.toObject()
  })
}

/**
 * UAT 08.12 "LOI Signed, Uploaded & Verified → Project Initiation": opens the installation a start-installation request
 * left pending (LOI gate) with the staff picked then. Called by Legal when a site's LOI becomes final Complete.
 */
export async function openPendingInstallation(siteId: string) {
  const app = await OnboardingApplication.findOne({ 'network.installation.siteId': siteId, 'network.installation.pending': { $exists: true }, 'network.installation.installId': { $exists: false } }, null, sess())
  if (!app?.network?.installation?.pending) return null
  const p = app.network.installation.pending
  const { record } = await startInstallation(siteId, p)
  app.network = { ...app.network, installation: { ...app.network.installation, installId: record.installId, openedAt: new Date(), pending: undefined } } as typeof app.network
  app.markModified('network')
  await app.save(sess())
  await audit({ entity: 'OnboardingApplication', ref: app.appId, action: 'Project initiated — LOI verified', detail: `Site ${siteId} · installation ${record.installId} opened for ${p.executive} / CRM ${p.crmExecutive}` })
  await emitWorkflow({ module: 'Projects', event: 'Assign', refId: `${siteId}/project-initiation`, frId: app.network.frId, vars: { Site_ID: siteId, Current_Status: `LOI verified — project initiated (installation ${record.installId})` } })
  return record.installId
}

/** Re-run provisioning for an approved application whose network records are missing (idempotent). */
export async function provisionApplication(appId: string) {
  return withTransaction(async () => {
    const app = await loadApp(appId)
    if (app.status !== 'Approved') throw conflict(`Application is ${app.status}, not Approved`, 'INVALID_STATE')
    const network = await provisionNetwork(app)
    return { ...app.toObject(), network }
  })
}

// ══════════════════════════════ KYC ══════════════════════════════

type FormFile = { name?: string; fileId?: string }
const fileOf = (v: unknown): FormFile | null => (v && typeof v === 'object' && txt((v as FormFile).name) ? (v as FormFile) : null)
/** The form's GST certificate (unit form: documents[5]; master form: gstCertificate). */
function gstFileOf(form: Record<string, unknown>): FormFile | null {
  const docs = Array.isArray(form.documents) ? (form.documents as { file?: unknown }[]) : []
  return fileOf(docs[5]?.file) ?? fileOf(form.gstCertificateDoc) ?? fileOf(form.gstCertificate)
}

/** Form documents that are KYC documents (PAN, Aadhaar, GST, MSME, rent agreement): copied into the case as version 1. */
function kycFileFromForm(type: KycDocType, f: Record<string, unknown>): FormFile | null {
  const docs = Array.isArray(f.documents) ? (f.documents as { file?: unknown }[]) : []
  switch (type) {
    case 'PAN Card': return fileOf(docs[1]?.file)
    case 'Aadhaar': return fileOf(docs[2]?.file)
    case 'Rent Agreement': return fileOf(docs[7]?.file)
    case 'GST': return gstFileOf(f)
    case 'MSME': return fileOf(f.msmeCertificate)
    default: return null
  }
}

async function openKycFromApplication(app: ApplicationDoc, status: KycCaseDoc['status'] = 'Under Verification') {
  const f = app.form as Record<string, any>
  const caseId = await bizId('KYCCASE', 'FR-APP', 4, 2418)
  const now = new Date()
  const [k] = await KycCase.create(
    [{
      caseId, applicationId: app.appId, applicant: app.applicantName, loi: String(f.loiNumber || (txt(f.siteNumber) ? `LOI-${txt(f.siteNumber)}` : `LOI-${app.appId}`)), region: [app.city, app.state].filter(Boolean).join(', '), status,
      docs: KYC_DOCS.map((type) => {
        const file = kycFileFromForm(type, f)
        return { type, versions: file ? [{ v: 1, fileId: file.fileId, file: file.name!, at: now, by: `${currentActor().name} (application)` }] : [], checked: false }
      }),
      fields: { pan: String(f.panNumber ?? f.pan ?? '').toUpperCase(), entityType: String(f.businessType ?? 'Proprietorship'), nameOnPan: String(f.applicantAuthorizedPersonName || f.nameOnPan || app.applicantName), fatherName: String(f.fatherSpouseName ?? ''), dob: String(f.dob ?? ''), aadhaarLast4: String(f.aadhaarLast4 ?? String(f.aadhaar ?? '').replace(/\D/g, '').slice(-4)), address: String(f.corrAddress ?? f.siteAddress ?? '') },
      note: '', checklist: { panActive: false, aadhaarConsent: false, addressLegible: false, rentValid: false }, submittedBy: currentActor().userId, submittedAt: new Date(), history: [{ at: new Date(), by: currentActor().name, action: 'KYC case opened', detail: status === 'Awaiting admin approval' ? `From application ${app.appId} — verification starts after the admin approval` : `From application ${app.appId}` }],
    }],
    sess(),
  )
  await audit({ entity: 'KycCase', ref: caseId, action: 'KYC case opened', after: k!.toObject() })
  return k!.toObject()
}

async function loadCase(caseId: string) {
  const k = await KycCase.findOne({ caseId }, null, sess())
  if (!k) throw notFound('KYC case')
  // cases opened before the six-document list (client 08.12.2026) get the new document rows, empty
  const have = new Set(k.docs.map((d) => d.type))
  const add = KYC_DOCS.filter((t) => !have.has(t))
  if (add.length) {
    k.docs = KYC_DOCS.map((t) => k.docs.find((d) => d.type === t) ?? { type: t, versions: [], checked: false }) as typeof k.docs
    k.markModified('docs')
  }
  return k
}

const OPEN_FOR_REVIEW: KycCaseDoc['status'][] = ['Under Verification', 'Resubmission requested']
/** The status of one document: Pending until a reviewer (or the PAN API) verifies it or rejects it with a reason. */
export const docReview = (d: KycCaseDoc['docs'][number]) => d.review?.status ?? 'Pending'

/**
 * Client 08.12.2026: verify or reject ONE KYC document (reason required on reject). A rejection sends the case back
 * for resubmission; the franchise uploads a new version of that document, which resets it to Pending.
 */
export async function reviewKycDoc(caseId: string, type: KycDocType, status: 'Verified' | 'Rejected', reason?: string) {
  return withTransaction(async () => {
    const k = await loadCase(caseId)
    if (k.status === 'Awaiting admin approval') throw conflict('The application is not admin-approved yet; KYC verification starts after the admin approval', 'ADMIN_APPROVAL_PENDING')
    if (k.status === 'Approved') throw conflict('KYC is approved and locked', 'LOCKED')
    if (!OPEN_FOR_REVIEW.includes(k.status)) throw conflict(`KYC case is ${k.status}`, 'INVALID_STATE')
    assertNotOwnRecord({ submittedBy: k.submittedBy }, 'a KYC case')
    const d = k.docs.find((x) => x.type === type)
    if (!d) throw notFound('KYC document')
    if (!d.versions.length) throw conflict(`${type} has not been uploaded yet`, 'KYC_DOC_MISSING')
    if (status === 'Rejected' && !reason?.trim()) throw badRequest('Give the reason for rejecting this document', undefined, 'REASON_REQUIRED')
    const a = currentActor()
    const before = d.review ?? { status: 'Pending' }
    d.review = { status, reason: status === 'Rejected' ? reason!.trim() : undefined, by: a.name, byUserId: a.userId, at: new Date(), method: 'Manual' }
    d.checked = status === 'Verified'
    k.markModified('docs')
    k.history.push({ at: new Date(), by: a.name, action: `${type} ${status === 'Verified' ? 'verified' : 'rejected'}`, detail: status === 'Rejected' ? reason!.trim() : `v${d.versions[0]!.v}` })
    const sendBack = status === 'Rejected' && k.status === 'Under Verification'
    if (sendBack) {
      k.status = 'Resubmission requested'
      k.decision = { by: a.name, byUserId: a.userId, at: new Date(), reason: `${type}: ${reason!.trim()}` }
    }
    await k.save(sess())
    // Client 09.12.2026: GST is checked once. Verifying / rejecting it here also updates the application's GST certificate.
    if (type === 'GST') {
      const app = await OnboardingApplication.findOne({ kycCaseId: caseId }, null, sess())
      if (app && app.gst && app.gst.status !== (status === 'Verified' ? 'Verified' : 'Pending')) {
        const g = app.toObject().gst!
        app.gst = status === 'Verified' ? { ...g, status: 'Verified', verifiedAt: new Date(), verifiedBy: a.name, reason: undefined } : { ...g, status: 'Pending', reason: reason!.trim() }
        await app.save(sess())
        await audit({ entity: 'OnboardingApplication', ref: app.appId, action: status === 'Verified' ? 'GST certificate verified' : 'GST certificate rejected', detail: `From KYC ${caseId}${status === 'Rejected' ? ` — ${reason!.trim()}` : ''}` })
      }
    }
    await audit({ entity: 'KycCase', ref: caseId, action: `KYC document ${status === 'Verified' ? 'verified' : 'rejected'}`, detail: `${type}${status === 'Rejected' ? ` — ${reason!.trim()}` : ''}`, before: { [type]: before }, after: { [type]: d.review } })
    if (sendBack) {
      if (k.franchiseId) await Franchise.updateOne({ frId: k.franchiseId }, { $set: { kyc: 'Pending' } }, sess())
      await emitWorkflow({ module: 'Onboarding', event: 'Reject', refId: caseId, frId: k.franchiseId, vars: { Record_ID: caseId, Franchise_Name: k.applicant, Current_Status: k.status, Pending_Action: `${type}: ${reason!.trim()}` }, nextAction: { title: `Re-upload ${type} for KYC ${caseId}`, dueHours: 72 } })
    }
    return k.toObject()
  })
}

/** Open a KYC case for an existing franchise (KYC upload page). Franchise KYC → "In review". */
export async function openKycCase(input: { franchiseId: string; applicant?: string; loi?: string; fields: KycCaseDoc['fields'] }) {
  return withTransaction(async () => {
    const fr = await Franchise.findOne({ frId: input.franchiseId }, null, sess())
    if (!fr) throw badRequest(`Franchise ${input.franchiseId} not found`, undefined, 'FRANCHISE_NOT_FOUND')
    if (await KycCase.exists({ franchiseId: fr.frId, status: 'Under Verification' }).session(sess().session ?? null)) throw conflict('A KYC case for this franchise is already under verification', 'DUPLICATE')
    // Masters: entity type from 'kycEntityTypes' (admin-editable; HUF / Other exist only there)
    input.fields.entityType = (await assertMaster('kycEntityTypes', input.fields.entityType, { field: 'fields.entityType' })) ?? input.fields.entityType
    const caseId = await bizId('KYCCASE', 'FR-APP', 4, 2418)
    const a = currentActor()
    const [k] = await KycCase.create(
      [{ caseId, franchiseId: fr.frId, applicant: input.applicant ?? fr.name, loi: input.loi ?? `LOI-${fr.frId}`, region: `${fr.city}, ${fr.state}`, status: 'Under Verification', docs: KYC_DOCS.map((type) => ({ type, versions: [], checked: false })), fields: { ...input.fields, pan: input.fields.pan.toUpperCase() }, note: '', checklist: { panActive: false, aadhaarConsent: false, addressLegible: false, rentValid: false }, submittedBy: a.userId, submittedAt: new Date(), history: [{ at: new Date(), by: a.name, action: 'KYC case opened' }] }],
      sess(),
    )
    const before = fr.kyc
    fr.kyc = 'In review'
    await fr.save(sess())
    await audit({ entity: 'KycCase', ref: caseId, action: 'KYC case opened', after: k!.toObject() })
    await audit({ entity: 'Franchise', ref: fr.frId, action: 'KYC status changed', before: { kyc: before }, after: { kyc: 'In review' } })
    await emitWorkflow({ module: 'Onboarding', event: 'Submit', refId: caseId, frId: fr.frId, vars: { Record_ID: caseId, Franchise_Name: fr.name, Current_Status: 'Under Verification' }, nextAction: { title: `Verify KYC ${caseId} (${fr.name})`, dueHours: 48 } })
    return k!.toObject()
  })
}

export async function addKycDocVersion(caseId: string, type: KycDocType, file: { fileId?: string; name: string }) {
  return withTransaction(async () => {
    const k = await loadCase(caseId)
    if (k.status === 'Approved') throw conflict('KYC is approved and locked', 'LOCKED')
    if (type === 'GST') await assertGstUploadAllowed(k.franchiseId)
    const d = k.docs.find((x) => x.type === type)
    if (!d) throw notFound('KYC document')
    const v = (d.versions[0]?.v ?? 0) + 1
    d.versions.unshift({ v, fileId: file.fileId, file: file.name, at: new Date(), by: currentActor().name })
    d.checked = false
    d.review = undefined // a new version is reviewed again
    // back to verification once no document is left rejected
    if (k.status === 'Resubmission requested' && !k.docs.some((x) => x.review?.status === 'Rejected')) k.status = 'Under Verification'
    k.markModified('docs')
    k.history.push({ at: new Date(), by: currentActor().name, action: `${type} v${v} uploaded`, detail: file.name })
    await k.save(sess())
    await audit({ entity: 'KycCase', ref: caseId, action: `${type} v${v} uploaded` })
    return k.toObject()
  })
}

/** Case details the reviewer may correct while the case is open (Aadhaar: last 4 digits only). */
export const KYC_FIELD_KEYS = ['pan', 'entityType', 'nameOnPan', 'fatherName', 'dob', 'aadhaarLast4', 'address'] as const
/** Inputs of the provider PAN check: changing any of them makes the stored check result stale. */
const PAN_CHECK_INPUTS: (typeof KYC_FIELD_KEYS)[number][] = ['pan', 'nameOnPan', 'dob']

export async function updateKycReview(caseId: string, patch: { note?: string; checklist?: Partial<KycCaseDoc['checklist']>; checkedDocs?: string[]; fields?: Partial<KycCaseDoc['fields']> }) {
  return withTransaction(async () => {
    const k = await loadCase(caseId)
    if (k.status === 'Awaiting admin approval') throw conflict('The application is not admin-approved yet; KYC verification starts after the admin approval', 'ADMIN_APPROVAL_PENDING')
    if (k.status === 'Approved') throw conflict('KYC is approved and locked', 'LOCKED')
    const before = k.toObject()
    if (patch.note !== undefined) k.note = patch.note
    if (patch.checklist) k.checklist = { ...k.checklist, ...patch.checklist }
    if (patch.checkedDocs) for (const d of k.docs) d.checked = patch.checkedDocs.includes(d.type)
    // Case details: only keys actually sent and actually different are changed (PAN upper-cased, text trimmed).
    const changed: (typeof KYC_FIELD_KEYS)[number][] = []
    if (patch.fields) {
      const cur = { ...(before.fields ?? {}) } as Record<string, string | undefined>
      const next = { ...cur }
      for (const key of KYC_FIELD_KEYS) {
        const raw = patch.fields[key]
        if (raw === undefined) continue
        let v = key === 'pan' ? raw.trim().toUpperCase() : raw.trim()
        if ((cur[key] ?? '') === v) continue
        if (key === 'entityType') v = (await assertMaster('kycEntityTypes', v, { allowStored: cur.entityType, field: 'fields.entityType' })) ?? v
        next[key] = key === 'fatherName' && !v ? undefined : v
        changed.push(key)
      }
      if (changed.length) {
        k.fields = next as KycCaseDoc['fields']
        k.markModified('fields')
      }
    }
    // A PAN / name / DOB change invalidates the provider check: the PAN check must be run again before approval.
    const panReset = changed.some((c) => PAN_CHECK_INPUTS.includes(c)) && (!!before.api || !!before.checklist?.panActive)
    if (panReset) {
      k.set('api', undefined)
      k.checklist = { ...k.checklist, panActive: false }
    }
    // client 08.12.2026: a PAN / name / DOB change also un-verifies the PAN document (verify again by API or by hand)
    const panDoc = k.docs.find((d) => d.type === 'PAN Card')
    if (changed.some((c) => PAN_CHECK_INPUTS.includes(c)) && panDoc?.review) {
      panDoc.review = undefined
      panDoc.checked = false
    }
    if (changed.length) k.history.push({ at: new Date(), by: currentActor().name, action: 'KYC details updated', detail: `${changed.join(', ')}${panReset ? ' · PAN check reset' : ''}` })
    k.markModified('docs')
    await k.save(sess())
    await audit({ entity: 'KycCase', ref: caseId, action: 'KYC review updated', before: { note: before.note, checklist: before.checklist }, after: { note: k.note, checklist: k.checklist } })
    if (changed.length) {
      const pick = (o: Record<string, unknown> | undefined) => Object.fromEntries(changed.map((c) => [c, o?.[c] ?? null]))
      await audit({
        entity: 'KycCase', ref: caseId, action: 'KYC details updated', detail: panReset ? `${changed.join(', ')} · PAN check reset` : changed.join(', '),
        before: { fields: pick(before.fields as Record<string, unknown>), ...(panReset ? { api: before.api ?? null, panActive: !!before.checklist?.panActive } : {}) },
        after: { fields: pick(k.fields as Record<string, unknown>), ...(panReset ? { api: null, panActive: false } : {}) },
      })
    }
    return k.toObject()
  })
}

/** Region as the queue offers it: the part after the city ("Pune, Maharashtra" → "Maharashtra"); the whole value when there is no comma. */
export const regionKey = (region: string | undefined | null) => {
  const r = (region ?? '').trim()
  const i = r.lastIndexOf(',')
  return (i >= 0 ? r.slice(i + 1) : r).trim()
}
/** Distinct queue regions (sorted) with the number of cases in each. */
export async function kycRegions() {
  const rows = await KycCase.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$region', n: { $sum: 1 } } }])
  const by = new Map<string, number>()
  for (const r of rows) {
    const key = regionKey(r._id)
    if (key) by.set(key, (by.get(key) ?? 0) + r.n)
  }
  return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([region, count]) => ({ region, count }))
}

/** Run the PAN check through the KYC provider (name-match score stored on the case). */
export async function runKycCheck(caseId: string) {
  return withTransaction(async () => {
    const k = await loadCase(caseId)
    if (k.status === 'Awaiting admin approval') throw conflict('The application is not admin-approved yet; KYC verification starts after the admin approval', 'ADMIN_APPROVAL_PENDING')
    if (!k.fields.pan) throw badRequest('PAN is missing on the case', undefined, 'PAN_REQUIRED')
    const p = kycProvider()
    const r = await p.verifyPan({ pan: k.fields.pan, name: k.fields.nameOnPan, dob: k.fields.dob })
    k.api = { at: r.checkedAt, nameMatch: r.nameMatch, panStatus: r.panStatus, providerRef: r.providerRef, provider: p.name }
    if (r.panStatus === 'Active') k.checklist = { ...k.checklist, panActive: true }
    // client 08.12.2026: an Active PAN from the API verifies the uploaded PAN document (method API)
    const pan = k.docs.find((d) => d.type === 'PAN Card')
    if (r.panStatus === 'Active' && pan?.versions.length && OPEN_FOR_REVIEW.includes(k.status)) {
      const a = currentActor()
      pan.review = { status: 'Verified', by: a.name, byUserId: a.userId, at: new Date(), method: 'API' }
      pan.checked = true
      k.markModified('docs')
    }
    k.history.push({ at: new Date(), by: currentActor().name, action: 'PAN verification run', detail: `${r.panStatus} · name match ${r.nameMatch}%` })
    await k.save(sess())
    await audit({ entity: 'KycCase', ref: caseId, action: 'PAN verification run', after: k.api })
    return { ...k.toObject(), check: { ok: r.ok, error: r.error } }
  })
}

/** Approve / request resubmission. Maker-checker vs whoever opened the case. Franchise KYC follows the decision. */
export async function decideKyc(caseId: string, approve: boolean, reason?: string) {
  return withTransaction(async () => {
    const k = await loadCase(caseId)
    if (k.status === 'Awaiting admin approval') throw conflict('The application is not admin-approved yet; KYC verification starts after the admin approval', 'ADMIN_APPROVAL_PENDING')
    if (k.status !== 'Under Verification') throw conflict(`KYC case is ${k.status}`, 'INVALID_STATE')
    assertNotOwnRecord({ submittedBy: k.submittedBy }, 'a KYC case')
    if (!approve && !reason?.trim()) throw badRequest('A reason is required to request resubmission', undefined, 'REASON_REQUIRED')
    if (approve) {
      // client 08.12.2026: every required document uploaded, and every uploaded document verified one by one
      const missing = KYC_REQUIRED_DOCS.filter((t) => !k.docs.find((d) => d.type === t)?.versions.length)
      if (missing.length) throw conflict(`Documents missing: ${missing.join(', ')}`, 'KYC_INCOMPLETE')
      // client 09.12.2026: optional documents (GST, MSME) never block the approval — only the required ones are verified
      const open = k.docs.filter((d) => KYC_REQUIRED_DOCS.includes(d.type) && d.versions.length && docReview(d) !== 'Verified').map((d) => `${d.type} (${docReview(d)})`)
      if (open.length) throw conflict(`Verify each document before approving: ${open.join(', ')}`, 'KYC_DOCS_UNVERIFIED')
    }
    const a = currentActor()
    let approvedApp: HydratedDocument<ApplicationDoc> | null = null
    if (approve) {
      // An approved KYC reads as approved everywhere: optional documents still waiting for a check are approved with it.
      for (const d of k.docs) {
        if (!KYC_REQUIRED_DOCS.includes(d.type) && d.versions.length && docReview(d) === 'Pending') {
          d.review = { status: 'Verified', by: a.name, byUserId: a.userId, at: new Date(), method: 'Manual' }
          d.checked = true
        }
      }
      k.markModified('docs')
      const app = await OnboardingApplication.findOne({ kycCaseId: caseId }, null, sess())
      if (app?.gst && app.gst.status === 'Uploaded') {
        // no separate GST check happened: say so wherever the status shows (franchise page read "GST Verified" as if checked)
        app.gst = { ...app.toObject().gst!, status: 'Verified', verifiedAt: new Date(), verifiedBy: a.name, reason: undefined, via: `KYC ${caseId} approval (no separate GST check)` }
        await app.save(sess())
        await audit({ entity: 'OnboardingApplication', ref: app.appId, action: 'GST certificate verified', detail: `With KYC ${caseId} approval` })
      }
      approvedApp = app?.status === 'KYC pending' ? app : null
    }
    k.status = approve ? 'Approved' : 'Resubmission requested'
    k.decision = { by: a.name, byUserId: a.userId, at: new Date(), reason }
    k.history.push({ at: new Date(), by: a.name, action: approve ? 'KYC approved' : 'Resubmission requested', detail: reason })
    // A case opened from an application before its franchise existed: find the franchise through the application.
    if (!k.franchiseId) {
      const app = await OnboardingApplication.findOne({ kycCaseId: caseId, 'network.frId': { $exists: true } }, { network: 1 }, sess()).lean()
      if (app?.network?.frId) k.franchiseId = app.network.frId
    }
    await k.save(sess())
    if (k.franchiseId) {
      const fr = await Franchise.findOne({ frId: k.franchiseId }, null, sess())
      if (fr) {
        const before = fr.kyc
        fr.kyc = approve ? 'Verified' : 'Pending'
        await fr.save(sess())
        await audit({ entity: 'Franchise', ref: fr.frId, action: 'KYC status changed', before: { kyc: before }, after: { kyc: fr.kyc } })
      }
    }
    // client 09.12.2026: approving the KYC approves the application too (franchise, site and ATM are created now)
    if (approvedApp) {
      await moveApplication(approvedApp, 'Approved', `KYC ${caseId} approved`)
      if (!k.franchiseId && approvedApp.network?.frId) {
        k.franchiseId = approvedApp.network.frId
        await k.save(sess())
        await Franchise.updateOne({ frId: k.franchiseId }, { $set: { kyc: 'Verified' } }, sess())
      }
    }
    // an approved KYC case completes the sites' Legal › KYC track and re-checks their steps
    if (k.franchiseId && approve) await recomputeForFranchise(k.franchiseId)
    await audit({ entity: 'KycCase', ref: caseId, action: approve ? 'KYC approved' : 'KYC resubmission requested', detail: reason })
    await emitWorkflow({ module: 'Onboarding', event: approve ? 'Approve' : 'Reject', refId: caseId, frId: k.franchiseId, vars: { Record_ID: caseId, Franchise_Name: k.applicant, Current_Status: k.status, Pending_Action: approve ? undefined : reason }, nextAction: approve ? undefined : { title: `Resubmit KYC documents (${caseId})`, dueHours: 72 } })
    return k.toObject()
  })
}

// ══════════════════════════════ Employee onboarding ══════════════════════════════

export async function saveOnbEmployee(onboardingId: string | null, input: Omit<Partial<OnbEmployeeDoc>, 'history' | 'employeeId' | 'onboardingId'> & { profile?: Record<string, unknown> }) {
  return withTransaction(async () => {
    const a = currentActor()
    const profile = input.profile ? minimise(input.profile) : undefined
    if (onboardingId) {
      const e = await OnboardingEmployee.findOne({ onboardingId }, null, sess())
      if (!e) throw notFound('Employee onboarding record')
      const before = e.toObject()
      const { employeeCode: _c, tpCode: _t, status: _s, createdBy: _cb, ...rest } = input
      Object.assign(e, rest)
      if (profile) {
        e.profile = mergeKeepingMasked(before.profile as Record<string, unknown> | undefined, profile)
        e.markModified('profile')
      }
      e.history.push({ at: new Date(), by: a.name, action: 'Updated' })
      await e.save(sess())
      await audit({ entity: 'OnboardingEmployee', ref: onboardingId, action: 'Employee onboarding updated', before, after: e.toObject() })
      return e.toObject()
    }
    if (input.email && (await OnboardingEmployee.exists({ email: input.email.toLowerCase() }).session(sess().session ?? null))) throw conflict('An onboarding record with this email already exists', 'DUPLICATE')
    const [e] = await OnboardingEmployee.create(
      [{
        ...input, profile: profile ?? {}, onboardingId: await bizId('ONBEMP', 'ONB', 4), employeeCode: `DITMP${await nextSeq('ONBEMPCODE', 252615)}`, tpCode: `TP${await nextSeq('ONBTPCODE', 33694)}`,
        status: 'Pending', history: [{ at: new Date(), by: a.name, action: 'Created' }], createdBy: a.userId,
      }],
      sess(),
    )
    await audit({ entity: 'OnboardingEmployee', ref: e!.onboardingId, action: 'Employee onboarding created', after: e!.toObject() })
    return e!.toObject()
  })
}

async function softDelete(M: typeof OnboardingApplication | typeof OnboardingEmployee, filter: Record<string, unknown>, reason: string) {
  const a = currentActor()
  await (M as typeof OnboardingApplication).updateOne(filter, { $set: { deleted: true, deletedAt: new Date(), deletedBy: a.userId, deletedByName: a.name, deleteReason: reason } }, sess())
}
/** Only Draft applications can be deleted (soft; reason kept). */
export async function deleteApplication(appId: string, reason: string) {
  return withTransaction(async () => {
    const app = await loadApp(appId)
    if (app.status !== 'Draft') throw conflict(`Only Draft applications can be deleted (this one is ${app.status})`, 'NOT_DRAFT')
    await softDelete(OnboardingApplication, { appId }, reason)
    await audit({ entity: 'OnboardingApplication', ref: appId, action: 'Draft application deleted (soft)', detail: reason })
    return { deleted: true, appId }
  })
}
/** Only onboarding records that were never activated (Pending, no employee id) can be deleted (soft; reason kept). */
export async function deleteOnbEmployee(onboardingId: string, reason: string) {
  return withTransaction(async () => {
    const e = await OnboardingEmployee.findOne({ onboardingId }, null, sess())
    if (!e) throw notFound('Employee onboarding record')
    if (e.status !== 'Pending' || e.employeeId) throw conflict(`Only draft (Pending, not activated) records can be deleted (this one is ${e.status})`, 'NOT_DRAFT')
    await softDelete(OnboardingEmployee, { onboardingId }, reason)
    await audit({ entity: 'OnboardingEmployee', ref: onboardingId, action: 'Draft employee onboarding deleted (soft)', detail: reason })
    return { deleted: true, onboardingId }
  })
}

/** Status change; activation creates the hierarchy employee (phase-1 employees) once. */
export async function setOnbEmployeeStatus(onboardingId: string, status: OnbEmployeeDoc['status'], reason?: string) {
  return withTransaction(async () => {
    const e = await OnboardingEmployee.findOne({ onboardingId }, null, sess())
    if (!e) throw notFound('Employee onboarding record')
    const from = e.status
    if (from === status) return e.toObject()
    if ((status === 'Active' || status === 'Probation') && !e.employeeId) {
      if (!e.email) throw badRequest('Email is required before activation', undefined, 'EMAIL_REQUIRED')
      const mgr = e.reportingManager ? await Employee.findOne({ $or: [{ employeeId: e.reportingManager }, { name: e.reportingManager }], status: 'Active' }, { employeeId: 1 }, sess()).lean() : null
      const emp = await createEmployee({ name: e.fullName, email: e.email, designation: e.designation || 'Employee', department: e.department || 'General', mobile: e.mobile, reportsTo: mgr?.employeeId })
      e.employeeId = emp.employeeId
    }
    e.status = status
    e.history.push({ at: new Date(), by: currentActor().name, action: `Status ${from} → ${status}`, detail: reason })
    await e.save(sess())
    await audit({ entity: 'OnboardingEmployee', ref: onboardingId, action: `Status ${from} → ${status}`, detail: reason, before: { status: from }, after: { status, employeeId: e.employeeId } })
    return e.toObject()
  })
}

/** List view projection: bank account numbers masked. */
export function maskEmployee(e: OnbEmployeeDoc) {
  const p = { ...(e.profile ?? {}) } as Record<string, unknown>
  if ('accountNumber' in p) p.accountNumber = maskAccount(p.accountNumber)
  return { ...e, profile: p }
}


// ══════════════════════════ Documents & GST (UAT 06.12.2026 §13, §19–20) ══════════════════════════

type DocRow = { name: string; type: string; group: string; fileId?: string; uploadedAt?: Date; uploadedBy?: string; mimeType?: string; size?: number }

/** Every document uploaded for an application in one list: form documents, PPT images, photo / signature, GST / MSME, KYC versions and later GST uploads. */
export async function applicationDocuments(appId: string) {
  const app = await OnboardingApplication.findOne({ appId }).lean()
  if (!app) throw notFound('Application')
  const f = (app.form ?? {}) as Record<string, unknown>
  const rows: DocRow[] = []
  const add = (v: unknown, type: string, group: string) => {
    const file = fileOf(v)
    if (file) rows.push({ name: file.name!, type, group, fileId: file.fileId })
  }
  const DOC_NAMES = ['PPT', 'PAN Card', 'Aadhaar Card', 'Pass-book / cancelled cheque', 'Bank statement (6 months)', 'GST Certificate', 'Other business proof', 'Rent agreement']
  ;(Array.isArray(f.documents) ? (f.documents as { file?: unknown }[]) : []).forEach((d, i) => add(d?.file, DOC_NAMES[i] ?? `Document ${i + 1}`, i === 0 ? 'PPT' : i === 1 || i === 2 || i === 7 ? 'KYC' : 'Document'))
  imagesOf(Array.isArray(f.images) ? (f.images as unknown[]) : []).forEach((v, i) => add(v, `PPT image ${i + 1}`, 'PPT'))
  add(f.applicantPhoto, 'Applicant photograph', 'Photo')
  add(f.signature, 'Franchise signature proof', 'Photo')
  add(f.msmeCertificate, 'MSME Certificate', 'GST / MSME')
  add(f.gstCertificate, 'GST Certificate', 'GST / MSME')
  add(f.gstCertificateDoc, 'GST Certificate', 'GST / MSME')
  // master form: any other file-like values (KYC proofs, cheque, etc.)
  for (const [k, v] of Object.entries(f)) {
    if (['documents', 'images', 'applicantPhoto', 'signature', 'msmeCertificate', 'gstCertificate', 'gstCertificateDoc'].includes(k)) continue
    if (fileOf(v) && (v as { size?: unknown }).size !== undefined) add(v, k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()).trim(), 'Document')
  }
  if (app.gst?.name && !rows.some((r) => r.fileId && r.fileId === app.gst?.fileId)) rows.push({ name: app.gst.name, type: 'GST Certificate', group: 'GST / MSME', fileId: app.gst.fileId, uploadedAt: app.gst.uploadedAt, uploadedBy: app.gst.uploadedBy })
  if (app.kycCaseId) {
    const k = await KycCase.findOne({ caseId: app.kycCaseId }, { docs: 1 }).lean()
    for (const d of k?.docs ?? [])
      for (const v of d.versions ?? []) if (!rows.some((r) => r.fileId && r.fileId === v.fileId)) rows.push({ name: v.file, type: `${d.type} (v${v.v})`, group: 'KYC', fileId: v.fileId, uploadedAt: v.at, uploadedBy: v.by })
  }
  // Upload date / uploader / type from the stored file records.
  const ids = rows.map((r) => r.fileId).filter((x): x is string => !!x)
  const stored = ids.length ? await StoredFile.find({ fileId: { $in: ids } }, { fileId: 1, createdAt: 1, uploadedByName: 1, mimeType: 1, size: 1 }).lean() : []
  const by = new Map(stored.map((x) => [x.fileId, x as { createdAt?: Date; uploadedByName?: string; mimeType?: string; size?: number }]))
  return {
    appId,
    items: rows.map((r) => {
      const m = r.fileId ? by.get(r.fileId) : undefined
      return { ...r, uploadedAt: r.uploadedAt ?? m?.createdAt ?? app.submittedAt ?? app.createdAt, uploadedBy: r.uploadedBy ?? m?.uploadedByName, mimeType: m?.mimeType, size: m?.size }
    }),
  }
}

/** Upload / replace the GST certificate after registration (any status, also after approval). */
export async function uploadApplicationGst(appId: string, input: { fileId?: string; name: string; gstin?: string }) {
  return withTransaction(async () => {
    const app = await loadApp(appId)
    await assertGstUploadAllowed(app.network?.frId)
    if (input.gstin && !GSTIN_RX.test(input.gstin.toUpperCase())) throw badRequest('Enter a valid 15-character GSTIN', undefined, 'GSTIN_INVALID')
    const a = currentActor()
    const before = app.toObject().gst
    app.gst = { status: 'Uploaded', fileId: input.fileId, name: input.name, gstin: input.gstin?.toUpperCase() || app.gst?.gstin, uploadedAt: new Date(), uploadedBy: a.name, uploadedByUserId: a.userId }
    await app.save(sess())
    await audit({ entity: 'OnboardingApplication', ref: appId, action: 'GST certificate uploaded', detail: input.name, before, after: app.gst })
    if (app.network?.frId) await audit({ entity: 'Franchise', ref: app.network.frId, action: 'GST certificate uploaded', detail: `${input.name} (application ${appId})` })
    return app.toObject()
  })
}

/** Admin verifies (or sends back) a GST certificate. Maker-checker against whoever uploaded it. */
export async function verifyApplicationGst(appId: string, approve: boolean, reason?: string) {
  return withTransaction(async () => {
    const app = await loadApp(appId)
    if (app.gst?.status !== 'Uploaded') throw conflict('No uploaded GST certificate is waiting for verification', 'INVALID_STATE')
    assertNotOwnRecord({ createdBy: app.gst.uploadedByUserId }, 'a GST certificate')
    if (!approve && !reason?.trim()) throw badRequest('Say why the GST certificate is not accepted', undefined, 'REASON_REQUIRED')
    const a = currentActor()
    const g = app.toObject().gst!
    app.gst = approve ? { ...g, status: 'Verified', verifiedAt: new Date(), verifiedBy: a.name, reason: undefined } : { status: 'Pending', gstin: app.gst.gstin, reason }
    await app.save(sess())
    // Client 09.12.2026: GST is checked once. The same decision is recorded on the GST document of the KYC case.
    if (app.kycCaseId) {
      const k = await KycCase.findOne({ caseId: app.kycCaseId }, null, sess())
      const d = k?.docs.find((x) => x.type === 'GST')
      if (k && d?.versions.length && k.status !== 'Approved') {
        d.review = { status: approve ? 'Verified' : 'Rejected', reason: approve ? undefined : reason?.trim(), by: a.name, byUserId: a.userId, at: new Date(), method: 'Manual' }
        d.checked = approve
        k.markModified('docs')
        k.history.push({ at: new Date(), by: a.name, action: `GST ${approve ? 'verified' : 'rejected'} on the application`, detail: approve ? `v${d.versions[0]!.v}` : reason?.trim() })
        await k.save(sess())
      }
    }
    await audit({ entity: 'OnboardingApplication', ref: appId, action: approve ? 'GST certificate verified' : 'GST certificate rejected', detail: reason })
    return app.toObject()
  })
}
