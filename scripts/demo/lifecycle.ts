// New-site lifecycle demo data (08/09.12.2026 flow): one franchise application per client test case, walked through the
// REAL API and left parked at that case — registration → admin approval → KYC → site + LOI gate → Legal documents →
// WLA / payout accounts → SD / CLF → TIS / engineer → installation stages → ATM ID + Tech / Cash Live → admin approval →
// first transaction → Apna App → handover to Operations. Test-case ids follow docs/client-test (Dexter_v2_Client_Test_Script).
//
//   npm run seed:demo -- --only life            (all lifecycle sites)
//
// Idempotent: a scenario whose application (by email) already exists is reported DONE and left alone.
import { ACK, Already, as, check, demo, expectStatus, flowRunner, upload, type Flows } from './lib.js'

void ACK
type Ctx = { i: number; appId?: string; caseId?: string; frId?: string; siteId: string; installId?: string; atmId: string; name: string; email: string; mobile: string }

/** How far a scenario goes (each level includes everything before it). */
const LEVELS = [
  'A1 submitted', 'A3 returned', 'A2 KYC pending', 'A2b KYC resubmission', 'A4 site created · LOI pending', 'B3 LOI under review',
  'B4 installation opened', 'C legal in progress', 'D3 legal cleared · WLA waiting approval', 'D8 accounts mapped · SD waiting verification',
  'E3 SD + CLF approved · TIS + engineer · install correction', 'F5 ATM ID + Tech / Cash Live', 'F6 submitted to Admin',
  'G1 installation approved · Apna App pending', 'G3 Apna registered · handover pending', 'G4 handed over to Operations',
] as const
type Level = (typeof LEVELS)[number]
const at = (l: Level) => LEVELS.indexOf(l)

const CITIES = [
  ['Jaipur', 'Jaipur', 'Rajasthan', 'JAI', 'RJ West', '302017', '26.8530', '75.8150'],
  ['Kota', 'Kota', 'Rajasthan', 'KOT', 'RJ East', '324005', '25.1800', '75.8300'],
  ['Ajmer', 'Ajmer', 'Rajasthan', 'AJM', 'RJ Central', '305001', '26.4499', '74.6399'],
  ['Udaipur', 'Udaipur', 'Rajasthan', 'UDR', 'RJ South', '313001', '24.5854', '73.7125'],
  ['Agra', 'Agra', 'Uttar Pradesh', 'AGR', 'UP West', '282001', '27.1767', '78.0081'],
  ['Bareilly', 'Bareilly', 'Uttar Pradesh', 'BRY', 'UP West', '243001', '28.3670', '79.4304'],
  ['Lucknow', 'Lucknow', 'Uttar Pradesh', 'LKO', 'UP Central', '226010', '26.8467', '80.9462'],
  ['Indore', 'Indore', 'Madhya Pradesh', 'IDR', 'MP West', '452001', '22.7196', '75.8577'],
  ['Bhopal', 'Bhopal', 'Madhya Pradesh', 'BPL', 'MP Central', '462001', '23.2599', '77.4126'],
  ['Nagpur', 'Nagpur', 'Maharashtra', 'NGP', 'MH Vidarbha', '440001', '21.1458', '79.0882'],
  ['Surat', 'Surat', 'Gujarat', 'SUR', 'GJ South', '395003', '21.1702', '72.8311'],
  ['Rajkot', 'Rajkot', 'Gujarat', 'RJT', 'GJ Saurashtra', '360001', '22.3039', '70.8022'],
  ['Patna', 'Patna', 'Bihar', 'PAT', 'BR Central', '800001', '25.5941', '85.1376'],
  ['Ranchi', 'Ranchi', 'Jharkhand', 'RAN', 'JH Central', '834001', '23.3441', '85.3096'],
  ['Dehradun', 'Dehradun', 'Uttarakhand', 'DDN', 'UK Garhwal', '248001', '30.3165', '78.0322'],
  ['Hisar', 'Hisar', 'Haryana', 'HSR', 'HR West', '125001', '29.1492', '75.7217'],
  ['Ludhiana', 'Ludhiana', 'Punjab', 'LDH', 'PB Central', '141001', '30.9010', '75.8573'],
  ['Gwalior', 'Gwalior', 'Madhya Pradesh', 'GWL', 'MP North', '474001', '26.2183', '78.1828'],
] as const
const PEOPLE = [
  ['Mohan Lal Saini', 'Saini Cash Point'], ['Rekha Sharma', 'Sharma ATM Services'], ['Imtiyaz Qureshi', 'Qureshi Money Point'], ['Bhavna Joshi', 'Joshi Enterprises'],
  ['Satish Yadav', 'Yadav Cash Centre'], ['Anil Gangwar', 'Gangwar Traders'], ['Neelam Srivastava', 'Srivastava Cash Hub'], ['Pradeep Malviya', 'Malviya ATM Point'],
  ['Farah Khan', 'Khan Financial Services'], ['Vinod Deshmukh', 'Deshmukh Money Mart'], ['Kalpesh Patel', 'Patel Cash Corner'], ['Jignesh Rathod', 'Rathod Enterprises'],
  ['Ravi Ranjan', 'Ranjan Cash Point'], ['Sunil Oraon', 'Oraon ATM Services'], ['Deepa Negi', 'Negi Cash Centre'], ['Rajbir Godara', 'Godara Traders'],
  ['Harpreet Gill', 'Gill Money Point'], ['Ashok Tomar', 'Tomar Cash Hub'],
] as const
const PLANS = ['Topaz', 'Gold', 'Platinum', 'Silver'] as const
const SITE_TYPES = ['Full Shop', 'Shop in Shop', 'Full Shop', 'Kiosk'] as const

