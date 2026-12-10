// Demo data — Business A: Legal (sequence documents, revision after lock, e-Sign, PVC / cheque / other registers incl.
// soft deletes), Projects (ownership changes), Site Installation (Admin reject → resubmit → approve; franchise-side
// submission), Onboarding (application → KYC → approval → network provisioning; deleted draft) and Employee onboarding
// (activated hire; deleted draft). Every flow is a small state machine: it looks for its DEMO record, continues from
// whatever state that record is in, and reports DONE when the target state is already there.
import { Already, Skip, allPages, as, check, daysAgo, demo, eq, expectStatus, flowRunner, upload, type Flows, type Persona } from './lib.js'

const FR_PERSONA = 'FR-UP-00305' // Ranjeet Pal's franchise — kept out of the staff-side demo records
const isDemo = (s: unknown) => typeof s === 'string' && s.startsWith('DEMO:')

/* ─────────────────────────── shared lookups ─────────────────────────── */
let sitesCache: any[] | undefined
const allSites = async () => (sitesCache ??= await allPages('admin', '/sites'))

/**
 * Site A (legal + registers + project ownership): the site whose LOI carries the DEMO rejection, else the first site
 * (ascending) with no legal document and no installation record, outside the franchisee persona's network.
 */
let siteACache: any
async function siteA() {
  if (siteACache) return siteACache
  const loi = await allPages('legal', '/legal/docs?kind=LOI')
  const mine = loi.find((d) => d.uploads?.some((u: any) => u.decision === 'Rejected' && isDemo(u.reason)))
  const sites = await allSites()
  if (mine) return (siteACache = sites.find((s) => s.siteId === mine.siteId))
  const withDocs = new Set((await allPages('legal', '/legal/docs')).map((d) => d.siteId))
  const withInst = new Set((await allPages('ph', '/installations')).map((r) => r.siteId))
  siteACache = sites
    .filter((s) => s.frId !== FR_PERSONA && !withDocs.has(s.siteId) && !withInst.has(s.siteId) && s.installation !== 'Completed')
    .sort((a, b) => a.siteId.localeCompare(b.siteId))[0]
  check(siteACache, 'no site without legal documents')
  return siteACache
}

const legalDoc = async (kind: string, siteId: string) => {
  const r = await as('legal', 'GET', `/legal/docs/LEG-${kind}-${siteId}`)
  if (r.status === 404) return undefined
  return expectStatus(r, 200)
}
const pdf = (p: Persona, name: string, entity: string, purpose = 'legal') => upload(p, name, { purpose, entity })
/** Soft-deleted legal register rows are hidden from the lists — the legal audit trail keeps the DEMO reason. */
async function deletedLegal(siteId: string, refPrefix: string) {
  const ev = await allPages('legal', `/legal/audit?event=Deleted&siteId=${siteId}`)
  return ev.find((e) => String(e.ref).startsWith(refPrefix) && isDemo(e.context))
}
/** Soft-deleted onboarding rows: the audit log (Admin) keeps the DEMO reason. */
async function deletedOnboarding(entity: string) {
  const b = expectStatus(await as('admin', 'GET', `/audit?entity=${entity}&q=DEMO&limit=50`), 200)
  return (b.items ?? []).find((a: any) => /deleted \(soft\)/.test(a.action ?? '') && isDemo(a.detail))
}

