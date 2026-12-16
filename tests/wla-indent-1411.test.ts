// Client spec "Final Draft for Web CRM – 14.11.2026": Operations › WLA Indent — save → submit → approve → issue → withdraw,
// denominations, rights (matrix module "WLA Indent"), maker-checker, history, list / tiles / export and the CBR reference.
import { beforeAll, describe, expect, it } from 'vitest'
import { P, api, auth, useSeededDb } from './helpers.js'
import { FR, loginAll, prepareSites, type Tokens } from './operations-a.fixtures.js'
import { OpsPermission } from '../src/modules/rbac/model.js'
import { defaultOpsMatrix } from '../src/modules/rbac/defaults.js'

useSeededDb()

const DAY = '2026-12-10'
let t: Tokens
let s: Awaited<ReturnType<typeof prepareSites>>
beforeAll(async () => {
  s = await prepareSites()
  t = await loginAll()
})

describe('WLA Indent', () => {
  let id: string
  it('looks up the ATM and saves a draft with denominations (amount = notes total)', async () => {
    const look = await api().get(`${P}/wla-indents/lookup/${s.ffm}`).set(auth(t.ops))
    expect(look.status).toBe(200)
    expect(look.body).toMatchObject({ atmId: s.ffm, frId: FR, wla: 'HPY' })
    const a = await api().post(`${P}/wla-indents`).set(auth(t.ops)).send({ atmOrSite: s.ffm.toLowerCase(), indentDate: DAY, denominations: { d100: 10, d200: 5, d500: 20 }, remarks: 'Weekend load' })
    expect(a.status).toBe(201)
    expect(a.body).toMatchObject({ atmId: s.ffm, status: 'Draft', indentAmountPaise: (1000 + 1000 + 10000) * 100, wla: 'HPY', indentDate: DAY })
    expect(a.body.indentId).toMatch(/^WIND/)
    expect(a.body.requestedBy).toBeTruthy()
    id = a.body.indentId
    // amount that does not match the notes / no amount at all / same ATM + date twice / unknown ATM
    expect((await api().post(`${P}/wla-indents`).set(auth(t.ops)).send({ atmOrSite: s.sf, indentDate: DAY, indentAmountPaise: 100, denominations: { d100: 1, d200: 0, d500: 0 } })).body.error.code).toBe('DENOMINATION_MISMATCH')
    expect((await api().post(`${P}/wla-indents`).set(auth(t.ops)).send({ atmOrSite: s.sf, indentDate: DAY })).body.error.code).toBe('AMOUNT_REQUIRED')
    expect((await api().post(`${P}/wla-indents`).set(auth(t.crm)).send({ atmOrSite: s.ffm, indentDate: DAY, indentAmountPaise: 500000 })).body.error.code).toBe('INDENT_EXISTS')
    expect((await api().post(`${P}/wla-indents`).set(auth(t.ops)).send({ atmOrSite: 'NOPE0001', indentAmountPaise: 100 })).body.error.code).toBe('SITE_NOT_FOUND')
  })

  it('edits the draft (history kept), then submit → Raised; raised indents are not edited', async () => {
    const e = await api().patch(`${P}/wla-indents/${id}`).set(auth(t.ops)).send({ denominations: { d100: 0, d200: 0, d500: 40 }, referenceNo: 'HPY/IND/77' })
    expect(e.status).toBe(200)
    expect(e.body).toMatchObject({ indentAmountPaise: 2000000, referenceNo: 'HPY/IND/77' })
    const sub = await api().post(`${P}/wla-indents/${id}/submit`).set(auth(t.ops))
    expect(sub.status).toBe(200)
    expect(sub.body.status).toBe('Raised')
    expect((await api().patch(`${P}/wla-indents/${id}`).set(auth(t.ops)).send({ remarks: 'x' })).body.error.code).toBe('INVALID_STATE')
    const one = await api().get(`${P}/wla-indents/${id}`).set(auth(t.finance))
    expect(one.body.history.map((h: any) => h.text)).toEqual(expect.arrayContaining([expect.stringContaining('Edited'), expect.stringContaining('Submitted')]))
    expect(one.body.history.find((h: any) => h.text.startsWith('Edited')).diff).toEqual(expect.arrayContaining([{ field: 'indentAmountPaise', from: 1200000, to: 2000000 }]))
  })

  it('rights: Finance reviews but cannot approve / create; the maker cannot approve; Admin approves', async () => {
    expect((await api().post(`${P}/wla-indents`).set(auth(t.finance)).send({ atmOrSite: s.sf, indentAmountPaise: 100 })).status).toBe(403)
    expect((await api().post(`${P}/wla-indents/${id}/approve`).set(auth(t.finance)).send({})).status).toBe(403)
    const rv = await api().post(`${P}/wla-indents/${id}/review`).set(auth(t.finance)).send({ note: 'Balance checked' })
    expect(rv.status).toBe(200)
    expect(rv.body.reviewNote).toBe('Balance checked')
    expect((await api().post(`${P}/wla-indents/${id}/issue`).set(auth(t.ops)).send({ issuedAmountPaise: 100 })).body.error.code).toBe('INVALID_STATE')
    const ap = await api().post(`${P}/wla-indents/${id}/approve`).set(auth(t.admin)).send({ note: 'ok' })
    expect(ap.status).toBe(200)
    expect(ap.body).toMatchObject({ status: 'Approved', approvedByName: expect.any(String) })
    expect((await api().get(`${P}/wla-indents`).set(auth(t.fr))).status).toBe(403)
    // CRM raises, Admin rejects; editing a rejected indent sends it back to Draft
    const c = await api().post(`${P}/wla-indents`).set(auth(t.crm)).send({ atmOrSite: s.sf, indentDate: DAY, indentAmountPaise: 300000, submit: true })
    expect(c.status).toBe(201)
    expect(c.body.status).toBe('Raised')
    expect((await api().post(`${P}/wla-indents/${c.body.indentId}/approve`).set(auth(t.crm)).send({})).status).toBe(403)
    const rj = await api().post(`${P}/wla-indents/${c.body.indentId}/reject`).set(auth(t.finance)).send({ reason: 'Duplicate request' })
    expect(rj.status).toBe(200)
    expect(rj.body).toMatchObject({ status: 'Rejected', rejectReason: 'Duplicate request' })
    const back = await api().patch(`${P}/wla-indents/${c.body.indentId}`).set(auth(t.crm)).send({ indentAmountPaise: 250000 })
    expect(back.body.status).toBe('Draft')
  })

  it('Operations issues (≤ indent) and records the withdrawal (≤ issued); CBR reference lists it', async () => {
    expect((await api().post(`${P}/wla-indents/${id}/issue`).set(auth(t.crm)).send({ issuedAmountPaise: 100 })).status).toBe(403)
    expect((await api().post(`${P}/wla-indents/${id}/issue`).set(auth(t.ops)).send({ issuedAmountPaise: 9_000_000 })).body.error.code).toBe('ISSUED_ABOVE_INDENT')
    const is = await api().post(`${P}/wla-indents/${id}/issue`).set(auth(t.ops)).send({ issuedAmountPaise: 1_800_000, issuedDate: '2026-12-11' })
    expect(is.status).toBe(200)
    expect(is.body).toMatchObject({ status: 'Issued', issuedAmountPaise: 1_800_000, issuedDate: '2026-12-11' })
    expect((await api().post(`${P}/wla-indents/${id}/withdraw`).set(auth(t.ops)).send({ withdrawnAmountPaise: 2_000_000 })).body.error.code).toBe('WITHDRAWN_ABOVE_ISSUED')
    const wd = await api().post(`${P}/wla-indents/${id}/withdraw`).set(auth(t.ops)).send({ withdrawnAmountPaise: 500_000, withdrawnDate: '2026-12-12' })
    expect(wd.body).toMatchObject({ status: 'Withdrawn', withdrawnAmountPaise: 500_000 })
    const ref = await api().get(`${P}/wla-indents/for-cbr?atmId=${s.ffm}&date=${DAY}`).set(auth(t.crm))
    expect(ref.status).toBe(200)
    expect(ref.body.items).toEqual([expect.objectContaining({ indentId: id, status: 'Withdrawn', issuedAmountPaise: 1_800_000, withdrawnAmountPaise: 500_000 })])
    // the SF draft is not a CBR reference
    expect((await api().get(`${P}/wla-indents/for-cbr?atmId=${s.sf}&date=${DAY}`).set(auth(t.crm))).body.items).toEqual([])
  })

  it('list with tiles, filters and export; matrix row read from defaults when not stored', async () => {
    const l = await api().get(`${P}/wla-indents?from=${DAY}&to=${DAY}`).set(auth(t.finance))
    expect(l.status).toBe(200)
    expect(l.body.total).toBe(2)
    expect(l.body.tiles.counts).toMatchObject({ Withdrawn: 1, Draft: 1 })
    expect(l.body.tiles.issuedPaise).toBe(1_800_000)
    expect((await api().get(`${P}/wla-indents?status=Withdrawn`).set(auth(t.finance))).body.items.map((r: any) => r.indentId)).toEqual([id])
    expect((await api().get(`${P}/wla-indents?q=HPY%2FIND`).set(auth(t.finance))).body.total).toBe(1)
    const csv = await api().get(`${P}/wla-indents/export?format=csv`).set(auth(t.ops))
    expect(csv.status).toBe(200)
    expect(csv.text.split('\r\n')[0]).toBe('S.N.,Indent No.,Indent Date,ATM ID,Site ID,FR Name,WLA,Indent Amount (₹),₹100 notes,₹200 notes,₹500 notes,Requested By,Status,Issued Amount (₹),Issued Date,Withdrawn Amount (₹),Reference No.,Remarks')
    expect(csv.text).toContain(',20000,0,0,40,')
    const xlsx = await api().get(`${P}/wla-indents/export?format=xlsx`).set(auth(t.ops)).buffer(true)
    expect(xlsx.headers['content-type']).toContain('spreadsheetml')

    const doc = await OpsPermission.findById('default').lean()
    const matrix = { ...doc!.matrix }
    delete matrix['WLA Indent']
    await OpsPermission.updateOne({ _id: 'default' }, { $set: { matrix } })
    const perms = await api().get(`${P}/ops-permissions`).set(auth(t.admin))
    expect(perms.body.matrix['WLA Indent']).toEqual(defaultOpsMatrix()['WLA Indent'])
    expect(perms.body.matrix['WLA Indent']).toMatchObject({ Franchise: [], 'CRM Executive': ['View', 'Create'], 'Finance Executive': ['View', 'Review'], 'Operations Executive': ['View', 'Create', 'Process'], Admin: ['Approve', 'Control'] })
    expect((await api().get(`${P}/wla-indents`).set(auth(t.crm))).status).toBe(200)
  })
})