/** Scenario list: [test case parked at, level]. Later levels get two or three sites so lists have volume. */
const SCENARIOS: Level[] = [
  'A1 submitted', 'A3 returned', 'A2 KYC pending', 'A2b KYC resubmission', 'A4 site created · LOI pending', 'B3 LOI under review',
  'B4 installation opened', 'C legal in progress', 'D3 legal cleared · WLA waiting approval', 'D8 accounts mapped · SD waiting verification',
  'E3 SD + CLF approved · TIS + engineer · install correction', 'F5 ATM ID + Tech / Cash Live', 'F6 submitted to Admin',
  'G1 installation approved · Apna App pending', 'G3 Apna registered · handover pending', 'G4 handed over to Operations', 'G4 handed over to Operations', 'G4 handed over to Operations',
]

/** dev only: LIFE_OFFSET shifts ids / emails (trial runs), LIFE_ONLY=3,17 limits the scenarios */
const OFF = Number(process.env.LIFE_OFFSET ?? 0)
const ONLY = process.env.LIFE_ONLY?.split(',').map(Number)
const pad = (n: number, w = 2) => String(n).padStart(w, '0')
const pan = (i: number) => `${'BCDFGHJKLMNPQRSTVWXYZ'[(i + OFF) % 21]}${'QRSTVWXZ'[i % 8]}KP${'ABCDEFGHJKLMNPRSTU'[i]}${4100 + i * 37}${'ABCDEFGHJK'[i % 10]}`
const iso = (d: Date) => d.toISOString().slice(0, 10)
const day = (offset: number) => iso(new Date(Date.now() + offset * 86_400_000))