/* ─────────────────────────── biz.legal — sequence documents ─────────────────────────── */
async function legalFlow() {
  const step = flowRunner('biz.legal')
  let site: any
  await step('pick the DEMO legal site (no legal docs / installation, not FR-UP-00305)', async () => {
    site = await siteA()
    return `${site.siteId} / ${site.atmId} (${site.frId})`
  })

  // LOI: upload → Admin rejects → Legal re-uploads → Admin approves (locked)
  await step('LOI: upload → reject → re-upload → approve', async () => {
    const id = `LEG-LOI-${site.siteId}`
    let d = await legalDoc('LOI', site.siteId)
    const rejected = () => d?.uploads?.some((u: any) => u.decision === 'Rejected' && isDemo(u.reason))
    if (d?.status === 'Approved' && rejected()) throw new Already(`${id} Approved after a rejected upload (${d.uploads.length} uploads)`)
    const log: string[] = []
    if (!d) {
      const f = await pdf('legal', `LOI_${site.siteId}_signed.pdf`, 'LegalDocument')
      d = expectStatus(await as('legal', 'POST', '/legal/docs/upload', { siteId: site.siteId, kind: 'LOI', fileId: f, fileName: `LOI_${site.siteId}_signed.pdf`, fileSizeKb: 184, remarks: demo('Signed LOI received from the franchise by email') }), 201)
      log.push('uploaded')
    }
    if (d.status === 'Under Review' && !rejected()) {
      d = expectStatus(await as('admin', 'POST', `/legal/docs/${id}/review`, { decision: 'Rejected', reason: demo('Franchisee stamp missing on page 2 — re-sign and upload the complete LOI') }), 200)
      eq(d.status, 'Resubmission Required', 'status after reject')
      log.push('rejected')
    }
    if (d.status === 'Resubmission Required') {
      const f = await pdf('legal', `LOI_${site.siteId}_signed_v2.pdf`, 'LegalDocument')
      d = expectStatus(await as('legal', 'POST', '/legal/docs/upload', { siteId: site.siteId, kind: 'LOI', fileId: f, fileName: `LOI_${site.siteId}_signed_stamped.pdf`, fileSizeKb: 212, remarks: demo('Re-signed LOI with stamp on every page') }), 201)
      log.push('re-uploaded')
    }
    if (d.status === 'Under Review') {
      d = expectStatus(await as('admin', 'POST', `/legal/docs/${id}/review`, { decision: 'Approved', reason: demo('Stamp and signatures verified') }), 200)
      eq(d.locked, true, 'locked')
      log.push('approved')
    }
    eq(d.status, 'Approved', 'LOI status')
    return `${id}: ${log.join(' → ')}`
  })

  // Affidavit: approved (locked) → controlled revision v2.0 → re-upload → approved again
  await step('Affidavit: approve → REVISION after lock (v2.0) → re-upload → approve', async () => {
    const id = `LEG-AFF-${site.siteId}`
    let d = await legalDoc('AFF', site.siteId)
    if (d?.status === 'Approved' && d.version !== 'v1.0') throw new Already(`${id} ${d.version} Approved (v1.0 superseded)`)
    const log: string[] = []
    if (!d) {
      const f = await pdf('legal', `Affidavit_${site.siteId}.pdf`, 'LegalDocument')
      d = expectStatus(await as('legal', 'POST', '/legal/docs/upload', { siteId: site.siteId, kind: 'AFF', fileId: f, fileName: `Affidavit_${site.siteId}_notarised.pdf`, fileSizeKb: 356, remarks: demo('Notarised affidavit received by courier') }), 201)
      log.push('uploaded v1.0')
    }
    if (d.status === 'Under Review' && d.version === 'v1.0') {
      d = expectStatus(await as('admin', 'POST', `/legal/docs/${id}/review`, { decision: 'Approved', reason: demo('Notary seal and stamp paper value verified') }), 200)
      log.push('approved v1.0')
    }
    if (d.status === 'Approved' && d.version === 'v1.0') {
      const f = await pdf('legal', `Affidavit_${site.siteId}_v2.pdf`, 'LegalDocument')
      d = expectStatus(await as('legal', 'POST', `/legal/docs/${id}/revision`, { instructions: demo('Sign the revised affidavit (updated site address) and upload the notarised copy'), dueDate: daysAgo(-7), reason: demo('Site address changed after the shop was re-numbered by the municipality'), fileId: f, fileName: `Affidavit_${site.siteId}_v2.pdf` }), 200)
      eq(d.status, 'Action Required', 'status after revision')
      log.push(`revision ${d.version}`)
    }
    if (d.status === 'Action Required' || d.status === 'Resubmission Required') {
      const f = await pdf('legal', `Affidavit_${site.siteId}_v2_signed.pdf`, 'LegalDocument')
      d = expectStatus(await as('legal', 'POST', '/legal/docs/upload', { siteId: site.siteId, kind: 'AFF', fileId: f, fileName: `Affidavit_${site.siteId}_v2_notarised.pdf`, fileSizeKb: 371, remarks: demo('Revised affidavit signed and notarised') }), 201)
      log.push('re-uploaded')
    }
    if (d.status === 'Under Review') {
      d = expectStatus(await as('admin', 'POST', `/legal/docs/${id}/review`, { decision: 'Approved', reason: demo('Revised address matches the Site Master') }), 200)
      log.push(`approved ${d.version}`)
    }
    eq(d.status, 'Approved', 'AFF status')
    check(d.versions.some((v: any) => v.superseded?.on), 'no superseded version')
    return `${id}: ${log.join(' → ')}`
  })

  // Agreement: original shared for signature → e-Sign requested → refreshed (dev provider: Signed)
  await step('Agreement: original shared → e-Sign requested → status refreshed', async () => {
    const id = `LEG-AGR-${site.siteId}`
    let d = await legalDoc('AGR', site.siteId)
    if (d?.esign?.status === 'Signed') throw new Already(`${id} e-Sign ${d.esign.requestId} Signed`)
    const log: string[] = []
    if (!d) {
      const f = await pdf('legal', `Agreement_${site.siteId}_v1.pdf`, 'LegalDocument')
      d = expectStatus(await as('legal', 'POST', '/legal/docs', { siteId: site.siteId, kind: 'AGR', instructions: demo('Review the franchise agreement and sign it through Aadhaar e-Sign'), dueDate: daysAgo(-10), fileId: f, fileName: `Agreement_${site.siteId}_v1.pdf` }), 201)
      log.push('original shared')
    }
    if (!d.esign || d.esign.status === 'Expired') {
      d = expectStatus(await as('legal', 'POST', `/legal/docs/${id}/esign`), 201)
      log.push(`e-Sign ${d.esign.requestId} requested`)
    }
    // the dev provider keeps requests in memory: refresh right away (an API restart in between → Expired, re-requested next run)
    d = expectStatus(await as('legal', 'POST', `/legal/docs/${id}/esign/refresh`), 200)
    log.push(`status ${d.esign?.status}`)
    check(d.esign?.requestId, 'esign not filled')
    return `${id}: ${log.join(' → ')}`
  })
}

