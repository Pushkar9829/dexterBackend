// /settings/company — read by any signed-in staff user (mounted behind blockFranchisee); replaced by Super Admin / Admin
// only (the same guard as the security policy).
import { limitedTo, requireAccess } from '../access/enforce.js'
import { Router } from 'express'
import { z } from 'zod'
import { validate } from '../../lib/validate.js'
import { IFSC_RE, PAN_RE } from '../finance/shared.js'
import { ACCOUNT_PURPOSES } from './model.js'
import { getCompanySettings, updateCompanySettings, view } from './service.js'

export const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/
const text = (max: number) => z.string().trim().max(max)
const upper = (re: RegExp, msg: string) => z.string().trim().toUpperCase().regex(re, msg)

const account = z
  .object({
    bank: text(80).default(''),
    accountName: text(80).min(2, 'Account name: at least 2 characters'),
    accountNo: z.string().trim().regex(/^\d{6,18}$/, 'Account number: 6-18 digits'),
    ifsc: z.string().trim().toUpperCase().refine((v) => v === '' || IFSC_RE.test(v), 'IFSC: 11 characters (4 letters + 7 letters or digits)').default(''),
    purpose: z.enum(ACCOUNT_PURPOSES),
  })
  .strict()

const fy = z.string().regex(/^\d{4}-\d{2}$/, 'Financial year like 2026-27').refine((v) => (Number(v.slice(0, 4)) + 1) % 100 === Number(v.slice(5)), 'The second year must follow the first (2026-27)')

export const companyBody = z
  .object({
    legalName: text(160).min(2, 'Enter the legal company name'),
    address: text(500).default(''),
    gstin: upper(GSTIN_RE, 'GSTIN format 22AAAAA0000A1Z5'),
    pan: upper(PAN_RE, 'PAN format AAAAA9999A'),
    state: text(60).min(2, 'Enter the state'),
    stateCode: z.string().trim().regex(/^\d{2}$/, 'State code: 2 digits'),
    email: z.union([z.literal(''), z.string().trim().toLowerCase().email('Enter a valid e-mail')]).default(''),
    phone: z.union([z.literal(''), z.string().trim().regex(/^\+?[0-9][0-9\s-]{7,14}$/, 'Phone: 8-15 digits')]).default(''),
    sacCode: z.string().trim().regex(/^\d{4,8}$/, 'SAC / HSN: 4-8 digits'),
    hsnConfirmed: z.boolean(),
    bankAccounts: z.array(account).max(20),
    banks: z.array(text(80).min(2)).min(1, 'Keep at least one bank').max(60),
    fyOptions: z.array(fy).min(1, 'Keep at least one financial year').max(20),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.gstin.slice(0, 2) !== d.stateCode) ctx.addIssue({ code: 'custom', path: ['gstin'], message: `GSTIN state code ${d.gstin.slice(0, 2)} does not match state code ${d.stateCode}` })
    if (d.gstin.slice(2, 12) !== d.pan) ctx.addIssue({ code: 'custom', path: ['pan'], message: 'PAN must match characters 3-12 of the GSTIN' })
    const dupBank = d.banks.find((b, i) => d.banks.findIndex((x) => x.toLowerCase() === b.toLowerCase()) !== i)
    if (dupBank) ctx.addIssue({ code: 'custom', path: ['banks'], message: `${dupBank} is listed twice` })
    const dupFy = d.fyOptions.find((b, i) => d.fyOptions.indexOf(b) !== i)
    if (dupFy) ctx.addIssue({ code: 'custom', path: ['fyOptions'], message: `${dupFy} is listed twice` })
    const dupAcc = d.bankAccounts.findIndex((a, i) => d.bankAccounts.findIndex((x) => x.accountNo === a.accountNo) !== i)
    if (dupAcc >= 0) ctx.addIssue({ code: 'custom', path: ['bankAccounts', dupAcc, 'accountNo'], message: 'This account is listed twice' })
  })

export const settingsRouter = Router()

settingsRouter.get('/company', async (_req, res) => {
  res.json(view(await getCompanySettings()))
})
settingsRouter.put('/company', requireAccess('system.company-settings', 'Edit', limitedTo(['Super Admin', 'Admin'])), validate({ body: companyBody }), async (req, res) => {
  res.json(view(await updateCompanySettings(req.valid.body)))
})
