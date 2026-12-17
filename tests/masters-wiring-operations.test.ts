// Masters wiring — Operations (docs/masters-design.md §10 §5): the BE-relaxed fields now take admin-editable master
// values. Per field: a value the admin adds is accepted on create; an inactive value is rejected on create; the record's
// unchanged stored value stays valid on edit after the admin deactivated it; the /meta lists read the master.
import { beforeAll, describe, expect, it } from 'vitest'
import { masterOptions } from '../src/lib/masters.js'
import { Chargeback, FailedTxnDispute } from '../src/modules/disputes/model.js'
import { EodRecord } from '../src/modules/eod/model.js'
import { P, api, auth, useSeededDb } from './helpers.js'
import { ACK, daysAgo, loginAll, prepareSites, uploadPdf, type Tokens } from './operations-a.fixtures.js'

useSeededDb()

let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

const add = async (key: string, label: string) => {
  const r = await api().post(`${P}/masters/${key}`).set(auth(t.admin)).send({ label })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.value as string
}
const setActive = async (key: string, value: string, active: boolean) => {
  const code = (await masterOptions(key)).find((o) => o.value === value)!.code
  expect((await api().patch(`${P}/masters/${key}/${code}`).set(auth(t.admin)).send({ active })).status).toBe(200)
}
const masterErr = (r: { status: number; body: any }) => {
  expect(r.status, JSON.stringify(r.body)).toBe(400)
  expect(r.body.error.code).toBe('MASTER_VALUE')
}

describe('ALF purposes (alfPurposes)', () => {
  it('added value accepted, inactive rejected on create, unchanged stored value accepted on edit', async () => {
    const v = await add('alfPurposes', 'Diwali festival buffer')
    expect((await api().get(`${P}/alf/meta`).set(auth(t.crm))).body.purposes).toContain(v)
    const body = { atmId: s.sf, requestDate: daysAgo(2), requestedAmountPaise: 1_000_000, purpose: v, onBehalfReason: 'Franchise app down' }
    const r = await api().post(`${P}/alf/records`).set(auth(t.crm)).send(body)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    await setActive('alfPurposes', v, false)
    expect((await api().get(`${P}/alf/meta`).set(auth(t.crm))).body.purposes).not.toContain(v)
    masterErr(await api().post(`${P}/alf/records`).set(auth(t.crm)).send(body))
    const same = await api().patch(`${P}/alf/records/${r.body.alfId}`).set(auth(t.crm)).send({ purpose: v, remarks: 'edited later' })
    expect(same.status, JSON.stringify(same.body)).toBe(200)
    await setActive('alfPurposes', 'Bank holiday buffer', false)
    masterErr(await api().patch(`${P}/alf/records/${r.body.alfId}`).set(auth(t.crm)).send({ purpose: 'Bank holiday buffer' }))
    await setActive('alfPurposes', 'Bank holiday buffer', true)
  })
})

describe('ALF forecast requested to (alfRequestedTo)', () => {
  it('added value accepted, inactive rejected on create, unchanged stored value accepted on edit', async () => {
    const v = await add('alfRequestedTo', 'Union Bank')
    expect((await api().get(`${P}/forecast/meta`).set(auth(t.finance))).body.alf.requestedTo).toContain(v)
    const body = { atmId: s.sf, type: 'Weekend', requestedTo: v, start: daysAgo(-70), reversal: daysAgo(-72), amountPaise: 1_000_000_00, purpose: 'Weekend demand' }
    const r = await api().post(`${P}/forecast/alf`).set(auth(t.finance)).send(body)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    await setActive('alfRequestedTo', v, false)
    masterErr(await api().post(`${P}/forecast/alf`).set(auth(t.finance)).send({ ...body, start: daysAgo(-80), reversal: daysAgo(-82) }))
    const same = await api().patch(`${P}/forecast/alf/${r.body.alfFcId}`).set(auth(t.finance)).send({ requestedTo: v, purpose: 'Weekend demand (edited)' })
    expect(same.status, JSON.stringify(same.body)).toBe(200)
    expect((await api().patch(`${P}/forecast/alf/${r.body.alfFcId}`).set(auth(t.finance)).send({ requestedTo: 'Bank' })).status).toBe(200)
  })
})

