import { env } from '../../config/env.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { hmac, randomToken } from '../../lib/crypto.js'
import { AppError, badRequest, conflict, notFound } from '../../lib/errors.js'
import { HOUR } from '../../lib/misc.js'
import { providers } from '../../providers/index.js'
import { audit } from '../audit/service.js'
import { StoredFile } from '../files/model.js'
import { Franchise, type Tier } from '../franchises/model.js'
import { addDocument, FranchiseDocument } from '../franchises/profile.js'
import { changeStatus, createFranchise, resolveParent, updateFranchise } from '../franchises/service.js'
import { maskAccount, mergeKeepingMasked } from '../onboarding/service.js'
import { bizId } from '../projects/common.js'
import { assertNotOwnRecord, emitWorkflow } from '../workflow/service.js'
import {
  ENTITY_DOCS, FORM_KEYS, IN_PROGRESS_STAGES, LOCKED_STAGES, NetworkRegistration, emptyForm,
  type NetRegDoc, type NetRegDoc_, type NetRegForm, type NetRegMethod, type NetRegStage, type NetRegStep,
} from './model.js'

/** Activation links stay valid for 72 hours and work once. */
export const ACTIVATION_TTL_MS = 72 * HOUR
const TIER_SHORT: Record<Tier, string> = { 'Super Master': 'SMF', Master: 'MF', Franchise: 'FR' }

// ══════════════════════════════ validation (v1 model.ts validateBasic / validateProfile / validateDocs) ══════════════════════════════
const RX = {
  mobile: /^[6-9]\d{9}$/,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/,
  pan: /^[A-Z]{5}\d{4}[A-Z]$/,
  gst: /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/,
  pin: /^[1-9]\d{5}$/,
  account: /^\d{9,18}$/,
  ifsc: /^[A-Z]{4}0[A-Z0-9]{6}$/,
  date: /^\d{4}-\d{2}-\d{2}$/,
}
export type FieldErrors = Partial<Record<keyof NetRegForm | `doc:${string}`, string>>
export const needsGst = (e: NetRegForm['entity']) => !!e && ENTITY_DOCS[e].includes('GST')
export const requiredDocs = (e: NetRegForm['entity']) => (e ? ENTITY_DOCS[e] : [])
const PARENT_KIND_LABEL = { SMF: 'Super Master Franchise', MF: 'Master Franchise', Company: 'Direct Company', 'Team Leader': 'Team Leader' } as const

