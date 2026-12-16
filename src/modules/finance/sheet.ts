// CSV / Excel download for finance registers whose amounts may be negative (Overage / Shortage payments): numbers are
// written as numbers (no formula-injection quote in front of "-2533.33"); text cells keep the guard.
import ExcelJS from 'exceljs'
import type { Response } from 'express'
import type { Col } from '../opsintel/shared.js'

const guard = (v: unknown): string | number => {
  if (typeof v === 'number') return v
  const s = v === undefined || v === null ? '' : String(v)
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s
}
const csvCell = (v: unknown) => {
  const s = String(guard(v))
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
export const rupeesOf = (p: unknown) => (typeof p === 'number' ? p / 100 : '')

export async function sendSheet(res: Response, format: 'csv' | 'xlsx', name: string, title: string, cols: Col[], rows: Record<string, unknown>[], meta: string[] = []) {
  const file = name.replace(/[^\w.-]/g, '_')
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="${file}.csv"`)
    return void res.send([cols.map((c) => csvCell(c.label)).join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c.key])).join(','))].join('\r\n'))
  }
  const wb = new ExcelJS.Workbook()
  wb.creator = 'Dexter India'
  const ws = wb.addWorksheet(title.slice(0, 31).replace(/[\\/?*[\]:]/g, ' '))
  for (const line of meta) ws.addRow([line]).font = { italic: true, color: { argb: 'FF666666' } }
  if (meta.length) ws.addRow([])
  ws.addRow(cols.map((c) => c.label)).font = { bold: true }
  for (const r of rows) ws.addRow(cols.map((c) => guard(r[c.key])))
  ws.columns.forEach((col, i) => (col.width = Math.min(40, Math.max(10, (cols[i]?.label.length ?? 10) + 2))))
  const buf = await wb.xlsx.writeBuffer()
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename="${file}.xlsx"`)
  res.send(Buffer.from(buf as ArrayBuffer))
}
