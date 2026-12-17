import { z } from 'zod'
import { sess } from '../../db/transaction.js'
import { badRequest } from '../../lib/errors.js'
import { assertMaster } from '../../lib/masters.js'
import { Employee } from '../employees/model.js'
import { bindFiles } from '../files/access.js'
import { StoredFile } from '../files/model.js'

export const PAN_RE = /^[A-Z]{5}\d{4}[A-Z]$/
export const IFSC_RE = /^[A-Z]{4}[A-Z0-9]{7}$/
export const ACC_RE = /^\d{9,18}$/
export const UTR_RE = /^[A-Z0-9]{8,22}$/
export const zPan = z.string().trim().toUpperCase().regex(PAN_RE, 'PAN format AAAAA9999A')
export const zIfsc = z.string().trim().toUpperCase().regex(IFSC_RE, 'IFSC: 11 characters (4 letters + 7 letters or digits)')
export const zAcc = z.string().trim().regex(ACC_RE, 'Account number: 9-18 digits')
export const zUtr = z.string().trim().toUpperCase().regex(UTR_RE, 'UTR: 8-22 letters / digits')
export const zMobile = z.string().trim().regex(/^[6-9]\d{9}$/, 'Mobile: 10 digits')
export const zEmail = z.string().trim().toLowerCase().email('Enter a valid e-mail').max(120)
export const zText = (max = 200) => z.string().trim().max(max)
export const zFy = z.string().regex(/^\d{4}-\d{2}$|^\d{2}-\d{2}$/, 'Financial year like 2026-27')
export const zFileIds = z.array(z.string()).max(20).default([])

/** Company GSTIN used as the buyer on franchise invoices (configure for production). */
export const DEXTER_GSTIN = process.env.DEXTER_GSTIN ?? '09AAACD4321H1ZQ'

export async function requireFiles(ids: (string | undefined)[]) {
  const list = ids.filter(Boolean) as string[]
  if (!list.length) return
  const found = await StoredFile.find({ fileId: { $in: list } }, { fileId: 1 }, sess()).lean()
  const missing = list.filter((id) => !found.some((f) => f.fileId === id))
  if (missing.length) throw badRequest(`Unknown file id(s): ${missing.join(', ')} — upload via /files first`, { missing }, 'UNKNOWN_FILE')
  await bindFiles(list, 'FinanceRecord') // Finance users may open the record's attachments
}
/**
 * Documents of a finance register: every NEWLY attached file (not in `storedIds`, the record's current files) whose
 * upload purpose is a document type must be an active value of the 'financeDocTypes' master offered on this register
 * (meta.lists tag `list`). Files kept from the record, and uploads without a purpose, pass as before.
 */
export async function requireDocTypes(ids: (string | undefined)[], list: string, storedIds: readonly (string | undefined)[] = []) {
  const fresh = (ids.filter(Boolean) as string[]).filter((id) => !storedIds.includes(id))
  if (!fresh.length) return
  const files = await StoredFile.find({ fileId: { $in: fresh } }, { fileId: 1, purpose: 1 }, sess()).lean()
  for (const f of files) if (f.purpose) await assertMaster('financeDocTypes', f.purpose, { filter: { field: 'lists', value: list }, field: 'documentFileIds' })
}
/** Vendor KYC rows: document type from the 'financeDocTypes' master (vendorKyc list); a row's stored type stays valid on edit. */
export async function assertKycDocTypes<T extends { docType: string }>(rows: T[], stored: readonly { docType?: string }[] = []): Promise<T[]> {
  const keep = stored.map((r) => r.docType).filter(Boolean) as string[]
  const out: T[] = []
  for (const r of rows) out.push({ ...r, docType: (await assertMaster('financeDocTypes', r.docType, { allowStored: keep, filter: { field: 'lists', value: 'vendorKyc' }, field: 'vendorKyc.docType' })) ?? r.docType })
  return out
}
export async function requireEmployee(empId: string) {
  const e = await Employee.findOne({ employeeId: empId }, { _id: 0, employeeId: 1, name: 1, designation: 1, department: 1, mobile: 1, email: 1, status: 1 }, sess()).lean()
  if (!e) throw badRequest(`Employee ${empId} not found`, { empId }, 'UNKNOWN_EMPLOYEE')
  return e
}