/* ─────────────────────────── biz.legalOther — PVC / cheque / other registers ─────────────────────────── */
async function legalOtherFlow() {
  const step = flowRunner('biz.legalOther')
  let site: any
  let fr: any
  await step('DEMO legal site + franchise contact', async () => {
    site = await siteA()
    fr = expectStatus(await as('admin', 'GET', `/franchises/${site.frId}`), 200)
    fr = fr.franchise ?? fr
    return `${site.siteId} (${site.frId} ${fr?.name ?? ''})`
  })
  const mobile = () => (/^[6-9]\d{9}$/.test(fr?.contactMobile ?? '') ? fr.contactMobile : '9829012345')

  await step('PVC: record with uploaded certificate (Signature Pending → Active edit)', async () => {
    const list = await allPages('legal', `/legal/pvc?siteId=${site.siteId}`)
    let p = list.find((x) => isDemo(x.remark) && x.fileId && !/duplicate/i.test(x.remark))
    if (p?.status === 'Active' && p.updatedBy) throw new Already(`${p.pvcId} Active with ${p.fileName}`)
    if (!p) {
      const f = await pdf('legal', `PVC_${site.siteId}.pdf`, 'LegalPvc')
      p = expectStatus(await as('legal', 'POST', '/legal/pvc', { siteId: site.siteId, mobileNumber: mobile(), model: site.siteType ?? 'FFM', email: fr?.contactEmail ?? '', pvcDate: daysAgo(35), expiryDate: daysAgo(-330), status: 'Signature Pending', fileId: f, fileName: `PVC_${site.siteId}_police_verification.pdf`, fileSizeKb: 248, remark: demo('Certificate issued by the local police station; SHO signature pending on the copy') }), 201)
    }
    p = expectStatus(await as('legal', 'PATCH', `/legal/pvc/${p.pvcId}`, { status: 'Active', remark: demo('Signed certificate received; verified against the police station register') }), 200)
    eq(p.status, 'Active', 'status')
    return `${p.pvcId} · ${p.fileName} (${p.fileSizeKb} KB)`
  })
  await step('PVC: duplicate entry soft-deleted (reason kept)', async () => {
    const gone = await deletedLegal(site.siteId, 'PVC-')
    if (gone) throw new Already(`${gone.ref} deleted: ${gone.context}`)
    const f = await pdf('legal', `PVC_${site.siteId}_dup.pdf`, 'LegalPvc')
    const p = expectStatus(await as('legal', 'POST', '/legal/pvc', { siteId: site.siteId, mobileNumber: mobile(), pvcDate: daysAgo(35), expiryDate: daysAgo(-330), status: 'Pending', fileId: f, fileName: `PVC_${site.siteId}_scan.pdf`, fileSizeKb: 231, remark: demo('Scanned copy uploaded from the branch') }), 201)
    expectStatus(await as('legal', 'DELETE', `/legal/pvc/${p.pvcId}`, { reason: demo('Duplicate entry — the same certificate is already recorded for this site') }), 200)
    return `${p.pvcId} soft-deleted`
  })

  const chequeBody = (n: number) => ({
    siteId: site.siteId, franchiseeName: fr?.name ?? '', mobileNumber: mobile(), model: site.siteType ?? 'FFM', type: 'FR', frBankName: 'State Bank of India', frPod: `DTDC-D${70412350 + n}`, frPodDate: daysAgo(20),
    hitachiChequeNumber: String(482110 + n), dexterChequeNumber: String(482120 + n), acknowledgement: 'Pending', dispatchedBy: 'Neha Sharma', handoverStaff: 'Neha Sharma', documentType: 'Cheque Scan PDF',
    chequeEntries: [
      { sn: 1, bankName: 'State Bank of India', accountNumber: `3874150${2290 + n}`, chequeNumber: String(482110 + n), allottedTo: 'Hitachi' },
      { sn: 2, bankName: 'State Bank of India', accountNumber: `3874150${2290 + n}`, chequeNumber: String(482120 + n), allottedTo: 'Dexter' },
    ],
  })
  await step('Cheques: security cheques recorded → acknowledgement Received', async () => {
    const list = await allPages('legal', `/legal/cheques?siteId=${site.siteId}`)
    let c = list.find((x) => isDemo(x.remark))
    if (c?.acknowledgement === 'Received') throw new Already(`${c.chequeId} Received`)
    if (!c) {
      const f = await pdf('legal', `Cheques_${site.siteId}.pdf`, 'LegalCheque')
      c = expectStatus(await as('legal', 'POST', '/legal/cheques', { ...chequeBody(1), documents: [{ fileId: f, name: `Cheques_${site.siteId}_scan.pdf`, sizeKb: 412, type: 'application/pdf' }], remark: demo('Two security cheques collected at agreement signing') }), 201)
    }
    c = expectStatus(await as('legal', 'PATCH', `/legal/cheques/${c.chequeId}`, { acknowledgement: 'Received', receivedBy: 'Kavita Rao', podToBank: `BLUEDART-${88213400 + 7}`, bankPodDate: daysAgo(12) }), 200)
    return `${c.chequeId} ${c.acknowledgement}`
  })
  await step('Cheques: wrongly entered record soft-deleted', async () => {
    const gone = await deletedLegal(site.siteId, 'CHQ-')
    if (gone) throw new Already(`${gone.ref} deleted: ${gone.context}`)
    const c = expectStatus(await as('legal', 'POST', '/legal/cheques', { ...chequeBody(2), remark: demo('Entered from the courier slip') }), 201)
    expectStatus(await as('legal', 'DELETE', `/legal/cheques/${c.chequeId}`, { reason: demo('Entered against the wrong site — cheques belong to another ATM of this franchise') }), 200)
    return `${c.chequeId} soft-deleted`
  })

  await step('Other docs: NOC recorded → edited (updatedBy) → verified by Admin', async () => {
    const list = await allPages('legal', `/legal/other-docs?siteId=${site.siteId}`)
    let o = list.find((x) => isDemo(x.remark) && x.category === 'NOC Clearance')
    if (o?.status === 'Verified') throw new Already(`${o.otherId} Verified`)
    if (!o) {
      const f = await pdf('legal', `NOC_${site.siteId}.pdf`, 'LegalOtherDoc')
      o = expectStatus(await as('legal', 'POST', '/legal/other-docs', { siteId: site.siteId, mobileNumber: mobile(), model: site.siteType ?? 'FFM', category: 'NOC Clearance', docTitle: 'Landlord NOC for ATM installation', docRefNumber: `NOC/${site.siteId}/2026`, issuingAuthority: 'Property owner (registered landlord)', issueDate: daysAgo(50), expiryDate: daysAgo(-680), documents: [{ fileId: f, name: `NOC_${site.siteId}.pdf`, sizeKb: 196, type: 'application/pdf' }], remark: demo('Landlord NOC received with the rent agreement') }), 201)
    }
    if (!o.updatedBy) o = expectStatus(await as('legal', 'PATCH', `/legal/other-docs/${o.otherId}`, { docRefNumber: `NOC/${site.siteId}/2026-A`, remark: demo('Reference number corrected as per the stamped original') }), 200)
    o = expectStatus(await as('admin', 'POST', `/legal/other-docs/${o.otherId}/verify`, { decision: 'Verified', remark: demo('Original NOC sighted; landlord signature matches the rent agreement') }), 200)
    return `${o.otherId} ${o.status}`
  })
  await step('Other docs: superseded Board Resolution soft-deleted', async () => {
    const gone = await deletedLegal(site.siteId, 'ODC-')
    if (gone) throw new Already(`${gone.ref} deleted: ${gone.context}`)
    const o = expectStatus(await as('legal', 'POST', '/legal/other-docs', { siteId: site.siteId, mobileNumber: mobile(), category: 'Board Resolution', docTitle: 'Board resolution authorising the signatory', docRefNumber: `BR/${site.siteId}/01`, issueDate: daysAgo(90), remark: demo('Uploaded by mistake for this site') }), 201)
    expectStatus(await as('legal', 'DELETE', `/legal/other-docs/${o.otherId}`, { reason: demo('Not applicable — the franchise is a proprietorship, no board resolution needed') }), 200)
    return `${o.otherId} soft-deleted`
  })
}

