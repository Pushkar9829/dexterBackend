// Routine / Cash Audit EOD workflow (Operations §5.1–5.4) — server port of frontend data/eodStore.ts.
// Request (counter slip + ack) → ₹40,000 rule (fail → Operations exception review) → verification → docket + email
// + OTC link → OTC (generated once, view-only after) → vault / bolt opening event(s) → event verification →
// cash acknowledgement (writes the CBR / Cash Loading history ledger) → Admin approval (locked).
import { randomBytes, randomInt } from 'node:crypto'
import { nextId, nextSeq } from '../../db/counter.js'
import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js'
import { assertMaster } from '../../lib/masters.js'
import { plain } from '../../lib/misc.js'
import { audit } from '../audit/service.js'
import { assertNotOwnRecord, emitWorkflow, getConfig, type RecordVars } from '../workflow/service.js'
import { docRefs, findSite, franchiseNameOf, fundingOf, makeAck, todayIst, type AckLang } from '../cbr/shared.js'
import { CashLoadingRecord } from '../cashloading/model.js'
import { CbrRecord } from '../cbr/model.js'
import {
  CBR_DENOMS, CBR_PARTICULARS, EOD_DATA_COLS, EOD_DATA_DENOMS, EodHistory, EodRecord, defaultPurpose, ledgerOf,
  type EodData, type EodDataCol, type EodFunding, type EodPurpose, type EodRecordDoc, type EodType,
} from './model.js'

/**
 * §5.3 points 3–4 — "the counter slip must show ₹40,000". Interpretation pending confirmation with Operations, so the
 * rule is one config object (same as the frontend): counter-slip amount must be AT LEAST ₹40,000.
 */
export const COUNTER_SLIP_RULE = { amountPaise: 40_000_00, mode: 'minimum' as 'minimum' | 'exact', pendingNote: 'Exact interpretation of the ₹40,000 rule is pending confirmation (spec §5.3.3).' }
const inr = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN')}`
export function checkCounterSlip(amountPaise: number) {
  const a = Number(amountPaise) || 0
  const passed = COUNTER_SLIP_RULE.mode === 'exact' ? a === COUNTER_SLIP_RULE.amountPaise : a >= COUNTER_SLIP_RULE.amountPaise
  const rule = COUNTER_SLIP_RULE.mode === 'exact' ? 'exactly ₹40,000' : 'at least ₹40,000'
  return {
    passed,
    message: passed
      ? `Counter slip shows ${inr(a)} — meets the rule (${rule}).`
      : `Counter slip shows ${inr(a)}; the rule needs ${rule}. The request will go to the Operations exception review instead of normal verification.`,
  }
}

export const eodFundingOf = (siteType?: string): EodFunding | null => {
  const f = fundingOf(siteType)
  return f === 'Full Funding' || f === 'Self Funding' ? f : null
}
export const categoryRequired = (s: { machineType?: string; siteType?: string }) => s.machineType === 'CRM' && fundingOf(s.siteType) === 'Full Funding'
export const opsModuleOf = (t: EodType) => (t === 'Routine' ? 'Routine EOD' : 'Cash Audit EOD') as 'Routine EOD' | 'Cash Audit EOD'

const vars = (r: Pick<EodRecordDoc, 'eodId' | 'siteId' | 'atmId' | 'franchiseName'>, extra: RecordVars = {}): RecordVars => ({ Record_ID: r.eodId, Site_ID: r.siteId, ATM_ID: r.atmId, Franchise_Name: r.franchiseName, ...extra })

async function load(id: string, franchiseId?: string) {
  const r = await EodRecord.findOne({ eodId: id, ...(franchiseId ? { frId: franchiseId } : {}) }, null, sess())
  if (!r) throw notFound('EOD record')
  return r
}
const line = (r: { log: EodRecordDoc['log'] }, text: string, by = currentActor().name) => r.log.push({ at: new Date(), by, text })

export type EodRequestInput = {
  type: EodType
  /** client UAT 16.12.2026: CRM purpose (type already derived from it by the route); default = defaultPurpose(type). */
  purpose?: EodPurpose
  atmId: string
  eodDate: string
  category?: string
  auditReason?: string
  auditReasonOther?: string
  slipFileId: string
  /** Counter-slip details, declared cash and the acknowledgement: mandatory on the franchise app, optional for the CRM channel. */
  slipNo?: string
  slipDate?: string
  slipAmountPaise?: number
  declaredCashPaise?: number
  ackLang?: AckLang
  exceptionalReason?: string
  mobileNo?: string
  remark?: string
  counterFileId?: string
  counter2FileId?: string
  eodData?: { at?: string; rows: ({ denom: number } & Partial<Record<EodDataCol, number>>)[] }
  /** CRM "Site Type" dropdown (FFM / SF): defaults from the Site Master, changeable — decides the history ledger. */
  siteFunding?: 'FFM' | 'SF'
  cbrSummary?: { matrix: Partial<Record<(typeof CBR_PARTICULARS)[number], number[]>>; remarks?: string }
  cbrRecordId?: string
}

/** Row total of the CBR physical cash summary: counts × ₹200 / ₹100 / ₹500 / ₹2,000 (in rupees, as in the source form). */
const cbrRowTotal = (row?: number[]) => (row ?? []).reduce((s, n, i) => s + (Number(n) || 0) * (CBR_DENOMS[i] ?? 0), 0)
function cbrSummaryOf(c: EodRequestInput['cbrSummary']) {
  if (!c) return undefined
  return {
    matrix: c.matrix, remarks: c.remarks?.trim() || undefined,
    physicalTotal: cbrRowTotal(c.matrix.physical), replenishTotal: cbrRowTotal(c.matrix.replenishment), dispensedTotal: cbrRowTotal(c.matrix.dispensed), closingTotal: cbrRowTotal(c.matrix.closing),
    submittedAt: new Date(),
  }
}

