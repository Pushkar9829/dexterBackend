import { beforeAll, describe, expect, it } from 'vitest'
import { AuditLog } from '../src/modules/audit/model.js'
import { StoredFile } from '../src/modules/files/model.js'
import { Franchise } from '../src/modules/franchises/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()

let sa: string, admin: string, ph: string, finance: string, ops: string, mis: string
beforeAll(async () => {
  ;[sa, admin, ph, finance, ops, mis] = (await Promise.all([EMAIL.superAdmin, EMAIL.admin, EMAIL.projectHead, EMAIL.finance, EMAIL.ops, EMAIL.mis].map(async (e) => (await login(e)).token))) as string[] as [string, string, string, string, string, string]
})

/** An active Franchise mapped under an MF, plus another active MF to move it to. */
async function frWithOtherMf(skip: string[] = []) {
  const frs = await Franchise.find({ tier: 'Franchise', status: 'Active', 'parent.kind': 'MF', frId: { $nin: skip } }).lean()
  for (const f of frs) {
    const other = await Franchise.findOne({ tier: 'Master', status: 'Active', frId: { $ne: f.parent.id } }).lean()
    if (other) return { f, other }
  }
  throw new Error('no franchise / MF pair in the seed')
}

describe('profile fields: validation, masking, masked echo, audit', () => {
  it('validates PAN / GSTIN / IFSC / PIN / account formats', async () => {
    const f = await Franchise.findOne({ tier: 'Franchise', status: 'Active' }).lean()
    // UAT 07.12 (a67fd16): IFSC is 4 letters + 7 letters/digits (5th char no longer has to be 0), so HDFC1234567 is valid now
    const bad = await api().patch(`${P}/franchises/${f!.frId}`).set(auth(admin)).send({ pan: 'ABC123', gstin: 'X', pin: '012345', bank: { ifsc: 'HDF01234567', accountNo: '12ab' } })
    expect(bad.status).toBe(400)
    const paths = bad.body.error?.details?.map((d: { path: string }) => d.path) ?? bad.body.details?.map((d: { path: string }) => d.path)
    expect(paths).toEqual(expect.arrayContaining(['pan', 'gstin', 'pin', 'bank.ifsc', 'bank.accountNo']))
    const mismatch = await api().patch(`${P}/franchises/${f!.frId}`).set(auth(admin)).send({ pan: 'ABCDE1234F', gstin: '09ZZZZZ9999Z1Z5' })
    expect(mismatch.status).toBe(400)
  })

  it('stores the profile, masks the account number except for Admin / Super Admin / Finance, keeps it on a masked echo', async () => {
    const f = await Franchise.findOne({ tier: 'Franchise', status: 'Active' }).lean()
    const ok = await api().patch(`${P}/franchises/${f!.frId}`).set(auth(admin)).send({ pan: 'abcde1234f', gstin: '09ABCDE1234F1Z5', registeredAddress: '12 MG Road, Lucknow', pin: '226001', bank: { name: 'HDFC Bank', ifsc: 'hdfc0001234', accountNo: '50100012345678' } })
    expect(ok.status).toBe(200)
    expect(ok.body.pan).toBe('ABCDE1234F')
    expect(ok.body.bank).toMatchObject({ name: 'HDFC Bank', ifsc: 'HDFC0001234', accountNo: '50100012345678' }) // Admin sees full

    const asPh = await api().get(`${P}/franchises/${f!.frId}`).set(auth(ph))
    expect(asPh.status).toBe(200)
    expect(asPh.body.bank.accountNo).toBe('XXXXXXXXXX5678')
    expect(asPh.body.bank.accountNoMasked).toBe(true)
    const fin = await api().get(`${P}/franchises/${f!.frId}`).set(auth(finance))
    if (fin.status === 200) expect(fin.body.bank.accountNo).toBe('50100012345678') // Finance Team sees full numbers (when it may read franchises)
    else expect(fin.status).toBe(403)
    expect((await api().get(`${P}/franchises/${f!.frId}`).set(auth(sa))).body.bank.accountNo).toBe('50100012345678')
    // list never carries the number
    const list = await api().get(`${P}/franchises`).set(auth(sa)).query({ q: f!.frId })
    expect(list.body.items[0].bank?.accountNo).toBeUndefined()

    // Project Head edits with the masked value echoed back → stored number kept; response masked
    const echo = await api().patch(`${P}/franchises/${f!.frId}`).set(auth(ph)).send({ bank: { name: 'HDFC Bank Ltd', ifsc: 'HDFC0001234', accountNo: asPh.body.bank.accountNo } })
    expect(echo.status).toBe(200)
    expect(echo.body.bank.accountNo).toBe('XXXXXXXXXX5678')
    const raw = await Franchise.findOne({ frId: f!.frId }).select('+bank.accountNo').lean()
    expect(raw!.bank).toMatchObject({ name: 'HDFC Bank Ltd', accountNo: '50100012345678' })

    // the audit snapshot never holds the full number
    const logs = await AuditLog.find({ ref: f!.frId, action: 'Franchise updated' }).lean()
    expect(logs.length).toBeGreaterThan(0)
    expect(JSON.stringify(logs)).not.toContain('50100012345678')
    expect(logs.some((l) => /Profile: .*bank\.accountNo/.test(l.detail ?? ''))).toBe(true)

    // '' clears a field
    const cleared = await api().patch(`${P}/franchises/${f!.frId}`).set(auth(admin)).send({ gstin: '', pin: '' })
    expect(cleared.status).toBe(200)
    expect(cleared.body.gstin).toBeUndefined()
    expect(cleared.body.pin).toBeUndefined()
  })
})