describe('Calling purposes (callPurposes)', () => {
  it('added value accepted, inactive rejected on create, unchanged stored value accepted on edit', async () => {
    const v = await add('callPurposes', 'Insurance Renewal')
    expect((await api().get(`${P}/calling/options`).set(auth(t.crm))).body.purposes).toContain(v)
    const day = daysAgo(0)
    const r = await api().post(`${P}/calling`).set(auth(t.crm)).send({ atmOrSite: s.ffm, purpose: v, date: day })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    await setActive('callPurposes', v, false)
    masterErr(await api().post(`${P}/calling`).set(auth(t.crm)).send({ atmOrSite: s.ncr, purpose: v, date: day }))
    const same = await api().patch(`${P}/calling/${r.body.callId}`).set(auth(t.crm)).send({ purpose: v, callSummary: 'Spoke to the franchise' })
    expect(same.status, JSON.stringify(same.body)).toBe(200)
    await setActive('callPurposes', 'HAMP Status', false)
    masterErr(await api().patch(`${P}/calling/${r.body.callId}`).set(auth(t.crm)).send({ purpose: 'HAMP Status' }))
    await setActive('callPurposes', 'HAMP Status', true)
  })
})

describe('EOD categories (eodCategories) and cash audit reasons (eodAuditReasons)', () => {
  const request = (over: Record<string, unknown>) => ({ type: 'Routine', atmId: s.ffm, eodDate: daysAgo(5), category: 'Routine Clearance', slipNo: 'CS-1', slipDate: daysAgo(5), slipAmountPaise: 4_500_000, declaredCashPaise: 4_500_000, ack: ACK, ...over })
  it('category: added value accepted, inactive rejected on create, stored inactive value survives a correction', async () => {
    const v = await add('eodCategories', 'Cassette Swap')
    expect((await api().get(`${P}/eod/meta`).set(auth(t.crm))).body.categories).toContain(v)
    const r = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(request({ category: v, slipFileId: await uploadPdf(t.fr) }))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    await setActive('eodCategories', v, false)
    masterErr(await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(request({ category: v, eodDate: daysAgo(6), slipDate: daysAgo(6), slipFileId: await uploadPdf(t.fr) })))
    // a locked record keeps its (now inactive) category through a controlled correction of another field
    await EodRecord.updateOne({ eodId: r.body.eodId }, { stage: 'Approved', status: 'Locked' })
    const fix = await api().post(`${P}/eod/records/${r.body.eodId}/correct`).set(auth(t.admin)).send({ changes: { slipNo: 'CS-9' }, reason: 'slip number typo' })
    expect(fix.status, JSON.stringify(fix.body)).toBe(200)
    await setActive('eodCategories', 'Cash Jam', false)
    const bad = await api().post(`${P}/eod/records/${r.body.eodId}/correct`).set(auth(t.admin)).send({ changes: { category: 'Cash Jam' }, reason: 'wrong category' })
    expect(bad.status).toBe(400)
    expect(bad.body.error.details.category).toMatch(/inactive/)
    await setActive('eodCategories', 'Cash Jam', true)
  })
  it('audit reason: added value accepted, inactive rejected; "Other…" still needs the description', async () => {
    const v = await add('eodAuditReasons', 'Bank surprise check')
    const r = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(request({ type: 'Cash Audit', auditReason: v, category: 'Cash Jam', eodDate: daysAgo(7), slipDate: daysAgo(7), slipFileId: await uploadPdf(t.fr) }))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(r.body.auditReason).toBe(v)
    await setActive('eodAuditReasons', v, false)
    masterErr(await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(request({ type: 'Cash Audit', auditReason: v, category: 'Cash Jam', eodDate: daysAgo(8), slipDate: daysAgo(8), slipFileId: await uploadPdf(t.fr) })))
    const other = await api().post(`${P}/my/eod/records`).set(auth(t.fr)).send(request({ type: 'Cash Audit', auditReason: 'Other operational requirement / dispute', category: 'Cash Jam', eodDate: daysAgo(9), slipDate: daysAgo(9), slipFileId: await uploadPdf(t.fr) }))
    expect(other.body.error.details.auditReasonOther).toBeTruthy()
  })
})