/** EOD data table → stored rows (always ₹100 / ₹200 / ₹500 order, blanks = 0) + column totals. */
function eodDataOf(d: EodRequestInput['eodData']): EodData | undefined {
  if (!d) return undefined
  const rows = EOD_DATA_DENOMS.flatMap((denom) => {
    const r = d.rows.find((x) => x.denom === denom)
    return r ? [{ denom, ...(Object.fromEntries(EOD_DATA_COLS.map((k) => [k, r[k] ?? 0])) as Record<EodDataCol, number>) }] : []
  })
  const totals = Object.fromEntries(EOD_DATA_COLS.map((k) => [k, rows.reduce((s, r) => s + r[k], 0)])) as Record<EodDataCol, number>
  return { at: d.at, rows, totals }
}

/** UAT 8 — create a Routine / Cash Audit EOD request (franchise app, or CRM exceptional on the web). */
export async function createEodRequest(i: EodRequestInput, channel: EodRecordDoc['channel'], opts: { franchiseId?: string } = {}) {
  return withTransaction(async () => {
    const actor = currentActor()
    // admin-editable masters (eodCategories / eodAuditReasons): an ACTIVE value on create
    i.category = await assertMaster('eodCategories', i.category, { field: 'category' })
    i.auditReason = await assertMaster('eodAuditReasons', i.auditReason, { field: 'auditReason' })
    const site = await findSite(i.atmId)
    if (opts.franchiseId && site.frId !== opts.franchiseId) throw forbidden('This ATM belongs to another franchise.', 'NOT_OWN_FRANCHISE')
    const errors: Record<string, string> = {}
    const app = channel === 'Mobile App'
    const purpose = i.purpose ?? defaultPurpose(i.type)
    if (site.machineType !== 'CRM') errors.atmId = `${site.machineType} machines have no CRM EOD request — use "Mark EOD done (NCR / Perto)"`
    const siteFunding = eodFundingOf(site.siteType)
    if (!siteFunding) errors.atmId = `Funding model "${fundingOf(site.siteType)}" has no CBR / Cash Loading source — EOD not applicable`
    // client UAT 16.12.2026: CRM "Site Type" FFM / SF dropdown (default from the Site Master)
    const funding: EodFunding | null = siteFunding && !app && i.siteFunding ? (i.siteFunding === 'FFM' ? 'Full Funding' : 'Self Funding') : siteFunding
    if (i.eodDate > todayIst()) errors.eodDate = 'EOD date cannot be in the future'
    // the EOD category is part of the franchise app request only (removed from the CRM form, client UAT 16.12.2026)
    if (app && categoryRequired(site) && !i.category) errors.category = 'EOD category is mandatory for CRM + Full Funding sites'
    if (i.type === 'Cash Audit' && !i.auditReason) errors.auditReason = 'Select why the cash audit is being done'
    if (i.type === 'Cash Audit' && i.auditReason?.startsWith('Other') && !i.auditReasonOther?.trim()) errors.auditReasonOther = 'Describe the requirement / dispute'
    if (app) {
      // franchise app: counter-slip details, declared cash and the acknowledgement stay mandatory
      if (!i.slipNo?.trim()) errors.slipNo = 'Counter slip number is required'
      if (!i.slipDate) errors.slipDate = 'Counter slip date is required'
      if (!(Number(i.slipAmountPaise) > 0)) errors.slipAmountPaise = 'Enter the amount shown on the counter slip'
      if (!(Number(i.declaredCashPaise) > 0)) errors.declaredCashPaise = 'Enter the declared cash'
      if (!i.ackLang) errors.ack = 'Accept the acknowledgement to submit'
    }
    if (i.eodData && new Set(i.eodData.rows.map((r) => r.denom)).size !== i.eodData.rows.length) errors.eodData = 'One row per denomination (₹100 / ₹200 / ₹500)'
    // one request per ATM, date and purpose (older records without a purpose count as their type's default purpose)
    const dupFilter = { siteId: site.siteId, eodDate: i.eodDate, stage: { $ne: 'Rejected' }, $or: [{ purpose }, ...(purpose === defaultPurpose(i.type) ? [{ purpose: { $exists: false }, type: i.type }] : [])] }
    if (!errors.atmId && (await EodRecord.exists(dupFilter).session(sess().session ?? null)))
      errors.eodDate = `A ${purpose === defaultPurpose(i.type) ? `${i.type} EOD` : `"${purpose}" request`} already exists for this ATM on this date`
    // UAT 15.12.2026: the attached CBR (Full Funding) / cash loading (Self Funding) entry must be this ATM's, for the EOD date
    let cbrRecord: EodRecordDoc['cbrRecord']
    if (i.cbrRecordId && funding) {
      const Register = funding === 'Full Funding' ? CbrRecord : CashLoadingRecord
      const c = await Register.findOne({ recordId: i.cbrRecordId }, { recordId: 1, atmId: 1, date: 1, status: 1 }).session(sess().session ?? null).lean()
      if (!c || c.atmId !== site.atmId || c.date !== i.eodDate || c.status === 'Rejected')
        errors.cbrRecordId = `${i.cbrRecordId} is not a ${funding === 'Full Funding' ? 'CBR' : 'cash loading'} entry of ${site.atmId} for ${i.eodDate}`
      else cbrRecord = { recordId: c.recordId, ledger: funding === 'Full Funding' ? 'CBR' : 'Cash Loading', date: c.date, status: c.status }
    }
    if (Object.keys(errors).length) throw badRequest('EOD request is incomplete', errors, 'EOD_VALIDATION')
    const [slip] = await docRefs([i.slipFileId], actor, 'EodRecord')
    const [counter] = i.counterFileId ? await docRefs([i.counterFileId], actor, 'EodRecord') : []
    const [counter2] = i.counter2FileId ? await docRefs([i.counter2FileId], actor, 'EodRecord') : []
    // ₹40,000 rule needs the counter-slip amount: the CRM form no longer captures it (client UAT 16.12.2026), so a CRM request
    // without an amount skips the rule (recorded as skipped) and goes straight to verification.
    const rule = i.slipAmountPaise != null
      ? { ...checkCounterSlip(i.slipAmountPaise), skipped: false }
      : { passed: true, skipped: true, message: 'Counter-slip ₹40,000 rule not applied: CRM-created request without a counter-slip amount.' }
    const eodId = await nextId(i.type === 'Routine' ? 'EOD-RT' : 'EOD-CA', 4)
    const ack = i.ackLang ? makeAck(i.ackLang, actor, false) : undefined
    const franchiseName = await franchiseNameOf(site.frId)
    const [rec] = await EodRecord.create(
      [{
        eodId, type: i.type, siteId: site.siteId, atmId: site.atmId, frId: site.frId, franchiseName, siteType: site.siteType, funding: funding!, machineType: 'CRM', eodDate: i.eodDate, purpose,
        category: i.category || undefined, auditReason: i.type === 'Cash Audit' ? i.auditReason : undefined, auditReasonOther: i.auditReasonOther?.trim() || undefined,
        channel, exceptionalReason: i.exceptionalReason?.trim() || undefined,
        counterSlip: { fileId: slip!.fileId, name: slip!.name, size: slip!.size, slipNo: i.slipNo?.trim() || undefined, slipDate: i.slipDate || undefined, amountPaise: i.slipAmountPaise },
        declaredCashPaise: i.declaredCashPaise, rule: { ...rule, checkedAt: new Date() }, events: [],
        mobileNo: i.mobileNo?.trim() || undefined, remark: i.remark?.trim() || undefined,
        counterFile: counter ? { fileId: counter.fileId, name: counter.name, size: counter.size } : undefined,
        counter2File: counter2 ? { fileId: counter2.fileId, name: counter2.name, size: counter2.size } : undefined,
        eodData: eodDataOf(i.eodData), cbrSummary: cbrSummaryOf(i.cbrSummary), cbrRecord,
        stage: rule.passed ? 'Pending Verification' : 'Exception Review', status: rule.passed ? 'Pending Verification' : 'In Progress',
        trail: { createdBy: actor.userId, createdByName: actor.name, createdAt: new Date(), submittedBy: actor.userId, submittedByName: actor.name, submittedAt: new Date(), acknowledgement: ack },
        modifications: [], taskRefs: [],
        log: [
          { at: new Date(), by: actor.name, text: `${i.type} EOD request submitted (${channel})${purpose !== defaultPurpose(i.type) ? ` · purpose ${purpose}` : ''}${!app && i.exceptionalReason ? ` — ${i.exceptionalReason}` : ''}` },
          ...(funding !== siteFunding ? [{ at: new Date(), by: actor.name, text: `Site Type set to ${funding === 'Full Funding' ? 'FFM' : 'SF'} (Site Master: ${siteFunding === 'Full Funding' ? 'FFM' : 'SF'})` }] : []),
          ...(rule.passed ? [] : [{ at: new Date(), by: 'System', text: 'Counter-slip rule failed → Operations exception review' }]),
        ],
      }],
      sess(),
    )
    const ev = await emitWorkflow({
      module: 'EOD', event: 'Submit', refId: eodId, frId: site.frId, vars: vars(rec!, { Current_Status: rec!.stage }),
      nextAction: { title: rule.passed ? `Verify ${i.type} EOD counter slip – ${site.atmId}` : `Review counter-slip exception – ${site.atmId}`, dueHours: 4, priority: rule.passed ? 'High' : 'Critical' },
    })
    if (ev.task) {
      rec!.taskRefs.push(ev.task.taskId)
      await rec!.save(sess())
    }
    await audit({ entity: 'EOD', ref: eodId, action: `${i.type} EOD requested`, after: rec!.toObject() })
    return rec!.toObject()
  })
}

