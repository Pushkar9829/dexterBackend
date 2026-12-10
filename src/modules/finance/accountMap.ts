// Core account mapping (UAT 07.12.2026 §9–§10): per ATM site, the franchise saving account, the settlement account,
// the WLA account and the payout account in one place. SD / CLF forms auto-fill from it, SD / CLF cannot go to
// approval without it, and the franchise record shows one master row per site (§8). Also the IFSC look-up (§6).
import { Router } from 'express'
import { z } from 'zod'
import { badRequest } from '../../lib/errors.js'
import { validate } from '../../lib/validate.js'
import { requireRight } from '../../middleware/rbac.js'
import { Franchise } from '../franchises/model.js'
import { Site } from '../sites/model.js'
import { financeModel } from './engine.js'

type Acc = { bank?: string; holder?: string; accountNo?: string; ifsc?: string; branch?: string; status?: string; recordId?: string; source: string }
export type SiteAccounts = {
  siteId: string
  atmId: string
  frId: string
  frName?: string
  frMobile?: string
  frEmail?: string
  plan?: string
  saving?: Acc
  settlement?: Acc
  wla?: Acc
  payout?: Acc
  /** what is still missing before SD / CLF can go to approval */
  missing: string[]
}

const FR_FIELDS = { _id: 0, frId: 1, name: 1, contactMobile: 1, contactEmail: 1, 'bank.name': 1, 'bank.ifsc': 1, 'bank.accountNo': 1 }
const has = (a?: Acc) => !!a?.accountNo
async function accountsFor(site: any, fr?: any): Promise<SiteAccounts> {
  const f: any = fr ?? (await Franchise.findOne({ frId: site.frId }, FR_FIELDS).lean())
  const wlaRec: any = await financeModel<any>('settlement-mappings')
    .findOne({ siteId: site.siteId, status: 'Approved', 'data.mappingType': 'WLA' }, { recordId: 1, data: 1 })
    .sort({ 'data.effectiveDate': -1, updatedAt: -1 })
    .lean()
  const acc = site.account
  const out: SiteAccounts = {
    siteId: site.siteId,
    atmId: site.atmId,
    frId: site.frId,
    frName: f?.name,
    frMobile: f?.contactMobile,
    frEmail: f?.contactEmail,
    plan: site.plan,
    saving: f?.bank?.accountNo ? { bank: f.bank.name, holder: f.name, accountNo: f.bank.accountNo, ifsc: f.bank.ifsc, source: 'Franchise profile' } : undefined,
    settlement: acc?.accountNo ? { bank: acc.bank, holder: acc.holder, accountNo: acc.accountNo, ifsc: acc.ifsc, branch: acc.branch, status: acc.approval ?? acc.settlement, source: `Site Master (${acc.type ?? 'settlement'})` } : undefined,
    wla: wlaRec ? { bank: wlaRec.data.bankName, holder: wlaRec.data.nameAsPerBank, accountNo: wlaRec.data.accountNumber, ifsc: wlaRec.data.ifscCode, status: 'Approved', recordId: wlaRec.recordId, source: 'WLA account mapping' } : undefined,
    payout: site.payout?.accountNo ? { bank: site.payout.bank, accountNo: site.payout.accountNo, ifsc: site.payout.ifsc, status: site.payout.status, source: 'Payout account mapping' } : undefined,
    missing: [],
  }
  if (!has(out.wla)) out.missing.push('WLA account')
  if (!has(out.payout) || out.payout?.status !== 'Mapped') out.missing.push('Payout account')
  return out
}

const SITE_FIELDS = { _id: 0, siteId: 1, atmId: 1, frId: 1, plan: 1, account: 1, payout: 1 }
export async function siteAccounts(ref: { atmId?: string; siteId?: string }) {
  const site = ref.atmId ? await Site.findOne({ atmId: ref.atmId.trim().toUpperCase() }, SITE_FIELDS).lean() : await Site.findOne({ siteId: String(ref.siteId).trim() }, SITE_FIELDS).lean()
  return site ? accountsFor(site) : null
}

/** SD / CLF cannot go to approval before the site's WLA and payout accounts are mapped (§10). */
export async function requireAccountMapping(siteId: string | undefined, what: string) {
  if (!siteId) return
  const a = await siteAccounts({ siteId })
  if (a && a.missing.length)
    throw badRequest(`Map the ${a.missing.join(' and ')} of site ${a.siteId} (ATM ${a.atmId || 'not assigned yet'}) before submitting this ${what}. Finance & Accounts › Settlement account / Payout account.`, { missing: a.missing }, 'ACCOUNT_MAPPING_REQUIRED')
}