describe('Chargeback txn confirmations (cbTxnConfirmations) and outcomes (cbOutcomes)', () => {
  it('evidence + close take master values; meta reads the masters', async () => {
    const text = `From NPCI\nCase No: CB/91/2026\nATM ID: ${s.ffm}\nRRN: 633009991234\nTxn Date: 2026-11-21\nTxn Time: 19:20\nDispute Amount: Rs. 4,000\nReason: Customer claims cash not received`
    const c = await api().post(`${P}/disputes/chargebacks/intake`).set(auth(t.crm)).send({ text })
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    const id = c.body.created[0] as string
    const v = await add('cbTxnConfirmations', 'Reversed by switch')
    const out = await add('cbOutcomes', 'Settled at pre-arbitration')
    const meta = (await api().get(`${P}/disputes/chargebacks/meta`).set(auth(t.crm))).body
    expect(meta.txnConfirmations).toContain(v)
    expect(meta.outcomes).toContain(out)
    expect(meta.naturesOfIncident).not.toContain('Chargeback Raised')
    const ev = (txnConfirmation: string) => ({ txnConfirmation, eodDetails: 'EOD counters match', files: [{ fileId: '', kind: 'EOD details' }] })
    const send = async (txn: string) => {
      const b = ev(txn)
      b.files[0]!.fileId = await uploadPdf(t.fr, 'eod.pdf')
      return api().post(`${P}/disputes/chargebacks/${id}/evidence`).set(auth(t.fr)).send(b)
    }
    await setActive('cbTxnConfirmations', 'Partial dispense', false)
    masterErr(await send('Partial dispense'))
    await setActive('cbTxnConfirmations', 'Partial dispense', true)
    const e = await send(v)
    expect(e.status, JSON.stringify(e.body)).toBe(200)
    expect(e.body.evidence.txnConfirmation).toBe(v)
    // evidence sent back: the stored (now inactive) confirmation may be re-submitted unchanged
    await setActive('cbTxnConfirmations', v, false)
    await Chargeback.updateOne({ cbId: id }, { status: 'Awaiting Franchise Response' })
    expect((await send(v)).status).toBe(200)
    await Chargeback.updateOne({ cbId: id }, { status: 'Submitted to Bank' })
    await setActive('cbOutcomes', 'Withdrawn by issuer', false)
    masterErr(await api().post(`${P}/disputes/chargebacks/${id}/close`).set(auth(t.crm)).send({ outcome: 'Withdrawn by issuer' }))
    await setActive('cbOutcomes', 'Withdrawn by issuer', true)
    const closed = await api().post(`${P}/disputes/chargebacks/${id}/close`).set(auth(t.crm)).send({ outcome: out })
    expect(closed.status, JSON.stringify(closed.body)).toBe(200)
    expect(closed.body.closure.outcome).toBe(out)
  })
})

describe('Failed-txn disputes: txn types, response sources, outcomes (ftdTxnTypes / ftdResponseFrom / ftdOutcomes)', () => {
  it('create + edit + response + resolve take master values', async () => {
    const base = { atmId: s.ffm, txnDate: '2026-11-20', txnTime: '14:02', amountPaise: 500_000, customerName: 'Rakesh Kumar', bankName: 'SBI', remarks: 'Cash not dispensed', recipient: { name: 'SBI Disputes', email: 'disputes@sbi.example' } }
    const v = await add('ftdTxnTypes', 'Withdrawal - Aadhaar (AEPS)')
    expect((await api().get(`${P}/disputes/failed-txns/meta`).set(auth(t.crm))).body.txnTypes).toContain(v)
    const r = await api().post(`${P}/disputes/failed-txns`).set(auth(t.fr)).send({ ...base, rrn: '632811229901', txnType: v })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(r.body.txnType).toBe(v)
    // omitted txn type still defaults to 'Withdrawal - Card'
    const d = await api().post(`${P}/disputes/failed-txns`).set(auth(t.fr)).send({ ...base, rrn: '632811229903' })
    expect(d.body.txnType).toBe('Withdrawal - Card')
    await setActive('ftdTxnTypes', v, false)
    masterErr(await api().post(`${P}/disputes/failed-txns`).set(auth(t.fr)).send({ ...base, rrn: '632811229902', txnType: v }))
    const id = r.body.disputeId as string
    const same = await api().patch(`${P}/disputes/failed-txns/${id}`).set(auth(t.fr)).send({ txnType: v, remarks: 'Cash not dispensed, slip attached', reason: 'more detail' })
    expect(same.status, JSON.stringify(same.body)).toBe(200)
    masterErr(await api().patch(`${P}/disputes/failed-txns/${id}`).set(auth(t.fr)).send({ txnType: 'Nope type', reason: 'bad type' }))

    await FailedTxnDispute.updateOne({ disputeId: id }, { status: 'Sent to Bank' })
    const from = await add('ftdResponseFrom', 'Acquirer bank')
    expect((await api().post(`${P}/disputes/failed-txns/${id}/responses`).set(auth(t.ops)).send({ from, text: 'Reversal initiated' })).status).toBe(200)
    await setActive('ftdResponseFrom', 'Customer', false)
    masterErr(await api().post(`${P}/disputes/failed-txns/${id}/responses`).set(auth(t.ops)).send({ from: 'Customer', text: 'Customer called' }))
    await setActive('ftdResponseFrom', 'Customer', true)
    const out = await add('ftdOutcomes', 'Credited via goodwill')
    await setActive('ftdOutcomes', 'Withdrawn by customer', false)
    masterErr(await api().post(`${P}/disputes/failed-txns/${id}/resolve`).set(auth(t.crm)).send({ outcome: 'Withdrawn by customer' }))
    await setActive('ftdOutcomes', 'Withdrawn by customer', true)
    const res = await api().post(`${P}/disputes/failed-txns/${id}/resolve`).set(auth(t.crm)).send({ outcome: out })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.resolution.outcome).toBe(out)
  })
})

