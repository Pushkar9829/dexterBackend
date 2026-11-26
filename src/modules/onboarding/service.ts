import { nextSeq } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, notFound } from '../../lib/errors.js'
import { kycProvider } from '../../providers/kyc.js'
import { audit } from '../audit/service.js'
import { Employee } from '../employees/model.js'
import { createEmployee } from '../employees/service.js'
import type { HydratedDocument } from 'mongoose'
import { Franchise, type ParentRef, type Tier } from '../franchises/model.js'
import { ALLOWED_PARENT, createFranchise } from '../franchises/service.js'
import { Site } from '../sites/model.js'
import { createSite } from '../sites/service.js'
import { bizId } from '../projects/common.js'
import { assertNotOwnRecord, emitWorkflow } from '../workflow/service.js'
import { KYC_DOCS, KycCase, OnboardingApplication, OnboardingEmployee, type AppStatus, type ApplicationDoc, type KycCaseDoc, type OnbEmployeeDoc } from './model.js'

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

const TRANSITIONS: Record<AppStatus, AppStatus[]> = {
  Draft: ['Under review'],
  'Under review': ['KYC pending', 'Rejected'],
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
    const name = input.applicantName || String(form.franchiseName || form.shopOwnerName || 'Untitled applicant')
    const email = input.applicantEmail || String(form.email || '')
    if (app) {
      if (!['Draft', 'Rejected', 'Under review'].includes(app.status)) throw conflict(`Application is ${app.status} and can no longer be edited`, 'LOCKED')
      app.form = form
      app.applicantName = name
      app.applicantEmail = email
      if (input.type) app.type = input.type
      app.state = String(form.state ?? app.state ?? '')
      app.city = String(form.city ?? app.city ?? '')
      app.markModified('form')
    } else {
      const n = await nextSeq('ONBAPP')
      app = (await OnboardingApplication.create([{ appId: `APP-${new Date().getFullYear()}-${String(n).padStart(4, '0')}`, applicantName: name, applicantEmail: email, type: input.type ?? 'Franchise', status: 'Draft', form, state: String(form.state ?? ''), city: String(form.city ?? ''), source: input.source, history: [{ at: new Date(), by: actor.name, byUserId: actor.userId, to: 'Draft', note: 'Created' }], createdBy: actor.userId }], sess()))[0]!
    }
    const doc = app!
    if (input.submit && doc.status !== 'Under review') {
      if (!TRANSITIONS[doc.status].includes('Under review')) throw conflict(`Cannot submit an application that is ${doc.status}`, 'INVALID_STATE')
      const missing = ['siteName', 'state', 'city', 'franchiseName', 'contactNumber', 'email'].filter((k) => !String(form[k] ?? '').trim())
      if (missing.length) throw badRequest('Complete the mandatory fields before submitting', { missing }, 'INCOMPLETE_APPLICATION')
      doc.history.push({ at: new Date(), by: actor.name, byUserId: actor.userId, from: doc.status, to: 'Under review', note: 'Submitted' })
      doc.status = 'Under review'
      doc.submittedAt = new Date()
    }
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
    if (to === 'Approved' || to === 'Rejected') assertNotOwnRecord({ createdBy: app.createdBy }, 'an application')
    if (to === 'Rejected' && !note?.trim()) throw badRequest('A rejection reason is required', undefined, 'REASON_REQUIRED')
    const actor = currentActor()
    if (to === 'KYC pending' && !app.kycCaseId) app.kycCaseId = (await openKycFromApplication(app.toObject())).caseId
    if (to === 'Approved') {
      const k = app.kycCaseId ? await KycCase.findOne({ caseId: app.kycCaseId }, { status: 1 }, sess()).lean() : null
      if (k?.status !== 'Approved') throw conflict('KYC must be approved before the application can be approved', 'KYC_NOT_APPROVED')
    }
    if (to === 'Approved' || to === 'Rejected') app.decision = { by: actor.name, byUserId: actor.userId, at: new Date(), reason: note }
    app.history.push({ at: new Date(), by: actor.name, byUserId: actor.userId, from, to, note })
    app.status = to
    await app.save(sess())
    if (to === 'Approved') await provisionNetwork(app)
    await audit({ entity: 'OnboardingApplication', ref: appId, action: `Application ${from} → ${to}`, detail: note, before: { status: from }, after: { status: to } })
    const event = to === 'Approved' ? 'Approve' : to === 'Rejected' ? 'Reject' : to === 'Under review' ? 'Return' : 'Submit'
    await emitWorkflow({ module: 'Onboarding', event, refId: appId, vars: { Record_ID: appId, Franchise_Name: app.applicantName, Current_Status: to, Pending_Action: note }, nextAction: to === 'KYC pending' ? { title: `KYC verification for ${app.applicantName} (${app.kycCaseId})`, dueHours: 48 } : undefined })
    return app.toObject()
  })
}