/** Franchise re-submits a returned request with a new counter slip. */
export async function resubmitEod(id: string, input: { slipFileId: string; slipNo: string; slipAmountPaise: number; ackLang: AckLang }, opts: { franchiseId?: string } = {}) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id, opts.franchiseId)
    if (r.stage !== 'Returned for Correction') throw conflict('Only returned requests can be re-submitted', 'INVALID_STATE')
    const [slip] = await docRefs([input.slipFileId], actor, 'EodRecord')
    const rule = checkCounterSlip(input.slipAmountPaise)
    const old = r.counterSlip.amountPaise ?? ''
    r.counterSlip = { ...r.toObject().counterSlip, fileId: slip!.fileId, name: slip!.name, size: slip!.size, slipNo: input.slipNo.trim(), amountPaise: input.slipAmountPaise }
    r.rule = { ...rule, checkedAt: new Date() }
    r.stage = rule.passed ? 'Pending Verification' : 'Exception Review'
    r.status = rule.passed ? 'Pending Verification' : 'In Progress'
    Object.assign(r.trail, { submittedAt: new Date(), submittedBy: actor.userId, submittedByName: actor.name, acknowledgement: makeAck(input.ackLang, actor, false) })
    r.modifications.push({ at: new Date(), by: actor.name, field: 'Counter slip amount', oldValue: String(old), newValue: String(input.slipAmountPaise), reason: 'Re-submitted after return' })
    line(r, 'Re-submitted with a corrected counter slip')
    const ev = await emitWorkflow({ module: 'EOD', event: 'Submit', refId: id, frId: r.frId, vars: vars(r), nextAction: { title: `${rule.passed ? 'Verify' : 'Review exception on'} re-submitted EOD – ${r.atmId}`, dueHours: 4, priority: 'High' } })
    if (ev.task) r.taskRefs.push(ev.task.taskId)
    await r.save(sess())
    await audit({ entity: 'EOD', ref: id, action: 'EOD re-submitted', detail: `slip ${input.slipNo}` })
    return r.toObject()
  })
}