/* ─────────────────────────── biz.projects — ownership ─────────────────────────── */
async function projectsFlow() {
  const step = flowRunner('biz.projects')
  let site: any
  let p: any
  await step('DEMO project (site A)', async () => {
    site = await siteA()
    p = expectStatus(await as('ph', 'GET', `/projects/${site.siteId}`), 200)
    return `${site.siteId} · executive ${p.executive} · ${p.ownership?.length ?? 0} ownership change(s)`
  })
  await step('Project Head sets LOI number / category / target date', async () => {
    if (p.loiNumber) throw new Already(`LOI ${p.loiNumber}`)
    const b = expectStatus(await as('ph', 'PATCH', `/projects/${site.siteId}`, { loiNumber: `LOI/${site.siteId}/2026`, siteCategory: undefined, targetDate: daysAgo(-75) }), 200)
    return `LOI ${b.loiNumber}`
  }, { soft: true })
  await step('ownership: Project Executive → Arjun Sethi → Imran Khan; Site Owner set', async () => {
    p = expectStatus(await as('ph', 'GET', `/projects/${site.siteId}`), 200)
    const own: any[] = p.ownership ?? []
    const has = (field: string, to: string) => own.some((o) => o.field === field && o.to === to && isDemo(o.reason))
    const OWNER = 'Ramesh Kisan (landlord)'
    if (has('Project Executive', 'Rohit Verma') && p.siteOwner === OWNER) throw new Already(`${own.length} ownership changes`)
    const change = async (field: string, to: string, reason: string) => {
      const cur = expectStatus(await as('ph', 'GET', `/projects/${site.siteId}`), 200)
      if ((field === 'Project Executive' ? cur.executive : cur.siteOwner) === to) return
      expectStatus(await as('ph', 'POST', `/projects/${site.siteId}/ownership`, { field, to, reason: demo(reason) }), 200)
    }
    if (!has('Project Executive', 'Arjun Sethi') && !has('Project Executive', 'Rohit Verma')) await change('Project Executive', 'Arjun Sethi', 'Site taken up in the November rollout batch')
    if (!has('Project Executive', 'Rohit Verma')) await change('Project Executive', 'Rohit Verma', 'Handover — Arjun moved to the CRM desk; Rohit covers this district')
    // (an earlier run recorded the franchise account owner here — the follow-up change corrects it to the landlord)
    await change('Site Owner', OWNER, 'Site owner as per the registered rent agreement')
    p = expectStatus(await as('ph', 'GET', `/projects/${site.siteId}`), 200)
    return `executive ${p.executive} · siteOwner ${p.siteOwner} · ${p.ownership.length} change(s)`
  })
}