async function lifecycleSite(i: number, target: Level) {
  const [city, district, state, code, circle, pin, lat, lng] = CITIES[i]!
  const [person, firm] = PEOPLE[i]!
  const ctx: Ctx = {
    i, siteId: `SIT-${code}-${pad(3000 + OFF + i, 4)}`, atmId: `DX${code.slice(0, 2)}${pad(81000 + OFF + i, 5)}`, name: firm,
    email: `${firm.toLowerCase().replace(/[^a-z]+/g, '.')}${OFF ? `.t${OFF}` : ''}.demo@example.com`, mobile: `98${pad(29100000 + (OFF + i) * 731, 8)}`,
  }
  const step = flowRunner(`life.${pad(i + 1)} ${target.split(' ')[0]}`)
  const lvl = at(target)
  const reach = (l: Level) => lvl >= at(l)

  // ── A1 registration ──
  const created = await step(`A1 ${person} registers "${firm}" (${city})`, async () => {
    const ex = expectStatus(await as('crm', 'GET', `/onboarding/applications?q=${encodeURIComponent(ctx.email)}&limit=5`), 200)
    const found = ex.items?.find((a: any) => a.applicantEmail === ctx.email || a.form?.email === ctx.email)
    if (found) throw new Already(`${found.appId} ${found.status} (existing)`)
    const form = {
      circle, district, pinCode: pin, landmark: `Near ${city} Clock Tower`, rbiCategory: i % 3 === 0 ? 'Tier 2' : 'Tier 3', siteAddress: `Shop ${4 + i}, Main Market Road, ${city}`,
      latitude: lat, longitude: lng, siteType: SITE_TYPES[i % 4], tisType: i % 2 ? 'Full TIS' : 'Partial TIS', projectType: 'WLA Franchise Model', businessType: i % 4 === 3 ? 'Partnership' : 'Proprietorship',
      plan: PLANS[i % 4], applicantPhoto: { name: `${person.split(' ')[0]}_photo.jpg`, size: 120_000 + i * 900 }, nearbyAtmAvailable: i % 2 ? 'Yes' : 'No', noNearbyAtmConfirmed: !(i % 2),
      ...(i % 2 ? { nearestAtms: [{ atmId: `S1BW00${4400 + i}`, bank: 'State Bank of India', distance: `${(1.2 + i / 10).toFixed(1)}` }, { atmId: '', bank: 'Punjab National Bank', distance: `${(2.4 + i / 10).toFixed(1)}` }] } : {}),
      shopOwnerName: person, shopOwnerNumber: `94${pad(14000000 + i * 389, 8)}`, totalArea: `${180 + i * 5}`, offeredArea: `${60 + i * 2}`, carpetArea: `${55 + i * 2}`, powerHours: `${20 + (i % 5)}`,
      branchManagerNumber: `97${pad(22000000 + i * 211, 8)}`, branchDistance: `${(0.8 + i / 5).toFixed(1)}`, corrAddress: `House ${12 + i}, Civil Lines, ${city} ${pin}`, source: ['Walk-in', 'Website', 'Referral'][i % 3],
      siteName: `${firm} – ${city}`, state, city, franchiseName: firm, contactNumber: ctx.mobile, email: ctx.email, panNumber: pan(i), dob: `19${70 + (i % 20)}-0${1 + (i % 9)}-1${i % 9}`,
      aadhaar: `${4000 + i}${pad(77000000 + i * 913, 8)}`, applicantName: person, remarks: demo(`Walk-in lead from ${city}; shop on the main road with 24×7 footfall`),
      documents: [{ file: { name: 'Passport_photo.pdf', size: 90_000 } }, { file: { name: 'PAN.pdf', size: 110_000 } }],
    }
    const c = expectStatus(await as('crm', 'POST', '/onboarding/applications', { form, submit: true }), 201)
    ctx.appId = c.appId
    return `${c.appId} ${c.status}`
  })
  if (created === undefined) return step.stop('scenario already seeded')
  if (!reach('A3 returned')) return

  // ── A3 return for correction (the second scenario stays Draft) ──
  if (target === 'A3 returned') {
    await step('A3 Admin returns it for correction (note required)', async () => {
      const r = await as('admin', 'POST', `/onboarding/applications/${ctx.appId}/status`, { status: 'Draft' })
      check(r.status >= 400, `return without a note was accepted (${r.status})`)
      const b = expectStatus(await as('admin', 'POST', `/onboarding/applications/${ctx.appId}/status`, { status: 'Draft', note: demo('Shop photo is blurred and the landmark is missing — re-upload and fill the landmark') }), 200)
      return `${ctx.appId} → ${b.status} (no-note attempt refused)`
    })
    return
  }

  // ── A2 admin verify & approve → KYC pending ──
  await step('A2 Admin verifies & approves → KYC pending', async () => {
    const b = expectStatus(await as('admin', 'POST', `/onboarding/applications/${ctx.appId}/status`, { status: 'KYC pending', note: demo('Application complete; site survey photos fine') }), 200)
    ctx.caseId = b.kycCaseId
    return `${ctx.appId} ${b.status} · KYC ${b.kycCaseId}`
  })
  const docs = ['PAN Card', 'Aadhaar', 'Rent Agreement', 'EB Bill'] as const
  await step('KYC documents uploaded', async () => {
    const list = target === 'A2 KYC pending' ? docs.slice(0, 2) : docs
    for (const type of list) {
      const f = await upload('crm', `${type.replace(/ /g, '_')}_${person.split(' ')[0]}.pdf`, { purpose: 'kyc', entity: 'KycCase', ref: ctx.caseId })
      expectStatus(await as('crm', 'POST', `/onboarding/kyc/${ctx.caseId}/documents`, { type, fileId: f, name: `${type}.pdf` }), 200)
    }
    return list.join(', ')
  })
  if (target === 'A2 KYC pending') return
  await step('KYC: PAN check + document review', async () => {
    const v = expectStatus(await as('legal', 'POST', `/onboarding/kyc/${ctx.caseId}/verify`), 200)
    for (const type of docs) expectStatus(await as('legal', 'POST', `/onboarding/kyc/${ctx.caseId}/document-review`, { type, status: 'Verified' }), 200)
    return `PAN ${v.api?.panStatus ?? '—'}`
  })
  if (target === 'A2b KYC resubmission') {
    await step('KYC: resubmission requested (rent agreement expired)', async () => {
      const k = expectStatus(await as('admin', 'POST', `/onboarding/kyc/${ctx.caseId}/decision`, { approve: false, reason: demo('Rent agreement expired in Oct 2026 — upload the renewed agreement') }), 200)
      return `${ctx.caseId} ${k.status}`
    })
    return
  }
  await step('A4 KYC approved → franchise created', async () => {
    const k = expectStatus(await as('admin', 'POST', `/onboarding/kyc/${ctx.caseId}/decision`, { approve: true, reason: demo('PAN, Aadhaar, rent agreement and EB bill verified') }), 200)
    ctx.frId = k.franchiseId
    check(ctx.frId, 'no franchise id after KYC approval')
    return `${ctx.caseId} Approved → ${ctx.frId}`
  })
  await step(`A5 / B1 site ${ctx.siteId} created; installation locked until the LOI is verified`, async () => {
    const execs = ['EMP-010', i % 2 ? 'EMP-009' : 'EMP-005'] // Arjun = Project Executive; CRM Executive Kiran / Rohit
    const b = expectStatus(await as('admin', 'POST', `/onboarding/applications/${ctx.appId}/start-installation`, { siteId: ctx.siteId, executive: execs[0], crmExecutive: execs[1], targetDate: day(30 + i * 3) }), 200)
    const direct = await as('admin', 'POST', '/installations', { site: ctx.siteId, executive: execs[0], crmExecutive: execs[1], targetDate: day(40) })
    check(direct.status === 409, `direct start was not refused (${direct.status})`)
    return `${b.network?.siteIds?.join(', ') || ctx.siteId} · direct start refused (${direct.body?.error?.code})`
  })
  await step('B2 project fields saved (Project ID, type, plan)', async () => {
    expectStatus(await as('ph', 'PATCH', `/projects/${ctx.siteId}`, { loiNumber: `LOI-${ctx.siteId}`, siteCategory: (['Urban', 'Semi-Urban', 'Rural', 'Metro'] as const)[i % 4], startDate: day(-20), targetDate: day(30 + i * 3) }), 200)
    return 'LOI no., category, start / target dates'
  }, { soft: true })
  if (!reach('B3 LOI under review')) return

  // ── Legal ──
  const legalUp = async (kind: string, label: string) => {
    const f = await upload('legal', `${label}_${ctx.siteId}.pdf`, { purpose: 'legal', entity: 'Site', ref: ctx.siteId })
    return expectStatus(await as('legal', 'POST', '/legal/docs/upload', { siteId: ctx.siteId, kind, fileId: f, fileName: `${label}_${ctx.siteId}.pdf`, fileSizeKb: 160 + i, remarks: demo(`${label} signed copy`), ...(kind === 'AGR' ? { linkStatus: 'Linked' } : {}) }), 201)
  }
  const review = async (docId: string, decision: 'Approved' | 'Rejected', reason?: string) => expectStatus(await as('admin', 'POST', `/legal/docs/${docId}/review`, { decision, ...(reason ? { reason } : {}) }), 200)
  const loi = await step('B3 Legal uploads the signed LOI', async () => (await legalUp('LOI', 'LOI')).docId as string)
  if (target === 'B3 LOI under review') return
  await step('B3 second Legal user approves the LOI → installation opens by itself', async () => {
    await review(loi!, 'Approved')
    const l = expectStatus(await as('admin', 'GET', `/installations?q=${ctx.siteId}`), 200)
    ctx.installId = l.items?.[0]?.installId
    check(ctx.installId, 'installation did not open')
    return `${ctx.installId} opened`
  })
  if (target === 'B4 installation opened') return

  if (target === 'C legal in progress') {
    await step('C1–C5 PVC + Agreement approved, Affidavit rejected (reason), KYC under review', async () => {
      const pvc = await legalUp('PVC', 'PVC')
      await review(pvc.docId, 'Approved')
      const agr = await legalUp('AGR', 'Agreement')
      await review(agr.docId, 'Approved')
      const aff = await legalUp('AFF', 'Affidavit')
      await review(aff.docId, 'Rejected', demo('Notary stamp missing on page 2 — get it notarised again'))
      await legalUp('KYC', 'KYC')
      return 'PVC ✓ · Agreement ✓ · Affidavit rejected · KYC under review'
    })
    return
  }
  await step('C legal: PVC, Affidavit (rejected → re-uploaded), Agreement, KYC approved — 5 of 5', async () => {
    for (const [kind, label] of [['PVC', 'PVC'], ['AFF', 'Affidavit'], ['AGR', 'Agreement'], ['KYC', 'KYC']] as const) {
      const d = await legalUp(kind, label)
      if (kind === 'AFF' && i % 2 === 0) {
        await review(d.docId, 'Rejected', demo('Signature does not match the PAN — re-sign and upload'))
        const again = await legalUp(kind, `${label}_resigned`)
        await review(again.docId, 'Approved')
      } else await review(d.docId, 'Approved')
    }
    return '5 of 5 approved'
  })

  // ── Finance: WLA settlement account (maker Finance, checker Admin) ──
  const cheque = await step('D2 cancelled cheque uploaded', async () => upload('finance', `Cancelled_cheque_${ctx.siteId}.pdf`, { purpose: 'finance', entity: 'Site', ref: ctx.siteId }))
  const sam = await step('D1–D3 WLA account filled with the Site ID only (ATM pending) → submitted', async () => {
    const b = expectStatus(await as('finance', 'POST', '/finance/settlement-mappings', {
      siteId: ctx.siteId, mappingType: 'WLA', franchiseeName: firm, nameAsPerBank: firm, bankName: ['HDFC Bank', 'ICICI Bank', 'State Bank of India', 'Axis Bank'][i % 4], accountNumber: `5010${pad(20000000 + i * 4111, 8)}`,
      ifscCode: ['HDFC0001234', 'ICIC0004321', 'SBIN0003210', 'UTIB0000123'][i % 4], nameOnPan: person.toUpperCase(), panNo: pan(i), aadhaarLinkedMobile: ctx.mobile, emailId: ctx.email, contact: ctx.mobile,
      branchSolId: `${1200 + i}`, bankManagerName: 'Branch Manager', bankManagerMobile: `97${pad(11000000 + i, 8)}`, bankManagerEmail: `branch${i}@bank.example.com`, city, state, pincode: pin,
      documentFileIds: [cheque!], remarks: demo('Settlement account from the cancelled cheque'), effectiveDate: day(-5), submit: true,
    }), 201)
    return `${b.recordId} ${b.status}`
  })
  if (target === 'D3 legal cleared · WLA waiting approval') return
  await step('D4 Admin approves the WLA account → settlement Active', async () => {
    const id = (sam as string).split(' ')[0]
    const r = expectStatus(await as('admin', 'POST', `/finance/settlement-mappings/${id}/approve`, { note: demo('Checked against the cancelled cheque') }), 200)
    return `${r.recordId} ${r.status}`
  })
  await step('D7–D8 payout account (Site ID, ATM pending) → approved → site payout Mapped', async () => {
    const f = await upload('finance', `Payout_proof_${ctx.siteId}.pdf`, { purpose: 'finance', entity: 'Site', ref: ctx.siteId })
    const c = expectStatus(await as('finance', 'POST', '/finance/payout-accounts', { siteId: ctx.siteId, loiCode: `LOI-${ctx.siteId}`, panName: person.toUpperCase(), panNo: pan(i), accName: firm, accNo: `9120${pad(30000000 + i * 5113, 8)}`, bankName: 'Axis Bank', ifsc: 'UTIB0000456', documentFileId: f, submit: true }), 201)
    const a = expectStatus(await as('admin', 'POST', `/finance/payout-accounts/${c.recordId}/approve`, { note: demo('Payout account verified') }), 200)
    return `${a.recordId} ${a.status}`
  })
  const sd = await step('E2 SD entry submitted (plan amount)', async () => {
    const f = await upload('mis', `SD_receipt_${ctx.siteId}.pdf`, { purpose: 'finance', entity: 'Site', ref: ctx.siteId })
    const b = expectStatus(await as('mis', 'POST', '/finance/security-deposits', { siteId: ctx.siteId, paymentType: 'NEFT', paymentDate: day(-3), txnNumber: `SD${ctx.siteId.replace(/-/g, '')}`, amount: 5000000, requiredSd: 5000000, depositCategory: 'Security Deposit', frBankName: 'HDFC Bank', accountHolder: person, frAccount: `5010${pad(20000000 + i * 4111, 8)}`, frIfsc: 'HDFC0001234', attachmentFileId: f, submit: true }), 201)
    return b.recordId as string
  })
  if (target === 'D8 accounts mapped · SD waiting verification') return
  await step('E2 Finance verifies, Admin approves the SD → SD Mapping', async () => {
    expectStatus(await as('finance', 'POST', `/finance/security-deposits/${sd}/verify`, {}), 200)
    const a = expectStatus(await as('admin', 'POST', `/finance/security-deposits/${sd}/approve`, {}), 200)
    return `${sd} ${a.status}`
  })
  await step('E3 CLF entry → verified → approved', async () => {
    const c = expectStatus(await as('mis', 'POST', '/finance/clf', { siteId: ctx.siteId, clfStatus: '1st', clfAmount: 500000, paymentType: 'NEFT', paymentDate: day(-2), settlementBank: 'Axis Indent', utr: `CLF${pad(700000 + i * 17, 9)}` }), 201)
    expectStatus(await as('mis', 'POST', `/finance/clf/${c.recordId}/submit`), 200)
    expectStatus(await as('finance', 'POST', `/finance/clf/${c.recordId}/verify`, {}), 200)
    const a = expectStatus(await as('admin', 'POST', `/finance/clf/${c.recordId}/approve`, {}), 200)
    return `${c.recordId} ${a.status}`
  })
  await step('F1 TIS created + verified (SFR done, works completed)', async () => {
    const base = { createdBy: 'Engineer', responsible: 'Ajay Chauhan', createdOn: day(-6), photos: 4, model: 'Back Room' }
    const works = Object.fromEntries(['backRoom', 'stand', 'frontDoor', 'civil', 'paint', 'electrical', 'fabrication'].map((k) => [k, { status: 'Completed', vendor: 'Shree Fabricators' }]))
    const sfr = { status: 'Done', inspectedOn: day(-7), inspectedBy: 'Ajay Chauhan', reportName: `SFR_${ctx.siteId}.pdf`, vendor: 'Shree Fabricators' }
    expectStatus(await as('admin', 'PUT', `/sites/${ctx.siteId}/tis`, { ...base, verification: 'Verified', verifiedBy: 'Meera Iyer', sfr, works }), 200)
    return 'TIS Verified'
  })
  await step('F2 engineer assigned', async () => {
    expectStatus(await as('admin', 'PUT', `/sites/${ctx.siteId}/engineer`, { engineerId: 'EMP-014', name: 'Ajay Chauhan', mobile: '9876500031', type: 'FLM' }), 200)
    return 'Ajay Chauhan (FLM)'
  })

  // ── installation stages 2–3 ──
  const cl = expectStatus(await as('admin', 'GET', '/installations/checklists'), 200)
  const done = (statuses: string[]) => statuses.find((s) => /^(Complete|Done|Installation Done|Delivered|Working \/ Live|Configured \/ Live)$/.test(s)) ?? statuses[0]!
  const correction = target === 'E3 SD + CLF approved · TIS + engineer · install correction'
  await step(`F3 Stage 2 readiness + Stage 3 equipment filled with photos${correction ? ' (CRM requests a correction)' : '; CRM verifies everything'}`, async () => {
    let n = 0
    for (const stage of ['readiness', 'equipment'] as const) {
      for (const it of (cl[stage] as any[]).filter((x) => x.active !== false)) {
        if (stage === 'readiness' && it.key === 'tis_status') continue // read from the TIS register
        const status = it.key === 'vsat_company' ? 'Company name' : done(it.statuses ?? ['Done'])
        const body: any = { status }
        if (stage === 'equipment') Object.assign(body, { deliveryDate: day(-9 + (n % 4)), installDate: day(-6 + (n % 3)) })
        if (it.key === 'vsat_company') Object.assign(body, { value: 'Hughes Communications' })
        const e = await as('crm', 'PATCH', `/installations/${ctx.installId}/entries/${stage}/${it.key}`, body)
        if (e.status !== 200) {
          if (e.body?.error?.code === 'LINKED_ITEM') continue // read from Legal / Finance / TIS
          expectStatus(e, 200)
        }
        const ph = expectStatus(await as('crm', 'POST', `/installations/${ctx.installId}/photos`, { stage, itemKey: it.key, name: `${it.key}_${ctx.siteId}.jpg`, source: 'GPS Camera', gps: `${lat},${lng}`, mime: 'image/jpeg', sizeKb: 240 + n, hash: (BigInt(0x1f2e3d4c) * BigInt(n + 7 + i * 101)).toString(16).padStart(16, 'a') }), 201)
        const photoId = ph.photoId ?? ph.photos?.at?.(-1)?.photoId
        if (photoId) expectStatus(await as('ph', 'POST', `/installations/${ctx.installId}/photos/${photoId}/review`, { decision: 'Accepted' }), 200)
        if (correction && n === 2) expectStatus(await as('ph', 'POST', `/installations/${ctx.installId}/entries/${stage}/${it.key}/review`, { decision: 'Correction Requested', remark: demo('Photo shows the old board — upload the new signage photo') }), 200)
        else expectStatus(await as('ph', 'POST', `/installations/${ctx.installId}/entries/${stage}/${it.key}/review`, { decision: 'Verified' }), 200)
        n++
      }
    }
    return `${n} items`
  })
  if (correction) return

  // ── Stage 4 activation ──
  await step('F5 ATM ID + Tech Live + Cash Live (with dates) + first-transaction slip', async () => {
    const r = await as('crm', 'PATCH', `/installations/${ctx.installId}/activation`, { cashLive: 'Live', cashLiveDate: day(0) })
    check(r.status === 400, `Cash Live without an ATM ID was accepted (${r.status})`)
    expectStatus(await as('crm', 'PATCH', `/installations/${ctx.installId}/activation`, { atmId: ctx.atmId, techLive: 'Live', techLiveDate: day(0) }), 200)
    expectStatus(await as('crm', 'PATCH', `/installations/${ctx.installId}/activation`, { cashLive: 'Live', cashLiveDate: day(0), projectionDate: day(0), remarks: demo('First withdrawal ₹500 successful') }), 200)
    const ph = expectStatus(await as('crm', 'POST', `/installations/${ctx.installId}/photos`, { stage: 'activation', itemKey: 'first_txn', name: `First_txn_slip_${ctx.atmId}.jpg`, source: 'GPS Camera', gps: `${lat},${lng}`, mime: 'image/jpeg', sizeKb: 310, hash: (BigInt(0x7a6b5c4d) * BigInt(i + 3)).toString(16).padStart(16, 'b') }), 201)
    const photoId = ph.photoId ?? ph.photos?.at?.(-1)?.photoId
    if (photoId) expectStatus(await as('ph', 'POST', `/installations/${ctx.installId}/photos/${photoId}/review`, { decision: 'Accepted' }), 200)
    return `ATM ${ctx.atmId} · Tech + Cash Live`
  })
  await step('F5 cash loading register mapped (CLF transferred, ATM ID known)', async () => {
    expectStatus(await as('admin', 'POST', `/sites/${ctx.siteId}/cash-register`, { remark: demo('Mapped for daily loading') }), 200)
    return 'Cash Loading Register Mapped'
  })
  if (target === 'F5 ATM ID + Tech / Cash Live') return
  await step('F6 Stage 5 GST + Stage 6 final details → submitted to Admin', async () => {
    await as('crm', 'PATCH', `/installations/${ctx.installId}/entries/documentation/gst`, { status: 'Complete' })
    await as('crm', 'PATCH', `/installations/${ctx.installId}/final-details`, { statusDate: day(0), engineers: { atmEngineerName: 'Ajay Chauhan', atmEngineerNumber: '9876500031', upsEngineerName: 'Sanjay UPS', upsEngineerNumber: '9876500032', networkEngineerName: 'Hughes NOC', networkEngineerNumber: '18001033344' } })
    await as('crm', 'PUT', `/installations/${ctx.installId}/final-remarks`, { text: demo('Site installed and live; franchisee trained on the Apna App') })
    const s = expectStatus(await as('ph', 'POST', `/installations/${ctx.installId}/submit`), 200)
    return `${ctx.installId} ${s.status}`
  })
  if (target === 'F6 submitted to Admin') return
  await step('G1 Admin approves → locked; first transaction recorded → Apna App task', async () => {
    const d = expectStatus(await as('admin', 'POST', `/installations/${ctx.installId}/decision`, { decision: 'Approved', remarks: demo('All stages verified') }), 200)
    await as('admin', 'POST', `/sites/${ctx.siteId}/recompute-steps`)
    return `${ctx.installId} ${d.status}`
  })
  if (target === 'G1 installation approved · Apna App pending') return
  await step('G2 Apna App registered + shared', async () => {
    const b = expectStatus(await as('admin', 'POST', '/apna-app', { sn: `${900 + i}`, siteLoiNumber: ctx.siteId, atmId: ctx.atmId, location: `Main Market Road, ${city}`, franchiseName: firm, franchiseContact: ctx.mobile, franchiseEmail: ctx.email, masterFranchise: 'Dexter India', masterContact: '9876500022', masterEmail: 'mf@dexterindia.in', userId: `APNA_${ctx.atmId}`, password: `Apna@${2000 + i}`, sharedStatus: 'Shared' }), 201)
    return b.registrationId ?? b.id ?? 'registered'
  })
  if (target === 'G3 Apna registered · handover pending') {
    await step('G3 handover assigned to an Operations executive (checklist not done)', async () => {
      expectStatus(await as('admin', 'POST', `/sites/${ctx.siteId}/handover/assign`, { employeeId: 'EMP-003', name: 'Vikram Mehta' }), 200)
      return 'assigned to Vikram Mehta'
    })
    return
  }
  await step('G3–G4 Operations takeover checklist → handed over to Operations', async () => {
    expectStatus(await as('admin', 'POST', `/sites/${ctx.siteId}/handover/assign`, { employeeId: 'EMP-003', name: 'Vikram Mehta' }), 200)
    const checklist = { siteDetails: true, projectCompletion: true, firstTxn: true, clfLimit: true, cashRegister: true, documentsAccounts: true }
    expectStatus(await as('admin', 'POST', `/sites/${ctx.siteId}/handover/takeover`, { checklist, remark: demo('Site details, first txn, CLF limit and documents checked on site') }), 200)
    const row = expectStatus(await as('admin', 'GET', `/sites/lifecycle?siteId=${ctx.siteId}`), 200).items?.[0]
    return row?.status ?? 'handed over'
  })
}

export const flows: Flows = {
  'life.sites': async () => {
    for (let i = 0; i < SCENARIOS.length; i++) if (!ONLY || ONLY.includes(i)) await lifecycleSite(i, SCENARIOS[i]!)
  },
}