/** UAT 9 — Operations decides on a failed ₹40,000 rule. */
export async function reviewException(id: string, decision: 'Cleared' | 'Returned', remark: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id)
    if (r.stage !== 'Exception Review') throw conflict('Record is not in exception review', 'INVALID_STATE')
    assertNotOwnRecord(r.trail, 'an EOD request')
    Object.assign(r.rule, { decision, remark, reviewedBy: actor.userId, reviewedByName: actor.name, reviewedAt: new Date() })
    r.stage = decision === 'Cleared' ? 'Pending Verification' : 'Returned for Correction'
    r.status = decision === 'Cleared' ? 'Pending Verification' : 'Returned for Correction'
    if (decision === 'Returned') Object.assign(r.trail, { returnedBy: actor.userId, returnedByName: actor.name, returnReason: remark })
    line(r, `Exception ${decision === 'Cleared' ? 'cleared — proceed to verification' : 'returned to franchise'}: ${remark}`)
    const ev = await emitWorkflow({ module: 'EOD', event: decision === 'Cleared' ? 'Pending' : 'Return', refId: id, frId: r.frId, vars: vars(r), nextAction: decision === 'Cleared' ? { title: `Verify EOD counter slip – ${r.atmId}`, dueHours: 4, priority: 'High' } : undefined })
    if (ev.task) r.taskRefs.push(ev.task.taskId)
    await r.save(sess())
    await audit({ entity: 'EOD', ref: id, action: `Counter-slip exception ${decision.toLowerCase()}`, detail: remark })
    return r.toObject()
  })
}

const linkToken = () => randomBytes(18).toString('base64url')

/** Operations verification (maker-checker) → docket number + email (EOD_DOCKET template) + OTC link. */
export async function verifyEod(id: string, remark?: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id)
    if (r.stage !== 'Pending Verification') throw conflict('Only requests pending verification can be verified', 'INVALID_STATE')
    assertNotOwnRecord(r.trail, 'an EOD request')
    const no = `DKT/${r.eodDate.replace(/-/g, '')}/${await nextSeq('DKT', 1100)}`
    const ev = await emitWorkflow({
      module: 'EOD', event: 'Verify', refId: id, frId: r.frId,
      vars: vars(r, { Current_Status: `Docket ${no} generated`, Pending_Action: `Generate OTC via link (docket ${no})` }),
      nextAction: { title: `Generate OTC & record vault opening – ${r.atmId} (docket ${no})`, dueHours: 6, priority: 'High' },
    })
    r.docket = { no, at: new Date(), by: actor.userId, byName: actor.name, emailId: ev.emailId }
    r.otcLinkToken = linkToken()
    r.otcLinkIssuedAt = new Date()
    r.stage = 'Docket Generated'
    r.status = 'Verified'
    Object.assign(r.trail, { verifiedBy: actor.userId, verifiedByName: actor.name, verifiedAt: new Date() })
    if (ev.task) r.taskRefs.push(ev.task.taskId)
    line(r, `Verified${remark ? ` (${remark})` : ''}. Docket ${no} generated, emailed to mapped hierarchy; OTC link issued`)
    await r.save(sess())
    await audit({ entity: 'EOD', ref: id, action: 'EOD verified — docket generated', detail: no })
    return r.toObject()
  })
}

export async function returnEod(id: string, reason: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id)
    if (!['Pending Verification', 'Exception Review'].includes(r.stage)) throw conflict('Only requests awaiting verification can be returned', 'INVALID_STATE')
    assertNotOwnRecord(r.trail, 'an EOD request')
    r.stage = 'Returned for Correction'
    r.status = 'Returned for Correction'
    Object.assign(r.trail, { returnedBy: actor.userId, returnedByName: actor.name, returnReason: reason })
    line(r, `Returned for correction: ${reason}`)
    await emitWorkflow({ module: 'EOD', event: 'Return', refId: id, frId: r.frId, vars: vars(r, { Current_Status: 'Returned for Correction' }) })
    await r.save(sess())
    await audit({ entity: 'EOD', ref: id, action: 'EOD returned for correction', detail: reason })
    return r.toObject()
  })
}

export async function rejectEod(id: string, reason: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id)
    if (['Approved', 'Rejected', 'Cash Acknowledged'].includes(r.stage)) throw conflict('This record can no longer be rejected', 'INVALID_STATE')
    assertNotOwnRecord(r.trail, 'an EOD request')
    r.stage = 'Rejected'
    r.status = 'Rejected'
    Object.assign(r.trail, { returnedBy: actor.userId, returnedByName: actor.name, returnReason: reason })
    line(r, `Rejected: ${reason}`)
    await emitWorkflow({ module: 'EOD', event: 'Reject', refId: id, frId: r.frId, vars: vars(r, { Current_Status: 'Rejected' }) })
    await r.save(sess())
    await audit({ entity: 'EOD', ref: id, action: 'EOD rejected', detail: reason })
    return r.toObject()
  })
}