/* ─────────────────────────── biz.install — Admin reject → resubmit → approve ─────────────────────────── */
async function fillInstallation(id: string, site: any) {
  const cl = expectStatus(await as('ph', 'GET', '/installations/checklists'), 200)
  let view = expectStatus(await as('ph', 'GET', `/installations/${id}`), 200)
  const photo = async (stage: string, itemKey: string, label: string) => {
    if (view.photos?.some((x: any) => x.stage === stage && x.itemKey === itemKey && !x.deleted && !x.replacedById)) return
    const name = `${site.siteId}_${label}.jpg`
    const f = await upload('ph', name, { purpose: 'installation', entity: 'SiteInstallation', ref: id })
    expectStatus(await as('ph', 'POST', `/installations/${id}/photos`, { stage, itemKey, name, fileId: f, source: 'CRM Upload', gps: '26.9124,75.7873' }), 201)
  }
  for (const it of (cl.readiness ?? []).filter((x: any) => x.active !== false)) {
    if (view.readiness?.[it.key]?.status !== 'Complete') expectStatus(await as('ph', 'PATCH', `/installations/${id}/entries/readiness/${it.key}`, { status: it.statuses?.includes('Complete') ? 'Complete' : it.statuses?.[0] }), 200)
    if (it.photos !== 'None') await photo('readiness', it.key, it.key)
  }
  for (const it of (cl.equipment ?? []).filter((x: any) => x.mandatory && x.active !== false)) {
    const st = it.key === 'vsat_company' ? 'Company name' : ((it.statuses as string[]).find((x) => /^(Installation Done|Delivered|Working \/ Live|Configured \/ Live)$/.test(x)) ?? it.statuses[1] ?? it.statuses[0])
    if (view.equipment?.[it.key]?.status !== st) expectStatus(await as('ph', 'PATCH', `/installations/${id}/entries/equipment/${it.key}`, { status: st, deliveryDate: daysAgo(9), installDate: daysAgo(6), ...(it.key === 'vsat_company' ? { value: 'Hughes Communications' } : {}) }), 200)
    if (it.photos !== 'None') await photo('equipment', it.key, it.key)
  }
  for (const d of Object.keys(view.documentation ?? {})) if (!['Complete', 'N/A'].includes(view.documentation[d]?.status)) {
    const r = await as('ph', 'PATCH', `/installations/${id}/entries/documentation/${d}`, { status: 'Complete' })
    if (r.body?.error?.code !== 'LINKED_ITEM') expectStatus(r, 200) // LOI / WLA / Apna App … are read from their own registers
  }
  if (view.activation?.techLive !== 'Live' || view.activation?.cashLive !== 'Live')
    expectStatus(await as('ph', 'PATCH', `/installations/${id}/activation`, { ...(site.atmId ? {} : { atmId: `DXDM${String(Date.now()).slice(-5)}` }), techLive: 'Live', techLiveDate: daysAgo(4), cashLive: 'Live', cashLiveDate: daysAgo(3), remarks: demo('First cash load done; test withdrawal successful') }), 200)
  await photo('activation', 'proof', 'first_txn_slip')
  view = expectStatus(await as('ph', 'GET', `/installations/${id}`), 200)
  check(Array.isArray(view.validation) && view.validation.length === 0, `validation issues: ${JSON.stringify(view.validation)}`)
  return view
}

