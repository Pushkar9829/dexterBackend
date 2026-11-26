// Minimal RFC-4180 CSV parser + XLSX reader (first worksheet) + exact rupee-string → paise conversion (no floating point).
import ExcelJS from 'exceljs'
import { csvCell as safeCell } from '../../../lib/csv.js'
import { AppError } from '../../../lib/errors.js'
import { assertRowCap, assertSafeXlsx } from '../../../lib/xlsxGuard.js'

/** Excel numbers carry binary noise (12.300000000000001): snap to 2 decimals only when that is what the value means. */
const numText = (n: number) => {
  if (Number.isInteger(n)) return String(n)
  const r = Math.round(n * 100) / 100
  return Math.abs(n - r) < 1e-9 ? r.toFixed(2) : String(n)
}

/** First worksheet of an XLSX workbook → rows of cell texts (same shape as parseCsv). Null when the bytes are not a readable workbook. */
export async function parseXlsx(buf: Buffer): Promise<string[][] | null> {
  if (buf.length < 4 || buf.subarray(0, 2).toString('latin1') !== 'PK') return null
  try {
    assertSafeXlsx(buf) // zip-bomb guard before ExcelJS inflates anything
  } catch (err) {
    if (err instanceof AppError && err.code === 'XLSX_TOO_LARGE') throw err
    return null
  }
  const wb = new ExcelJS.Workbook()
  try {
    await wb.xlsx.load(buf as unknown as ExcelJS.Buffer)
  } catch {
    return null
  }
  const ws = wb.worksheets[0]
  if (!ws) return []
  assertRowCap(ws.rowCount)
  const width = ws.columnCount
  const rows: string[][] = []
  ws.eachRow({ includeEmpty: false }, (row) => {
    const out: string[] = []
    for (let i = 1; i <= width; i++) {
      const c = row.getCell(i)
      const raw = c.value
      const v = raw && typeof raw === 'object' && 'result' in raw ? (raw as { result?: unknown }).result : raw // formula → its cached result
      out.push(v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'number' ? numText(v) : (c.text ?? '').trim())
    }
    rows.push(out)
  })
  return rows.filter((r) => r.some((x) => x.trim() !== ''))
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let q = false
  const s = text.replace(/^\uFEFF/, '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (q) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          cell += '"'
          i++
        } else q = false
      } else cell += c
    } else if (c === '"') q = true
    else if (c === ',') {
      row.push(cell)
      cell = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else cell += c
  }
  if (cell !== '' || row.length) {
    row.push(cell)
    rows.push(row)
  }
  return rows.filter((r) => r.some((x) => x.trim() !== ''))
}

/** "1,23,456.7" / "₹ 500" / "-12.05" → paise; null when not a valid amount with at most 2 decimals. Blank → 0. */
export function rupeesToPaise(v: string | number | undefined | null): number | null {
  if (v === undefined || v === null) return 0
  const s = String(v).replace(/[₹,\s]/g, '')
  if (s === '' || s === '-') return 0
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(s)
  if (!m) return null
  const p = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0') || '0')
  return m[1] ? -p : p
}

/** Whole non-negative count ("1,234" allowed); null when invalid; blank → undefined. */
export function parseCount(v: string | undefined): number | null | undefined {
  if (v === undefined) return undefined
  const s = v.replace(/[,\s]/g, '')
  if (s === '') return undefined
  return /^\d+$/.test(s) ? Number(s) : null
}

/** Formula-injection guarded cell (shared guard in lib/csv.ts). */
export const csvCell = safeCell
export const toCsv = (headers: string[], rows: unknown[][]) => [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n') + '\n'
