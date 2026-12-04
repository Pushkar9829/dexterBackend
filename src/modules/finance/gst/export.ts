// GST invoice list export (Finance spec §5.4 table fields): CSV and Excel (exceljs, already a dependency).
import ExcelJS from 'exceljs'
import { financeModel } from '../engine.js'
import { summarize } from './payments.js'

export type ExportFilter = { fYear?: string; month?: string; status?: string; invoiceStatus?: string; paymentStatus?: string; atmId?: string; frId?: string }

const COLS: [string, (r: any, i: number) => string | number][] = [
  ['Sr. No.', (_r, i) => i + 1],
  ['Financial year', (r) => r.data.fYear ?? ''],
  ['Invoice month', (r) => r.data.month ?? ''],
  ['Franchise ID', (r) => r.frId ?? ''],
  ['Franchise name', (r) => r.data.franchiseeName ?? ''],
  ['PAN', (r) => r.data.panNumber ?? ''],
  ['GSTIN', (r) => r.data.gstNumber ?? ''],
  ['Site ID', (r) => r.siteId ?? ''],
  ['ATM ID', (r) => r.atmId ?? ''],
  ['System invoice number', (r) => r.recordId],
  ['Billing serial (system)', (r) => r.data.billingSerial ?? ''],
  ['Franchise billing serial / invoice no.', (r) => r.data.invoiceNumber ?? ''],
  ['Invoice date', (r) => r.data.invoiceDate ?? ''],
  ['Basic amount', (r) => (r.data.basicAmount ?? 0) / 100],
  ['CGST', (r) => (r.data.cgst ?? 0) / 100],
  ['SGST', (r) => (r.data.sgst ?? 0) / 100],
  ['IGST', (r) => (r.data.igst ?? 0) / 100],
  ['Round off', (r) => (r.data.roundOff ?? 0) / 100],
  ['Gross invoice amount', (r) => (r.data.invoiceAmount ?? 0) / 100],
  ['TDS', (r) => (r.data.tds ?? 0) / 100],
  ['Other deductions', (r) => ((r.data.totalDeductions ?? 0) - (r.data.tds ?? 0)) / 100],
  ['Net payable', (r) => (r.data.netAmount ?? 0) / 100],
  ['Paid', (r) => summarize(r).paid / 100],
  ['Outstanding', (r) => summarize(r).outstanding / 100],
  ['Approval status', (r) => r.status],
  ['Invoice status', (r) => r.data.invoiceStatus ?? ''],
  ['Payment status', (r) => summarize(r).status],
  ['Email status', (r) => r.ext?.emailStatus ?? 'Not sent'],
  ['Signed copy', (r) => (r.ext?.signed?.fileId ? 'Uploaded' : '')],
  ['IRN', (r) => r.ext?.irn ?? ''],
]

export async function exportRows(f: ExportFilter) {
  const q: Record<string, unknown> = {}
  for (const k of ['fYear', 'month', 'invoiceStatus', 'paymentStatus'] as const) if (f[k]) q[`data.${k}`] = f[k]
  if (f.status) q.status = f.status
  if (f.atmId) q.atmId = f.atmId.toUpperCase()
  if (f.frId) q.frId = f.frId
  const rows = await financeModel('gst-invoices').find(q, { trail: 0, versions: 0 }).sort({ 'data.month': -1, recordId: 1 }).limit(20000).lean()
  return { header: COLS.map((c) => c[0]), rows: rows.map((r, i) => COLS.map((c) => c[1](r, i))) }
}

const cell = (v: string | number) => {
  const s = String(v ?? '')
  return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"` : s
}
export function toCsv(t: { header: string[]; rows: (string | number)[][] }) {
  return '﻿' + [t.header, ...t.rows].map((r) => r.map((v) => (typeof v === 'number' ? String(v) : cell(v))).join(',')).join('\r\n') + '\r\n'
}
export async function toXlsx(t: { header: string[]; rows: (string | number)[][] }) {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('GST invoices')
  ws.addRow(t.header).font = { bold: true }
  for (const r of t.rows) ws.addRow(r)
  ws.columns.forEach((c) => (c.width = 18))
  ws.views = [{ state: 'frozen', ySplit: 1 }]
  return Buffer.from(await wb.xlsx.writeBuffer())
}
