// Demo data — Operations B (transaction data, WLA statements, TDS letters, postal & courier, failed-txn disputes,
// chargebacks, complaints). Every flow drives the real API as the right persona and is resumable: it looks up its DEMO
// record first and continues from whatever state that record is in (DONE when the target state is already reached).
//
// Fixed demo anchors (FR-UP-00305 = Ranjeet Pal's franchise, one Self Funding site DXUP70035 / SITE-UP-0005):
//   - cash loading CL records for DXUP70035 on 2026-11-21..24 are Approved → disputes pick up a cashSource.
import { ACK, Already, Skip, allPages, as, asForm, check, demo, expectStatus, flowRunner, mentions, upload, type Flows, type Persona } from './lib.js'

void ACK
const ATM = 'DXUP70035'
const FR_ID = 'FR-UP-00305'

/* ─────────────────────────── helpers ─────────────────────────── */
const get = async (p: Persona, path: string) => expectStatus(await as(p, 'GET', path), 200)
const post = async (p: Persona, path: string, body: unknown = {}, ...codes: number[]) => expectStatus(await as(p, 'POST', path, body), ...(codes.length ? codes : [200, 201]))
const patch = async (p: Persona, path: string, body: unknown) => expectStatus(await as(p, 'PATCH', path, body), 200)
async function findOne(p: Persona, path: string, pred: (x: any) => boolean) {
  return (await allPages(p, path)).find(pred)
}
/** Multipart import of an in-memory CSV (field "file"). */
async function importCsv(p: Persona, path: string, name: string, csv: string) {
  return asForm(p, 'POST', path, () => {
    const form = new FormData()
    form.append('file', new Blob([csv], { type: 'text/csv' }), name)
    return form
  })
}
const hoursAgoIso = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()

/* ─────────────────────────── transaction data ─────────────────────────── */
const TXN_FILE = 'DEMO-switch-report-2026-11-25.csv'
async function txnFlow() {
  const step = flowRunner('ops2.txn')
  let batch: any
  await step('import switch report with bad rows (crm) → batch with rowErrors', async () => {
    const batches = await allPages('crm', '/txn-data/batches')
    batch = batches.find((b) => b.fileName === TXN_FILE)
    if (batch) return `exists ${batch.batchId} (${batch.accepted} accepted, ${batch.rejected} rejected)`
    const csv = [
      'atm_id,txn_date,txn_count,amount,withdrawal_count,deposit_count,non_financial_count,source_ref',
      'DXUP70035,2026-11-25,142,215600.00,110,12,20,DEMO NFS switch report 25-Nov',
      'DXUP70042,2026-11-25,98,148300.50,80,6,12,DEMO NFS switch report 25-Nov',
      'DXUP70049,2026-11-25,121,176400.00,95,8,18,DEMO NFS switch report 25-Nov',
      'DXZZ99999,2026-11-25,50,60000.00,40,0,10,DEMO unknown terminal', // not in the Site Master
      'DXUP70042,2026-11-25,97,148000.00,80,6,11,DEMO duplicate line', // duplicate ATM/date in the file
      'DXUP70035,2026-11-26,30,52000.00,40,0,0,DEMO counts exceed total', // withdrawals > txn count
      'DXUP70049,26/13/2026,60,80000.00,50,0,10,DEMO bad date', // unparseable date
      'DXUP70042,2026-11-26,45,abc,30,5,10,DEMO amount not numeric',
    ].join('\n')
    const r = await importCsv('crm', '/txn-data/import', TXN_FILE, csv)
    const b = expectStatus(r, 201)
    batch = b.batch
    check(batch.rowErrors?.length > 0, 'batch has no rowErrors')
    return `${batch.batchId}: ${b.summary.valid} accepted, ${b.summary.invalid} rejected`
  })
  let recs: any[] = []
  await step('load imported records', async () => {
    recs = await allPages('admin', `/txn-data?importBatch=${batch.batchId}`)
    check(recs.length > 0, 'no records in the batch')
    return recs.map((r) => `${r.txnId} ${r.atmId} ${r.verification}`).join(', ')
  })
  await step('return DXUP70049 record for correction (admin, maker-checker)', async () => {
    const r = recs.find((x) => x.atmId === 'DXUP70049')
    if (!r) throw new Skip('DXUP70049 row not in the batch')
    if (r.verification === 'Returned for Correction' || r.version > 1) throw new Already(`${r.txnId} already returned (now v${r.version} ${r.verification})`)
    if (r.verification !== 'Pending Verification') throw new Skip(`${r.txnId} is ${r.verification}`)
    const out = await post('admin', `/txn-data/${r.txnId}/return`, { reason: demo('Withdrawal count does not match the NFS switch report (95 vs 93) — re-check EJ and correct') })
    return `${out.txnId} → ${out.verification}`
  })
  await step('verify DXUP70035 record (admin)', async () => {
    const r = recs.find((x) => x.atmId === 'DXUP70035')
    if (!r) throw new Skip('DXUP70035 row not in the batch')
    if (r.verification === 'Verified' || r.version > 1) throw new Already(`${r.txnId} already verified (now v${r.version} ${r.verification})`)
    const out = await post('admin', '/txn-data/verify', { ids: [r.txnId] })
    check(out.done?.includes(r.txnId), `not verified: ${JSON.stringify(out.blocked)}`)
    return `${r.txnId} verified (DXUP70042 left pending)`
  })
  await step('return DXUP70042 record and leave it returned (admin) — keeps a live returnReason', async () => {
    const r = recs.find((x) => x.atmId === 'DXUP70042')
    if (!r) throw new Skip('DXUP70042 row not in the batch')
    if (r.verification === 'Returned for Correction') throw new Already(`${r.txnId} returned: ${r.returnReason}`)
    if (r.verification !== 'Pending Verification') throw new Skip(`${r.txnId} is ${r.verification}`)
    const out = await post('admin', `/txn-data/${r.txnId}/return`, { reason: demo('Deposit count missing from the switch report for 25-Nov — attach the CDM deposit summary') })
    return `${out.txnId} → ${out.verification}`
  })
  await step('CRM corrects the returned DXUP70049 record (edit → lastEditedBy + version)', async () => {
    const hit = recs.find((x) => x.atmId === 'DXUP70049')
    if (!hit) throw new Skip('DXUP70049 row not in the batch')
    const r = await get('crm', `/txn-data/${hit.txnId}`)
    if ((r.versions ?? []).length) throw new Already(`${r.txnId} v${r.version} (${r.verification})`)
    const out = await patch('crm', `/txn-data/${r.txnId}`, { withdrawalCount: 93, reason: demo('Withdrawal count corrected to 93 as per EJ (2 reversed txns excluded)') })
    return `${out.txnId} v${out.version} ${out.verification} (lastEditedBy ${out.lastEditedBy})`
  })
  await step('Admin re-verifies the corrected DXUP70049 record (maker-checker)', async () => {
    const hit = recs.find((x) => x.atmId === 'DXUP70049')
    if (!hit) throw new Skip('DXUP70049 row not in the batch')
    const r = await get('admin', `/txn-data/${hit.txnId}`)
    if (r.verification === 'Verified') throw new Already(`${r.txnId} verified`)
    if (!(r.versions ?? []).length) throw new Skip(`${r.txnId} not corrected yet`)
    const out = await post('admin', '/txn-data/verify', { ids: [r.txnId] })
    check(out.done?.includes(r.txnId), `not verified: ${JSON.stringify(out.blocked)}`)
    return `${r.txnId} verified after correction`
  })
  await step('controlled correction of the verified DXUP70035 record (crm → re-verification pending)', async () => {
    const hit = recs.find((x) => x.atmId === 'DXUP70035')
    if (!hit) throw new Skip('DXUP70035 row not in the batch')
    const r = await get('crm', `/txn-data/${hit.txnId}`)
    if ((r.versions ?? []).length) throw new Already(`${r.txnId} v${r.version} (${r.verification})`)
    if (r.verification !== 'Verified') throw new Skip(`${r.txnId} is ${r.verification}`)
    const out = await patch('crm', `/txn-data/${r.txnId}`, { amountPaise: r.amountPaise - 50_000, reason: demo('Amount corrected after bank settlement file — ₹500 reversal on 25-Nov') })
    return `${out.txnId} v${out.version} ${out.verification}`
  })
}