// ── OTC (UAT 10): generated ONCE via the link, linked to the EOD, view-only afterwards ──
export async function generateOtc(token: string, input: { name: string; designation: string; mobile: string; purpose: string }, opts: { franchiseId?: string } = {}) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await EodRecord.findOne({ otcLinkToken: token }, null, sess())
    if (!r || (opts.franchiseId && r.frId !== opts.franchiseId)) throw notFound('OTC link')
    if (r.otc) throw conflict(`OTC already generated for ${r.eodId} — it is view-only`, 'OTC_ALREADY_GENERATED', { eodId: r.eodId })
    if (r.stage !== 'Docket Generated') throw conflict('OTC can be generated only after the docket is issued', 'INVALID_STATE')
    let code = ''
    for (let i = 0; i < 10; i++) {
      code = `OTC-${randomInt(100000, 1000000)}`
      if (!(await EodRecord.exists({ 'otc.code': code }).session(sess().session ?? null))) break
    }
    r.otc = { code, generatedAt: new Date(), generatedBy: input.name.trim(), generatedByUserId: actor.userId, designation: input.designation.trim(), mobile: input.mobile.trim(), purpose: input.purpose.trim(), linkToken: token }
    r.stage = 'OTC Generated'
    r.status = 'In Progress'
    line(r, `OTC ${code} generated via link by ${r.otc.generatedBy} (${r.otc.designation}) — linked to ${r.eodId}, docket ${r.docket?.no}`, r.otc.generatedBy)
    const ev = await emitWorkflow({ module: 'EOD', event: 'Pending', refId: r.eodId, frId: r.frId, vars: vars(r, { Current_Status: 'OTC Generated' }), nextAction: { title: `Record vault opening / cash audit – ${r.atmId} (OTC ${code})`, dueHours: 4, priority: 'High' } })
    if (ev.task) r.taskRefs.push(ev.task.taskId)
    await r.save(sess())
    await audit({ entity: 'EOD', ref: r.eodId, action: 'OTC generated', detail: `${code} (docket ${r.docket?.no})` })
    return { eodId: r.eodId, docketNo: r.docket?.no, otc: r.toObject().otc }
  })
}

/** View-only OTC (by link token or by EOD id). */
export async function viewOtc(filter: { otcLinkToken?: string; eodId?: string }, franchiseId?: string) {
  const r = await EodRecord.findOne({ ...filter, ...(franchiseId ? { frId: franchiseId } : {}) }, { eodId: 1, atmId: 1, siteId: 1, eodDate: 1, docket: 1, otc: 1, stage: 1, otcLinkIssuedAt: 1 }).lean()
  if (!r) throw notFound('OTC link')
  return { eodId: r.eodId, atmId: r.atmId, siteId: r.siteId, eodDate: r.eodDate, docketNo: r.docket?.no, stage: r.stage, linkIssuedAt: r.otcLinkIssuedAt, generated: !!r.otc, otc: r.otc ?? null, viewOnly: !!r.otc }
}

// ── vault opening / cash audit events (UAT 11) ──
export type EventInput = { date: string; boltOpenedAt: string; boltClosedAt?: string; authorizedBy: string; countedBy: string; expectedCashPaise: number; actualCashPaise: number; fileIds: string[]; remarks?: string }
export async function addEvent(id: string, i: EventInput, opts: { franchiseId?: string } = {}) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id, opts.franchiseId)
    if (!r.otc) throw conflict('Generate the OTC first — vault opening needs an OTC on record', 'OTC_REQUIRED')
    if (!['OTC Generated', 'Vault Opened'].includes(r.stage)) throw conflict('Events can be added only after OTC and before cash acknowledgement', 'INVALID_STATE')
    if (r.type === 'Routine' && r.events.length >= 1) throw conflict('Routine EOD has one vault opening — use a Cash Audit EOD for repeated openings', 'ROUTINE_SINGLE_OPENING')
    if (i.boltClosedAt && i.boltClosedAt < i.boltOpenedAt) throw badRequest('Closing time is before opening time', undefined, 'INVALID_TIME')
    const docs = await docRefs(i.fileIds, actor, 'EodRecord')
    const diff = i.actualCashPaise - i.expectedCashPaise
    const seq = r.events.length + 1
    r.events.push({
      eventId: `${id}-EV${seq}`, seq, at: new Date(`${i.date}T${i.boltOpenedAt}:00+05:30`), boltOpenedAt: i.boltOpenedAt, boltClosedAt: i.boltClosedAt || undefined,
      authorizedBy: i.authorizedBy.trim(), countedBy: i.countedBy.trim(), expectedCashPaise: i.expectedCashPaise, actualCashPaise: i.actualCashPaise, differencePaise: diff,
      diffType: diff > 0 ? 'Overage' : diff < 0 ? 'Shortage' : 'Nil', fileIds: docs.map((d) => d.fileId), remarks: i.remarks?.trim() || undefined,
      recordedBy: actor.userId, recordedByName: actor.name, recordedAt: new Date(),
    })
    r.stage = 'Vault Opened'
    r.status = 'In Progress'
    line(r, `Vault / bolt opening #${seq} at ${i.boltOpenedAt} recorded (${diff > 0 ? 'Overage' : diff < 0 ? 'Shortage' : 'Nil'}${diff ? ` ${inr(Math.abs(diff))}` : ''})`)
    await r.save(sess())
    await audit({ entity: 'EOD', ref: id, action: 'Vault opening recorded', detail: `#${seq} ${i.boltOpenedAt}` })
    return r.toObject()
  })
}