export function validateBasic(f: NetRegForm, tier: Tier): FieldErrors {
  const e: FieldErrors = {}
  if (!f.contactName.trim()) e.contactName = 'Enter the contact person name'
  if (!RX.mobile.test(f.mobile)) e.mobile = 'Enter a valid 10-digit mobile number'
  if (!RX.email.test(f.email.trim())) e.email = 'Enter a valid email address'
  if (!f.entity) e.entity = 'Select the entity type'
  if (!f.companyName.trim()) e.companyName = 'Enter the company / firm / trade name'
  if (!f.state) e.state = 'Select the state'
  if (!f.district) e.district = 'Select the district'
  if (!f.parentKind) e.parentKind = 'Select the parent mapping'
  else if (f.parentKind !== 'Company' && !f.parentId) e.parentId = `Select the ${PARENT_KIND_LABEL[f.parentKind]}`
  if (tier === 'Super Master' && f.parentKind !== 'Company') e.parentKind = 'An SMF is always mapped to the company'
  return e
}
export function validateProfile(f: NetRegForm, tier: Tier): FieldErrors {
  const e = validateBasic(f, tier)
  if (!f.partnerCode.trim()) e.partnerCode = 'Enter the partner code'
  if (!RX.pan.test(f.pan)) e.pan = 'PAN must look like ABCDE1234F'
  if (needsGst(f.entity) && !RX.gst.test(f.gst)) e.gst = 'GST is required for this entity (15 characters)'
  else if (f.gst && !RX.gst.test(f.gst)) e.gst = 'GSTIN must be 15 characters (e.g. 27ABCDE1234F1Z5)'
  if (!f.address.trim()) e.address = 'Enter the registered address'
  if (!RX.pin.test(f.pin)) e.pin = 'Enter a valid 6-digit PIN'
  if (!f.bankName) e.bankName = 'Select the bank'
  if (!RX.account.test(f.accountNo)) e.accountNo = 'Account number must be 9–18 digits'
  if (!RX.ifsc.test(f.ifsc)) e.ifsc = 'IFSC must look like HDFC0001234'
  if (!f.agreementNo.trim()) e.agreementNo = 'Enter the agreement number'
  if (!f.agreementDate) e.agreementDate = 'Select the agreement date'
  if (!f.agreementValidTill) e.agreementValidTill = 'Select the validity date'
  else if (f.agreementDate && f.agreementValidTill <= f.agreementDate) e.agreementValidTill = 'Validity must be after the agreement date'
  if (!f.reportingManager) e.reportingManager = 'Select the reporting manager'
  if (!f.assignedTeam) e.assignedTeam = 'Select the assigned team'
  return e
}
export function validateDocs(f: NetRegForm, docs: NetRegDoc[]): FieldErrors {
  const e: FieldErrors = {}
  for (const d of requiredDocs(f.entity)) if (!docs.some((x) => x.type === d)) e[`doc:${d}`] = `${d} is required`
  return e
}
/** Format checks on whatever is filled in (drafts may be incomplete, but what is there must be well-formed). */
export function validateFormats(f: NetRegForm): FieldErrors {
  const e: FieldErrors = {}
  if (f.mobile && !RX.mobile.test(f.mobile)) e.mobile = 'Enter a valid 10-digit mobile number'
  if (f.email && !RX.email.test(f.email)) e.email = 'Enter a valid email address'
  if (f.pan && !RX.pan.test(f.pan)) e.pan = 'PAN must look like ABCDE1234F'
  if (f.gst && !RX.gst.test(f.gst)) e.gst = 'GSTIN must be 15 characters (e.g. 27ABCDE1234F1Z5)'
  if (f.pin && !RX.pin.test(f.pin)) e.pin = 'Enter a valid 6-digit PIN'
  if (f.accountNo && !RX.account.test(f.accountNo)) e.accountNo = 'Account number must be 9–18 digits'
  if (f.ifsc && !RX.ifsc.test(f.ifsc)) e.ifsc = 'IFSC must look like HDFC0001234'
  if (f.agreementDate && !RX.date.test(f.agreementDate)) e.agreementDate = 'Use YYYY-MM-DD'
  if (f.agreementValidTill && !RX.date.test(f.agreementValidTill)) e.agreementValidTill = 'Use YYYY-MM-DD'
  if (f.aadhaarLast4 && !/^\d{4}$/.test(f.aadhaarLast4)) e.aadhaarLast4 = 'Aadhaar: last 4 digits only'
  return e
}
function assertNoErrors(e: FieldErrors, message: string) {
  if (Object.keys(e).length) throw badRequest(message, { fields: e }, 'REGISTRATION_INCOMPLETE')
}

// ══════════════════════════════ masking ══════════════════════════════
export const maskPan = (v: string) => (v && v.length >= 10 ? `${v.slice(0, 2)}•••••${v.slice(7)}` : v)
export const maskAadhaar = (last4: string) => (last4 ? `XXXX XXXX ${last4}` : '')

/** Response shape: the activation token never leaves the server (only `activation.active / expiresAt / usedAt`). */
export function present(r: NetRegDoc_, opts: { unmask?: boolean } = {}) {
  const { activation, ...rest } = r
  const form = { ...emptyForm(), ...(r.form ?? {}) }
  const now = Date.now()
  return {
    ...rest,
    form: opts.unmask
      ? { ...form, aadhaarLast4: form.aadhaarLast4 ? maskAadhaar(form.aadhaarLast4) : '' }
      : { ...form, pan: maskPan(form.pan), accountNo: String(maskAccount(form.accountNo) ?? ''), aadhaarLast4: form.aadhaarLast4 ? maskAadhaar(form.aadhaarLast4) : '' },
    masked: !opts.unmask,
    locked: LOCKED_STAGES.includes(r.stage),
    access: r.stage === 'Approved' ? 'Unlocked' : 'Locked',
    activation: activation
      ? {
          generatedAt: activation.generatedAt, generatedBy: activation.generatedBy, expiresAt: activation.expiresAt, usedAt: activation.usedAt, revokedAt: activation.revokedAt,
          active: !activation.usedAt && !activation.revokedAt && new Date(activation.expiresAt).getTime() > now,
        }
      : undefined,
    requiredDocs: requiredDocs(form.entity),
  }
}
export type PresentedReg = ReturnType<typeof present>

