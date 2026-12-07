// Finance spec features: approval chain config, closed-period lock, PAN franchise groups (+ Director view),
// finance dashboard KPIs, approval management queue, staff data scope and the CLF dynamic limit.
import { beforeAll, describe, expect, it } from 'vitest'
import { StoredFile } from '../src/modules/files/model.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { FranchiseGroup } from '../src/modules/finance/groups.js'
import { Site } from '../src/modules/sites/model.js'
import { User } from '../src/modules/users/model.js'
import { EMAIL, P, api, auth, login, mapSiteAccounts, useSeededDb } from './helpers.js'

useSeededDb()

let fin: string, adm: string, su: string, mis: string, fr: string, legal: string
let site: { siteId: string; atmId: string; frId: string }

beforeAll(async () => {
  const t = (await Promise.all([EMAIL.finance, EMAIL.admin, EMAIL.superAdmin, EMAIL.mis, EMAIL.franchisee, EMAIL.legal].map(async (e) => (await login(e)).token))) as string[]
  ;[fin, adm, su, mis, fr, legal] = [t[0]!, t[1]!, t[2]!, t[3]!, t[4]!, t[5]!]
  const s = (await Site.findOne({ operational: true }).sort({ siteId: -1 }).lean())!
  site = { siteId: s.siteId, atmId: s.atmId, frId: s.frId }
  await mapSiteAccounts()
  await StoredFile.create({ fileId: 'FILE-S-0001', originalName: 'slip.pdf', mimeType: 'application/pdf', size: 10, sha256: 'x', storageKey: 'k', provider: 'local', uploadedBy: 'USR-005', uploadedByName: 'Priya Nair' })
})

