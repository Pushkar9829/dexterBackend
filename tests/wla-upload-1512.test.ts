// Client 15.12.2026: WLA statement upload "not working" — the current month and a site without an approved account
// mapping no longer block (they stay as review notes); a future month still blocks; PDF only.
import { beforeAll, describe, expect, it } from 'vitest'
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login, useSeededDb } from './helpers.js'

useSeededDb()
let crm: string
beforeAll(async () => {
  crm = (await login(EMAIL.subAdmin)).token
})
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1')
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)])
const up = async (buf: Buffer, name: string) => (await api().post(`${P}/files`).set(auth(crm)).attach('file', buf, name)).body.fileId as string
const ym = (d: Date) => d.toISOString().slice(0, 7)

describe('WLA upload rules (15.12.2026)', () => {
  it('current month + no approved account mapping uploads; future month and non-PDF are refused', async () => {
    const site = (await Site.findOne({ atmId: { $nin: [null, ''] }, 'account.approval': { $ne: 'Approved' } }).lean()) ?? (await Site.findOne({ atmId: { $nin: [null, ''] } }).lean())!
    const now = new Date()
    const ok = await api().post(`${P}/wla-statements`).set(auth(crm)).send({ site: site.siteId, period: ym(now), fileId: await up(PDF, 'wla.pdf'), readable: true })
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1))
    const fut = await api().post(`${P}/wla-statements`).set(auth(crm)).send({ site: site.siteId, period: ym(next), fileId: await up(PDF, 'wla2.pdf'), readable: true })
    expect(fut.body.error?.code).toBe('WLA_CHECKS_FAILED')
    const png = await up(PNG, 'wla.png')
    if (png) {
      const r = await api().post(`${P}/wla-statements`).set(auth(crm)).send({ site: site.siteId, period: '2026-01', fileId: png, readable: true })
      expect(r.body.error?.code).toBe('WLA_CHECKS_FAILED')
      expect(r.body.error.message).toMatch(/File type/)
    }
  })
})