// ══════════════════════════════ steps ══════════════════════════════
function computeSteps(r: NetRegDoc_): NetRegStep[] {
  const prev = new Map((r.steps ?? []).map((s) => [s.key, s]))
  const basicOk = Object.keys(validateBasic({ ...emptyForm(), ...r.form }, r.tier)).length === 0
  const submitted = LOCKED_STAGES.includes(r.stage)
  const list: [string, string, boolean][] =
    r.method === 'A'
      ? [
          ['basic', 'Basic information (CRM)', basicOk],
          ['link', 'Generate mobile app activation link', !!r.activation],
          ['send', 'Send link to the franchisee', r.sentVia.length > 0],
          ['kyc', 'Franchisee KYC documents received', r.kycFromApp],
          ['verify', 'CRM verifies documents', r.docsVerified],
        ]
      : [['form', 'CRM fills the full form & uploads KYC', submitted || r.stage === 'Approved']]
  list.push(['submit', 'Send for Admin approval', submitted], ['approval', 'Admin approval (mandatory gate)', r.stage === 'Approved'])
  const a = currentActor()
  return list.map(([key, label, done]) => {
    const p = prev.get(key)
    if (done) return p?.done ? p : { key, label, done, at: new Date(), by: a.name }
    return { key, label, done: false }
  })
}

// ══════════════════════════════ helpers ══════════════════════════════
async function load(regId: string, withToken = false) {
  const q = NetworkRegistration.findOne({ regId }, null, sess())
  const r = await (withToken ? q.select('+activation.token') : q)
  if (!r) throw notFound('Registration')
  return r
}
type Hydrated = Awaited<ReturnType<typeof load>>
/** The stored form as a plain object (a hydrated sub-document cannot be spread). */
const formOf = (r: Hydrated): NetRegForm => ({ ...emptyForm(), ...((r.toObject() as NetRegDoc_).form ?? {}) })
const docsOf = (r: Hydrated): NetRegDoc[] => (r.toObject() as NetRegDoc_).docs ?? []
function addLog(r: Hydrated, text: string) {
  const a = currentActor()
  r.log.unshift({ at: new Date(), by: a.name, byUserId: a.userId, text })
}
async function persist(r: Hydrated, action: string, before: unknown, detail?: string) {
  const a = currentActor()
  r.updatedBy = a.userId
  r.updatedByName = a.name
  r.steps = computeSteps(r.toObject() as NetRegDoc_)
  await r.save(sess())
  // Audit snapshot: sensitive values masked (activation token is never selected / logged).
  const after = present(r.toObject() as NetRegDoc_)
  await audit({ entity: 'NetworkRegistration', ref: r.regId, action, detail, before, after })
  return after
}
const snapshot = (r: Hydrated) => present(r.toObject() as NetRegDoc_)
function assertEditable(r: Hydrated) {
  if (LOCKED_STAGES.includes(r.stage)) throw conflict(`Registration ${r.regId} is ${r.stage} and can no longer be edited`, 'REGISTRATION_LOCKED', { stage: r.stage })
}
function assertMethodA(r: Hydrated) {
  if (r.method !== 'A') throw conflict('Only Method A registrations use the app activation link', 'METHOD_A_ONLY')
}