describe('approval chain', () => {
  it('lists the two-stage registers; only Super Admin / Admin change them; the chain decides who verifies', async () => {
    const g = await api().get(`${P}/finance/approval-chain`).set(auth(mis))
    expect(g.body.items.map((i: any) => i.key)).toEqual(['security-deposits', 'clf', 'gst-invoices'])
    expect(g.body.items[0]).toMatchObject({ verify: ['Finance Team'], approve: ['Super Admin', 'Admin'] })
    expect((await api().put(`${P}/finance/approval-chain/clf`).set(auth(fin)).send({ verify: ['Finance Team'], approve: ['Finance Team'] })).status).toBe(403)
    expect((await api().put(`${P}/finance/approval-chain/salaries`).set(auth(su)).send({ verify: ['Finance Team'], approve: ['Admin'] })).status).toBe(403)
    expect((await api().put(`${P}/finance/approval-chain/clf`).set(auth(su)).send({ verify: ['Franchisee'], approve: ['Admin'] })).status).toBe(400)
    // let MIS verify CLF: now MIS can verify, Finance cannot
    expect((await api().put(`${P}/finance/approval-chain/clf`).set(auth(su)).send({ verify: ['MIS Team'], approve: ['Super Admin', 'Admin'] })).status).toBe(200)
    const c = await api().post(`${P}/finance/clf`).set(auth(adm)).send({ atmId: site.atmId, clfStatus: '1st', clfAmount: 100000, paymentType: 'NEFT', paymentDate: '2026-11-03', settlementBank: 'Axis Indent', utr: 'CHAIN0000001', submit: true })
    expect(c.body.status).toBe('Submitted')
    expect((await api().post(`${P}/finance/clf/${c.body.recordId}/verify`).set(auth(fin)).send({})).body.error.code).toBe('APPROVAL_STAGE')
    expect((await api().post(`${P}/finance/clf/${c.body.recordId}/verify`).set(auth(mis)).send({})).status).toBe(403) // MIS lacks Finance Approve/Reject rights
    await api().put(`${P}/finance/approval-chain/clf`).set(auth(su)).send({ verify: ['Finance Team'], approve: ['Super Admin', 'Admin'] })
    expect((await api().post(`${P}/finance/clf/${c.body.recordId}/verify`).set(auth(fin)).send({})).body.status).toBe('Verified')
    // approval queue shows it at Admin, actionable for Super Admin (not the maker Admin)
    const q = await api().get(`${P}/finance/approvals`).set(auth(su))
    const it = q.body.items.find((x: any) => x.recordId === c.body.recordId)
    expect(it).toMatchObject({ stage: 'approve', canAct: true })
    const qa = await api().get(`${P}/finance/approvals`).set(auth(adm))
    expect(qa.body.items.find((x: any) => x.recordId === c.body.recordId).canAct).toBe(false)
    // the Admin rejects? not allowed — maker
    expect((await api().post(`${P}/finance/clf/${c.body.recordId}/reject`).set(auth(adm)).send({ reason: 'not mine to decide' })).body.error.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/finance/clf/${c.body.recordId}/approve`).set(auth(su)).send({})).body.status).toBe('Approved')
  })
})

describe('closed period', () => {
  it('Admin closes a month; records in it cannot be created or corrected; only Super Admin reopens', async () => {
    expect((await api().post(`${P}/finance/periods/2026-08/close`).set(auth(fin)).send({})).status).toBe(403)
    expect((await api().post(`${P}/finance/periods/2026-08/close`).set(auth(adm)).send({ reason: 'Books closed' })).body.closed).toBe(true)
    const body = { atmId: site.atmId, clfStatus: '2nd', clfAmount: 100000, paymentType: 'NEFT', paymentDate: '2026-08-20', settlementBank: 'Axis Indent', utr: 'PERIOD000001' }
    expect((await api().post(`${P}/finance/clf`).set(auth(adm)).send(body)).body.error.code).toBe('PERIOD_CLOSED')
    expect((await api().post(`${P}/finance/periods/2026-08/reopen`).set(auth(adm)).send({ reason: 'Late entry approved' })).status).toBe(403)
    expect((await api().post(`${P}/finance/periods/2026-08/reopen`).set(auth(su)).send({ reason: 'Late entry approved' })).body.closed).toBe(false)
    expect((await api().post(`${P}/finance/clf`).set(auth(adm)).send(body)).status).toBe(201)
    expect((await api().get(`${P}/finance/periods`).set(auth(mis))).body.items[0]).toMatchObject({ _id: '2026-08', closed: false })
  })
})

describe('PAN groups', () => {
  it('rebuild proposes groups by PAN; Finance verifies; SD/CLF carry the group; director sees the group summary', async () => {
    const frs = await Franchise.find({}).sort({ frId: 1 }).limit(2).lean()
    const own = (await User.findOne({ email: EMAIL.franchisee }).lean())!
    const ownFr = own.franchiseId!
    const other = frs.find((f) => f.frId !== ownFr)!
    await Franchise.updateMany({ frId: { $in: [ownFr, other.frId] } }, { $set: { pan: 'ZZZPD4321Q' } })
    const r = await api().post(`${P}/finance/groups/rebuild`).set(auth(fin))
    expect(r.body.created).toBeGreaterThan(0)
    const g = (await FranchiseGroup.findOne({ pan: 'ZZZPD4321Q' }).lean())!
    expect(g.members.sort()).toEqual([ownFr, other.frId].sort())
    expect(g.status).toBe('Pending verification')
    // not verified yet → the franchise has no group view
    expect((await api().get(`${P}/my/finance/group`).set(auth(fr))).body.group).toBeNull()
    expect((await api().post(`${P}/finance/groups/${g.groupId}/verify`).set(auth(mis)).send({ decision: 'Verified' })).status).toBe(403)
    expect((await api().post(`${P}/finance/groups/${g.groupId}/verify`).set(auth(fin)).send({ decision: 'Rejected' })).body.error.code).toBe('REASON_REQUIRED')
    // director = own franchise
    expect((await api().patch(`${P}/finance/groups/${g.groupId}/members`).set(auth(fin)).send({ members: g.members, directorFrIds: [ownFr], reason: 'Owner confirmed by call' })).body.status).toBe('Pending verification')
    expect((await api().post(`${P}/finance/groups/${g.groupId}/verify`).set(auth(fin)).send({ decision: 'Verified' })).body.status).toBe('Verified')
    const my = await api().get(`${P}/my/finance/group`).set(auth(fr))
    expect(my.body.group).toMatchObject({ groupId: g.groupId, director: true })
    expect(my.body.summary).toHaveProperty('sd')
    expect((await api().get(`${P}/finance/groups/${g.groupId}`).set(auth(mis))).body.summary.gst).toHaveProperty('outstanding')
    expect((await api().get(`${P}/my/finance/group`).set(auth(mis))).status).toBe(403)
    // a new SD on a member site carries the group id + PAN
    const ownSite = (await Site.findOne({ frId: ownFr }).lean())!
    const sd = await api().post(`${P}/finance/security-deposits`).set(auth(adm)).send({ atmId: ownSite.atmId, paymentType: 'NEFT', paymentDate: '2026-11-05', txnNumber: 'GRPSD00001', amount: 100000, depositCategory: 'Security Deposit', frBankName: 'HDFC Bank', accountHolder: 'Owner', frAccount: '123456789012', frIfsc: 'HDFC0001234', attachmentFileId: 'FILE-S-0001' })
    expect(sd.body.data).toMatchObject({ groupId: g.groupId, pan: 'ZZZPD4321Q' })
  })
})

describe('dashboard, scope and CLF limits', () => {
  it('dashboard has the 11 money KPIs', async () => {
    const d = await api().get(`${P}/finance/dashboard`).set(auth(mis))
    expect(Object.keys(d.body.kpis).sort()).toEqual(['approvedSd', 'availableClf', 'gstInvoices', 'paymentPending', 'pendingGstInvoices', 'pendingSd', 'reconciledInvoices', 'totalClf', 'totalPaid', 'totalSd', 'utilizedClf'].sort())
    expect((await api().get(`${P}/finance/dashboard`).set(auth(fr))).status).toBe(403)
  })
  it('a scoped staff user sees only the assigned franchise', async () => {
    const misUser = (await User.findOne({ email: EMAIL.mis }).lean())!
    const anySd = (await api().get(`${P}/finance/security-deposits?limit=1`).set(auth(fin))).body.items[0]
    const site = { frId: anySd.frId as string }
    expect((await api().put(`${P}/finance/scopes/${misUser.userId}`).set(auth(fin)).send({ frIds: [site.frId] })).status).toBe(403)
    expect((await api().put(`${P}/finance/scopes/${misUser.userId}`).set(auth(adm)).send({ frIds: [site.frId] })).status).toBe(200)
    const l = await api().get(`${P}/finance/security-deposits?limit=100`).set(auth(mis))
    expect(l.body.items.length).toBeGreaterThan(0)
    expect(l.body.items.every((i: any) => i.frId === site.frId)).toBe(true)
    const outside = (await api().get(`${P}/finance/security-deposits?limit=100`).set(auth(fin))).body.items.find((i: any) => i.frId !== site.frId)
    if (outside) expect((await api().get(`${P}/finance/security-deposits/${outside.recordId}`).set(auth(mis))).status).toBe(404)
    await api().put(`${P}/finance/scopes/${misUser.userId}`).set(auth(adm)).send({ frIds: [] })
  })
  it('CLF limits come from approved CLF on Self Funding sites; approval logs the change', async () => {
    const sf = await Site.findOne({ siteType: 'SF' }).lean()
    if (!sf) return
    const before = (await api().get(`${P}/finance/clf-limits?frId=${sf.frId}`).set(auth(mis))).body.items[0]?.limit ?? 0
    const c = await api().post(`${P}/finance/clf`).set(auth(adm)).send({ atmId: sf.atmId, clfStatus: '3rd', clfAmount: 250000, paymentType: 'NEFT', paymentDate: '2026-11-06', settlementBank: 'Axis Indent', utr: 'LIMIT0000001', submit: true })
    expect(c.body.data.siteFundingType).toBe('Self Funding')
    await api().post(`${P}/finance/clf/${c.body.recordId}/verify`).set(auth(fin)).send({})
    expect((await api().post(`${P}/finance/clf/${c.body.recordId}/approve`).set(auth(su)).send({})).body.status).toBe('Approved')
    const after = (await api().get(`${P}/finance/clf-limits?frId=${sf.frId}`).set(auth(mis))).body.items[0]
    expect(after.limit).toBe(before + 250000)
    const log = await api().get(`${P}/finance/clf-limits/${sf.frId}/log`).set(auth(mis))
    expect(log.body.items[0]).toMatchObject({ newLimit: before + 250000, reason: 'CLF approved' })
  })
})