export async function verifyEvent(id: string, eventId: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id)
    const ev = r.events.find((e) => e.eventId === eventId)
    if (!ev) throw notFound('Event')
    if (ev.verifiedBy) throw conflict('Already verified', 'ALREADY_VERIFIED')
    if (ev.recordedBy === actor.userId) throw forbidden('Maker-checker: you recorded this event', 'MAKER_CHECKER')
    Object.assign(ev, { verifiedBy: actor.userId, verifiedByName: actor.name, verifiedAt: new Date() })
    r.markModified('events')
    line(r, `Event #${ev.seq} verified`)
    await r.save(sess())
    await audit({ entity: 'EOD', ref: id, action: 'Vault opening verified', detail: eventId })
    return r.toObject()
  })
}

/** UAT 8 / §5.1.4 — what is still missing before the cash acknowledgement / close. */
export function completeness(r: Pick<EodRecordDoc, 'otc' | 'events' | 'type'>) {
  const miss: string[] = []
  if (!r.otc) miss.push('OTC')
  if (!r.events.length) miss.push('Vault opening time')
  if (r.events.some((e) => !e.boltOpenedAt)) miss.push('Opening time on every event')
  if (r.events.some((e) => !e.verifiedBy)) miss.push(r.type === 'Cash Audit' ? 'Verification of every audit event' : 'Vault opening verification')
  return miss
}

/** Cash replacement / loading acknowledgement → CBR / Cash Loading history ledger (never mixed). */
export async function acknowledgeCash(id: string, input: { amountPaise: number; remarks?: string; ackLang: AckLang }, opts: { franchiseId?: string } = {}) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id, opts.franchiseId)
    if (r.stage !== 'Vault Opened') throw conflict('Record the vault opening first', 'INVALID_STATE')
    const miss = completeness(r)
    if (miss.length) throw badRequest(`Incomplete record — missing: ${miss.join(', ')}`, { missing: miss }, 'EOD_INCOMPLETE')
    const mode = r.funding === 'Full Funding' ? 'Cash Replacement' : 'Cash Loading'
    const ledger = ledgerOf(r.funding)
    const ack = makeAck(input.ackLang, actor, false)
    const entryId = await nextId('HIS', 6)
    const [h] = await EodHistory.create(
      [{
        entryId, ledger, siteId: r.siteId, atmId: r.atmId, frId: r.frId, machineType: 'CRM', date: r.eodDate, source: r.type === 'Routine' ? 'CRM Routine EOD' : 'CRM Cash Audit EOD',
        refId: r.eodId, docketNo: r.docket?.no, otc: r.otc?.code, amountPaise: input.amountPaise, text: `${mode} ${inr(input.amountPaise)} acknowledged${input.remarks?.trim() ? ` — ${input.remarks.trim()}` : ''}`,
        at: new Date(), by: actor.userId, byName: actor.name,
      }],
      sess(),
    )
    r.cash = { mode, amountPaise: input.amountPaise, remarks: input.remarks?.trim() || undefined, ack, at: new Date(), by: actor.userId, byName: actor.name }
    r.historyRef = { ledger, entryId, at: h!.at }
    r.stage = 'Cash Acknowledged'
    r.status = 'Pending Approval'
    line(r, `${mode} acknowledged → ${ledger} updated (${entryId})`)
    const cfg = await getConfig()
    const ev = await emitWorkflow({ module: 'EOD', event: 'Pending', refId: id, frId: r.frId, vars: vars(r, { Current_Status: 'Pending Approval' }), nextAction: { title: `Approve ${r.type} EOD ${r.eodId}`, ownerId: cfg.approverEmployeeId, dueHours: 24 } })
    if (ev.task) r.taskRefs.push(ev.task.taskId)
    await r.save(sess())
    await audit({ entity: 'EOD', ref: id, action: `${mode} acknowledged`, detail: `${ledger} ${entryId}`, after: h!.toObject() })
    return r.toObject()
  })
}

export async function approveEod(id: string, remark?: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id)
    if (r.stage !== 'Cash Acknowledged') throw conflict('Only acknowledged records can be approved', 'INVALID_STATE')
    assertNotOwnRecord(r.trail, 'an EOD request')
    if (r.trail.verifiedBy === actor.userId) throw forbidden('Maker-checker: the verifier cannot approve', 'MAKER_CHECKER')
    r.stage = 'Approved'
    r.status = 'Locked'
    for (const e of r.events) Object.assign(e, { approvedBy: actor.name, approvedAt: new Date() })
    r.markModified('events')
    Object.assign(r.trail, { approvedBy: actor.userId, approvedByName: actor.name, approvedAt: new Date() })
    line(r, `Approved and locked${remark ? ` (${remark})` : ''}`)
    await emitWorkflow({ module: 'EOD', event: 'Approve', refId: id, frId: r.frId, vars: vars(r, { Current_Status: 'Approved' }) })
    await r.save(sess())
    await audit({ entity: 'EOD', ref: id, action: 'EOD approved & locked', detail: remark })
    return r.toObject()
  })
}