describe('documents with versions; NOC clears nocPending', () => {
  it('versions per type, unknown file rejected, NOC upload clears nocPending with audit', async () => {
    const f = await Franchise.findOne({ tier: 'Franchise', status: 'Active' }).lean()
    await Franchise.updateOne({ frId: f!.frId }, { $set: { nocPending: true } })
    await StoredFile.create([
      { fileId: 'FIL-TESTAGR1', originalName: 'agreement-v1.pdf', mimeType: 'application/pdf', size: 1000, storageKey: 'k1', uploadedBy: 'x' },
      { fileId: 'FIL-TESTAGR2', originalName: 'agreement-v2.pdf', mimeType: 'application/pdf', size: 2000, storageKey: 'k2', uploadedBy: 'x' },
      { fileId: 'FIL-TESTNOC1', originalName: 'noc.pdf', mimeType: 'application/pdf', size: 500, storageKey: 'k3', uploadedBy: 'x' },
    ])
    expect((await api().post(`${P}/franchises/${f!.frId}/documents`).set(auth(admin)).send({ type: 'Agreement', fileId: 'FIL-NOPE' })).status).toBe(400)
    expect((await api().post(`${P}/franchises/${f!.frId}/documents`).set(auth(mis)).send({ type: 'Agreement', fileId: 'FIL-TESTAGR1' })).status).toBe(403)
    const v1 = await api().post(`${P}/franchises/${f!.frId}/documents`).set(auth(admin)).send({ type: 'Agreement', fileId: 'FIL-TESTAGR1' })
    expect(v1.status).toBe(201)
    expect(v1.body.document).toMatchObject({ version: 1, status: 'Current', name: 'agreement-v1.pdf', uploadedByName: expect.any(String) })
    const v2 = await api().post(`${P}/franchises/${f!.frId}/documents`).set(auth(admin)).send({ type: 'Agreement', fileId: 'FIL-TESTAGR2', note: 'Renewed' })
    expect(v2.body.document.version).toBe(2)
    const noc = await api().post(`${P}/franchises/${f!.frId}/documents`).set(auth(admin)).send({ type: 'NOC', fileId: 'FIL-TESTNOC1' })
    expect(noc.status).toBe(201)
    expect(noc.body.nocCleared).toBe(true)
    expect((await Franchise.findOne({ frId: f!.frId }).lean())!.nocPending).toBe(false)
    expect(await AuditLog.exists({ ref: f!.frId, action: 'NOC uploaded — NOC pending cleared' })).toBeTruthy()

    const list = await api().get(`${P}/franchises/${f!.frId}/documents`).set(auth(ph))
    expect(list.status).toBe(200)
    const agr = list.body.items.filter((d: { type: string }) => d.type === 'Agreement')
    expect(agr.map((d: { version: number; status: string }) => `${d.version}:${d.status}`).sort()).toEqual(['1:Superseded', '2:Current'])
    expect((await StoredFile.findOne({ fileId: 'FIL-TESTAGR1' }).lean())!.entity).toBe('Franchise')
  })
})