/* ─────────────────────────── WLA statements ─────────────────────────── */
const WLA_PERIOD = '2026-10'
async function wlaFlow() {
  const step = flowRunner('ops2.wla')
  const mine = async () => (await allPages('crm', `/wla-statements?atmId=${ATM}&period=${WLA_PERIOD}`)).filter((w) => w.remarks?.includes('DEMO'))
  let list: any[] = []
  await step('look up DEMO statements', async () => {
    list = await mine()
    return list.map((w) => `${w.wlaId} v${w.version} ${w.status}`).join(', ') || 'none yet'
  })
  const first = () => list.find((w) => w.version === 1)
  await step('franchise uploads Oct statement via mobile (fr)', async () => {
    if (first()) throw new Already(`${first().wlaId} exists`)
    const fileId = await upload('fr', `WLA statement ${ATM} 2026-10 page1.pdf`, { purpose: 'wla-statement' })
    const w = await post('fr', '/wla-statements', { site: ATM, period: WLA_PERIOD, fileId, passwordProtected: false, readable: true, remarks: demo('October WLA statement uploaded from the franchise app — first page only') })
    list = [w]
    return `${w.wlaId} ${w.status} (${w.channel})`
  })
  await step('CRM returns it — closing balance page missing (crm)', async () => {
    const w = first()
    if (w.status !== 'Pending Verification') throw new Already(`${w.wlaId} is ${w.status}`)
    const out = await post('crm', `/wla-statements/${w.wlaId}/review`, {
      decision: 'Returned', review: { readable: true, accountVisible: true, periodVisible: true, chequeVisible: false, documentCorrect: false },
      reason: demo('Only page 1 uploaded — closing balance and cheque-deposit page missing; upload the full statement'),
    })
    list = await mine()
    return `${out.wlaId} → ${out.status}`
  })
  const second = () => list.find((w) => w.version === 2)
  await step('franchise uploads the full statement as replacement (fr)', async () => {
    if (second()) throw new Already(`${second().wlaId} replaces ${second().replaces}`)
    const w1 = first()
    check(w1.status === 'Returned', `v1 is ${w1.status}`)
    const fileId = await upload('fr', `WLA statement ${ATM} 2026-10 full.pdf`, { purpose: 'wla-statement' })
    const w = await post('fr', '/wla-statements', { site: ATM, period: WLA_PERIOD, fileId, passwordProtected: false, readable: true, replacingId: w1.wlaId, remarks: demo('Full October statement (all 4 pages) re-uploaded after CRM return') })
    list = await mine()
    return `${w.wlaId} replaces ${w.replaces}`
  })
  await step('CRM accepts the replacement (crm)', async () => {
    const w = second()
    if (w.status !== 'Pending Verification') throw new Already(`${w.wlaId} is ${w.status}`)
    const out = await post('crm', `/wla-statements/${w.wlaId}/review`, { decision: 'Accepted', review: { readable: true, accountVisible: true, periodVisible: true, chequeVisible: true, documentCorrect: true } })
    list = await mine()
    return `${out.wlaId} → ${out.status}`
  })
  await step('Finance processes it (finance)', async () => {
    const w = second()
    if (w.status === 'Processed') throw new Already(`${w.wlaId} processed`)
    const out = await post('finance', `/wla-statements/${w.wlaId}/process`, { note: demo('Commission for Oct-2026 reconciled against WLA statement; no shortfall') })
    return `${out.wlaId} → ${out.status}`
  })
  await step('access log: franchise views, CRM + Finance view / download', async () => {
    const w = second()
    const log = await get('crm', `/wla-statements/${w.wlaId}/access-log`)
    if (log.total >= 4) throw new Already(`${log.total} access entries`)
    await get('fr', `/wla-statements/${w.wlaId}`)
    expectStatus(await as('fr', 'GET', `/wla-statements/${w.wlaId}/download`), 200)
    await get('crm', `/wla-statements/${w.wlaId}`)
    expectStatus(await as('finance', 'GET', `/wla-statements/${w.wlaId}/download`), 200)
    await get('crm', `/wla-statements/${first().wlaId}`)
    const after = await get('crm', `/wla-statements/${w.wlaId}/access-log`)
    return `${w.wlaId}: ${after.views} views, ${after.downloads} downloads`
  })
  await step('franchise withdraws a wrong upload (reason) and uploads the replacement (fr)', async () => {
    const all = (await allPages('crm', `/wla-statements?atmId=${ATM}`)) as any[]
    const done = all.find((w) => w.status === 'Replaced' && mentions(w.withdrawReason, 'DEMO'))
    if (done) throw new Already(`${done.wlaId} withdrawn → replaced by ${done.replacedBy}`)
    let w = all.find((x) => x.status === 'Withdrawn' && mentions(x.withdrawReason, 'DEMO'))
    if (!w) {
      const busy = new Set(all.filter((x) => ['Pending Verification', 'Accepted', 'Processed'].includes(x.status)).map((x) => x.period))
      const period = ['2026-09', '2026-08', '2026-07', '2026-06', '2026-05', '2026-04'].find((p) => !busy.has(p))
      if (!period) throw new Skip(`no free month for ${ATM}`)
      const fileId = await upload('fr', `WLA statement ${ATM} ${period} wrong account.pdf`, { purpose: 'wla-statement' })
      const up = await post('fr', '/wla-statements', { site: ATM, period, fileId, passwordProtected: false, readable: true, remarks: demo(`${period} statement uploaded from the app`) })
      w = await post('fr', `/wla-statements/${up.wlaId}/withdraw`, { reason: demo('Uploaded the statement of the personal savings account by mistake') })
    }
    const fileId = await upload('fr', `WLA statement ${ATM} ${w.period} correct.pdf`, { purpose: 'wla-statement' })
    const r = await post('fr', '/wla-statements', { site: ATM, period: w.period, fileId, passwordProtected: false, readable: true, replacingId: w.wlaId, remarks: demo(`Correct ${w.period} WLA statement after withdrawal`) })
    return `${w.wlaId} Withdrawn → ${r.wlaId} v${r.version} ${r.status}`
  })
}