/** Normalise an incoming (partial) form: trims, upper-cases codes, keeps the stored values where the client echoed a masked one. */
function mergeForm(prev: NetRegForm | undefined, patch: Partial<NetRegForm>): NetRegForm {
  const clean: Record<string, unknown> = {}
  for (const k of FORM_KEYS) {
    const v = patch[k]
    if (v === undefined) continue
    let t = String(v ?? '').trim()
    if (['pan', 'gst', 'ifsc', 'partnerCode', 'agreementNo'].includes(k)) t = t.toUpperCase()
    if (k === 'email') t = t.toLowerCase()
    if (k === 'mobile' || k === 'pin' || k === 'accountNo') t = t.replace(/\s/g, '')
    clean[k] = t
  }
  // Aadhaar shown as "XXXX XXXX 1234" in responses: echoing it back keeps the stored last 4.
  if (typeof clean.aadhaarLast4 === 'string' && /^X{4}\sX{4}\s\d{4}$/.test(clean.aadhaarLast4)) delete clean.aadhaarLast4
  const merged = mergeKeepingMasked({ ...emptyForm(), ...(prev ?? {}) } as unknown as Record<string, unknown>, clean) as unknown as NetRegForm
  return { ...emptyForm(), ...merged }
}
function mergeDocs(prev: NetRegDoc[], docs: Record<string, { name: string; size?: number; fileId?: string } | null> | undefined): NetRegDoc[] {
  if (!docs) return prev
  const a = currentActor()
  const map = new Map(prev.map((d) => [d.type, d]))
  for (const [type, v] of Object.entries(docs)) {
    if (!v) map.delete(type)
    else {
      const old = map.get(type)
      if (old && old.name === v.name && (old.fileId ?? '') === (v.fileId ?? '')) continue
      map.set(type, { type, name: v.name, size: v.size ?? 0, fileId: v.fileId, at: new Date(), by: a.name })
    }
  }
  return [...map.values()]
}

// ══════════════════════════════ create / update ══════════════════════════════
export type DocsInput = Record<string, { name: string; size?: number; fileId?: string } | null>
export type CreateInput = { tier: Tier; method: NetRegMethod; form: Partial<NetRegForm>; docs?: DocsInput }

export async function createRegistration(input: CreateInput) {
  return withTransaction(async () => {
    const a = currentActor()
    const form = mergeForm(undefined, input.form)
    if (input.tier === 'Super Master' && !form.parentKind) form.parentKind = 'Company'
    assertNoErrors(validateFormats(form), 'Some fields are not in the right format')
    if (input.method === 'A') assertNoErrors(validateBasic(form, input.tier), 'Complete the basic information')
    else if (!form.companyName && !form.contactName) throw badRequest('Enter at least a name before saving a draft', { fields: { companyName: 'Enter at least a name before saving a draft', contactName: 'Enter at least a name before saving a draft' } }, 'REGISTRATION_INCOMPLETE')
    const yymm = new Date().toISOString().slice(2, 7).replace('-', '')
    const regId = await bizId(`NETREG-${yymm}`, `REG-${yymm}`, 4)
    const [r] = await NetworkRegistration.create(
      [{
        regId, tier: input.tier, method: input.method, stage: 'Draft', form, docs: mergeDocs([], input.docs), sentVia: [], deliveries: [], steps: [], log: [],
        kycFromApp: false, docsVerified: false, returnedCount: 0, createdBy: a.userId, createdByName: a.name,
      }],
      sess(),
    )
    addLog(r!, input.method === 'A' ? 'Basic information captured (Method A)' : 'Draft saved (Method B)')
    return persist(r!, `${TIER_SHORT[input.tier]} registration created (Method ${input.method})`, undefined)
  })
}

export type UpdateInput = { tier?: Tier; form?: Partial<NetRegForm>; docs?: DocsInput; note?: string }
export async function updateRegistration(regId: string, input: UpdateInput) {
  return withTransaction(async () => {
    const r = await load(regId)
    assertEditable(r)
    const before = snapshot(r)
    if (input.tier && input.tier !== r.tier) {
      if (r.activation) throw conflict('The tier cannot change after the activation link was generated', 'TIER_LOCKED')
      r.tier = input.tier
    }
    const form = mergeForm(formOf(r), input.form ?? {})
    if (r.tier === 'Super Master') form.parentKind = 'Company'
    assertNoErrors(validateFormats(form), 'Some fields are not in the right format')
    if (r.method === 'A') assertNoErrors(validateBasic(form, r.tier), 'Complete the basic information')
    else if (!form.companyName && !form.contactName) throw badRequest('Enter at least a name before saving a draft', undefined, 'REGISTRATION_INCOMPLETE')
    const docsBefore = r.docs.map((d) => `${d.type}:${d.name}`).join('|')
    r.form = form
    r.docs = mergeDocs(docsOf(r), input.docs)
    // documents changed after CRM verification → verification must be repeated
    if (r.docsVerified && docsBefore !== r.docs.map((d) => `${d.type}:${d.name}`).join('|')) {
      r.docsVerified = false
      if (r.stage === 'Documents Verified') r.stage = 'KYC Uploaded'
    }
    addLog(r, input.note || (r.method === 'A' ? 'Basic information updated' : 'Draft saved'))
    return persist(r, 'Registration updated', before)
  })
}

