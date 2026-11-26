// Shared fixtures for the Operations A tests (CBR / Cash Loading / ALF / EOD / Forecasting).
import { Site } from '../src/modules/sites/model.js'
import { EMAIL, P, api, auth, login } from './helpers.js'

export const FR = 'FR-UP-00305' // demo franchisee persona's franchise

export type Tokens = Record<'admin' | 'crm' | 'ops' | 'finance' | 'fr' | 'mis', string>
export async function loginAll(): Promise<Tokens> {
  const [admin, crm, ops, finance, fr, mis] = await Promise.all([login(EMAIL.admin), login(EMAIL.subAdmin), login(EMAIL.ops), login(EMAIL.finance), login(EMAIL.franchisee), login(EMAIL.mis)])
  return { admin: admin.token, crm: crm.token, ops: ops.token, finance: finance.token, fr: fr.token, mis: mis.token }
}

/**
 * Give the demo franchise a known set of sites (test DB only): an FFM CRM site, an SF CRM site and an FFM NCR site.
 * Returns their ATM ids plus another franchise's FFM / SF sites.
 */
export async function prepareSites() {
  const own = await Site.find({ frId: FR }).sort('siteId').lean()
  const pool = own.length >= 3 ? own : [...own, ...(await Site.find({ frId: { $ne: FR } }).sort('-siteId').limit(3 - own.length).lean())]
  const [a, b, c] = pool
  await Site.updateOne({ siteId: a!.siteId }, { frId: FR, siteType: 'FFM', machineType: 'CRM' })
  await Site.updateOne({ siteId: b!.siteId }, { frId: FR, siteType: 'SF', machineType: 'CRM' })
  await Site.updateOne({ siteId: c!.siteId }, { frId: FR, siteType: 'FFM', machineType: 'NCR' })
  const otherFfm = await Site.findOne({ frId: { $ne: FR }, siteType: 'FFM' }).sort('siteId').lean()
  const otherSf = await Site.findOne({ frId: { $ne: FR }, siteType: 'SF' }).sort('siteId').lean()
  const bm = await Site.findOne({ siteType: 'BM' }).sort('siteId').lean()
  return { ffm: a!.atmId, ffmSite: a!.siteId, sf: b!.atmId, sfSite: b!.siteId, ncr: c!.atmId, otherFfm: otherFfm!.atmId, otherSf: otherSf!.atmId, bm: bm!.atmId }
}

/** Upload a tiny PDF through the files module and return its fileId. */
export async function uploadPdf(token: string, name = 'slip.pdf') {
  const r = await api().post(`${P}/files`).set(auth(token)).attach('file', Buffer.from('%PDF-1.4\n% test document\n'), name)
  if (r.status !== 201) throw new Error(`upload failed ${r.status} ${JSON.stringify(r.body)}`)
  return r.body.fileId as string
}

export const ACK = { lang: 'Hindi', accepted: true }
export const daysAgo = (n: number) => new Date(Date.now() + 330 * 60_000 - n * 86_400_000).toISOString().slice(0, 10)
