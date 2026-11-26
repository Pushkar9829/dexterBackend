// XLSX (OOXML zip) decompression-bomb guard. Runs BEFORE ExcelJS loads a workbook: walks the zip central directory,
// refuses Zip64 / too many entries / too many sheets, and actually inflates every entry with a hard output cap
// (zlib maxOutputLength), so lying size fields in the headers cannot get past the limit. After loading, callers
// also cap the worksheet row count (assertRowCap).
import { inflateRawSync } from 'node:zlib'
import { badRequest } from './errors.js'

export const XLSX_LIMITS = {
  /** Total uncompressed bytes of all zip entries. */
  maxUncompressedBytes: 50 * 1024 * 1024,
  maxEntries: 2_000,
  maxSheets: 50,
  /** Rows of the worksheet that is read. */
  maxRows: 50_000,
}
export type XlsxLimits = typeof XLSX_LIMITS

const tooBig = (msg: string, details?: unknown) => badRequest(msg, details, 'XLSX_TOO_LARGE')

/** Throws XLSX_TOO_LARGE / FILE_UNREADABLE (400) when the workbook exceeds the limits or is not a readable zip. */
export function assertSafeXlsx(buf: Buffer, limits: XlsxLimits = XLSX_LIMITS) {
  const unreadable = () => badRequest('The XLSX workbook could not be read', undefined, 'FILE_UNREADABLE')
  // End of central directory record (22 bytes + up to 64 KiB comment)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw unreadable()
  const entries = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (entries === 0xffff || cdOffset === 0xffffffff) throw tooBig('Zip64 workbooks are not accepted')
  if (entries > limits.maxEntries) throw tooBig(`The workbook has too many parts (${entries} > ${limits.maxEntries})`)
  let p = cdOffset
  let total = 0
  let sheets = 0
  for (let n = 0; n < entries; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw unreadable()
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const uncompSize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const local = buf.readUInt32LE(p + 42)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    p += 46 + nameLen + extraLen + commentLen
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || local === 0xffffffff) throw tooBig('Zip64 workbooks are not accepted')
    if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(name)) sheets++
    if (sheets > limits.maxSheets) throw tooBig(`The workbook has too many sheets (> ${limits.maxSheets})`)
    if (total + uncompSize > limits.maxUncompressedBytes) throw tooBig(`The workbook expands beyond ${limits.maxUncompressedBytes / 1024 / 1024} MB`)
    // inflate for real with a hard cap — header sizes can lie
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw unreadable()
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
    const data = buf.subarray(dataStart, dataStart + compSize)
    const budget = limits.maxUncompressedBytes - total
    let size: number
    if (method === 0) size = data.length
    else if (method === 8) {
      try {
        size = inflateRawSync(data, { maxOutputLength: Math.max(1, budget) }).length
      } catch (err) {
        if (err instanceof RangeError || (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw tooBig(`The workbook expands beyond ${limits.maxUncompressedBytes / 1024 / 1024} MB`)
        throw unreadable()
      }
    } else throw unreadable()
    total += size
    if (total > limits.maxUncompressedBytes) throw tooBig(`The workbook expands beyond ${limits.maxUncompressedBytes / 1024 / 1024} MB`)
  }
  return { entries, sheets, uncompressedBytes: total }
}

/** Row cap for the worksheet being read (call after loading, before iterating). */
export function assertRowCap(rowCount: number, limits: XlsxLimits = XLSX_LIMITS) {
  if (rowCount > limits.maxRows) throw tooBig(`The worksheet has too many rows (${rowCount} > ${limits.maxRows})`, { maxRows: limits.maxRows })
}