describe('mapping change requests: Admin raises, Super Admin approves (maker-checker), applied via remap', () => {
  it('role rules, one pending per franchise, approve applies the remap, reject needs a remark', async () => {
    const { f, other } = await frWithOtherMf()
    const body = { type: 'mapping', parent: { kind: 'MF', id: other.frId }, reason: 'Territory realignment' }
    expect((await api().post(`${P}/franchises/${f.frId}/requests`).set(auth(ph)).send(body)).status).toBe(403)
    expect((await api().post(`${P}/franchises/${f.frId}/requests`).set(auth(admin)).send({ ...body, reason: 'x' })).status).toBe(400)
    const r = await api().post(`${P}/franchises/${f.frId}/requests`).set(auth(admin)).send(body)
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ type: 'mapping', status: 'Pending', fromParent: { id: f.parent.id }, toParent: { kind: 'MF', id: other.frId, name: other.name } })
    expect(r.body.requestId).toMatch(/^MCR-/)
    // second parent change while one is pending (staff remap too)
    expect((await api().post(`${P}/franchises/${f.frId}/requests`).set(auth(admin)).send({ ...body, type: 'staff-remap' })).status).toBe(409)

    // queue view with counts
    const queue = await api().get(`${P}/franchises/change-requests`).set(auth(admin)).query({ type: 'mapping', status: 'Pending' })
    expect(queue.status).toBe(200)
    expect(queue.body.items.some((x: { requestId: string }) => x.requestId === r.body.requestId)).toBe(true)
    expect(queue.body.counts.mapping.Pending).toBeGreaterThanOrEqual(1)
    expect(queue.body.rights.mapping).toMatchObject({ raise: true, decide: false })
    const byFr = await api().get(`${P}/franchises/${f.frId}/requests`).set(auth(ph))
    expect(byFr.body.items.map((x: { requestId: string }) => x.requestId)).toContain(r.body.requestId)

    // Admin cannot approve a mapping change
    expect((await api().post(`${P}/franchises/change-requests/${r.body.requestId}/approve`).set(auth(admin)).send({})).status).toBe(403)
    const ok = await api().post(`${P}/franchises/change-requests/${r.body.requestId}/approve`).set(auth(sa)).send({ remark: 'OK' })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ status: 'Approved', remark: 'OK', decidedBy: { role: 'Super Admin' } })
    const after = await Franchise.findOne({ frId: f.frId }).lean()
    expect(after!.parent.id).toBe(other.frId)
    expect(after!.mappingHistory[0]).toMatchObject({ from: { id: f.parent.id }, to: { id: other.frId }, approvedBy: expect.any(String) })
    expect((await api().post(`${P}/franchises/change-requests/${r.body.requestId}/reject`).set(auth(sa)).send({ remark: 'too late now' })).status).toBe(409)
    expect(await AuditLog.exists({ ref: f.frId, action: `Mapping change approved (${r.body.requestId})` })).toBeTruthy()
  })

  it('maker-checker: the requester cannot decide; reject records the remark and changes nothing', async () => {
    const { f, other } = await frWithOtherMf()
    const r = await api().post(`${P}/franchises/${f.frId}/requests`).set(auth(sa)).send({ type: 'mapping', parent: { kind: 'MF', id: other.frId }, reason: 'Self-raised change' })
    expect(r.status).toBe(201)
    const own = await api().post(`${P}/franchises/change-requests/${r.body.requestId}/approve`).set(auth(sa)).send({})
    expect(own.status).toBe(403)
    expect(own.body.error?.code ?? own.body.code).toBe('MAKER_CHECKER')
    expect((await api().post(`${P}/franchises/change-requests/${r.body.requestId}/reject`).set(auth(sa)).send({ remark: 'no' })).status).toBe(400)
    // the seed has one Super Admin — mark the request as raised by someone else to exercise rejection
    const { FranchiseChangeRequest } = await import('../src/modules/franchises/requests.js')
    await FranchiseChangeRequest.updateOne({ requestId: r.body.requestId }, { $set: { 'requestedBy.userId': 'someone-else' } })
    const rej = await api().post(`${P}/franchises/change-requests/${r.body.requestId}/reject`).set(auth(sa)).send({ remark: 'Not justified' })
    expect(rej.status).toBe(200)
    expect(rej.body).toMatchObject({ status: 'Rejected', remark: 'Not justified' })
    expect((await Franchise.findOne({ frId: f.frId }).lean())!.parent.id).toBe(f.parent.id)
  })

  it('stale request: parent changed after raising → approval refused', async () => {
    const { f, other } = await frWithOtherMf()
    const r = await api().post(`${P}/franchises/${f.frId}/requests`).set(auth(admin)).send({ type: 'mapping', parent: { kind: 'MF', id: other.frId }, reason: 'Stale test request' })
    expect(r.status).toBe(201)
    await Franchise.updateOne({ frId: f.frId }, { $set: { parent: { kind: 'Company', id: 'DEXTER', name: 'Dexter India (Direct Company)' } } })
    const res = await api().post(`${P}/franchises/change-requests/${r.body.requestId}/approve`).set(auth(sa)).send({})
    expect(res.status).toBe(409)
    expect(res.body.error?.code ?? res.body.code).toBe('STALE_REQUEST')
  })
})