// ══════════════════════════════ Method A: activation link ══════════════════════════════
const stageAtLeast = (cur: NetRegStage, min: NetRegStage) => IN_PROGRESS_STAGES.indexOf(cur) >= IN_PROGRESS_STAGES.indexOf(min)
export const activationLink = (token: string) => `${env.PORTAL_URL.replace(/\/$/, '')}/activate/${token}`

/** Generates a new single-use link (any previous link stops working). The link is returned once, in this response. */
export async function generateActivation(regId: string) {
  return withTransaction(async () => {
    const r = await load(regId)
    assertMethodA(r)
    assertEditable(r)
    assertNoErrors(validateBasic(formOf(r), r.tier), 'Complete the basic information first')
    const before = snapshot(r)
    const token = randomToken(24)
    const a = currentActor()
    const regenerated = !!r.activation
    r.activation = { tokenHash: hmac(token), token, generatedAt: new Date(), generatedBy: a.name, expiresAt: new Date(Date.now() + ACTIVATION_TTL_MS) }
    if (!stageAtLeast(r.stage, 'Link Generated') || r.stage === 'Returned') r.stage = 'Link Generated'
    addLog(r, regenerated ? 'Activation link regenerated (the previous link no longer works)' : 'Mobile app activation link generated')
    const registration = await persist(r, regenerated ? 'Activation link regenerated' : 'Activation link generated', before)
    return { registration, link: activationLink(token), expiresAt: r.activation.expiresAt }
  })
}

/**
 * Send the current link through the configured provider (email: EMAIL_PROVIDER, SMS: SMS_PROVIDER). The response says
 * whether it was really delivered: the development "console" providers only log the message, so they count as NOT sent.
 */