async function installFlow() {
  const step = flowRunner('biz.install')
  let rec: any
  let site: any
  await step('find / start the DEMO installation (site without one, not FR-UP-00305)', async () => {
    const all = await allPages('ph', '/installations')
    rec = all.find((r) => isDemo(r.finalRemarks) && String(r.finalRemarks).includes('landlord coordination')) // not the life.* lifecycle sites
    const sites = await allSites()
    if (rec) {
      site = sites.find((s) => s.siteId === rec.siteId)
      return `${rec.installId} (${rec.siteId}) ${rec.status}`
    }
    const a = await siteA()
    const inst = new Set(all.map((r) => r.siteId))
    site = sites.filter((s) => s.frId !== FR_PERSONA && s.siteId !== a.siteId && !inst.has(s.siteId) && s.installation !== 'Completed').sort((x, y) => x.siteId.localeCompare(y.siteId))[0]
    check(site, 'no site without an installation record')
    const b = expectStatus(await as('ph', 'POST', '/installations', { site: site.siteId, executive: 'Rohit Verma', crmExecutive: 'Kiran Rao', targetDate: daysAgo(-30) }), 201, 200)
    rec = b.record
    expectStatus(await as('ph', 'PUT', `/installations/${rec.installId}/final-remarks`, { text: demo('Site ready for go-live; landlord coordination handled by the franchise') }), 200)
    return `${rec.installId} started on ${site.siteId}`
  })
  const id = () => rec.installId as string
  const detail = async () => (rec = expectStatus(await as('ph', 'GET', `/installations/${id()}`), 200))
  const wasRejected = () => rec.history?.some((h: any) => h.action === 'Admin rejected')

  await step('fill checklists + photos → submit → Admin REJECTS', async () => {
    await detail()
    if (wasRejected()) throw new Already('already rejected once')
    if (rec.status !== 'Pending Admin Approval') {
      await fillInstallation(id(), site)
      rec = expectStatus(await as('ph', 'POST', `/installations/${id()}/submit`), 200)
    }
    rec = expectStatus(await as('admin', 'POST', `/installations/${id()}/decision`, { decision: 'Rejected', remarks: demo('Signage board photo shows the old branding; Hitachi branding photo is blurred — retake both') }), 200)
    eq(rec.status, 'Rejected by Admin', 'status')
    return rec.status
  })
  await step('CRM retakes the photos (originals kept), updates final remarks, resubmits', async () => {
    await detail()
    if (rec.status === 'Approved' || (rec.status === 'Pending Admin Approval' && wasRejected())) throw new Already(rec.status)
    check(rec.status === 'Rejected by Admin', `unexpected status ${rec.status}`)
    for (const key of ['signage_board', 'hitachi_branding']) {
      const old = rec.photos?.find((p: any) => p.stage === 'readiness' && p.itemKey === key && !p.deleted && !p.replacedById)
      const name = `${site.siteId}_${key}_retake.jpg`
      const f = await upload('ph', name, { purpose: 'installation', entity: 'SiteInstallation', ref: id() })
      expectStatus(await as('ph', 'POST', `/installations/${id()}/photos`, { stage: 'readiness', itemKey: key, name, fileId: f, source: 'CRM Upload', gps: '26.9124,75.7873', ...(old ? { replacesId: old.photoId } : {}) }), 201)
    }
    expectStatus(await as('ph', 'PUT', `/installations/${id()}/final-remarks`, { text: demo('Signage and branding photos retaken after the Admin review; site live since go-live date') }), 200)
    await detail()
    check(rec.validation?.length === 0, `validation: ${JSON.stringify(rec.validation)}`)
    rec = expectStatus(await as('ph', 'POST', `/installations/${id()}/submit`), 200)
    return rec.status
  })
  await step('Admin approves → Approved, locked, v1', async () => {
    await detail()
    if (rec.status === 'Approved') throw new Already(`${id()} Approved v${rec.versions?.length}`)
    rec = expectStatus(await as('admin', 'POST', `/installations/${id()}/decision`, { decision: 'Approved', remarks: demo('Retaken photos accepted; installation approved') }), 200)
    eq(rec.locked, true, 'locked')
    return `${id()} ${rec.status} (finalRemarks set)`
  })
}

/* ─────────────────────────── biz.installFr — franchise-side submission ─────────────────────────── */
async function installFrFlow() {
  const step = flowRunner('biz.installFr')
  await step('Franchisee (FR-UP-00305) updates an item + uploads a GPS photo + submits from the app', async () => {
    const mine = expectStatus(await as('fr', 'GET', '/my/installations'), 200).items as any[]
    const done = mine.find((r) => r.franchiseSubmittedAt)
    if (done) throw new Already(`${done.installId} submitted by franchise at ${done.franchiseSubmittedAt}`)
    const r = mine.find((x) => ['In Progress', 'Correction Requested', 'Reopened'].includes(x.status) && !x.locked)
    if (!r) throw new Skip(`no editable installation for FR-UP-00305 (${mine.map((x) => `${x.installId} ${x.status}`).join(', ') || 'none'})`)
    // first readiness item that is not linked to another register and not yet done; its own "done" status from the checklist
    const item = r.checklists?.readiness?.find((i: any) => i.key !== 'tis_status' && !/^(Complete|Done|Installation Done)$/.test(r.readiness?.[i.key]?.status ?? '')) ?? { key: 'electrical_work', statuses: ['Complete'] }
    const key = item.key as string
    const doneStatus = (item.statuses as string[] | undefined)?.find((x) => /^(Complete|Done|Installation Done)$/.test(x)) ?? 'Complete'
    expectStatus(await as('fr', 'PATCH', `/my/installations/${r.installId}/entries/readiness/${key}`, { status: doneStatus, franchiseRemark: demo('Work completed by the electrician today') }), 200)
    let fileId: string | undefined
    try {
      fileId = await upload('fr', `${r.siteId}_${key}_gps.jpg`, { purpose: 'installation', entity: 'SiteInstallation', ref: r.installId })
    } catch {
      fileId = undefined // franchise uploads may be restricted — the photo record still goes in
    }
    expectStatus(await as('fr', 'POST', `/my/installations/${r.installId}/photos`, { stage: 'readiness', itemKey: key, name: `${r.siteId}_${key}_gps.jpg`, fileId, source: 'GPS Camera', gps: '26.4499,80.3319' }), 201)
    const b = expectStatus(await as('fr', 'POST', `/my/installations/${r.installId}/submit`, { remark: demo('Readiness items done — please verify') }), 200)
    eq(b.status, 'Submitted by Franchise', 'status')
    check(b.franchiseSubmittedAt, 'franchiseSubmittedAt not set')
    return `${r.installId} (${r.siteId}) submitted${fileId ? ' with photo file' : ' (photo without file)'}`
  })
}