/* ─────────────────────────── TDS letters ─────────────────────────── */
async function tdsFlow() {
  const step = flowRunner('ops2.tds')
  let docs: any[] = []
  const reload = async () => (docs = (await allPages('crm', `/tds-letters?frId=${FR_ID}`)).filter((d) => d.remarks?.includes('DEMO')))
  await step('look up DEMO TDS documents', async () => {
    await reload()
    return docs.map((d) => `${d.tdsId} ${d.docType} ${d.fy} ${d.period} v${d.version} ${d.status}`).join('; ') || 'none yet'
  })
  const up = async (name: string, body: Record<string, unknown>) => {
    const fileId = await upload('crm', name, { purpose: 'tds' })
    return post('crm', '/tds-letters', { frId: FR_ID, fileId, ...body })
  }
  // A — deduction letter, reviewed by Finance, viewed / downloaded by the franchise
  const isA = (d: any) => d.docType === 'TDS Deduction Letter' && d.fy === '2026-27' && d.period === 'Q2 (Jul–Sep)'
  await step('A: upload Q2 deduction letter (crm)', async () => {
    if (docs.some(isA)) throw new Already(`${docs.find(isA).tdsId} exists`)
    const d = await up(`TDS deduction letter ${FR_ID} FY 2026-27 Q2.pdf`, { fy: '2026-27', period: 'Q2 (Jul–Sep)', docType: 'TDS Deduction Letter', tdsAmountPaise: 1_842_000, remarks: demo('Q2 TDS @2% u/s 194H on franchise commission') })
    await reload()
    return d.tdsId
  })
  await step('A: Finance review (finance, maker-checker)', async () => {
    const d = docs.find(isA)
    if (d.reviewedAt) throw new Already(`${d.tdsId} reviewed by ${d.reviewedByName}`)
    const out = await post('finance', `/tds-letters/${d.tdsId}/review`, { note: demo('Amount ties to 26Q return for Q2; challan BSR 0510308 matched') })
    return `${out.tdsId} reviewed by ${out.reviewedByName}`
  })
  await step('A: franchise views + downloads, Finance downloads (access log)', async () => {
    const d = docs.find(isA)
    const log = await get('crm', `/tds-letters/${d.tdsId}/access-log`)
    if (log.total >= 3) throw new Already(`${log.total} access entries`)
    await get('fr', `/tds-letters/${d.tdsId}`)
    expectStatus(await as('fr', 'GET', `/tds-letters/${d.tdsId}/download`), 200)
    expectStatus(await as('finance', 'GET', `/tds-letters/${d.tdsId}/download`), 200)
    const after = await get('crm', `/tds-letters/${d.tdsId}/access-log`)
    return `${after.total} entries (${after.franchiseViews} by franchise)`
  })
  // B — annual summary replaced by a corrected version (replaces / supersededBy)
  const isB = (d: any) => d.docType === 'TDS Statement Summary' && d.fy === '2025-26' && d.period === 'Annual'
  await step('B: upload FY 2025-26 annual summary v1 (crm)', async () => {
    if (docs.some(isB)) throw new Already(`${docs.filter(isB).map((d) => d.tdsId).join(', ')} exist`)
    const d = await up(`TDS statement summary ${FR_ID} FY 2025-26 annual.pdf`, { fy: '2025-26', period: 'Annual', docType: 'TDS Statement Summary', tdsAmountPaise: 6_915_000, remarks: demo('Annual TDS summary FY 2025-26 as per TRACES download') })
    await reload()
    return d.tdsId
  })
  await step('B: replace with corrected summary v2 (crm)', async () => {
    const v2 = docs.find((d) => isB(d) && d.version === 2)
    if (v2) throw new Already(`${v2.tdsId} replaces ${v2.replaces}`)
    const v1 = docs.find((d) => isB(d) && d.status === 'Active')
    check(v1, 'no active v1')
    const d = await up(`TDS statement summary ${FR_ID} FY 2025-26 annual revised.pdf`, { fy: '2025-26', period: 'Annual', docType: 'TDS Statement Summary', tdsAmountPaise: 7_020_000, replacingId: v1.tdsId, remarks: demo('Revised after 26Q correction statement for Q4 (short deduction ₹1,050)') })
    await reload()
    return `${d.tdsId} replaces ${d.replaces}`
  })
  // C — Q1 deduction letter withdrawn (uploaded against the wrong franchise PAN)
  const isC = (d: any) => d.docType === 'TDS Deduction Letter' && d.fy === '2026-27' && d.period === 'Q1 (Apr–Jun)'
  await step('C: upload Q1 deduction letter (crm)', async () => {
    if (docs.some(isC)) throw new Already(`${docs.find(isC).tdsId} exists`)
    const d = await up(`TDS deduction letter ${FR_ID} FY 2026-27 Q1.pdf`, { fy: '2026-27', period: 'Q1 (Apr–Jun)', docType: 'TDS Deduction Letter', tdsAmountPaise: 1_610_000, remarks: demo('Q1 TDS letter — generated from payout register') })
    await reload()
    return d.tdsId
  })
  await step('C: withdraw it (finance)', async () => {
    const d = docs.find(isC)
    if (d.status === 'Withdrawn') throw new Already(`${d.tdsId} withdrawn`)
    const out = await post('finance', `/tds-letters/${d.tdsId}/withdraw`, { reason: demo('Letter carried the old PAN of the franchise — withdrawn, fresh letter to follow after PAN update') })
    return `${out.tdsId} → ${out.status}`
  })
}