// ── Controlled correction of an approved / locked EOD (mirrors CBR engine.correct) ──
export type EodCorrectableKey = 'category' | 'auditReason' | 'auditReasonOther' | 'declaredCashPaise' | 'slipNo' | 'slipDate' | 'slipAmountPaise' | 'cashAmountPaise' | 'cashRemarks'
type Corr = { key: EodCorrectableKey; label: string; num?: boolean; get: (r: EodRecordDoc) => unknown; set: (r: EodRecordDoc, v: any) => void }
export const EOD_CORRECTABLE: Corr[] = [
  { key: 'category', label: 'EOD category', get: (r) => r.category, set: (r, v) => void (r.category = v || undefined) },
  { key: 'auditReason', label: 'Cash audit reason', get: (r) => r.auditReason, set: (r, v) => void (r.auditReason = v || undefined) },
  { key: 'auditReasonOther', label: 'Audit reason (other)', get: (r) => r.auditReasonOther, set: (r, v) => void (r.auditReasonOther = v || undefined) },
  { key: 'declaredCashPaise', label: 'Declared cash', num: true, get: (r) => r.declaredCashPaise, set: (r, v) => void (r.declaredCashPaise = v) },
  { key: 'slipNo', label: 'Counter slip no.', get: (r) => r.counterSlip.slipNo, set: (r, v) => void (r.counterSlip.slipNo = v) },
  { key: 'slipDate', label: 'Counter slip date', get: (r) => r.counterSlip.slipDate, set: (r, v) => void (r.counterSlip.slipDate = v) },
  { key: 'slipAmountPaise', label: 'Counter slip amount', num: true, get: (r) => r.counterSlip.amountPaise, set: (r, v) => void (r.counterSlip.amountPaise = v) },
  { key: 'cashAmountPaise', label: 'Acknowledged cash amount', num: true, get: (r) => r.cash?.amountPaise, set: (r, v) => void (r.cash && (r.cash.amountPaise = v)) },
  { key: 'cashRemarks', label: 'Cash acknowledgement remarks', get: (r) => r.cash?.remarks, set: (r, v) => void (r.cash && (r.cash.remarks = v || undefined)) },
]
export const EOD_CORRECTABLE_KEYS = EOD_CORRECTABLE.map((c) => c.key) as [EodCorrectableKey, ...EodCorrectableKey[]]
const EOD_SNAP_KEYS = ['category', 'auditReason', 'auditReasonOther', 'declaredCashPaise', 'counterSlip', 'rule', 'cash', 'historyRef', 'stage', 'status'] as const
const eodSnapshot = (r: EodRecordDoc) => {
  const o = plain(Object.fromEntries(EOD_SNAP_KEYS.map((k) => [k, (r as any)[k]]))) as Record<string, any>
  if (o.cash) delete o.cash.ack // the acknowledgement itself is immutable — keep snapshots small
  return o
}

/**
 * Admin (or a role holding EOD Approve / Control) corrects fields of an APPROVED (locked) EOD with a mandatory reason:
 * re-runs the request validations on the corrected record, bumps the version, stores a snapshot in version history,
 * records corrections[], keeps the ledger entry in step when the acknowledged amount changes, emits a workflow event
 * and audits. No approval step (same as CBR controlled correction); maker-checker: whoever created / submitted the
 * request cannot correct it.
 */
/** An active master value, or the record's unchanged stored one (deactivated later). */
async function masterOk(key: string, value: string, stored?: string) {
  try {
    await assertMaster(key, value, { allowStored: stored })
    return true
  } catch {
    return false
  }
}