// ══════════════════════════ Approval → network ══════════════════════════

const TIER_OF_TYPE: Record<ApplicationDoc['type'], Tier> = { Franchise: 'Franchise', 'Master Franchise': 'Master', 'Super Master Franchise': 'Super Master' }
const SITE_TYPES = ['FFM', 'SF', 'CRA', 'BM'] as const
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
  if (app.network?.frId) return app.network
  const form = app.form as Record<string, unknown>
  const tier = TIER_OF_TYPE[app.type] ?? 'Franchise'
  const state = s(form.state) || s(app.state)
  const city = s(form.city) || s(app.city)
  if (!state || !city) throw badRequest('The application has no state / city — complete the form before approval', undefined, 'INCOMPLETE_APPLICATION')
  const fr = await createFranchise({
    name: s(form.franchiseName) || app.applicantName, tier, state, city, parent: await parentFromForm(tier, form),
    contactEmail: s(form.email) || app.applicantEmail || undefined, contactMobile: /^[6-9]\d{9}$/.test(s(form.contactNumber)) ? s(form.contactNumber) : undefined,
  })
  const siteIds: string[] = []
  const skipped: { reason: string }[] = []
  const siteId = s(form.siteNumber) || s(form.siteId)
  const atmId = (s(form.existingAtmId) || s(form.atmId)).toUpperCase()
  if (tier === 'Franchise' && (siteId || atmId)) {
    const pin = s(form.pinCode)
    const reason = !siteId || !/^[A-Za-z0-9-]{4,40}$/.test(siteId) ? 'Site ID missing or invalid'
      : !atmId || !/^[A-Z0-9]{4,20}$/.test(atmId) ? 'ATM ID missing or invalid'
      : !/^\d{6}$/.test(pin) ? 'PIN code missing or invalid'
      : (await Site.exists({ $or: [{ siteId }, { atmId }] }).session(sess().session ?? null)) ? `Site ${siteId} / ATM ${atmId} already exists`
      : null
    if (reason) skipped.push({ reason })
    else {
      const siteType = (SITE_TYPES as readonly string[]).includes(s(form.siteType)) ? (s(form.siteType) as (typeof SITE_TYPES)[number]) : 'FFM'
      const site = await createSite({
        siteId, atmId, frId: fr.frId, projectType: s(form.projectType) || 'WLA', plan: s(form.plan) || 'Standard', siteType, machineType: s(form.machineType) || 'ATM',
        location: s(form.siteName) || `${fr.name} - ${city}`, address: s(form.siteAddress) || s(form.corrAddress) || city, state, district: s(form.district) || city, pin,
      })
      siteIds.push(site.siteId)
    }
  }
  const actor = currentActor()
  app.network = { frId: fr.frId, siteIds, skipped, at: new Date(), by: actor.userId }
  app.markModified('network')
  await app.save(sess())
  await audit({ entity: 'OnboardingApplication', ref: app.appId, action: 'Network records created from approved application', detail: `${fr.frId}${siteIds.length ? ` · sites ${siteIds.join(', ')}` : ''}${skipped.length ? ` · skipped: ${skipped.map((x) => x.reason).join('; ')}` : ''}`, after: app.network })
  return app.network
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

async function openKycFromApplication(app: ApplicationDoc) {
  const f = app.form as Record<string, any>
  const caseId = await bizId('KYCCASE', 'FR-APP', 4, 2418)
  const [k] = await KycCase.create(
    [{
      caseId, applicationId: app.appId, applicant: app.applicantName, loi: String(f.loiNumber ?? `LOI-${app.appId}`), region: [app.city, app.state].filter(Boolean).join(', '), status: 'Under Verification',
      docs: KYC_DOCS.map((type) => ({ type, versions: [], checked: false })),
      fields: { pan: String(f.panNumber ?? f.pan ?? '').toUpperCase(), entityType: String(f.businessType ?? 'Proprietorship'), nameOnPan: String(f.shopOwnerName ?? app.applicantName), dob: String(f.dob ?? ''), aadhaarLast4: String(f.aadhaarLast4 ?? String(f.aadhaar ?? '').replace(/\D/g, '').slice(-4)), address: String(f.corrAddress ?? f.siteAddress ?? '') },
      note: '', checklist: { panActive: false, aadhaarConsent: false, addressLegible: false, rentValid: false }, submittedBy: currentActor().userId, submittedAt: new Date(), history: [{ at: new Date(), by: currentActor().name, action: 'KYC case opened', detail: `From application ${app.appId}` }],
    }],
    sess(),
  )
  await audit({ entity: 'KycCase', ref: caseId, action: 'KYC case opened', after: k!.toObject() })
  return k!.toObject()
}