/* ─────────────────────────── postal & courier ─────────────────────────── */
async function courierFlow() {
  const step = flowRunner('ops2.courier')
  const INWARD_DESC = demo('Signed franchise agreement addendum (2 originals) from Axis Bank currency chest')
  let inward: any
  await step('inward dak received + stored, with scan (ops)', async () => {
    inward = await findOne('ops', '/courier/inward', (d) => d.description === INWARD_DESC)
    if (inward) throw new Already(`${inward.dakId} ${inward.status}`)
    const scan = await upload('ops', 'inward scan agreement addendum.pdf', { purpose: 'dak-scan' })
    inward = await post('ops', '/courier/inward', {
      receivedAt: hoursAgoIso(52), mode: 'Courier', courierCompany: 'BlueDart', docketNo: 'BD71458820IN',
      sender: { name: 'Nodal Officer', organization: 'Axis Bank – Currency Chest', address: 'Sector 18, Noida', phone: '0120-4000000' },
      envelope: { number: 'ENV-2611-07', type: 'Sealed envelope', identification: 'Blue Axis Bank cover, wax seal intact' },
      documentType: 'Agreement / Stamp paper', description: INWARD_DESC, scanFileIds: [scan], receivedBy: 'Reception desk — Sunita', department: 'Legal', owner: 'Kavita Rao', rack: 'Legal Cabinet L-2',
      register: 'INW/2026/11/0412', mapping: { legalRef: 'AGR-FR-UP-00305', atmId: ATM }, tags: ['Agreement', 'Original', 'Franchise'],
    })
    return `${inward.dakId} ${inward.status}`
  })
  const OUT1 = demo('Countersigned agreement addendum returned to Axis Bank')
  let out1: any
  await step('outward dispatch linked to the inward, with copy + employee payment proof (ops)', async () => {
    out1 = await findOne('ops', '/courier/outward', (d) => d.document?.name === OUT1)
    if (out1) throw new Already(`${out1.dakId} (inward ${out1.inwardRef})`)
    inward ??= await findOne('ops', '/courier/inward', (d) => d.description === INWARD_DESC)
    check(inward && inward.status !== 'Dispatched', 'inward missing or already dispatched')
    const copy = await upload('ops', 'outward copy countersigned addendum.pdf', { purpose: 'dak-copy' })
    const proof = await upload('ops', 'bluedart receipt BD71460012IN.jpg', { purpose: 'dak-payment-proof' })
    out1 = await post('ops', '/courier/outward', {
      dispatchDate: new Date(Date.now() + 330 * 60_000 - 86_400_000).toISOString().slice(0, 10), recipientName: 'Nodal Officer', addressId: 'ADR-001',
      document: { name: OUT1, type: 'Agreement / Stamp paper', reference: 'AGR-FR-UP-00305/ADD-1' }, copyFileId: copy, courierCompany: 'BlueDart', awb: 'BD71460012IN', chargesPaise: 18_500,
      paidBy: { kind: 'Employee', name: 'Vikram Mehta' }, paymentProofFileId: proof, department: 'Legal', costCentre: 'CC-LEGAL-01', mapping: { atmId: ATM }, inwardRef: inward.dakId,
    })
    return `${out1.dakId} inwardRef ${out1.inwardRef}`
  })
  await step('admin approves the outward dak (admin)', async () => {
    out1 ??= await findOne('ops', '/courier/outward', (d) => d.document?.name === OUT1)
    if (out1.approval === 'Approved') throw new Already(`approved by ${out1.approvedByName}`)
    const o = await post('admin', `/courier/outward/${out1.dakId}/approve`)
    out1 = o
    return `approved by ${o.approvedByName}`
  })
  await step('in transit → delivered with POD (ops)', async () => {
    if (out1.deliveryStatus === 'Delivered') throw new Already(`${out1.dakId} delivered (POD ${out1.pod?.name})`)
    if (out1.deliveryStatus === 'Dispatched') await post('ops', `/courier/outward/${out1.dakId}/delivery`, { status: 'In Transit' })
    const pod = await upload('ops', 'POD BD71460012IN signed.jpg', { purpose: 'dak-pod' })
    const o = await post('ops', `/courier/outward/${out1.dakId}/delivery`, { status: 'Delivered', podFileId: pod })
    return `${o.dakId} ${o.deliveryStatus}`
  })
  // second outward: returned undelivered; the copy is attached after dispatch
  const OUT2 = demo('Legal notice for unpaid site rent — DXUP70035 landlord')
  let out2: any
  await step('outward legal notice by Speed Post (crm)', async () => {
    out2 = await findOne('ops', '/courier/outward', (d) => d.document?.name === OUT2)
    if (out2) throw new Already(`${out2.dakId} ${out2.deliveryStatus}`)
    out2 = await post('crm', '/courier/outward', {
      dispatchDate: new Date(Date.now() + 330 * 60_000 - 5 * 86_400_000).toISOString().slice(0, 10), recipientName: 'Legal Head', addressId: 'ADR-003',
      document: { name: OUT2, type: 'Legal notice', reference: 'LN/2026/11/017' }, courierCompany: 'India Post', awb: 'EU482913775IN', chargesPaise: 4_100,
      paidBy: { kind: 'Department', name: 'Legal' }, department: 'Legal', mapping: { atmId: ATM },
    })
    return `${out2.dakId} ${out2.deliveryStatus}`
  })
  await step('attach document copy after dispatch (crm)', async () => {
    if (out2.copy) throw new Already(`copy ${out2.copy.name}`)
    const copy = await upload('crm', 'legal notice LN-2026-11-017 office copy.pdf', { purpose: 'dak-copy' })
    out2 = await post('crm', `/courier/outward/${out2.dakId}/attachments`, { copyFileId: copy, note: demo('Office copy of the notice scanned after dispatch') })
    return `copy ${out2.copy?.name}`
  })
  await step('returned undelivered (crm)', async () => {
    if (out2.deliveryStatus === 'Returned') throw new Already(`returned: ${out2.returnReason}`)
    const o = await post('crm', `/courier/outward/${out2.dakId}/delivery`, { status: 'Returned', reason: demo('Addressee left — premises locked, returned to sender by India Post (RTS)') })
    return `${o.dakId} ${o.deliveryStatus}`
  })
}