describe('list options read the masters (FE-only fields)', () => {
  it('HAMP statuses (opsChecklistStatuses) and WLA operators (wlaOperators)', async () => {
    const st = await add('opsChecklistStatuses', 'Escalated to RM')
    const h = await api().get(`${P}/ops-intel/hamp`).set(auth(t.mis))
    expect(h.body.statuses).toContain(st)
    expect(h.body.statuses).toContain('Hamp Updated')
    const w = await add('wlaOperators', 'TATA Indicash')
    const o = await api().get(`${P}/wla-indents/options`).set(auth(t.ops))
    expect(o.body.wlas).toEqual(expect.arrayContaining(['HPY', w]))
    expect(o.body.defaultWla).toBe('HPY')
  })
})

describe('cash forecast CRA feasibility (craAgencies: stored code, full name as label)', () => {
  it('codes accepted with the CMS default, admin value accepted, inactive rejected, stored value kept on edit', async () => {
    const meta = await api().get(`${P}/forecast/meta`).set(auth(t.finance))
    expect(meta.body.cra).toEqual(expect.arrayContaining(['CMS', 'SIS', 'Writer', 'Brinks', 'Other']))
    expect(meta.body.craOptions.find((o: any) => o.value === 'SIS').label).toBe('SIS Prosegur')
    const body = (date: string, over: Record<string, unknown> = {}) => ({ kind: 'SF', date, atmId: s.sf, morningBalancePaise: 1_000_00, dispensedPaise: 1_000_00, todaysIndentPaise: 5_000_000, requiredIndentPaise: 5_000_000, ...over })
    const def = await api().post(`${P}/forecast/cash`).set(auth(t.finance)).send(body(daysAgo(20)))
    expect(def.status, JSON.stringify(def.body)).toBe(201)
    expect(def.body.craFeasibility).toBe('CMS')
    const v = await add('craAgencies', 'Radiant Cash Management')
    const r = await api().post(`${P}/forecast/cash`).set(auth(t.finance)).send(body(daysAgo(21), { craFeasibility: v }))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(r.body.craFeasibility).toBe('Radiant Cash Management')
    await setActive('craAgencies', v, false)
    await setActive('craAgencies', 'Writer', false)
    masterErr(await api().post(`${P}/forecast/cash`).set(auth(t.finance)).send(body(daysAgo(22), { craFeasibility: v })))
    const same = await api().patch(`${P}/forecast/cash/${r.body.forecastId}`).set(auth(t.finance)).send({ craFeasibility: v, reason: 'kept' })
    expect(same.status, JSON.stringify(same.body)).toBe(200)
    masterErr(await api().patch(`${P}/forecast/cash/${r.body.forecastId}`).set(auth(t.finance)).send({ craFeasibility: 'Writer' }))
    expect((await api().patch(`${P}/forecast/cash/${r.body.forecastId}`).set(auth(t.finance)).send({ craFeasibility: 'Brinks' })).body.craFeasibility).toBe('Brinks')
    // the reserved default cannot be deactivated
    const cms = (await masterOptions('craAgencies')).find((o) => o.value === 'CMS')!.code
    expect((await api().patch(`${P}/masters/craAgencies/${cms}`).set(auth(t.admin)).send({ active: false })).status).toBe(409)
    await setActive('craAgencies', 'Writer', true)
  })
})
