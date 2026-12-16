import { Router } from 'express'
import { z } from 'zod'
import { forbidden, notFound } from '../../lib/errors.js'
import { paginate, paginationQuery, textFilter } from '../../lib/pagination.js'
import { validate } from '../../lib/validate.js'
import { scopeFilter } from '../../middleware/rbac.js'
import { Franchise } from '../franchises/model.js'
import { Site } from '../sites/model.js'

/**
 * Franchise self-service (the data a Franchisee may see on the portal / mobile app).
 * Everything is filtered by the caller's data scope: a Franchisee only gets its own franchise.
 */
export const myRouter = Router()

const SELF_SITE_FIELDS = { _id: 0, siteId: 1, atmId: 1, projectId: 1, frId: 1, siteType: 1, machineType: 1, location: 1, address: 1, state: 1, district: 1, pin: 1, operational: 1, installation: 1, monthlyTxns: 1, 'engineer.name': 1, 'engineer.mobile': 1, 'manager.name': 1, 'manager.mobile': 1, 'manager.email': 1, 'steps.sdMapping.status': 1 } as const // SD step: franchise app Step 1 "SD Status"

myRouter.use((req, _res, next) => {
  if (!(req.auth!.ownFranchiseOnly ?? req.auth!.role === 'Franchisee')) throw forbidden('Self-service endpoints are for franchise users', 'FRANCHISEE_ONLY')
  next()
})

myRouter.get('/franchise', async (req, res) => {
  const f = await Franchise.findOne(await scopeFilter(req, 'frId'), { _id: 0, frId: 1, name: 1, tier: 1, code: 1, state: 1, city: 1, atms: 1, kyc: 1, status: 1, parent: 1, agreementNo: 1, agreementValidTill: 1, reportingManager: 1 }).lean()
  if (!f) throw notFound('Franchise')
  res.json(f)
})
myRouter.get('/sites', validate({ query: paginationQuery }), async (req, res) => {
  const q = req.valid.query
  res.json(await paginate(Site, { ...(await scopeFilter(req, 'frId')), ...textFilter(q.q, ['siteId', 'atmId', 'location']) }, q, { defaultSort: 'siteId', projection: SELF_SITE_FIELDS as any }))
})
/** Show only the last 4 digits of a bank account number. */
export const maskAccountNo = (n?: string) => (n ? `${'•'.repeat(Math.max(4, n.length - 4))}${n.slice(-4)}` : '')

/**
 * The franchise's own bank mappings per site: settlement / WLA account and payout account (§8 Accounts screens).
 * Account numbers are masked to the last 4 digits; the full numbers stay with Finance.
 */
myRouter.get('/accounts', async (req, res) => {
  const sites = await Site.find(await scopeFilter(req, 'frId'), { _id: 0, siteId: 1, atmId: 1, account: 1, payout: 1, payoutRequest: 1 }).sort({ siteId: 1 }).limit(500).lean()
  res.json({
    items: sites.map((s) => ({
      siteId: s.siteId,
      atmId: s.atmId,
      account: s.account ? { type: s.account.type, bank: s.account.bank, holder: s.account.holder, accountNo: maskAccountNo(s.account.accountNo), ifsc: s.account.ifsc, branch: s.account.branch, mappedOn: s.account.mappedOn, approval: s.account.approval, settlement: s.account.settlement } : null,
      payout: s.payout ? { bank: s.payout.bank, accountNo: maskAccountNo(s.payout.accountNo), ifsc: s.payout.ifsc, status: s.payout.status } : null,
      payoutChangePending: !!s.payoutRequest,
    })),
  })
})
/**
 * The franchise's own end-to-end journey (franchise app "Site Journey"): registration + KYC → LOI / legal → accounts →
 * SD / CLF → installation → Apna App → operations handover, one entry per site. Read-only; every value is derived by the
 * same code as the CRM lifecycle dashboard (sites/lifecycle.ts), so the app never shows a different status.
 * Staff-only details (task owners, Apna App password, bank account numbers) are left out.
 */