/* ─────────────────────────── failed-transaction dispute (FTD) ─────────────────────────── */
const FTD_RRN = '632611220417'
async function ftdFlow() {
  const step = flowRunner('ops2.ftd')
  let d: any
  const reload = async () => (d = d ? await get('crm', `/disputes/failed-txns/${d.disputeId}`) : undefined)
  await step('franchise raises a UPI cash-withdrawal dispute with slip (fr)', async () => {
    const hit = (await allPages('crm', `/disputes/failed-txns?atmId=${ATM}`)).find((x) => x.rrn === FTD_RRN)
    if (hit) {
      d = await get('crm', `/disputes/failed-txns/${hit.disputeId}`)
      throw new Already(`${d.disputeId} ${d.status}`)
    }
    const slip = await upload('fr', `txn slip RRN ${FTD_RRN}.jpg`, { purpose: 'ftd-slip' })
    d = await post('fr', '/disputes/failed-txns', {
      atmId: ATM, txnType: 'Withdrawal - UPI', txnId: 'UPICW2611220417', utr: '432611987712', txnDate: '2026-11-22', txnTime: '18:42', customerName: 'Sanjay Kushwaha', customerMobile: '9415023318',
      accountNo: '50100293817741', bankName: 'HDFC Bank', ifscCode: 'HDFC0001234', branch: 'Civil Lines, Prayagraj', rrn: FTD_RRN, amountPaise: 500_000, slipFileId: slip,
      remarks: demo('UPI cash withdrawal ₹5,000 — account debited, cash not dispensed (dispenser timeout)'), recipient: { name: 'HDFC Bank ATM Disputes Cell', email: 'atm.disputes@hdfcbank.example.com' },
    })
    return `${d.disputeId} ${d.status} (cashSource ${d.cashSource?.refId ?? '—'})`
  })
  const at = (...s: string[]) => s.includes(d.status)
  await step('franchise corrects branch + txn time before verification (fr)', async () => {
    if (!at('Pending Verification') || d.history?.some((h: any) => /^Edited/.test(h.text))) throw new Already(`status ${d.status}`)
    d = await patch('fr', `/disputes/failed-txns/${d.disputeId}`, { branch: 'Civil Lines branch, Prayagraj (0412)', txnTime: '18:44', reason: demo('Branch code and time corrected from the customer passbook') })
    return 'edited'
  })
  await step('CRM verifies (crm)', async () => {
    if (!at('Pending Verification')) throw new Already(`status ${d.status}`)
    d = await post('crm', `/disputes/failed-txns/${d.disputeId}/verify`, { note: demo('RRN and UTR match the NPCI switch log') })
    return `${d.status} (cashSource ${d.cashSource?.kind} ${d.cashSource?.refId})`
  })
  await step('Operations processes (ops)', async () => {
    if (!at('Verified')) throw new Already(`status ${d.status}`)
    d = await post('ops', `/disputes/failed-txns/${d.disputeId}/process`, { note: demo(`EJ shows dispense timeout, cassette count matches ${d.cashSource?.refId ?? 'the cash-loading record'} — ₹5,000 excess in physical cash`) })
    return d.status
  })
  await step('Admin approves (admin)', async () => {
    if (!at('Processed')) throw new Already(`status ${d.status}`)
    d = await post('admin', `/disputes/failed-txns/${d.disputeId}/approve`)
    return d.status
  })
  await step('CRM sends it to the bank (email)', async () => {
    if (!at('Approved')) throw new Already(`status ${d.status}`)
    d = await post('crm', `/disputes/failed-txns/${d.disputeId}/send-to-bank`, {})
    return d.status
  })
  await step('emails log filled (after commit)', async () => {
    for (let i = 0; i < 5; i++) {
      await reload()
      if (d.emails?.length) return `${d.emails.length} email(s), ok=${d.emails[0].ok}`
      await new Promise((r) => setTimeout(r, 1000))
    }
    throw new Skip('email log not written yet (afterCommit)')
  }, { soft: true })
  await step('Admin correction after lock → version (admin)', async () => {
    if ((d.versions ?? []).length) throw new Already(`v${d.version}`)
    if (!at('Sent to Bank', 'Resolved', 'Closed', 'Approved')) throw new Skip(`status ${d.status}`)
    d = await post('admin', `/disputes/failed-txns/${d.disputeId}/correction`, { reason: demo('Bank asked for the IFSC of the home branch, not the ATM branch'), patch: { ifscCode: 'HDFC0000412', customerMobile: '9415023381' } })
    return `v${d.version}`
  })
  await step('bank + NPCI responses recorded (crm)', async () => {
    if (!at('Sent to Bank') || (d.responses ?? []).length >= 2) throw new Already(`${(d.responses ?? []).length} responses, status ${d.status}`)
    const file = await upload('crm', `HDFC response ${FTD_RRN}.pdf`, { purpose: 'ftd-response' })
    await post('crm', `/disputes/failed-txns/${d.disputeId}/responses`, { from: 'Bank', text: demo('HDFC: complaint registered under ref HDFC/ATM/26/88412, TAT 5 working days'), fileId: file })
    d = await post('crm', `/disputes/failed-txns/${d.disputeId}/responses`, { from: 'NPCI', text: demo('NPCI DMS: adjustment raised, credit adjustment approved T+3') })
    return `${d.responses.length} responses`
  })
  await step('resolve (crm)', async () => {
    if (!at('Sent to Bank')) throw new Already(`status ${d.status}`)
    d = await post('crm', `/disputes/failed-txns/${d.disputeId}/resolve`, { outcome: 'Amount reversed to customer', note: demo('₹5,000 reversed to the customer on 26-Nov via NPCI credit adjustment') })
    return d.status
  })
  await step('close (crm)', async () => {
    if (!at('Resolved')) throw new Already(`status ${d.status}`)
    d = await post('crm', `/disputes/failed-txns/${d.disputeId}/close`)
    return `${d.disputeId} ${d.status}`
  })
}