/** Site-wise master record of a franchise (§8): accounts + SD + CLF per site, never mixed between sites. */
export async function franchiseSiteMaster(frId: string) {
  const fr = await Franchise.findOne({ frId }, FR_FIELDS).lean()
  const sites = await Site.find({ frId }, SITE_FIELDS).sort({ siteId: 1 }).lean()
  const ids = sites.map((s) => s.siteId)
  const [sdRows, clfRows] = await Promise.all([
    financeModel<any>('security-deposits').find({ siteId: { $in: ids }, status: { $ne: 'Rejected' } }, { siteId: 1, status: 1, data: 1 }).lean(),
    financeModel<any>('clf').find({ siteId: { $in: ids }, status: { $ne: 'Rejected' } }, { siteId: 1, status: 1, data: 1 }).lean(),
  ])
  const rows = []
  for (const s of sites) {
    const sd = sdRows.filter((r: any) => r.siteId === s.siteId)
    const clf = clfRows.filter((r: any) => r.siteId === s.siteId)
    const ok = (r: any) => r.status === 'Approved'
    const required = Math.max(0, ...sd.map((r: any) => Number(r.data.requiredSd) || 0))
    const received = sd.filter(ok).reduce((a: number, r: any) => a + (Number(r.data.amount) || 0), 0)
    const refunded = sd.filter((r: any) => ok(r) && r.data.sdStatus === 'Refunded').reduce((a: number, r: any) => a + (Number(r.data.refund?.amount) || 0), 0)
    rows.push({
      ...(await accountsFor(s, fr)),
      sd: { required, received, refunded, pending: Math.max(0, required - (received - refunded)), waiting: sd.filter((r: any) => !ok(r)).length, entries: sd.length },
      clf: { count: clf.filter(ok).length, total: clf.filter(ok).reduce((a: number, r: any) => a + (Number(r.data.clfAmount) || 0), 0), waiting: clf.filter((r: any) => !ok(r)).length },
    })
  }
  return { frId, frName: fr?.name, sites: rows }
}

// ── IFSC look-up (free Razorpay IFSC data, cached) ──────────────────────
export type IfscInfo = { ifsc: string; bank?: string; branch?: string; address?: string; city?: string; district?: string; state?: string; micr?: string }
const ifscCache = new Map<string, { at: number; v: IfscInfo | null }>()
export async function lookupIfsc(code: string): Promise<IfscInfo | null> {
  const ifsc = code.trim().toUpperCase()
  const hit = ifscCache.get(ifsc)
  if (hit && Date.now() - hit.at < 7 * 864e5) return hit.v
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), 6000)
  try {
    const r = await fetch(`https://ifsc.razorpay.com/${encodeURIComponent(ifsc)}`, { signal: ctl.signal })
    if (r.status === 404) {
      ifscCache.set(ifsc, { at: Date.now(), v: null })
      return null
    }
    if (!r.ok) throw new Error(`IFSC service ${r.status}`)
    const j: any = await r.json()
    const v: IfscInfo = { ifsc, bank: j.BANK, branch: j.BRANCH, address: j.ADDRESS, city: j.CITY, district: j.DISTRICT, state: j.STATE, micr: j.MICR || undefined }
    ifscCache.set(ifsc, { at: Date.now(), v })
    return v
  } finally {
    clearTimeout(t)
  }
}

export function accountMapRouter() {
  const r = Router()
  r.get('/site-accounts', requireRight('Finance', 'View'), validate({ query: z.object({ atmId: z.string().trim().min(3).optional(), siteId: z.string().trim().min(3).optional() }) }), async (req, res) => {
    const q = req.valid.query as { atmId?: string; siteId?: string }
    if (!q.atmId && !q.siteId) throw badRequest('atmId or siteId is required')
    const a = await siteAccounts(q)
    if (!a) throw badRequest(`${q.atmId ?? q.siteId} is not in the Site Master`, q, 'UNMAPPED_SITE')
    res.json(a)
  })
  r.get('/site-master/:frId', requireRight('Finance', 'View'), async (req, res) => {
    res.json(await franchiseSiteMaster(String(req.params.frId)))
  })
  return r
}
/** IFSC → bank / branch, for every signed-in staff user (forms across modules). */
export function ifscRouter() {
  const r = Router()
  r.get('/:ifsc', async (req, res) => {
    const code = String(req.params.ifsc).trim().toUpperCase()
    if (!/^[A-Z]{4}[A-Z0-9]{7}$/.test(code)) throw badRequest('IFSC: 11 characters (4 letters + 7 letters or digits)', undefined, 'IFSC_FORMAT')
    try {
      const v = await lookupIfsc(code)
      res.json(v ? { found: true, ...v } : { found: false, ifsc: code })
    } catch {
      res.json({ found: false, ifsc: code, unavailable: true })
    }
  })
  return r
}