myRouter.get('/lifecycle', async (req, res) => {
  const frId = req.auth!.franchiseId
  if (!frId) throw notFound('Franchise')
  const { lifecycleRows, LOI_STAGES, CLF_CHAIN } = await import('../sites/lifecycle.js')
  const { OnboardingApplication, KycCase } = await import('../onboarding/model.js')
  const { ApnaApp } = await import('../apnaapp/model.js')
  const { SiteInstallation } = await import('../projects/model.js')
  const [rows, sites, apps] = await Promise.all([
    lifecycleRows({ frId }),
    Site.find({ frId }, { _id: 0, siteId: 1, atmId: 1, location: 1, district: 1, state: 1, legal: 1, account: 1, payout: 1, payoutRequest: 1, cashRegister: 1, handover: 1, 'steps.sdMapping.status': 1 }).sort({ siteId: 1 }).lean(),
    OnboardingApplication.find({ 'network.frId': frId }, { _id: 0, appId: 1, status: 1, createdAt: 1, kycCaseId: 1, decision: 1, adminApproval: 1, 'gst.status': 1, 'network.at': 1, 'network.siteIds': 1 }).sort({ createdAt: 1 }).lean(),
  ])
  const ids = sites.map((s) => s.siteId)
  const { financeModel } = await import('../finance/engine.js')
  const [kycs, apnas, installs, clfs] = await Promise.all([
    KycCase.find({ $or: [{ franchiseId: frId }, { caseId: { $in: apps.map((a) => a.kycCaseId).filter(Boolean) } }] }, { _id: 0, caseId: 1, status: 1, submittedAt: 1, 'decision.at': 1, 'docs.type': 1, 'docs.review.status': 1, 'docs.review.reason': 1 }).lean(),
    ApnaApp.find({ atmId: { $in: sites.map((s) => s.atmId).filter(Boolean) } }, { _id: 0, atmId: 1, userId: 1, sharedStatus: 1, createdAt: 1 }).lean(),
    SiteInstallation.find({ siteId: { $in: ids } }, { _id: 0, siteId: 1, installId: 1, status: 1, approval: 1, locked: 1, approvedAt: 1, 'completion.pct': 1, startedAt: 1 }).sort({ startedAt: -1 }).lean(),
    financeModel<Record<string, unknown>>('clf').find({ siteId: { $in: ids } }, { _id: 0, recordId: 1, siteId: 1, status: 1, data: 1, createdAt: 1 }).sort({ createdAt: -1 }).lean<{ recordId: string; siteId: string; status: string; data: Record<string, any>; createdAt?: Date }[]>(),
  ])
  const app = apps[0]
  const kyc = kycs.find((k) => k.caseId === app?.kycCaseId) ?? kycs[0]
  const iso = (d?: Date | string | null) => (d ? new Date(d).toISOString() : undefined)
  const items = sites.map((s) => {
    const r = rows.find((x) => x.siteId === s.siteId)
    const inst = installs.find((i) => i.siteId === s.siteId) as Record<string, any> | undefined
    const apna = s.atmId ? apnas.find((a) => a.atmId === s.atmId) : undefined
    const legal = Object.fromEntries((['LOI', 'Agreement', 'Affidavit', 'KYC', 'PVC'] as const).map((k) => [k, { upload: s.legal?.[k]?.upload ?? 'Pending', verification: s.legal?.[k]?.verification ?? 'Pending', final: s.legal?.[k]?.final ?? 'Pending' }]))
    const h = s.handover
    return {
      siteId: s.siteId,
      atmId: s.atmId || '',
      location: [s.location, s.district, s.state].filter(Boolean).join(', '),
      status: r?.status ?? 'Mapping Pending',
      cells: r ? { loi: r.loi, legal: r.legal, settlement: r.settlement, payout: r.payout, clf: r.clf, project: r.project, firstTxn: r.firstTxn, handover: r.handover } : null,
      loiStage: r?.loiStage ?? 'LOI Pending',
      loiStages: LOI_STAGES,
      clfStage: r?.clfStage ?? 'CLF Pending',
      clfStages: CLF_CHAIN,
      legal,
      accounts: {
        settlement: s.account ? { bank: s.account.bank, type: s.account.type, approval: s.account.approval ?? 'Pending', mappedOn: s.account.mappedOn } : null,
        payout: s.payout ? { bank: s.payout.bank, status: s.payout.status } : null,
        payoutChangePending: !!s.payoutRequest,
      },
      sd: s.steps?.sdMapping?.status ?? 'Not Started',
      installation: inst ? { installId: inst.installId, status: inst.status, approval: inst.approval, locked: !!inst.locked, approvedAt: iso(inst.approvedAt), pct: inst.completion?.pct ?? 0 } : null,
      apnaApp: apna ? { registered: true, userId: apna.userId, sharedStatus: apna.sharedStatus, at: iso(apna.createdAt) } : { registered: false },
      clf: clfs.filter((c) => c.siteId === s.siteId).map((c) => ({ recordId: c.recordId, status: c.status, amount: Number(c.data.amount ?? c.data.clfAmount ?? c.data.fundAmount ?? 0) || undefined, utr: c.data.utr, paymentDate: c.data.paymentDate, at: iso(c.createdAt) })),
      cashRegister: s.cashRegister ? { mappedAt: iso(s.cashRegister.mappedAt) } : null,
      handover: h ? { status: h.status ?? 'Pending', operationsExecutive: h.operationsExecutive, assignedAt: iso(h.assignedAt), takenOverAt: iso(h.takenOverAt), checklist: h.checklist ?? {} } : null,
      openTasks: r?.tasks.open ?? 0,
    }
  })
  res.json({
    frId,
    application: app ? { appId: app.appId, status: app.status, submittedAt: iso(app.createdAt), adminApprovedAt: iso(app.adminApproval?.at), approvedAt: iso(app.decision?.at), franchiseCreatedAt: iso(app.network?.at), gst: app.gst?.status ?? 'Pending' } : null,
    kyc: kyc ? { caseId: kyc.caseId, status: kyc.status, submittedAt: iso(kyc.submittedAt), decidedAt: iso(kyc.decision?.at), docs: (kyc.docs ?? []).map((d) => ({ type: d.type, review: d.review?.status ?? 'Pending', reason: d.review?.reason })) } : null,
    items,
  })
})

myRouter.get('/sites/:siteId', validate({ params: z.object({ siteId: z.string().max(40) }) }), async (req, res) => {
  const s = await Site.findOne({ siteId: req.valid.params.siteId, ...(await scopeFilter(req, 'frId')) }, SELF_SITE_FIELDS as any).lean()
  if (!s) throw notFound('Site')
  res.json(s)
})