/* ─────────────────────────── chargeback ─────────────────────────── */
const CB_RRN = '633211230418'
async function chargebackFlow() {
  const step = flowRunner('ops2.chargeback')
  let c: any
  const at = (...s: string[]) => s.includes(c.status)
  await step('NPCI chargeback email intake, received 20 h ago (crm)', async () => {
    const hit = (await allPages('crm', `/disputes/chargebacks?atmId=${ATM}`)).find((x) => x.rrn === CB_RRN)
    if (hit) {
      c = await get('crm', `/disputes/chargebacks/${hit.cbId}`)
      throw new Already(`${c.cbId} ${c.status}`)
    }
    const text = [
      'ATM ID: DXUP70035',
      `RRN: ${CB_RRN}`,
      'Dispute Amount: Rs 4,500.00',
      'Txn Date: 2026-11-23',
      'Txn Time: 21:07:33',
      'Card No: 6521 XXXX XXXX 4417',
      'Case No: NPCI-CB-2611-4471',
      'Reason: DEMO: Customer claims cash not dispensed (RuPay card, NFS)',
      '',
      'Please submit the EJ and cash reconciliation within the NFS TAT. — NPCI Disputes Cell',
    ].join('\n')
    const out = await post('crm', '/disputes/chargebacks/intake', { text, kind: 'NPCI', source: 'NPCI', receivedAt: hoursAgoIso(20) })
    c = await get('crm', `/disputes/chargebacks/${out.created[0]}`)
    return `${c.cbId} ${c.status} (cashSource ${c.cashSource?.refId ?? '—'})`
  })
  await step('CRM verifies the extracted data (crm)', async () => {
    if (c.dataVerified) throw new Already(`verified by ${c.dataVerified.byName}`)
    c = await post('crm', `/disputes/chargebacks/${c.cbId}/verify-data`, { patch: { txnType: 'Withdrawal - Card' }, reason: '' })
    return 'data verified'
  })
  await step('response-window reminders sent by the 10-min job', async () => {
    if ((c.reminders ?? []).length) return `${c.reminders.length} reminder(s)`
    if (!at('Awaiting Franchise Response')) throw new Skip(`status ${c.status} — reminders only while awaiting the franchise`)
    for (let i = 0; i < 66; i++) {
      // the job runs every 10 minutes (*/10) — wait up to ~11 min
      await new Promise((r) => setTimeout(r, 10_000))
      c = await get('crm', `/disputes/chargebacks/${c.cbId}`)
      if ((c.reminders ?? []).length) return `${c.reminders.length} reminder(s)`
    }
    throw new Skip('no reminder yet — job did not run within 11 min')
  }, { soft: true })
  const evidence = async (label: string, confirmation: string, eod: string) => {
    const f1 = await upload('fr', `EJ extract ${CB_RRN} ${label}.pdf`, { purpose: 'chargeback-evidence' })
    const f2 = await upload('fr', `CCTV still ${CB_RRN} ${label}.jpg`, { purpose: 'chargeback-evidence' })
    return post('fr', `/disputes/chargebacks/${c.cbId}/evidence`, { txnConfirmation: confirmation, eodDetails: eod, remarks: demo(`Evidence (${label}) from the franchise`), files: [{ fileId: f1, kind: 'Transaction confirmation' }, { fileId: f2, kind: 'Video evidence' }] })
  }
  await step('franchise submits first evidence (fr)', async () => {
    if ((c.priorEvidence ?? []).length || !at('Awaiting Franchise Response', 'Escalated')) throw new Already(`status ${c.status}, ${(c.priorEvidence ?? []).length} prior evidence`)
    c = await evidence('first', 'Not sure — see EOD', demo('EOD 23-Nov: cassette 2 short count not yet reconciled'))
    return c.status
  })
  await step('CRM returns evidence — EJ page for the wrong time (crm)', async () => {
    if ((c.priorEvidence ?? []).length) throw new Already(`${c.priorEvidence.length} prior evidence`)
    c = await post('crm', `/disputes/chargebacks/${c.cbId}/evidence-return`, { reason: demo(`EJ extract covers 20:00–20:59 only; need the 21:07 transaction block and the ${c.cashSource?.refId ?? 'cash-loading'} cash count`) })
    return `${c.status}, priorEvidence ${c.priorEvidence.length}`
  })
  await step('franchise re-submits evidence (fr)', async () => {
    if (!at('Awaiting Franchise Response', 'Escalated')) throw new Already(`status ${c.status}`)
    c = await evidence('second', 'Successful — cash dispensed', demo(`EJ 21:07:33 shows NOTES PRESENTED + NOTES TAKEN, ₹4,500 (9×500); ${c.cashSource?.refId ?? 'cash-loading record'} cash balanced`))
    return c.status
  })
  await step('CRM evidence check against the cash-loading record (crm)', async () => {
    if (!at('Evidence Submitted')) throw new Already(`status ${c.status}`)
    c = await post('crm', `/disputes/chargebacks/${c.cbId}/evidence-check`, { result: 'Matched', note: demo(`EJ dispense + ${c.cashSource?.refId ?? 'cash-loading'} closing balance agree; no overage`) })
    return `${c.evidenceCheck.result} vs ${c.evidenceCheck.against}`
  })
  await step('Finance review (finance)', async () => {
    if (!at('Evidence Verified')) throw new Already(`status ${c.status}`)
    c = await post('finance', `/disputes/chargebacks/${c.cbId}/review`, { decision: 'Representment — transaction successful', summary: demo('Successful dispense proven by EJ and CCTV; represent in full'), recoveryPaise: 0 })
    return c.status
  })
  await step('Admin approval (admin)', async () => {
    if (!at('Pending Approval')) throw new Already(`status ${c.status}`)
    c = await post('admin', `/disputes/chargebacks/${c.cbId}/approve`, { note: demo('Approved for representment') })
    return c.status
  })
  await step('submit representment to NPCI DMS (crm)', async () => {
    if (!at('Approved')) throw new Already(`status ${c.status}`)
    c = await post('crm', `/disputes/chargebacks/${c.cbId}/submit-to-bank`, { channel: 'NPCI DMS portal', reference: 'DMS-REP-26112704471' })
    return `${c.status} (within SLA ${c.submission.withinSla})`
  })
  await step('Admin correction of the locked record → version (admin)', async () => {
    if ((c.versions ?? []).length) throw new Already(`v${c.version}`)
    if (!at('Submitted to Bank')) throw new Skip(`status ${c.status}`)
    c = await post('admin', `/disputes/chargebacks/${c.cbId}/correction`, { reason: demo('NPCI case reference corrected as per DMS acknowledgement'), patch: { caseRef: 'NPCI-CB-2611-04471' } })
    return `v${c.version}`
  })
  await step('follow-ups with NPCI (crm)', async () => {
    if ((c.followUps ?? []).length >= 2 || !at('Submitted to Bank')) throw new Already(`${(c.followUps ?? []).length} follow-ups, status ${c.status}`)
    await post('crm', `/disputes/chargebacks/${c.cbId}/follow-ups`, { note: demo('Called NPCI disputes desk — representment under issuer review'), bankStatus: 'Under issuer review' })
    c = await post('crm', `/disputes/chargebacks/${c.cbId}/follow-ups`, { note: demo('DMS shows representment accepted by issuer'), bankStatus: 'Representment accepted' })
    return `${c.followUps.length} follow-ups`
  })
  await step('close — won (crm)', async () => {
    if (!at('Submitted to Bank')) throw new Already(`status ${c.status}`)
    c = await post('crm', `/disputes/chargebacks/${c.cbId}/close`, { outcome: 'Won — representment accepted', note: demo('No debit to franchise') })
    return `${c.cbId} ${c.status}`
  })
}