async function loadCase(caseId: string) {
  const k = await KycCase.findOne({ caseId }, null, sess())
  if (!k) throw notFound('KYC case')
  return k
}

/** Open a KYC case for an existing franchise (KYC upload page). Franchise KYC → "In review". */
export async function openKycCase(input: { franchiseId: string; applicant?: string; loi?: string; fields: KycCaseDoc['fields'] }) {
  return withTransaction(async () => {
    const fr = await Franchise.findOne({ frId: input.franchiseId }, null, sess())
    if (!fr) throw badRequest(`Franchise ${input.franchiseId} not found`, undefined, 'FRANCHISE_NOT_FOUND')
    if (await KycCase.exists({ franchiseId: fr.frId, status: 'Under Verification' }).session(sess().session ?? null)) throw conflict('A KYC case for this franchise is already under verification', 'DUPLICATE')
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

export async function addKycDocVersion(caseId: string, type: (typeof KYC_DOCS)[number], file: { fileId?: string; name: string }) {
  return withTransaction(async () => {
    const k = await loadCase(caseId)
    if (k.status === 'Approved') throw conflict('KYC is approved and locked', 'LOCKED')
    const d = k.docs.find((x) => x.type === type)
    if (!d) throw notFound('KYC document')
    const v = (d.versions[0]?.v ?? 0) + 1
    d.versions.unshift({ v, fileId: file.fileId, file: file.name, at: new Date(), by: currentActor().name })
    d.checked = false
    if (k.status === 'Resubmission requested') k.status = 'Under Verification'
    k.markModified('docs')
    k.history.push({ at: new Date(), by: currentActor().name, action: `${type} v${v} uploaded`, detail: file.name })
    await k.save(sess())
    await audit({ entity: 'KycCase', ref: caseId, action: `${type} v${v} uploaded` })
    return k.toObject()
  })
}

export async function updateKycReview(caseId: string, patch: { note?: string; checklist?: Partial<KycCaseDoc['checklist']>; checkedDocs?: string[] }) {
  return withTransaction(async () => {
    const k = await loadCase(caseId)
    if (k.status === 'Approved') throw conflict('KYC is approved and locked', 'LOCKED')
    const before = k.toObject()
    if (patch.note !== undefined) k.note = patch.note
    if (patch.checklist) k.checklist = { ...k.checklist, ...patch.checklist }
    if (patch.checkedDocs) for (const d of k.docs) d.checked = patch.checkedDocs.includes(d.type)
    k.markModified('docs')
    await k.save(sess())
    await audit({ entity: 'KycCase', ref: caseId, action: 'KYC review updated', before: { note: before.note, checklist: before.checklist }, after: { note: k.note, checklist: k.checklist } })
    return k.toObject()
  })
}

/** Run the PAN check through the KYC provider (name-match score stored on the case). */
export async function runKycCheck(caseId: string) {
  return withTransaction(async () => {
    const k = await loadCase(caseId)
    if (!k.fields.pan) throw badRequest('PAN is missing on the case', undefined, 'PAN_REQUIRED')
    const p = kycProvider()
    const r = await p.verifyPan({ pan: k.fields.pan, name: k.fields.nameOnPan, dob: k.fields.dob })
    k.api = { at: r.checkedAt, nameMatch: r.nameMatch, panStatus: r.panStatus, providerRef: r.providerRef, provider: p.name }
    if (r.panStatus === 'Active') k.checklist = { ...k.checklist, panActive: true }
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
    if (k.status !== 'Under Verification') throw conflict(`KYC case is ${k.status}`, 'INVALID_STATE')
    assertNotOwnRecord({ submittedBy: k.submittedBy }, 'a KYC case')
    if (!approve && !reason?.trim()) throw badRequest('A reason is required to request resubmission', undefined, 'REASON_REQUIRED')
    if (approve) {
      const missing = k.docs.filter((d) => !d.versions.length).map((d) => d.type)
      if (missing.length) throw conflict(`Documents missing: ${missing.join(', ')}`, 'KYC_INCOMPLETE')
      if (!k.checklist.panActive || !k.checklist.aadhaarConsent || !k.checklist.addressLegible) throw conflict('Complete the verification checklist (PAN active, Aadhaar consent, address legible) before approving', 'KYC_CHECKLIST')
    }
    const a = currentActor()
    k.status = approve ? 'Approved' : 'Resubmission requested'
    k.decision = { by: a.name, byUserId: a.userId, at: new Date(), reason }
    k.history.push({ at: new Date(), by: a.name, action: approve ? 'KYC approved' : 'Resubmission requested', detail: reason })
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