describe('entity change requests: Admin / Super Admin decide, applied via the franchise update', () => {
  it('raise (old details kept), approve changes the entity and its history', async () => {
    const f = await Franchise.findOne({ tier: 'Franchise', status: 'Active', entity: 'Individual' }).lean()
    expect((await api().post(`${P}/franchises/${f!.frId}/requests`).set(auth(mis)).send({ type: 'entity', entity: 'Partnership', reason: 'Partner joined' })).status).toBe(403)
    expect((await api().post(`${P}/franchises/${f!.frId}/requests`).set(auth(admin)).send({ type: 'entity', entity: 'Individual', reason: 'Same entity' })).status).toBe(409)
    const r = await api().post(`${P}/franchises/${f!.frId}/requests`).set(auth(ph)).send({ type: 'entity', entity: 'Partnership', reason: 'Partner joined the business' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ fromEntity: 'Individual', toEntity: 'Partnership', oldDetails: { companyName: f!.name } })
    expect((await api().post(`${P}/franchises/change-requests/${r.body.requestId}/approve`).set(auth(ops)).send({})).status).toBe(403)
    const ok = await api().post(`${P}/franchises/change-requests/${r.body.requestId}/approve`).set(auth(admin)).send({})
    expect(ok.status).toBe(200)
    const after = await Franchise.findOne({ frId: f!.frId }).lean()
    expect(after!.entity).toBe('Partnership')
    expect(after!.entityHistory.at(-1)).toMatchObject({ from: 'Individual', to: 'Partnership' })
    const counts = (await api().get(`${P}/franchises/change-requests`).set(auth(admin)).query({ type: 'entity', status: 'Approved' })).body.counts
    expect(counts.entity.Approved).toBeGreaterThanOrEqual(1)
  })
})

describe('staff remap requests (Master Data): full master access raises, Admin / Super Admin approve', () => {
  it('raise with effective date, approve applies the remap', async () => {
    const { f, other } = await frWithOtherMf()
    const body = { type: 'staff-remap', parent: { kind: 'MF', id: other.frId }, reason: 'Team reassignment', effectiveDate: '2026-12-01' }
    expect((await api().post(`${P}/franchises/${f.frId}/requests`).set(auth(ops)).send(body)).status).toBe(403)
    const r = await api().post(`${P}/franchises/${f.frId}/requests`).set(auth(ph)).send(body)
    expect(r.status).toBe(201)
    expect(r.body.requestId).toMatch(/^SMR-/)
    expect(r.body.effectiveDate).toBe('2026-12-01')
    expect((await api().post(`${P}/franchises/change-requests/${r.body.requestId}/approve`).set(auth(ph)).send({})).status).toBe(403)
    const ok = await api().post(`${P}/franchises/change-requests/${r.body.requestId}/approve`).set(auth(admin)).send({ remark: 'Fine' })
    expect(ok.status).toBe(200)
    expect((await Franchise.findOne({ frId: f.frId }).lean())!.parent.id).toBe(other.frId)
    const q = await api().get(`${P}/franchises/change-requests`).set(auth(ph)).query({ type: 'staff-remap' })
    expect(q.status).toBe(200)
    expect(q.body.items[0]).toMatchObject({ requestId: r.body.requestId, status: 'Approved' })
    // invalid parent kind for the tier is refused at raise time
    const mf = await Franchise.findOne({ tier: 'Master', status: 'Active', frId: { $ne: other.frId } }).lean()
    const bad = await api().post(`${P}/franchises/${mf!.frId}/requests`).set(auth(ph)).send({ ...body, parent: { kind: 'Team Leader', id: 'TL-01' } })
    expect(bad.status).toBe(400)
  })
})