/* ─────────────────────────── biz.onboarding — application → KYC → approval → network ─────────────────────────── */
const APP_EMAIL = 'sunita.agarwal.atm@gmail.com'
const NEW_SITE = { siteNumber: 'SITE-RJ-0901', atmId: 'DXRJ79901' }
async function onboardingFlow() {
  const step = flowRunner('biz.onboarding')
  let app: any
  const reload = async () => (app = expectStatus(await as('ph', 'GET', `/onboarding/applications/${app.appId}`), 200))
  await step('Project Head creates + submits the franchise application', async () => {
    const b = expectStatus(await as('ph', 'GET', `/onboarding/applications?q=${encodeURIComponent(APP_EMAIL)}&limit=5`), 200)
    app = b.items?.find((a: any) => a.applicantEmail === APP_EMAIL)
    if (app) return `${app.appId} ${app.status} (existing)`
    app = expectStatus(await as('ph', 'POST', '/onboarding/applications', {
      applicantName: 'Sunita Agarwal', applicantEmail: APP_EMAIL, type: 'Franchise', submit: true, source: 'Walk-in',
      form: {
        franchiseName: 'Agarwal ATM Services', shopOwnerName: 'Sunita Agarwal', contactNumber: '9414056782', email: APP_EMAIL, businessType: 'Proprietorship',
        panNumber: 'BQKPA4821M', dob: '1984-03-12', aadhaar: '4821 6639 1047', state: 'Rajasthan', city: 'Jaipur', district: 'Jaipur', pinCode: '302017',
        siteName: 'Malviya Nagar Sector 7 Market', siteAddress: 'Shop 14, Sector 7 Market, Malviya Nagar, Jaipur', corrAddress: '22 Gopalpura Bypass, Jaipur 302018',
        siteNumber: NEW_SITE.siteNumber, atmId: NEW_SITE.atmId, siteType: 'Full Shop', projectType: 'WLA Franchise Model', plan: 'Topaz', machineType: 'ATM',
        circle: 'RJ West', landmark: 'Opp. Sector 7 community hall', rbiCategory: 'Tier 2', latitude: '26.8530', longitude: '75.8150', tisType: 'Full TIS',
        applicantPhoto: { name: 'Sunita_Agarwal_photo.jpg', size: 118_000 }, applicantName: 'Sunita Agarwal', nearbyAtmAvailable: 'No', noNearbyAtmConfirmed: true,
        documents: [{ file: { name: 'Passport_photo.pdf', size: 90_000 } }, { file: { name: 'PAN.pdf', size: 110_000 } }],
        remarks: demo('Referred by an existing franchise; shop already rented'),
      },
    }), 201)
    eq(app.status, 'Under review', 'status')
    return `${app.appId} Under review`
  })
  await step('→ KYC pending (opens the KYC case)', async () => {
    if (app.status !== 'Under review') throw new Already(app.status)
    app = expectStatus(await as('admin', 'POST', `/onboarding/applications/${app.appId}/status`, { status: 'KYC pending', note: demo('Application complete — KYC documents requested') }), 200)
    return `${app.appId} KYC pending · case ${app.kycCaseId}`
  })
  await step('KYC: documents → review note + checklist → PAN check → resubmission requested → re-upload → approved', async () => {
    await reload()
    check(app.kycCaseId, 'no KYC case')
    let k = expectStatus(await as('ph', 'GET', `/onboarding/kyc/${app.kycCaseId}`), 200)
    if (k.status === 'Approved') throw new Already(`${k.caseId} Approved`)
    const log: string[] = []
    const addDoc = async (type: string, name: string) => {
      const f = await upload('ph', name, { purpose: 'kyc', entity: 'KycCase', ref: k.caseId }, { kind: name.endsWith('.jpg') ? 'jpg' : 'pdf' })
      k = expectStatus(await as('ph', 'POST', `/onboarding/kyc/${k.caseId}/documents`, { type, fileId: f, name }), 200)
    }
    for (const [type, name] of [['PAN Card', 'PAN_Sunita_Agarwal.jpg'], ['Aadhaar', 'Aadhaar_masked_Sunita_Agarwal.pdf'], ['Rent Agreement', 'Rent_Agreement_Shop14_Malviya_Nagar.pdf'], ['EB Bill', 'EB_Bill_Shop14_Nov2026.pdf']] as const)
      if (!k.docs.find((d: any) => d.type === type)?.versions?.length) {
        await addDoc(type, name)
        log.push(type)
      }
    const resubmitted = () => k.history?.some((h: any) => h.action === 'Resubmission requested')
    if (k.status === 'Under Verification' && !resubmitted()) {
      k = expectStatus(await as('admin', 'POST', `/onboarding/kyc/${k.caseId}/decision`, { approve: false, reason: demo('PAN card image is cropped — upload the full card, both edges visible') }), 200)
      log.push('resubmission requested')
    }
    if (k.status === 'Resubmission requested') {
      await addDoc('PAN Card', 'PAN_Sunita_Agarwal_full.jpg')
      log.push('PAN v2')
    }
    k = expectStatus(await as('ph', 'POST', `/onboarding/kyc/${k.caseId}/verify`), 200)
    log.push(`PAN check ${k.api?.panStatus} ${k.api?.nameMatch}%`)
    k = expectStatus(await as('ph', 'PATCH', `/onboarding/kyc/${k.caseId}`, { note: demo('PAN re-uploaded in full; Aadhaar masked copy with consent; rent agreement valid till 2029'), checklist: { panActive: true, aadhaarConsent: true, addressLegible: true, rentValid: true }, checkedDocs: ['PAN Card', 'Aadhaar', 'Rent Agreement'] }), 200)
    for (const type of ['PAN Card', 'Aadhaar', 'Rent Agreement', 'EB Bill']) await as('legal', 'POST', `/onboarding/kyc/${k.caseId}/document-review`, { type, status: 'Verified' })
    k = expectStatus(await as('admin', 'POST', `/onboarding/kyc/${k.caseId}/decision`, { approve: true, reason: demo('All KYC documents verified') }), 200)
    eq(k.status, 'Approved', 'KYC status')
    return `${k.caseId}: ${log.join(' → ')} → Approved`
  })
  await step('Admin approves the application → franchise (+ site) provisioned', async () => {
    await reload()
    if (app.status === 'Approved' && app.network?.frId) throw new Already(`${app.appId} → ${app.network.frId} sites [${app.network.siteIds.join(', ')}]`)
    if (app.status !== 'Approved') app = expectStatus(await as('admin', 'POST', `/onboarding/applications/${app.appId}/decision`, { decision: 'Approved', reason: demo('KYC cleared; site survey satisfactory') }), 200)
    if (!app.network?.frId) app = expectStatus(await as('admin', 'POST', `/onboarding/applications/${app.appId}/provision`), 200)
    check(app.network?.frId, 'network not provisioned')
    return `${app.appId} → ${app.network.frId} sites [${app.network.siteIds.join(', ')}]${app.network.skipped?.length ? ` skipped: ${app.network.skipped.map((s: any) => s.reason).join('; ')}` : ''}`
  })
  await step('Draft application soft-deleted (reason kept)', async () => {
    const gone = await deletedOnboarding('OnboardingApplication')
    if (gone) throw new Already(`${gone.ref}: ${gone.detail}`)
    const d = expectStatus(await as('ph', 'POST', '/onboarding/applications', { applicantName: 'Mahesh Choudhary', applicantEmail: 'mahesh.choudhary.fr@gmail.com', type: 'Franchise', submit: false, source: 'Website', form: { franchiseName: 'Choudhary Enterprises', state: 'Rajasthan', city: 'Jodhpur', contactNumber: '9460123987', remarks: demo('Enquiry from the website form') } }), 201)
    expectStatus(await as('ph', 'DELETE', `/onboarding/applications/${d.appId}`, { reason: demo('Applicant withdrew — opted for another WLA operator') }), 200)
    return `${d.appId} deleted`
  })
}

