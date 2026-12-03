import { sess, withTransaction } from '../../db/transaction.js'
import { currentActor } from '../../lib/context.js'
import { audit } from '../audit/service.js'
import { CompanySettingsModel, DEFAULT_COMPANY_SETTINGS, type CompanySettings } from './model.js'

const ID = 'company'
let cached: { value: CompanySettings; at: number } | null = null
export const invalidateCompanySettingsCache = () => {
  cached = null
}

/** Account number for display: last 4 digits only. */
export const maskAccountNo = (n: string) => (n ? `${'X'.repeat(Math.max(0, n.length - 4))}${n.slice(-4)}` : '')
/** Debit-account text a payout release records (the format the hard-coded list used: "Name - number"). */
export const accountLabel = (a: { accountName: string; accountNo: string }) => `${a.accountName} - ${a.accountNo}`

/** The company settings document, created from the defaults on first read. */
export async function getCompanySettings(): Promise<CompanySettings> {
  if (cached && Date.now() - cached.at < 5_000) return cached.value
  let doc = await CompanySettingsModel.findById(ID, null, sess()).lean()
  if (!doc) {
    await CompanySettingsModel.updateOne({ _id: ID }, { $setOnInsert: { ...DEFAULT_COMPANY_SETTINGS, updatedAt: new Date() } }, { upsert: true, ...sess() })
    doc = await CompanySettingsModel.findById(ID, null, sess()).lean()
  }
  // fields added after the document was first written fall back to their defaults
  const value = { ...DEFAULT_COMPANY_SETTINGS, ...Object.fromEntries(Object.entries(doc!).filter(([, v]) => v !== undefined && v !== null)) } as CompanySettings
  cached = { value, at: Date.now() }
  return value
}

/** API view: adds the masked account number and the release label of each account. */
export function view(s: CompanySettings) {
  return { ...s, _id: undefined, bankAccounts: s.bankAccounts.map((a) => ({ ...a, maskedAccountNo: maskAccountNo(a.accountNo), label: accountLabel(a) })) }
}

/** Replace the settings (Super Admin / Admin); audited with before / after. */
export async function updateCompanySettings(next: Omit<CompanySettings, '_id' | 'updatedAt' | 'updatedBy' | 'updatedByName'>) {
  return withTransaction(async () => {
    invalidateCompanySettingsCache()
    const before = await getCompanySettings()
    const a = currentActor()
    const after = await CompanySettingsModel.findOneAndUpdate({ _id: ID }, { ...next, updatedAt: new Date(), updatedBy: a.userId, updatedByName: a.name }, { new: true, upsert: true, ...sess() }).lean()
    const changed = Object.keys(next).filter((k) => JSON.stringify((before as any)[k]) !== JSON.stringify((next as any)[k]))
    await audit({ entity: 'CompanySettings', ref: ID, action: 'Company settings changed', detail: changed.length ? `Changed: ${changed.join(', ')}` : 'No changes', before, after })
    invalidateCompanySettingsCache()
    return after!
  })
}