export async function sendActivation(regId: string, channel: 'SMS' | 'Email') {
  const r = await load(regId, true)
  assertMethodA(r)
  assertEditable(r)
  const act = r.activation
  if (!act?.token) throw conflict('Generate the activation link first', 'NO_ACTIVATION_LINK')
  if (act.usedAt) throw conflict('The activation link was already used — generate a new one to send again', 'ACTIVATION_USED')
  if (new Date(act.expiresAt).getTime() <= Date.now()) throw conflict('The activation link has expired — generate a new one', 'ACTIVATION_EXPIRED')
  const to = channel === 'SMS' ? r.form.mobile : r.form.email
  if (!to) throw badRequest(channel === 'SMS' ? 'The registration has no mobile number' : 'The registration has no email address', undefined, 'NO_RECIPIENT')
  const link = activationLink(act.token)
  const name = r.form.contactName || r.form.companyName
  const expires = new Date(act.expiresAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
  const text = `Dear ${name}, your Dexter India ${TIER_SHORT[r.tier]} registration ${r.regId} has started. Open ${link} to activate the app and complete your KYC. The link works once and expires on ${expires}.`
  const provider = channel === 'SMS' ? providers.sms : providers.email
  const devOnly = provider.name === 'console'
  let res: { ok: boolean; providerId?: string; error?: string }
  try {
    res =
      channel === 'SMS'
        ? await providers.sms.send({ to, text, templateId: 'NETREG_ACTIVATION', vars: { name, regId: r.regId, link } })
        : await providers.email.send({ to: [to], subject: `Dexter India — activate your ${TIER_SHORT[r.tier]} registration ${r.regId}`, text })
  } catch (err) {
    res = { ok: false, error: (err as Error).message }
  }
  const sent = res.ok && !devOnly
  const masked = channel === 'SMS' ? `••••••${to.slice(-4)}` : to.replace(/^(.{2}).*(@.*)$/, '$1••••$2')
  const message = sent
    ? `Activation link sent via ${channel} to ${masked}.`
    : devOnly
      ? channel === 'SMS'
        ? 'Not sent: no SMS provider is configured on the server (SMS_PROVIDER=console only writes the message to the server log).'
        : 'Not sent: no email provider is configured on the server (EMAIL_PROVIDER=console only writes the message to the server log).'
      : `Not sent: the ${channel} provider (${provider.name}) failed${res.error ? ` — ${res.error}` : ''}.`
  const registration = await withTransaction(async () => {
    const d = await load(regId)
    const before = snapshot(d)
    const a = currentActor()
    d.deliveries.unshift({ channel, to: masked, at: new Date(), by: a.name, provider: provider.name, sent, providerId: res.providerId, error: sent ? undefined : message })
    if (sent) {
      d.sentVia = [...new Set([...d.sentVia, channel])]
      if (!stageAtLeast(d.stage, 'Link Sent')) d.stage = 'Link Sent'
      addLog(d, `Activation link sent via ${channel} (${masked})`)
    } else addLog(d, `Activation link NOT sent via ${channel} — ${message}`)
    return persist(d, sent ? `Activation link sent via ${channel}` : `Activation link send failed (${channel})`, before, `${provider.name} · ${masked}${res.providerId ? ` · ${res.providerId}` : ''}`)
  })
  return { registration, delivery: { channel, sent, provider: provider.name, to: masked, message } }
}

/** Public (no session): what the activation link points at. Never reveals PII beyond the company name. */
export async function peekActivation(token: string) {
  const r = await NetworkRegistration.findOne({ 'activation.tokenHash': hmac(token) }).lean()
  if (!r || !r.activation || r.activation.revokedAt) throw notFound('Activation link')
  const expired = new Date(r.activation.expiresAt).getTime() <= Date.now()
  return { regId: r.regId, tier: r.tier, companyName: r.form?.companyName ?? '', used: !!r.activation.usedAt, expired, valid: !r.activation.usedAt && !expired && !LOCKED_STAGES.includes(r.stage) }
}

/** Public (no session): the franchisee opens the link — single use, expiring. */
export async function redeemActivation(token: string) {
  return withTransaction(async () => {
    const r = await NetworkRegistration.findOne({ 'activation.tokenHash': hmac(token) }, null, sess())
    if (!r || !r.activation || r.activation.revokedAt) throw notFound('Activation link')
    if (r.activation.usedAt) throw new AppError(410, 'ACTIVATION_USED', 'This activation link was already used')
    if (new Date(r.activation.expiresAt).getTime() <= Date.now()) throw new AppError(410, 'ACTIVATION_EXPIRED', 'This activation link has expired')
    if (LOCKED_STAGES.includes(r.stage)) throw conflict('This registration is no longer open for activation', 'REGISTRATION_LOCKED')
    const before = snapshot(r)
    r.set('activation.usedAt', new Date())
    r.log.unshift({ at: new Date(), by: 'Franchisee (activation link)', byUserId: 'PUBLIC', text: 'Activation link opened by the franchisee' })
    await persist(r, 'Activation link redeemed', before)
    return { regId: r.regId, tier: r.tier, companyName: r.form.companyName, requiredDocs: requiredDocs(r.form.entity), redeemed: true }
  })
}

// ══════════════════════════════ Method A: KYC + verification ══════════════════════════════
/** Record the franchisee's KYC documents (files uploaded through /files). */
export async function recordKyc(regId: string, docs: DocsInput) {
  return withTransaction(async () => {
    const r = await load(regId)
    assertMethodA(r)
    assertEditable(r)
    if (!r.activation) throw conflict('Generate the activation link first', 'NO_ACTIVATION_LINK')
    const before = snapshot(r)
    r.docs = mergeDocs(docsOf(r), docs)
    assertNoErrors(validateDocs(formOf(r), docsOf(r)), 'Attach every required document')
    r.kycFromApp = true
    r.docsVerified = false
    if (!stageAtLeast(r.stage, 'KYC Uploaded') || r.stage === 'Documents Verified') r.stage = 'KYC Uploaded'
    addLog(r, `Franchisee KYC documents received (${requiredDocs(formOf(r).entity).join(', ')})`)
    return persist(r, 'KYC documents recorded', before)
  })
}

export async function verifyDocs(regId: string) {
  return withTransaction(async () => {
    const r = await load(regId)
    assertMethodA(r)
    assertEditable(r)
    if (!r.kycFromApp) throw conflict('The KYC documents have not been received yet', 'KYC_NOT_RECEIVED')
    assertNoErrors(validateDocs(formOf(r), docsOf(r)), 'Documents are missing')
    const before = snapshot(r)
    r.docsVerified = true
    r.docsVerifiedBy = currentActor().userId
    r.stage = 'Documents Verified'
    addLog(r, 'CRM verified the KYC documents')
    return persist(r, 'KYC documents verified', before)
  })
}

// ══════════════════════════════ submit / decide / reopen ══════════════════════════════
export async function submitRegistration(regId: string) {
  return withTransaction(async () => {
    const r = await load(regId)
    assertEditable(r)
    const form = formOf(r)
    if (r.method === 'A' && r.stage === 'Returned') throw conflict('Reopen the returned registration for correction first', 'REOPEN_REQUIRED')
    if (r.method === 'B') assertNoErrors({ ...validateProfile(form, r.tier), ...validateDocs(form, docsOf(r)) }, 'Complete the registration before submitting')
    else {
      assertNoErrors(validateBasic(form, r.tier), 'Complete the basic information first')
      if (!r.docsVerified) throw conflict('Verify the KYC documents before sending for approval', 'DOCS_NOT_VERIFIED')
    }
    // the parent must exist and fit the tier now (checked again when the franchise is created on approval)
    await resolveParent(r.tier, { kind: form.parentKind || 'Company', id: form.parentId || undefined })
    const before = snapshot(r)
    const a = currentActor()
    r.stage = 'Pending Approval'
    r.submittedBy = a.userId
    r.submittedByName = a.name
    r.submittedAt = new Date()
    r.decision = undefined
    addLog(r, r.method === 'B' ? 'Full registration completed by CRM (Method B) — sent for Admin approval' : 'Sent for Admin approval')
    const out = await persist(r, 'Registration submitted for approval', before)
    await emitWorkflow({ module: 'Franchise', event: 'Submit', refId: r.regId, vars: { Record_ID: r.regId, Franchise_Name: form.companyName, Current_Status: 'Pending Approval', Pending_Action: 'Approve / return / reject the network registration' }, nextAction: { title: `Approve ${TIER_SHORT[r.tier]} registration ${r.regId} (${form.companyName})` } })
    return out
  })
}

export type DecideAction = 'Approved' | 'Returned' | 'Rejected'
/** Admin / Super Admin decision. Maker-checker: the creator or submitter cannot decide. Approve creates the franchise. */
export async function decideRegistration(regId: string, action: DecideAction, reason: string) {
  return withTransaction(async () => {
    const r = await load(regId)
    if (r.stage !== 'Pending Approval') throw conflict(`Registration ${r.regId} is ${r.stage}, not Pending Approval`, 'INVALID_STATE', { stage: r.stage })
    assertNotOwnRecord({ createdBy: r.createdBy, submittedBy: r.submittedBy }, 'a registration')
    if (action !== 'Approved' && reason.trim().length < 5) throw badRequest('Enter a reason (at least 5 characters)', undefined, 'REASON_REQUIRED')
    const before = snapshot(r)
    const a = currentActor()
    const f = formOf(r)
    if (action === 'Approved') {
      // Franchise registry: the same service as POST /franchises (server frId / system code, parent validated,
      // status Pending Approval) → Active + KYC Verified through the franchise service (status history + audit).
      const fr = await createFranchise({
        name: f.companyName, tier: r.tier, state: f.state, city: f.district, entity: f.entity || undefined, parent: { kind: f.parentKind || 'Company', id: f.parentId || undefined },
        agreementNo: f.agreementNo || undefined, agreementDate: f.agreementDate || undefined, agreementValidTill: f.agreementValidTill || undefined,
        reportingManager: f.reportingManager || undefined, assignedTeam: f.assignedTeam || undefined, contactEmail: f.email || undefined, contactMobile: f.mobile || undefined,
      })
      await changeStatus(fr.frId, 'Active', `Network registration ${r.regId} approved${reason.trim() ? `: ${reason.trim()}` : ''}`)
      // KYC verified + the profile extras captured by the registration (PAN, GSTIN, address, PIN, bank)
      await updateFranchise(fr.frId, {
        kyc: 'Verified',
        ...(f.pan ? { pan: f.pan } : {}), ...(f.gst ? { gstin: f.gst } : {}), ...(f.address ? { registeredAddress: f.address } : {}), ...(f.pin ? { pin: f.pin } : {}),
        ...(f.bankName || f.ifsc || f.accountNo ? { bank: { ...(f.bankName ? { name: f.bankName } : {}), ...(f.ifsc ? { ifsc: f.ifsc } : {}), ...(f.accountNo ? { accountNo: f.accountNo } : {}) } } : {}),
      })
      // partner code + owner come from the registration (POST /franchises gives a placeholder partner code)
      const extra = { ...(f.partnerCode ? { partnerCode: f.partnerCode } : {}), ...(f.contactName ? { owner: f.contactName } : {}) }
      if (Object.keys(extra).length) {
        await Franchise.updateOne({ frId: fr.frId }, { $set: extra }, sess())
        await audit({ entity: 'Franchise', ref: fr.frId, action: 'Franchise details from registration', detail: r.regId, after: extra })
      }
      r.frId = fr.frId
      r.code = fr.code
      const copied = await copyRegistrationDocs(r.regId, fr.frId, docsOf(r))
      if (copied.copied.length) addLog(r, `KYC documents copied to franchise ${fr.frId}: ${copied.copied.join(', ')}`)
    }
    r.stage = action
    r.decision = { action, reason: reason.trim(), by: a.name, byUserId: a.userId, at: new Date() }
    if (action === 'Returned') r.returnedCount = (r.returnedCount ?? 0) + 1
    addLog(r, action === 'Approved' ? `Approved by ${a.role}${reason.trim() ? ` — ${reason.trim()}` : ''}. Franchise ${r.code} (${r.frId}) created; Project Mapping now available.` : `${action} — ${reason.trim()}`)
    const out = await persist(r, `Registration ${action.toLowerCase()}`, before, reason.trim() || undefined)
    await emitWorkflow({ module: 'Franchise', event: action === 'Approved' ? 'Approve' : action === 'Rejected' ? 'Reject' : 'Return', refId: r.regId, frId: r.frId, vars: { Record_ID: r.regId, Franchise_Name: f.companyName, Current_Status: action, Pending_Action: reason.trim() || undefined, Approver_Name: a.name }, nextAction: action === 'Returned' ? { title: `Correct returned registration ${r.regId} (${f.companyName})` } : undefined })
    return out
  })
}

/**
 * Copy a registration's uploaded KYC documents into the franchise's versioned documents (franchise_documents) through
 * the franchise document service (versioning, file binding, audit). Idempotent: a file already on the franchise (same
 * fileId) is skipped, so a retried approval or a re-run never duplicates a document. Entries without a stored file
 * (name only) cannot be copied and are reported as skipped.
 */
export async function copyRegistrationDocs(regId: string, frId: string, docs: NetRegDoc[]) {
  return withTransaction(async () => {
    const copied: string[] = []
    const skipped: { type: string; reason: 'already-copied' | 'no-file' }[] = []
    const withFile = docs.filter((d) => d.fileId)
    const existing = new Set(
      withFile.length ? await FranchiseDocument.distinct('fileId', { frId, fileId: { $in: withFile.map((d) => d.fileId!) } }).session(sess().session ?? null) : [],
    )
    for (const d of docs) {
      if (!d.fileId || !(await StoredFile.exists({ fileId: d.fileId }).session(sess().session ?? null))) {
        skipped.push({ type: d.type, reason: 'no-file' })
        continue
      }
      if (existing.has(d.fileId)) {
        skipped.push({ type: d.type, reason: 'already-copied' })
        continue
      }
      await addDocument(frId, { type: d.type, fileId: d.fileId, note: `From network registration ${regId}` })
      existing.add(d.fileId)
      copied.push(d.type)
    }
    return { copied, skipped }
  })
}

/** A returned registration goes back to the CRM for correction (Method A: KYC must be verified again). */
export async function reopenRegistration(regId: string) {
  return withTransaction(async () => {
    const r = await load(regId)
    if (r.stage !== 'Returned') throw conflict(`Only a returned registration can be reopened (this one is ${r.stage})`, 'INVALID_STATE')
    const before = snapshot(r)
    if (r.method === 'A') {
      r.docsVerified = false
      r.stage = r.kycFromApp ? 'KYC Uploaded' : r.sentVia.length ? 'Link Sent' : r.activation ? 'Link Generated' : 'Draft'
    } else r.stage = 'Draft'
    addLog(r, 'Reopened after return for correction')
    return persist(r, 'Registration reopened for correction', before)
  })
}