export async function correctEod(id: string, changes: Partial<Record<EodCorrectableKey, string | number>>, reason: string) {
  return withTransaction(async () => {
    const actor = currentActor()
    const r = await load(id)
    if (r.stage !== 'Approved' || r.status !== 'Locked') throw conflict('Controlled correction applies to approved (locked) EOD records only.', 'NOT_LOCKED')
    assertNotOwnRecord(r.trail, 'an EOD request')
    const why = reason.trim()
    if (why.length < 3) throw badRequest('A reason is mandatory for a controlled correction', { reason: 'Required' }, 'REASON_REQUIRED')
    const keys = Object.keys(changes).filter((k) => changes[k as EodCorrectableKey] !== undefined) as EodCorrectableKey[]
    if (!keys.length) throw badRequest('Specify at least one field to correct', undefined, 'NO_CHANGE')
    const before = eodSnapshot(r.toObject())
    const doc = r as unknown as EodRecordDoc
    const stored = { category: doc.category, auditReason: doc.auditReason }
    const diffs: { key: EodCorrectableKey; label: string; oldValue: string; newValue: string }[] = []
    const errors: Record<string, string> = {}
    for (const key of keys) {
      const def = EOD_CORRECTABLE.find((c) => c.key === key)
      if (!def) {
        errors[key] = 'This field cannot be corrected'
        continue
      }
      let next: string | number = changes[key]!
      if (def.num) {
        if (typeof next !== 'number' || !Number.isInteger(next) || next <= 0) {
          errors[key] = 'Enter a valid positive amount in paise'
          continue
        }
      } else next = String(next).trim()
      if ((key === 'cashAmountPaise' || key === 'cashRemarks') && !doc.cash) {
        errors[key] = 'This record has no cash acknowledgement'
        continue
      }
      const oldValue = String(def.get(doc) ?? '')
      if (String(next) === oldValue) continue
      def.set(doc, next)
      diffs.push({ key, label: def.label, oldValue, newValue: String(next) })
    }
    if (Object.keys(errors).length) throw badRequest('Correction is invalid', errors, 'EOD_VALIDATION')
    if (!diffs.length) throw badRequest('New values are the same as the current values.', undefined, 'NO_CHANGE')
    // re-run the request validations on the corrected record
    if (doc.category && !(await masterOk('eodCategories', doc.category, stored.category))) errors.category = 'Unknown or inactive EOD category'
    if (doc.channel === 'Mobile App' && categoryRequired({ machineType: doc.machineType, siteType: doc.siteType }) && !doc.category) errors.category = 'EOD category is mandatory for CRM + Full Funding sites'
    if (doc.type === 'Cash Audit' && !doc.auditReason) errors.auditReason = 'Select why the cash audit is being done'
    if (doc.auditReason && !(await masterOk('eodAuditReasons', doc.auditReason, stored.auditReason))) errors.auditReason = 'Unknown or inactive audit reason'
    if (doc.type === 'Cash Audit' && doc.auditReason?.startsWith('Other') && !doc.auditReasonOther?.trim()) errors.auditReasonOther = 'Describe the requirement / dispute'
    if (doc.type !== 'Cash Audit' && (doc.auditReason || doc.auditReasonOther)) errors.auditReason = 'Audit reason applies to Cash Audit EODs only'
    // CRM-created requests (client UAT 16.12.2026) may have no counter-slip details: check them only when present or corrected
    const slipChecked = doc.channel === 'Mobile App' || doc.counterSlip.amountPaise != null || keys.some((k) => k.startsWith('slip'))
    const rule = checkCounterSlip(doc.counterSlip.amountPaise ?? 0)
    if (slipChecked) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(doc.counterSlip.slipDate ?? '')) errors.slipDate = 'Expected YYYY-MM-DD'
      else if (doc.counterSlip.slipDate! > todayIst()) errors.slipDate = 'Counter slip date cannot be in the future'
      if (!doc.counterSlip.slipNo) errors.slipNo = 'Counter slip number is mandatory'
      if (!rule.passed) errors.slipAmountPaise = rule.message
    }
    if (Object.keys(errors).length) throw badRequest('Corrected record fails validation', errors, 'EOD_VALIDATION')
    if (diffs.some((d) => d.key === 'slipAmountPaise')) r.rule = { ...r.toObject().rule, ...rule, skipped: false, checkedAt: new Date() }
    const now = new Date()
    // first correction: keep the approved original as v1 in the history
    if (!r.versions.length) r.versions.push({ version: r.version || 1, at: r.trail.approvedAt ?? now, by: r.trail.approvedBy ?? '', byName: r.trail.approvedByName ?? '', reason: 'Approved (original)', snapshot: before })
    r.version = (r.version || 1) + 1
    for (const d of diffs) {
      r.corrections.push({ version: r.version, at: now, by: actor.userId, byName: actor.name, field: d.key, label: d.label, oldValue: d.oldValue, newValue: d.newValue, reason: why })
      r.modifications.push({ at: now, by: actor.name, field: d.label, oldValue: d.oldValue, newValue: d.newValue, reason: `Controlled correction v${r.version}: ${why}` })
    }
    r.markModified('counterSlip')
    r.markModified('cash')
    const summary = diffs.map((d) => `${d.label} ${d.oldValue || '—'} → ${d.newValue || '—'}`).join('; ')
    r.versions.push({ version: r.version, at: now, by: actor.userId, byName: actor.name, reason: `Controlled correction: ${why}`, snapshot: eodSnapshot(r.toObject()) })
    line(r, `Controlled correction v${r.version}: ${summary} (${why})`)
    // keep the CBR / Cash Loading ledger entry in step with a corrected acknowledged amount
    const amt = diffs.find((d) => d.key === 'cashAmountPaise')
    if (amt && r.historyRef?.entryId) {
      const h = await EodHistory.findOne({ entryId: r.historyRef.entryId }, null, sess())
      if (h) {
        h.amountPaise = Number(amt.newValue)
        h.text = `${h.text} · corrected v${r.version}: ${inr(Number(amt.oldValue))} → ${inr(Number(amt.newValue))}`
        await h.save(sess())
      }
    }
    await r.save(sess())
    await emitWorkflow({ module: 'EOD', event: 'Approve', refId: id, frId: r.frId, vars: vars(r, { Current_Status: `Locked (corrected v${r.version})`, Pending_Action: `Controlled correction: ${summary}` }) })
    await audit({ entity: 'EOD', ref: id, action: 'EOD controlled correction', detail: `v${r.version}: ${summary} · ${why}`, before, after: eodSnapshot(r.toObject()) })
    return r.toObject()
  })
}

// ── NCR / Perto: "EOD done" mark only (§5.2) ──
export async function markDispenserEod(atmId: string, date: string, remarks = '', opts: { franchiseId?: string } = {}) {
  return withTransaction(async () => {
    const actor = currentActor()
    const s = await findSite(atmId)
    if (opts.franchiseId && s.frId !== opts.franchiseId) throw forbidden('This ATM belongs to another franchise.', 'NOT_OWN_FRANCHISE')
    if (s.machineType !== 'NCR' && s.machineType !== 'Perto') throw badRequest('Only NCR / Perto machines use the simple EOD mark — CRM sites raise an EOD request', undefined, 'NOT_DISPENSER')
    const f = eodFundingOf(s.siteType)
    if (!f) throw badRequest(`Funding model "${fundingOf(s.siteType)}" is not CBR / Cash Loading`, undefined, 'FUNDING_NOT_APPLICABLE')
    if (date > todayIst()) throw badRequest('Date cannot be in the future', undefined, 'FUTURE_DATE')
    const ref = `${s.atmId}|${date}`
    if (await EodHistory.exists({ refId: ref, source: 'NCR / Perto EOD mark' }).session(sess().session ?? null)) throw conflict('EOD is already marked for this ATM and date', 'ALREADY_MARKED')
    const [h] = await EodHistory.create(
      [{ entryId: await nextId('HIS', 6), ledger: ledgerOf(f), siteId: s.siteId, atmId: s.atmId, frId: s.frId, machineType: s.machineType, date, source: 'NCR / Perto EOD mark', refId: ref, text: `EOD done on machine (${s.machineType}) — no docket required${remarks.trim() ? ` · ${remarks.trim()}` : ''}`, at: new Date(), by: actor.userId, byName: actor.name }],
      sess(),
    )
    await audit({ entity: 'EOD', ref, action: 'NCR / Perto EOD marked', detail: h!.ledger })
    return h!.toObject()
  })
}