/* ─────────────────────────── complaints ─────────────────────────── */
const CMP_REOPEN = demo('Cash dispenser jam — repeat note rejects after cassette swap')
const CMP_ESC = demo('Network offline since morning — router not reachable')
async function complaintsFlow() {
  const step = flowRunner('ops2.complaints')
  const byTitle = async (t: string) => {
    const hit = await findOne('ops', `/complaints?atmId=${ATM}`, (x) => x.title === t)
    return hit ? get('ops', `/complaints/${hit.complaintId}`) : undefined
  }
  let c: any
  await step('franchise raises dispenser complaint with photo + video evidence (fr)', async () => {
    c = await byTitle(CMP_REOPEN)
    if (c) throw new Already(`${c.complaintId} ${c.status}`)
    const photo = await upload('fr', 'dispenser jam photo.jpg', { purpose: 'complaint-evidence' })
    const pdf = await upload('fr', 'note reject counter printout.pdf', { purpose: 'complaint-evidence' })
    c = await post('fr', '/complaints', { atmOrSite: ATM, category: 'ATM', subcategory: 'ATM Dispenser Issue', priority: 'High', title: CMP_REOPEN, details: demo('Machine stops dispensing after 3–4 txns; reject bin filling fast. Photo + counter printout attached.'), impact: 'Degraded', attachments: [photo, pdf] })
    return `${c.complaintId} (${c.attachments.length} attachments)`
  })
  const at = (...s: string[]) => s.includes(c.status)
  await step('assign to engineer Ajay Chauhan (ops)', async () => {
    if (c.owner) throw new Already(`owner ${c.ownerName}`)
    c = await post('admin', `/complaints/${c.complaintId}/assign`, { employeeId: 'EMP-014', note: demo('Nearest engineer, Prayagraj cluster') })
    return c.ownerName
  })
  await step('engineer visit update with proposed fix + photo (eng)', async () => {
    if (c.proposedFix) throw new Already('proposedFix set')
    if (!at('Open')) throw new Skip(`status ${c.status}`)
    const f = await upload('eng', 'pick module worn rollers.jpg', { purpose: 'complaint-evidence' })
    c = await post('eng', `/complaints/${c.complaintId}/updates`, { kind: 'Visit', text: demo('Site visited — pick module rollers worn, note thickness sensor drifting'), subStatus: 'Awaiting spare', proposedFix: demo('Replace pick-module rollers and recalibrate the note thickness sensor (NCR S2)'), impact: 'Degraded', fileIds: [f] })
    return 'proposedFix recorded'
  })
  await step('engineer resolves, ops closes (first closure)', async () => {
    if ((c.reopens ?? []).length || !at('Open')) throw new Already(`status ${c.status}, reopens ${(c.reopens ?? []).length}`)
    await post('eng', `/complaints/${c.complaintId}/resolve`, { outcome: 'Resolved', note: demo('Rollers cleaned, sensor recalibrated; 20 test dispenses OK'), downtimeH: 6 })
    c = await post('admin', `/complaints/${c.complaintId}/close`, { hdValidation: true, frSignOff: true, note: demo('HD validated with 5 live txns') })
    return c.status
  })
  await step('franchise reopens — jam recurred (fr)', async () => {
    if ((c.reopens ?? []).length) throw new Already(`${c.reopens.length} reopen(s)`)
    c = await post('fr', `/complaints/${c.complaintId}/reopen`, { reason: demo('Jam recurred next morning after cassette replenishment — 2 customers affected') })
    return `${c.status}, reopens ${c.reopens.length}`
  })
  await step('engineer replaces rollers, resolves; ops closes again', async () => {
    if (!at('Open') && !at('Resolved')) throw new Already(`status ${c.status}`)
    if (at('Open')) {
      await post('eng', `/complaints/${c.complaintId}/updates`, { kind: 'Spare', text: demo('Pick-module roller kit received from vendor and fitted'), subStatus: 'In progress' })
      await post('eng', `/complaints/${c.complaintId}/resolve`, { outcome: 'Resolved', note: demo('Roller kit replaced; 50 test notes without reject'), replacement: 'Pick-module roller kit · NCR S2', downtimeH: 4 })
    }
    c = await post('admin', `/complaints/${c.complaintId}/close`, { hdValidation: true, frSignOff: true, note: demo('Closed after replacement; monitoring for a week') })
    return c.status
  })
  await step('preventive maintenance task created + marked done (ops)', async () => {
    const MNT = demo('Quarterly pick-module service after repeat dispenser jams')
    let m = await findOne('ops', `/complaints/maintenance?atmId=${ATM}`, (x) => x.title === MNT)
    if (m?.status === 'Done') throw new Already(`${m.maintenanceId} done`)
    m ??= await post('ops', '/complaints/maintenance', { atmOrSite: ATM, title: MNT, ownerId: 'EMP-014', due: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10), source: 'Complaint intelligence', complaintId: c.complaintId })
    const done = await post('ops', `/complaints/maintenance/${m.maintenanceId}/done`, { note: demo('Service done along with roller replacement') })
    return `${done.maintenanceId} done at ${done.doneAt}`
  })
  // escalated: logged by NOC 30 h ago with a 24 h SLA → the SLA job escalates it (L2)
  let e: any
  await step('NOC logs a critical network complaint received 30 h ago (ops)', async () => {
    e = await byTitle(CMP_ESC)
    if (e) throw new Already(`${e.complaintId} L${e.escalationLevel}`)
    e = await post('ops', '/complaints', { atmOrSite: ATM, category: 'Network', subcategory: 'Network Issue', priority: 'Critical', title: CMP_ESC, details: demo('Airtel 4G router not reachable from NOC; ATM out of service'), reportingAuthority: 'Internal monitoring (NOC)', impact: 'Down', receivedAt: hoursAgoIso(30) })
    await post('admin', `/complaints/${e.complaintId}/assign`, { employeeId: 'EMP-014', note: demo('Router swap needed') })
    e = await get('ops', `/complaints/${e.complaintId}`)
    return e.complaintId
  })
  await step('SLA job escalates it (every 10 min)', async () => {
    if (!e) throw new Skip('no complaint')
    if (e.escalationLevel > 1) return `L${e.escalationLevel}: ${e.escalations?.at(-1)?.to}`
    for (let i = 0; i < 66; i++) {
      await new Promise((r) => setTimeout(r, 10_000))
      e = await get('ops', `/complaints/${e.complaintId}`)
      if (e.escalationLevel > 1) return `L${e.escalationLevel}: ${e.escalations?.at(-1)?.to}`
    }
    throw new Skip('not escalated yet — SLA job did not run within 11 min')
  }, { soft: true })
}

export const flows: Flows = {
  'ops2.txn': txnFlow,
  'ops2.wla': wlaFlow,
  'ops2.tds': tdsFlow,
  'ops2.courier': courierFlow,
  'ops2.ftd': ftdFlow,
  'ops2.chargeback': chargebackFlow,
  'ops2.complaints': complaintsFlow,
}
void mentions
