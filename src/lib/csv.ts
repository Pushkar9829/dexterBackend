// Shared CSV helpers.

/** A plain number ("123", "-45.60") cannot be a formula — it stays numeric for the spreadsheet. */
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/

/**
 * Spreadsheet formula-injection guard (CSV / Excel "DDE" injection): a cell starting with = + - @ TAB or CR is
 * prefixed with a single quote so Excel / LibreOffice / Sheets treat it as text. Plain numbers are left alone.
 */
export function formulaSafe(v: unknown): string {
  const s = v === undefined || v === null ? '' : v instanceof Date ? v.toISOString() : String(v)
  if (PLAIN_NUMBER.test(s)) return s
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s
}

/** One CSV cell: formula guard + RFC-4180 quoting. */
export function csvCell(v: unknown): string {
  const s = formulaSafe(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