/* ─────────────────────────── biz.empOnboarding — activated hire + deleted draft ─────────────────────────── */
const EMP_EMAIL = 'pooja.saini@dexterindia.in'
async function empOnboardingFlow() {
  const step = flowRunner('biz.empOnboarding')
  let e: any
  await step('HR draft for a new Field Coordinator (project assigned)', async () => {
    const b = expectStatus(await as('ph', 'GET', `/onboarding/employees?q=${encodeURIComponent(EMP_EMAIL)}&limit=5`), 200)
    e = b.items?.find((x: any) => x.email === EMP_EMAIL)
    if (e) return `${e.onboardingId} ${e.status} (existing)`
    e = expectStatus(await as('ph', 'POST', '/onboarding/employees', {
      onboardAs: 'Contractual', fullName: 'Pooja Saini', mobile: '9351204876', email: EMP_EMAIL, dateOfJoining: daysAgo(-3), department: 'Operations', designation: 'Field Coordinator', reportingManager: 'Kiran Rao', project: 'WLA Rollout – Rajasthan',
      profile: { gender: 'Female', dob: '1997-08-21', city: 'Jaipur', qualification: 'B.Com', experienceYears: 2, bankName: 'Bank of Baroda', accountNumber: '29780100012345', ifscCode: 'BARB0MALVIY', skills: ['Site coordination', 'Excel'], note: demo('Joining after a two-year stint with a CIT agency') },
    }), 201)
    return `${e.onboardingId} Pending`
  })
  await step('Admin activates → hierarchy employee created (employeeId)', async () => {
    if (e.employeeId) throw new Already(`${e.onboardingId} ${e.status} → ${e.employeeId}`)
    e = expectStatus(await as('admin', 'POST', `/onboarding/employees/${e.onboardingId}/status`, { status: 'Active', reason: demo('Documents verified; joining confirmed') }), 200)
    check(e.employeeId, 'employeeId not set')
    return `${e.onboardingId} ${e.status} → ${e.employeeId} (project ${e.project})`
  })
  await step('Draft onboarding record soft-deleted (reason kept)', async () => {
    const gone = await deletedOnboarding('OnboardingEmployee')
    if (gone) throw new Already(`${gone.ref}: ${gone.detail}`)
    const d = expectStatus(await as('ph', 'POST', '/onboarding/employees', { onboardAs: 'Permanent', fullName: 'Rakesh Meena', mobile: '9784512063', email: 'rakesh.meena@dexterindia.in', dateOfJoining: daysAgo(-10), department: 'Projects', designation: 'Project Executive', reportingManager: 'Kiran Rao', project: 'WLA Rollout – Rajasthan' }), 201)
    expectStatus(await as('ph', 'DELETE', `/onboarding/employees/${d.onboardingId}`, { reason: demo('Candidate declined the offer') }), 200)
    return `${d.onboardingId} deleted`
  })
}

export const flows: Flows = {
  'biz.legal': legalFlow,
  'biz.legalOther': legalOtherFlow,
  'biz.projects': projectsFlow,
  'biz.install': installFlow,
  'biz.installFr': installFrFlow,
  'biz.onboarding': onboardingFlow,
  'biz.empOnboarding': empOnboardingFlow,
}
